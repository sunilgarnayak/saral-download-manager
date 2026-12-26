// Packaged exe smoke check: starts the built app from release/ with a temp
// userData dir, waits for the engine URL, asserts the window loaded, then stops it.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(root, 'release', 'Saral Download Manager', 'Saral Download Manager.exe');
const userData = mkdtempSync(join(tmpdir(), 'saral-packaged-'));
const port = 9360 + Math.floor(Math.random() * 40);
const proc = spawn(exe, [`--user-data-dir=${userData}`, `--remote-debugging-port=${port}`], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = false;
try {
  let page = null;
  for (let i = 0; i < 100 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((p) => p.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url));
    } catch {}
    if (!page) await sleep(250);
  }
  if (!page) throw new Error('packaged window did not load the engine');
  const base = new URL(page.url).origin;
  const html = await (await fetch(base + '/')).text();
  if (!html.includes('<h1 id="pageTitle">Downloads</h1>')) throw new Error('packaged UI did not render');
  const settings = await (await fetch(base + '/api/settings')).json();
  if (typeof settings.maxConnections !== 'number') throw new Error('packaged engine API missing');
  console.log('packaged:', JSON.stringify({ url: base, title: page.title, maxConnections: settings.maxConnections }));
  ok = true;
} catch (e) {
  console.error('PACKAGED SMOKE FAIL:', e.message);
  process.exitCode = 1;
} finally {
  try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }); } catch {}
  await sleep(500);
  try { rmSync(userData, { recursive: true, force: true }); } catch {}
  if (ok) console.log('PACKAGED SMOKE PASS');
}
