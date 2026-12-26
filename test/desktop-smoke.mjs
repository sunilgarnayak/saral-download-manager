// Desktop smoke check: launches the Electron app (development layout) against a
// temporary userData dir, verifies the window loads the engine, the UI renders,
// and shuts down cleanly.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electron = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const { chromium } = await import('file:///C:/Users/sunil/AppData/Local/npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs');

const userData = mkdtempSync(join(tmpdir(), 'saral-desktop-'));
const proc = spawn(electron, [root, `--user-data-dir=${userData}`, '--remote-debugging-port=9333'], {
  cwd: root,
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
proc.stderr.on('data', (d) => { stderr += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = false;
try {
  let wsUrl = null;
  for (let i = 0; i < 80 && !wsUrl; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
      const page = list.find((p) => p.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url));
      if (page) wsUrl = page.url;
    } catch {}
    await sleep(250);
  }
  if (!wsUrl) throw new Error(`desktop window did not load the engine. stderr: ${stderr.slice(0, 400)}`);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find((p) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url()));
  if (!page) throw new Error('page target missing');
  await page.waitForSelector('h1', { timeout: 10000 });
  const title = await page.title();
  const h1 = await page.locator('h1').innerText();
  const bridge = await page.evaluate(() => !!window.saralDesktop && window.saralDesktop.platform);
  const settings = await page.evaluate(async () => (await fetch('/api/settings')).json());
  console.log('desktop:', JSON.stringify({ url: wsUrl, title, h1, bridge, maxConnections: settings.maxConnections }));
  if (title !== 'Saral Download Manager' || h1 !== 'Downloads' || !bridge) throw new Error('desktop smoke assertions failed');
  // Add a job through the real UI against the loopback engine and wait for the row.
  await page.locator('#urlInput').fill('magnet:?xt=urn:btih:0000000000000000000000000000000000000000&dn=smoke');
  await page.locator('#addBtn').click();
  await page.waitForSelector('.job', { timeout: 10000 });
  console.log('desktop: job row rendered');
  await browser.close();
  ok = true;
} catch (e) {
  console.error('DESKTOP SMOKE FAIL:', e.message);
  process.exitCode = 1;
} finally {
  try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }); } catch {}
  await sleep(500);
  try { rmSync(userData, { recursive: true, force: true }); } catch {}
  if (ok) console.log('DESKTOP SMOKE PASS');
}
