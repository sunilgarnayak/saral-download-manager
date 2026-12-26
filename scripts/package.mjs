// Packages the app as a portable Windows desktop build:
//   release/Saral Download Manager/Saral Download Manager.exe
// Uses the Electron binary already installed in node_modules and the bundled
// Node engine; no external packaging tool is required.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electronDir = join(root, 'node_modules', 'electron', 'dist');
if (!existsSync(join(electronDir, 'electron.exe'))) {
  console.error('Electron binary not found. Run `npm install` with install scripts allowed first.');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const release = join(root, 'release');
const appDir = join(release, 'Saral Download Manager');
const resources = join(appDir, 'resources', 'app');
rmSync(appDir, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });

// 1. Electron runtime (the exe is renamed to the product name).
const exeName = 'Saral Download Manager.exe';
for (const name of ['electron.exe', 'ffmpeg.dll', 'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'resources.pak', 'electron_wer.dll', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'LICENSE', 'LICENSES.chromium.html', 'version']) {
  const src = join(electronDir, name);
  if (existsSync(src)) cpSync(src, join(appDir, name === 'electron.exe' ? exeName : name));
}
const locales = join(electronDir, 'locales');
if (existsSync(locales)) cpSync(locales, join(appDir, 'locales'), { recursive: true });

// 2. App resources: shell, engine, UI, build assets, and the runtime node_modules.
const copy = (rel) => {
  const src = join(root, rel);
  if (existsSync(src)) cpSync(src, join(resources, rel), { recursive: true });
};
copy('desktop');
copy('build');
copy('public');
copy('extension/unpacked'); // runtime capture extension only — never key.pem / dist CRX
copy('engine.js');
copy('server.js');
writeFileSync(join(resources, 'package.json'), JSON.stringify({
  name: pkg.name,
  productName: pkg.productName,
  version: pkg.version,
  private: true,
  type: 'module',
  main: 'desktop/main.js',
}, null, 2));

// Runtime dependencies needed by server.js/engine.js. Copy only what webpack/WebTorrent needs.
const nm = join(root, 'node_modules');
const prod = join(resources, 'node_modules');
mkdirSync(prod, { recursive: true });
const depsToCopy = ["@silentbot1","@thaunknown","@webtorrent","abort-controller","addr-to-ip-port","b4a","bare-addon-resolve","bare-buffer","bare-events","bare-fs","bare-host-parser","bare-module-resolve","bare-path","bare-semver","bare-stream","bare-url","base64-js","bencode","bep53-range","bitfield","bittorrent-dht","bittorrent-lsd","bittorrent-peerid","bittorrent-protocol","bittorrent-tracker","bl","block-iterator","buffer","bufferutil","cache-chunk-store","chownr","chrome-dgram","chrome-dns","chrome-net","chunk-store-iterator","compact2string","cpus","create-torrent","cross-fetch-ponyfill","cross-spawn","data-uri-to-buffer","debug","decompress-response","deep-extend","default-gateway","detect-libc","end-of-stream","err-code","escape-html","event-target-shim","events-universal","execa","expand-template","fast-fifo","fast-readable-async-iterator","fetch-blob","filename-reserved-regex","formdata-polyfill","freelist","fs-chunk-store","fs-constants","fs-native-extensions","fsa-chunk-store","get-stdin","get-stream","github-from-package","http-parser-js","human-signals","ieee754","immediate-chunk-store","inherits","ini","ip","ip-address","ip-set","ipaddr.js","is-file","is-stream","isexe","join-async-iterator","junk","k-bucket","k-rpc","k-rpc-socket","last-one-wins","limiter","load-ip-set","lru","lt_donthave","magnet-uri","memory-chunk-store","merge-stream","mime","mimic-fn","mimic-response","minimist","mkdirp-classic","ms","napi-build-utils","napi-macros","netmask","node-abi","node-datachannel","node-domexception","node-fetch","node-gyp-build","npm-run-path","once","onetime","parse-torrent","path-key","piece-length","prebuild-install","pump","queue-microtask","queue-tick","random-access-file","random-access-storage","random-iterate","randombytes","range-parser","rc","readable-stream","record-cache","require-addon","run-parallel","run-parallel-limit","run-series","safe-buffer","sax","semver","shebang-command","shebang-regex","signal-exit","simple-concat","simple-get","smart-buffer","socks","speed-limiter","split","streamx","string2compact","string_decoder","strip-final-newline","strip-json-comments","tar-fs","tar-stream","teex","text-decoder","through","throughput","thunky","timeout-refresh","torrent-discovery","torrent-piece","tunnel-agent","uint8-util","unordered-array-remove","unordered-set","utf-8-validate","util-deprecate","utp-native","ut_metadata","ut_pex","web-streams-polyfill","webrtc-polyfill","webtorrent","which","which-runtime","wrappy","ws","xml2js","xmlbuilder"];
let copied = 0;
for (const d of depsToCopy) {
  const src = join(nm, d);
  if (existsSync(src) && !existsSync(join(prod, d))) { cpSync(src, join(prod, d), { recursive: true, dereference: true }); copied++; }
}
// Scoped @thaunknown/* simple-peer/ws helpers used by WebTorrent.
const scope = join(nm, '@thaunknown');
if (existsSync(scope) && !existsSync(join(prod, '@thaunknown'))) { cpSync(scope, join(prod, '@thaunknown'), { recursive: true, dereference: true }); copied++; }

// 3. Brand the executable itself (Explorer/file-properties icon) and keep icon.ico beside it for
// shortcuts. rcedit is optional: without tools/rcedit-x64.exe the window/taskbar/tray/shortcuts still
// show the logo, only the .exe file icon stays Electron's.
const exePath = join(appDir, exeName);
if (existsSync(join(root, 'build', 'icon.ico'))) cpSync(join(root, 'build', 'icon.ico'), join(appDir, 'icon.ico'));
const rcedit = join(root, 'tools', 'rcedit-x64.exe');
const iconIco = join(root, 'build', 'icon.ico');
if (existsSync(rcedit) && existsSync(iconIco) && existsSync(exePath)) {
  // rcedit sometimes reports "Unable to commit changes" right after the large file copy; retry once.
  let rr;
  for (let attempt = 0; attempt < 3; attempt++) {
    rr = spawnSync(rcedit, [exePath, '--set-icon', iconIco], { encoding: 'utf8', windowsHide: true });
    if (rr.status === 0) break;
    await new Promise((r) => setTimeout(r, 700));
  }
  if (rr.status === 0) console.log('  exe icon embedded');
  else console.log('  rcedit skipped:', (rr.stderr || rr.stdout || rr.error || '').toString().slice(0, 200));
}

// 4. Desktop integration: shortcut + uninstall note are intentionally left out of
// the portable build to avoid touching the user's Start menu or registry.
console.log(`Packaged ${appDir}`);
console.log(`  runtime modules copied: ${copied}`);
console.log(`  launch: "${join(appDir, exeName)}"`);


