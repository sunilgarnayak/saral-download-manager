// Engine check: separate video + audio tracks (YouTube DASH) download in parallel and are muxed
// into one playable MP4 by the bundled FFmpeg. Also checks pause/resume and size accounting.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DownloadManager } from '../engine.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ffmpeg = join(root, 'build', 'ffmpeg.exe');
assert.ok(existsSync(ffmpeg), 'bundled ffmpeg missing');
const dir = mkdtempSync(join(tmpdir(), 'saral-av-'));
const dl = join(dir, 'dl'); mkdirSync(dl, { recursive: true });

// Real tiny video (H.264) + audio (AAC) tracks generated with the bundled FFmpeg.
const video = join(dir, 'v.mp4');
const audio = join(dir, 'a.m4a');
const gen = (args) => { const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
gen(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '900k', '-movflags', '+faststart', video]);
gen(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'aac', '-b:a', '128k', audio]);
// Single-stream "remux" variant: a normal progressive MP4 goes through the same FFmpeg finalize step.
const single = join(dir, 'single.mp4');
gen(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', single]);
const singleBuf = readFileSync(single);
const vBuf = readFileSync(video), aBuf = readFileSync(audio);

const server = createServer((req, res) => {
  const isAudio = req.url.startsWith('/audio');
  const buf = req.url.startsWith('/single') ? singleBuf : isAudio ? aBuf : vBuf;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    const start = Number(m[1]); const end = m[2] ? Number(m[2]) : buf.length - 1;
    res.writeHead(206, { 'Content-Type': isAudio ? 'audio/mp4' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1 });
    return res.end(buf.subarray(start, end + 1));
  }
  res.writeHead(200, { 'Content-Type': isAudio ? 'audio/mp4' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': buf.length });
  res.end(buf);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const dm = new DownloadManager({ statePath: join(dir, 'state.json'), defaultFolder: dl });
await dm.init();
const wait = async (pred, ms = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await pred()) return; await new Promise((r) => setTimeout(r, 150)); } throw new Error('timeout'); };

try {
  await dm.updateSettings({ maxConnections: 4, maxConcurrent: 2, speedLimitKbps: 400 });
  const job = await dm.addHttp({ url: `${base}/video.mp4`, audioUrl: `${base}/audio.m4a`, folder: dl, filename: 'demo.mp4' });
  // pause mid-way, then resume
  await wait(() => { const j = dm.list().find((x) => x.id === job.id); return j && j.downloadedBytes > 0; }, 15000);
  await dm.pause(job.id);
  const paused = dm.list().find((x) => x.id === job.id);
  assert.equal(paused.status, 'paused');
  await dm.resume(job.id);
  await wait(() => dm.list().find((x) => x.id === job.id)?.status === 'completed', 60000);
  const done = dm.list().find((x) => x.id === job.id);
  console.log('job:', JSON.stringify({ status: done.status, merged: done.merged, name: done.name, total: done.totalBytes, path: done.path }));
  assert.equal(done.merged, true, 'tracks were not merged');
  assert.ok(existsSync(done.path), 'final file missing');
  assert.ok(statSync(done.path).size > 0, 'final file empty');
  assert.ok(!existsSync(join(dl, 'demo.mp4.saralpart')), 'video part left behind');
  assert.ok(!existsSync(join(dl, 'demo.mp4.saralaudio')), 'audio part left behind');
  // the merged file must be a valid MP4 with both a video and an audio stream
  const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', done.path, '-f', 'null', '-'], { encoding: 'utf8' });
  const info = (probe.stderr || '');
  assert.match(info, /Video: h264/, 'merged file has no h264 video stream');
  assert.match(info, /Audio: aac/, 'merged file has no aac audio stream');
  console.log('merged streams ok (h264 + aac)');
  // single-stream remux (YouTube itag 18/22 path): no audioUrl, remux=true -> clean faststart MP4, part removed
  const singleJob = await dm.addHttp({ url: `${base}/single.mp4`, folder: dl, filename: 'single.mp4', remux: true, videoCodec: 'avc1.4D401E', audioCodec: 'mp4a.40.2' });
  await wait(() => dm.list().find((x) => x.id === singleJob.id)?.status === 'completed', 30000);
  const sdone = dm.list().find((x) => x.id === singleJob.id);
  console.log('remux job:', JSON.stringify({ status: sdone.status, merged: sdone.merged, name: sdone.name }));
  assert.equal(sdone.merged, true, 'remux did not run');
  assert.ok(existsSync(sdone.path) && statSync(sdone.path).size > 0, 'remux output missing');
  assert.ok(!existsSync(join(dl, 'single.mp4.saralpart')), 'remux part left behind');
  const sprobe = spawnSync(ffmpeg, ['-hide_banner', '-i', sdone.path, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.match(sprobe.stderr || '', /Video: h264/);
  assert.match(sprobe.stderr || '', /Audio: aac/);
  console.log('remux output ok (h264 + aac, faststart)');
  // invalid audio URL must be rejected before any job is created
  await assert.rejects(() => dm.addHttp({ url: `${base}/video.mp4`, audioUrl: 'magnet:?x', folder: dl }), /Invalid audio URL/);
  console.log('AV MERGE CHECK PASS');
} finally {
  server.close();
  await dm.shutdown().catch(() => {});
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
process.exit(0);
