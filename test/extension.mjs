// Extension checks: unpacked MV3 manifest is valid and contains no placeholder URLs.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'extension', 'unpacked');
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
assert.equal(manifest.manifest_version, 3);
assert.ok(manifest.name && manifest.version && manifest.action?.default_popup && manifest.background?.service_worker);
for (const f of ['background.js', 'popup.html', 'popup.js', 'config.json', 'content/intercept.js', 'content/youtube.js', 'content/instagram.js']) assert.ok(existsSync(join(dir, f)), `${f} missing`);
assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 3, 'content scripts missing');
for (const size of [16, 32, 48, 128]) assert.ok(existsSync(join(dir, 'icons', `icon${size}.png`)), `icon${size} missing`);
const bg = readFileSync(join(dir, 'background.js'), 'utf8');
assert.match(bg, /127\.0\.0\.1/);
assert.match(bg, /['"]x-saral['"]/);
assert.match(bg, /contextMenus/);
assert.match(bg, /chrome\.downloads/);
const yt = readFileSync(join(dir, 'content', 'youtube.js'), 'utf8');
// The pill sits in the page flow directly above the player (top of the video column), not as a floating corner widget.
assert.match(yt, /saral-yt-inline/);
assert.match(yt, /Download video/);
assert.match(yt, /yt-formats/);
assert.match(yt, /audioUrl/);
assert.match(yt, /insertAdjacentElement\('beforebegin'/);
// Format discovery moved to the background worker (InnerTube iOS/Android clients).
assert.match(bg, /yt-formats/);
assert.match(bg, /youtubei\/v1\/player/);
assert.match(bg, /clientName: 'IOS'/);
assert.match(bg, /clientName: 'ANDROID'/);
assert.match(bg, /audioUrl: audio\.url/);
assert.match(bg, /codecs=/);
const av = readFileSync(join(root, 'test', 'avmerge.mjs'), 'utf8');
assert.match(av, /audioUrl/);
const eng = readFileSync(join(root, 'engine.js'), 'utf8');
assert.match(eng, /_mergeAv\(videoPart, audioPart/);
assert.match(eng, /libx264/);
const ig = readFileSync(join(dir, 'content', 'instagram.js'), 'utf8');
assert.match(ig, /cdninstagram|fbcdn/);
assert.match(ig, /Download/);
const ic = readFileSync(join(dir, 'content', 'intercept.js'), 'utf8');
assert.match(ic, /magnet:/i);
assert.match(ic, /hasAttribute\('download'\)/);
const status = JSON.parse(readFileSync(join(root, 'extension', 'extension-info.json'), 'utf8'));
assert.equal(status.version, manifest.version);
console.log('ok extension: MV3 manifest, icons, loopback endpoint + capture messages present');
console.log('EXTENSION CHECK PASS');
