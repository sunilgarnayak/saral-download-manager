// Self-check: segmented HTTP, pause/resume, sha256 rejection, local magnet transfer.
// Run: node test/selfcheck.mjs   (exit 1 on first failure)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, stat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebTorrent from 'webtorrent';
import { DownloadManager } from '../engine.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const pattern = (size, seed) => {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed) % 251;
  return b;
};
const FILES = {
  '/fixture.bin': pattern(3 * 1024 * 1024, 7),
  '/slow.bin': pattern(2 * 1024 * 1024, 13),
  '/small.bin': pattern(100 * 1024, 29),
  '/slow2.bin': pattern(1024 * 1024, 41),
  '/slow3.bin': pattern(1024 * 1024, 43),
  '/fake-range.bin': pattern(1024 * 1024, 47),
  '/referer.bin': pattern(1024 * 1024, 53),
};

function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h || '');
  if (!m) return null;
  const start = m[1] === '' ? 0 : Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { start, end };
}

const fixture = createServer((req, res) => {
  const buf = FILES[req.url];
  if (!buf) { res.writeHead(404); return res.end(); }
  if (req.url === '/referer.bin') {
    // Requires the custom Referer header forwarded by the engine.
    if (req.headers.referer !== 'https://example.test/watch') { res.writeHead(403); return res.end('bad referer'); }
    const range = parseRange(req.headers.range, buf.length);
    const start = range ? range.start : 0, end = range ? range.end : buf.length - 1;
    res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${buf.length}` } : {}) });
    return req.method === 'HEAD' ? res.end() : res.end(buf.subarray(start, end + 1));
  }
  if (req.url === '/fake-range.bin') {
    // Advertises byte ranges but always answers with the full 200 body: engine must fall back to one connection.
    res.writeHead(200, { 'Content-Length': buf.length, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' });
    return req.method === 'HEAD' ? res.end() : res.end(buf);
  }
  const range = parseRange(req.headers.range, buf.length);
  const start = range ? range.start : 0;
  const end = range ? range.end : buf.length - 1;
  res.writeHead(range ? 206 : 200, {
    'Content-Length': end - start + 1,
    'Content-Type': 'application/octet-stream',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Accept-Ranges': 'bytes' } : { 'Accept-Ranges': 'bytes' }),
  });
  if (req.method === 'HEAD') return res.end();
  if (req.url.startsWith('/slow')) {
    let pos = start;
    const timer = setInterval(() => {
      const chunk = buf.subarray(pos, Math.min(pos + 64 * 1024, end + 1));
      pos += chunk.length;
      if (!res.write(chunk)) { /* backpressure ignored, test-scale */ }
      if (pos > end) { clearInterval(timer); res.end(); }
    }, 90);
    res.on('close', () => clearInterval(timer));
    return;
  }
  res.end(buf.subarray(start, end + 1));
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${fixture.address().port}`;

const waitFor = async (fn, label, timeout = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for ${label}`);
};

const tmp = await mkdtemp(join(tmpdir(), 'saral-test-'));
const dm = new DownloadManager({ statePath: join(tmp, 'state.json'), torrentClientOptions: { dht: false } });
await dm.init();
let seeder = null;

try {
  // (a) segmented HTTP download is byte-identical
  const jobA = await dm.addHttp({ url: `${base}/fixture.bin`, folder: join(tmp, 'dl') });
  await waitFor(() => dm.list().find((j) => j.id === jobA.id)?.status === 'completed', 'fixture complete');
  const doneA = dm.list().find((j) => j.id === jobA.id);
  assert.equal(sha256(await readFile(join(tmp, 'dl', 'fixture.bin'))), sha256(FILES['/fixture.bin']), 'fixture bytes differ');
  assert.ok(doneA.connections >= 2, `expected segmented download, got connections=${doneA.connections}`);
  console.log('ok (a) segmented HTTP byte-identical, connections =', doneA.connections);

  // (b) pause keeps partial, resume completes byte-identical
  const jobB = await dm.addHttp({ url: `${base}/slow.bin`, folder: join(tmp, 'dl') });
  await waitFor(() => (dm.list().find((j) => j.id === jobB.id)?.downloadedBytes || 0) > 200 * 1024, 'slow progress');
  await dm.pause(jobB.id);
  const paused = dm.list().find((j) => j.id === jobB.id);
  assert.equal(paused.status, 'paused');
  assert.ok(paused.downloadedBytes < paused.totalBytes, 'paused job already complete');
  const partStat = await stat(join(tmp, 'dl', 'slow.bin.saralpart'));
  assert.ok(partStat.size >= paused.downloadedBytes - 1024 * 1024, 'part file missing/short');
  await dm.resume(jobB.id);
  await waitFor(() => dm.list().find((j) => j.id === jobB.id)?.status === 'completed', 'slow complete after resume');
  assert.equal(sha256(await readFile(join(tmp, 'dl', 'slow.bin'))), sha256(FILES['/slow.bin']), 'resumed bytes differ');
  console.log('ok (b) pause/resume byte-identical');

  // (c) wrong sha256 -> error, no final file named as success
  const jobC = await dm.addHttp({ url: `${base}/small.bin`, folder: join(tmp, 'dl'), sha256: '0'.repeat(64) });
  await waitFor(() => dm.list().find((j) => j.id === jobC.id)?.status === 'error', 'hash mismatch error');
  console.log('ok (c) sha256 mismatch -> error');
  await dm.remove(jobC.id, { deleteFiles: true }); // keep later resumeAll from retrying this failed job

  // (d) magnet transfer from a local seeder peer
  const seedText = 'saral torrent hello\n'.repeat(2000);
  const seedPath = join(tmp, 'hello.txt');
  await writeFile(seedPath, seedText);
  seeder = new WebTorrent({ dht: false });
  const seedTorrent = await new Promise((resolve) => seeder.seed(seedPath, { announceList: [] }, resolve));
  await waitFor(() => seedTorrent.infoHash, 'seeder ready');
  const jobD = await dm.addTorrent({ magnet: seedTorrent.magnetURI, folder: join(tmp, 'torrents') });
  const dlTorrent = await waitFor(() => dm.client.torrents.find((t) => t.infoHash === seedTorrent.infoHash), 'dm torrent added');
  await waitFor(() => seeder.torrentPort, 'seeder listening port');
  dlTorrent.addPeer(`127.0.0.1:${seeder.torrentPort}`);
  await waitFor(() => dm.list().find((j) => j.id === jobD.id)?.status === 'completed', 'torrent complete', 60000);
  const names = await readdir(join(tmp, 'torrents'));
  let found = '';
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p); else if (e.name === 'hello.txt') found = p;
    }
  };
  await walk(join(tmp, 'torrents'));
  assert.ok(found, `hello.txt not downloaded (saw ${names})`);
  assert.equal(await readFile(found, 'utf8'), seedText, 'torrent content differs');
  console.log('ok (d) magnet download byte-identical');

  // (e) maxConcurrent queues the second job; pauseAll/resumeAll keep queue order
  await dm.updateSettings({ maxConcurrent: 1, maxConnections: 2 });
  const jobE1 = await dm.addHttp({ url: `${base}/slow2.bin`, folder: join(tmp, 'dl') });
  const jobE2 = await dm.addHttp({ url: `${base}/slow3.bin`, folder: join(tmp, 'dl') });
  const stE = (id) => dm.list().find((j) => j.id === id)?.status;
  assert.equal(stE(jobE1.id), 'downloading');
  assert.equal(stE(jobE2.id), 'queued', 'second job should wait in queue');
  await dm.pauseAll();
  assert.equal(stE(jobE1.id), 'paused');
  assert.equal(stE(jobE2.id), 'paused');
  await dm.resumeAll();
  assert.equal(stE(jobE1.id), 'downloading');
  assert.equal(stE(jobE2.id), 'queued', 'queue order must survive resumeAll');
  await waitFor(() => stE(jobE1.id) === 'completed', 'queue first complete');
  await waitFor(() => stE(jobE2.id) === 'completed', 'queue second complete', 30000);
  assert.equal(sha256(await readFile(join(tmp, 'dl', 'slow2.bin'))), sha256(FILES['/slow2.bin']));
  assert.equal(sha256(await readFile(join(tmp, 'dl', 'slow3.bin'))), sha256(FILES['/slow3.bin']));
  console.log('ok (e) queue + pauseAll/resumeAll');

  // (f) settings clamp, maxConnections honoured, speed limit actually throttles
  await Promise.all(Array.from({ length: 8 }, () => dm.updateSettings({ maxConnections: 2 })));
  const clamped = await dm.updateSettings({ maxConcurrent: 999, speedLimitKbps: -5 });
  assert.equal(clamped.maxConcurrent, 10);
  assert.equal(clamped.speedLimitKbps, 0);
  await dm.updateSettings({ maxConcurrent: 3, maxConnections: 2, speedLimitKbps: 0 });
  const jobF = await dm.addHttp({ url: `${base}/fixture.bin`, folder: join(tmp, 'dl') });
  assert.equal(dm.list().find((j) => j.id === jobF.id).connections, 2, 'maxConnections not applied');
  await waitFor(() => dm.list().find((j) => j.id === jobF.id)?.status === 'completed', 'fixture 2 complete');
  await dm.updateSettings({ speedLimitKbps: 2048 });
  const t0 = Date.now();
  const jobG = await dm.addHttp({ url: `${base}/fixture.bin`, folder: join(tmp, 'dl2') });
  await waitFor(() => dm.list().find((j) => j.id === jobG.id)?.status === 'completed', 'throttled complete', 30000);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 700, `speed limit not effective: 3 MiB in ${elapsed}ms at 2048 KB/s`);
  assert.equal(sha256(await readFile(join(tmp, 'dl2', 'fixture.bin'))), sha256(FILES['/fixture.bin']));
  console.log(`ok (f) settings/limits (3 MiB throttled in ${elapsed}ms)`);

  // (g) fake-range server: ranged requests get 200 -> clean fallback to a single connection
  await dm.updateSettings({ speedLimitKbps: 0, maxConnections: 4 });
  const jobH = await dm.addHttp({ url: `${base}/fake-range.bin`, folder: join(tmp, 'dl2') });
  await waitFor(() => dm.list().find((j) => j.id === jobH.id)?.status === 'completed', 'range fallback complete');
  const doneH = dm.list().find((j) => j.id === jobH.id);
  assert.equal(doneH.connections, 1, 'fallback should use one connection');
  assert.equal(sha256(await readFile(join(tmp, 'dl2', 'fake-range.bin'))), sha256(FILES['/fake-range.bin']));
  const persisted = JSON.parse(await readFile(join(tmp, 'state.json'), 'utf8'));
  assert.equal(persisted.settings.maxConnections, 4, 'settings not persisted');
  console.log('ok (g) range-ignored fallback + persisted settings');

  // (h) same URL added twice in one folder gets distinct names (no shared .saralpart collision)
  const jobI1 = await dm.addHttp({ url: `${base}/slow2.bin`, folder: join(tmp, 'dup') });
  const jobI2 = await dm.addHttp({ url: `${base}/slow2.bin`, folder: join(tmp, 'dup') });
  const nameI1 = dm.list().find((j) => j.id === jobI1.id).name;
  const nameI2 = dm.list().find((j) => j.id === jobI2.id).name;
  assert.notEqual(nameI1, nameI2, 'concurrent duplicate filenames collide');
  await dm.pause(jobI1.id);
  await dm.pause(jobI2.id);
  await dm.remove(jobI1.id, { deleteFiles: true });
  await dm.remove(jobI2.id, { deleteFiles: true });
  console.log('ok (h) unique names for concurrent same-name jobs:', nameI1, '/', nameI2);

  // (i) custom headers (allowlisted) + filename override reach the origin
  const jobJ = await dm.addHttp({ url: `${base}/referer.bin`, folder: join(tmp, 'dl3'), headers: { Referer: 'https://example.test/watch', 'X-Evil': 'no', Cookie: 'secret=1' }, filename: 'Custom Name.bin' });
  await waitFor(() => dm.list().find((j) => j.id === jobJ.id)?.status === 'completed', 'referer job complete');
  assert.equal(sha256(await readFile(join(tmp, 'dl3', 'Custom Name.bin'))), sha256(FILES['/referer.bin']));
  assert.deepEqual(dm.jobs.get(jobJ.id).headers, { referer: 'https://example.test/watch' }, 'unexpected headers persisted');
  let blocked = false;
  try { await dm.addHttp({ url: `${base}/referer.bin`, folder: join(tmp, 'dl3') }); } catch { blocked = true; }
  assert.equal(blocked, true, 'origin should reject request without Referer');
  console.log('ok (i) allowlisted custom headers + filename override');

  console.log('SELFCHECK PASS');
} finally {
  await dm.shutdown().catch(() => {});
  if (seeder) await new Promise((r) => seeder.destroy(() => r()));
  fixture.close();
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
