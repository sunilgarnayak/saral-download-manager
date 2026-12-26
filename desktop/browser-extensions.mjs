// Browser capture-extension installer.
//   Saral Browser loads profile extensions from disk, so the extension is copied into its
//   profile and registered in extensions.json on every app start (no user action).
//   Chrome / Edge / Brave do not allow an app to add unpacked extensions on its own: the closest
//   permitted flow is one click by the person ("Add to Chrome"), after which the app opens the
//   browser's extensions page, copies the bundled folder path, and then detects the extension as
//   soon as the browser writes it to the profile.
import { existsSync, mkdirSync, rmSync, readdirSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const __dirnameExt = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirnameExt, '..');
const bundled = join(root, 'extension', 'unpacked');
const APPDATA = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
const LOCAL = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';
const PROGRAM_FILES_X86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
const SARAL_BROWSER_DIR = join(APPDATA, 'Saral Browser');

export function extensionUnpackedPath() {
  return bundled;
}

const CHROMIUM = [
  {
    id: 'chrome', name: 'Chrome', protocol: 'chrome://extensions',
    exes: [join(PROGRAM_FILES, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(PROGRAM_FILES_X86, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(LOCAL, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    userData: [join(LOCAL, 'Google', 'Chrome', 'User Data')],
  },
  {
    id: 'edge', name: 'Edge', protocol: 'edge://extensions',
    exes: [join(PROGRAM_FILES_X86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(PROGRAM_FILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(LOCAL, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
    userData: [join(LOCAL, 'Microsoft', 'Edge', 'User Data')],
  },
  {
    id: 'brave', name: 'Brave', protocol: 'chrome://extensions',
    exes: [join(PROGRAM_FILES, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), join(PROGRAM_FILES_X86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), join(LOCAL, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')],
    userData: [join(LOCAL, 'BraveSoftware', 'Brave-Browser', 'User Data')],
  },
];

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// Chromium derives an unpacked extension's id from SHA-256 of the folder path (UTF-16LE on Windows).
function unpackedId(dir) {
  const hex = createHash('sha256').update(Buffer.from(dir, 'utf16le')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function chromeProfileDirs(userData) {
  if (!existsSync(userData)) return [];
  return readdirSync(userData, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/.test(d.name)))
    .map((d) => join(userData, d.name));
}

/** True when one of the browser's profiles has the bundled folder loaded as an unpacked extension. */
function isLoadedInChromium(browser) {
  const wantPath = resolve(bundled).replace(/[\\/]+$/, '').toLowerCase();
  const wantId = unpackedId(resolve(bundled));
  for (const userData of browser.userData) {
    for (const profile of chromeProfileDirs(userData)) {
      for (const name of ['Secure Preferences', 'Preferences']) {
        const settings = readJson(join(profile, name))?.extensions?.settings;
        if (!settings || typeof settings !== 'object') continue;
        for (const [id, s] of Object.entries(settings)) {
          if (!s || typeof s !== 'object') continue;
          const stored = typeof s.path === 'string' ? resolve(s.path).replace(/[\\/]+$/, '').toLowerCase() : '';
          if (!(stored === wantPath || id === wantId)) continue;
          if (s.state === 0) continue;
          if (Array.isArray(s.disable_reasons) && s.disable_reasons.length) continue;
          return true;
        }
      }
      if (existsSync(join(profile, 'Extensions', wantId))) return true;
    }
  }
  return false;
}

/** Every supported browser found on this machine with its install state. */
export function detectBrowsers() {
  const list = [];
  if (existsSync(SARAL_BROWSER_DIR)) {
    const record = (readJson(join(SARAL_BROWSER_DIR, 'extensions.json')) || []).find((r) => r && r.id === 'saral-capture');
    const installed = !!(record && record.enabled !== false && existsSync(record.dir || join(SARAL_BROWSER_DIR, 'extensions', 'saral-capture')));
    list.push({ id: 'saral', name: 'Saral Browser', installed, automatic: true, exe: null, extensionsUrl: null });
  }
  for (const b of CHROMIUM) {
    const exe = b.exes.find(existsSync) || null;
    const userData = b.userData.find(existsSync) || null;
    if (!exe && !userData) continue;
    list.push({ id: b.id, name: b.name, installed: isLoadedInChromium(b), automatic: false, exe, extensionsUrl: b.protocol });
  }
  return list;
}

/**
 * Bring the browser to the front (new window/tab) after the person clicks "Add to …".
 * Browsers refuse to open chrome://extensions from the command line, so the person types the
 * address from the in-app guide; the folder path is placed on the clipboard for "Load unpacked".
 */
export function launchBrowser(browserId) {
  const b = CHROMIUM.find((x) => x.id === browserId);
  if (!b) return { ok: false, error: 'Unknown browser' };
  const exe = b.exes.find(existsSync);
  if (!exe) return { ok: false, error: `${b.name} was not found` };
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, opened: true, extensionsUrl: b.protocol };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/** Copies the capture extension into Saral Browser's profile and upserts its extensions.json record. */
export function installExtensionInSaralBrowser(endpoint = '') {
  if (!existsSync(SARAL_BROWSER_DIR)) return { installed: [], failed: [{ browser: 'Saral Browser', reason: 'not installed' }] };
  try {
    const extRoot = join(SARAL_BROWSER_DIR, 'extensions');
    const dest = join(extRoot, 'saral-capture');
    if (!existsSync(bundled)) throw new Error('bundled extension missing');
    mkdirSync(extRoot, { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    cpSync(bundled, dest, { recursive: true });
    // Bind the profile copy to the live engine port so the extension connects on first open.
    if (endpoint) writeFileSync(join(dest, 'config.json'), JSON.stringify({ endpoint }, null, 2) + '\n');
    rmSync(join(dest, 'config.js'), { force: true });
    for (const name of readdirSync(extRoot)) {
      if (name.startsWith('saral-capture-') && name !== 'saral-capture') rmSync(join(extRoot, name), { recursive: true, force: true });
    }

    // Register the extension record with Saral Browser's extension manager.
    const manifest = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'));
    const recordsFile = join(SARAL_BROWSER_DIR, 'extensions.json');
    let records = readJson(recordsFile);
    if (!Array.isArray(records)) records = [];
    const record = {
      id: 'saral-capture',
      name: manifest.name,
      version: manifest.version,
      manifestVersion: manifest.manifest_version || 3,
      store: 'local',
      storeId: null,
      pageUrl: null,
      dir: dest,
      enabled: true,
      status: 'loaded',
      error: null,
      notes: ['Hands downloads to Saral Download Manager over the loopback API; toolbar action and context menus are not available inside Saral Browser.'],
      installedAt: Date.now(),
    };
    const kept = records.filter((r) => r && r.id !== record.id && resolve(String(r.dir || '')) !== resolve(dest));
    writeFileSync(recordsFile, JSON.stringify([record, ...kept], null, 2) + '\n');
    return { installed: [{ browser: 'Saral Browser', dir: dest }], failed: [] };
  } catch (e) {
    return { installed: [], failed: [{ browser: 'Saral Browser', reason: String(e?.message || e) }] };
  }
}
