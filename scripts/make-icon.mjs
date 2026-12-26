// Builds the app icons from the brand logo master (assets/brand/logo.png — 512px, transparent
// corners) so the window, taskbar, tray, installer, shortcuts and favicon all show the same mark:
//   build/icon.png (512), build/tray.png (32), build/icon-<size>.png and build/icon.ico (16–256,
//   PNG-compressed entries) plus build/icon.svg wrapping the 128px PNG.
// Resizing uses Electron's nativeImage through scripts/icon-worker.cjs (no extra dependency).
import { writeFileSync, readFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build');
const master = join(root, 'assets', 'brand', 'logo.png');
if (!existsSync(master)) { console.error('Missing brand logo master:', master); process.exit(1); }
mkdirSync(out, { recursive: true });

const electron = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!existsSync(electron)) { console.error('Electron binary not found; run npm install first.'); process.exit(1); }
const rawDir = join(out, '.icons-raw');
rmSync(rawDir, { recursive: true, force: true });
mkdirSync(rawDir, { recursive: true });
const worker = join(root, 'scripts', 'icon-worker.cjs');
const res = spawnSync(electron, [worker, master, rawDir], { cwd: root, encoding: 'utf8', env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' } });
if (res.status !== 0) {
  console.error('Icon worker failed:', res.stderr || res.stdout || res.error);
  process.exit(1);
}
const read = (size) => readFileSync(join(rawDir, `icon-${size}.png`));

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const icoBufs = {};
for (const size of icoSizes) icoBufs[size] = read(size);
writeFileSync(join(out, 'icon.png'), read(512));
writeFileSync(join(out, 'tray.png'), icoBufs[32]);
for (const size of [16, 32, 48, 128, 256]) writeFileSync(join(out, `icon-${size}.png`), icoBufs[size]);

// Windows ICO container (PNG-compressed entries are valid since Vista; 256 is encoded as 0).
{
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(icoSizes.length, 4);
  const entries = Buffer.alloc(16 * icoSizes.length);
  let offset = 6 + 16 * icoSizes.length;
  icoSizes.forEach((sz, i) => {
    const e = i * 16;
    entries[e] = sz === 256 ? 0 : sz; entries[e + 1] = sz === 256 ? 0 : sz; entries[e + 2] = 0; entries[e + 3] = 0;
    entries.writeUInt16LE(1, e + 4); entries.writeUInt16LE(32, e + 6);
    entries.writeUInt32LE(icoBufs[sz].length, e + 8); entries.writeUInt32LE(offset, e + 12);
    offset += icoBufs[sz].length;
  });
  writeFileSync(join(out, 'icon.ico'), Buffer.concat([header, entries, ...icoSizes.map((s) => icoBufs[s])]));
}
// SVG wrapper around the 128px PNG for any `/icon.svg` consumer.
writeFileSync(join(out, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><image width="128" height="128" href="data:image/png;base64,${icoBufs[128].toString('base64')}"/></svg>`);
rmSync(rawDir, { recursive: true, force: true });
console.log('icons written:', out);
