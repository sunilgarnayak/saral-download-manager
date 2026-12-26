// Builds the Saral Browser Capture MV3 extension into extension/ and copies its unpacked
// folder into the Saral Browser profile on this machine (auto-install path for Saral Browser).
// Chrome/Edge do not allow silent sideloading: the popup shows one-click load-unpacked steps.
import { mkdirSync, writeFileSync, existsSync, rmSync, readdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST, BACKGROUND, POPUP, POPUP_JS, INTERCEPT_JS, YOUTUBE_JS, INSTAGRAM_JS, ICON_SVG } from '../extension/src.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const out = join(root, 'extension', 'unpacked');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'icons'), { recursive: true });
mkdirSync(join(out, 'content'), { recursive: true });

// 1. Extension files (MV3, no build tooling in the artifact).
writeFileSync(join(out, 'manifest.json'), JSON.stringify(MANIFEST, null, 2) + '\n');
writeFileSync(join(out, 'background.js'), BACKGROUND);
writeFileSync(join(out, 'popup.html'), POPUP);
writeFileSync(join(out, 'popup.js'), POPUP_JS);
writeFileSync(join(out, 'content', 'intercept.js'), INTERCEPT_JS);
writeFileSync(join(out, 'content', 'youtube.js'), YOUTUBE_JS);
writeFileSync(join(out, 'content', 'instagram.js'), INSTAGRAM_JS);
writeFileSync(join(out, 'config.json'), JSON.stringify({ endpoint: 'http://127.0.0.1:4711' }, null, 2) + '\n');

// 2. Icons: reuse the PNGs the desktop app already generates, plus an SVG for source reference.
for (const size of [16, 32, 48, 128]) {
  const src = join(root, 'build', `icon-${size}.png`);
  if (existsSync(src)) cpSync(src, join(out, 'icons', `icon${size}.png`));
}
if (!readdirSync(join(out, 'icons')).length) {
  writeFileSync(join(out, 'icons', 'icon.svg'), ICON_SVG);
}
writeFileSync(join(root, 'extension', 'README.txt'), [
  'Saral Browser Capture for Saral Download Manager',
  '',
  'Saral Browser (this machine): auto-installed into the profile; restart Saral Browser.',
  'Chrome / Edge / Brave: open chrome://extensions, enable Developer mode, click',
  '"Load unpacked" and select this "unpacked" folder.',
  '',
  'Why no silent install: Chrome and Edge block sideloaded extensions unless the browser is',
  'managed by enterprise policy; Saral Browser loads its own profile extension at startup.',
].join('\r\n'));

// 3. A tiny manifest marker the desktop app and browser shell can discover.
// The desktop app registers this folder in browser profiles itself (desktop/browser-extensions.mjs).
writeFileSync(join(root, 'extension', 'extension-info.json'), JSON.stringify({
  name: MANIFEST.name,
  version: MANIFEST.version,
  unpacked: out,
  generatedAt: new Date().toISOString(),
}, null, 2));

console.log('extension built:', out);


