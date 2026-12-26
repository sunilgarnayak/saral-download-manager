// API contract check: boots the real server on a free port with a temp state
// file and exercises every route, including validation and the mutation guard.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await mkdtemp(join(tmpdir(), 'saral-api-'));
const port = 4730 + Math.floor(Math.random() * 200);
const base = `http://127.0.0.1:${port}`;
const proc = spawn(process.execPath, [join(root, 'server.js')], {
  cwd: root, env: { ...process.env, PORT: String(port), SARAL_STATE: join(tmp, 'state.json') }, stdio: 'ignore',
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body, headers = { 'x-saral': '1' }) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, headers: res.headers };
}
try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(base + '/api/settings')).ok; } catch {} if (!up) await sleep(150); }
  assert.ok(up, 'server did not start');
  const html = await fetch(base + '/');
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /text\/html/);
  assert.match(await html.text(), /<h1 id="pageTitle">Downloads<\/h1>/);

  // Mutation guard
  assert.equal((await call('POST', '/api/jobs', { url: 'https://example.com/a.bin' }, {})).status, 403);
  assert.equal((await call('PATCH', '/api/settings', { maxConcurrent: 2 }, {})).status, 403);

  // Settings clamp + roundtrip
  let s = await call('PATCH', '/api/settings', { maxConnections: 99, maxConcurrent: 0, speedLimitKbps: -3 });
  assert.equal(s.status, 200);
  assert.equal(s.data.maxConnections, 16);
  assert.equal(s.data.maxConcurrent, 1);
  assert.equal(s.data.speedLimitKbps, 0);
  s = await call('GET', '/api/settings');
  assert.equal(s.data.maxConnections, 16);

  // Validation
  let r = await call('POST', '/api/jobs', { url: 'ftp://example.com/x' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /http/i);
  r = await call('DELETE', '/api/jobs/nope');
  assert.equal(r.status, 400);
  assert.match(r.data.error, /not found/i);
  r = await call('POST', '/api/jobs/nope/pause');
  assert.equal(r.status, 400);
  r = await call('GET', '/api/does-not-exist');
  assert.equal(r.status, 404);
  r = await call('POST', '/api/jobs', {});
  assert.equal(r.status, 400);

  // Empty bulk operations are safe
  assert.equal((await call('POST', '/api/jobs/pause-all')).status, 200);
  assert.equal((await call('POST', '/api/jobs/resume-all')).status, 200);
  assert.deepEqual(await call('GET', '/api/jobs'), { status: 200, data: [], headers: (await call('GET', '/api/jobs')).headers });
  console.log('ok api contract: guard, settings clamp, validation, empty bulk, 404');
  console.log('API CHECK PASS');
} finally {
  try { proc.kill(); } catch {}
  await sleep(300);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
