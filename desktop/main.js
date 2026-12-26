// Saral Download Manager - Electron desktop shell.
// Owns the window, the tray, a single-instance lock and the lifecycle of the
// bundled engine. The renderer only ever talks to the loopback server started here.
import { app, BrowserWindow, Menu, Tray, nativeImage, nativeTheme, shell, dialog, ipcMain, clipboard } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { installExtensionInSaralBrowser, extensionUnpackedPath, detectBrowsers, launchBrowser } from './browser-extensions.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;
const userData = app.getPath('userData');
// Packaged builds run main.js from resources/app via Electron's ASAR-less layout, so the
// exe lives three levels up; the engine is a sibling of desktop/ in both layouts.

// Persisted window state (bounds + last URL). Kept tiny and forgiving.
const WIN_FILE = join(userData, 'window.json');
function loadWindowState() {
  try {
    const s = JSON.parse(readFileSync(WIN_FILE, 'utf8'));
    if (s && s.width > 400 && s.height > 300) return s;
  } catch {}
  return { width: 1360, height: 880 };
}
function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
  const maximized = win.isMaximized();
  try { writeFileSync(WIN_FILE, JSON.stringify({ ...b, maximized })); } catch {}
}

let mainWindow = null;
let tray = null;
let backend = null;
let backendUrl = null;
let quitting = false;
// Windows only: the title bar is fused into the app's glass top bar with native window-control
// overlay buttons (no separate white chrome above the UI).
const isWin = process.platform === 'win32';
let titleBarDark = nativeTheme.shouldUseDarkColors;
function titleBarHeight(contentWidth) {
  return contentWidth <= 720 ? 54 : contentWidth <= 1024 ? 71 : 75;
}
function titleBarOverlay(contentWidth) {
  return { color: '#00000000', symbolColor: titleBarDark ? '#f5f5f7' : '#1d1d1f', height: titleBarHeight(contentWidth) };
}
function syncTitleBarOverlay() {
  if (!isWin || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const [w] = mainWindow.getContentSize();
    mainWindow.setTitleBarOverlay(titleBarOverlay(w));
  } catch {}
}

// ---------- free port + readiness ----------
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
async function findPreferredPort(preferred = 4711) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(findFreePort().catch(() => preferred)));
    srv.listen(preferred, '127.0.0.1', () => {
      srv.close(() => resolve(preferred));
    });
  });
}
async function waitForBackend(url, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/settings`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// ---------- backend lifecycle ----------
async function startBackend() {
  const port = await findPreferredPort(4711);
  backendUrl = `http://127.0.0.1:${port}`;
  const statePath = process.env.SARAL_STATE || join(userData, 'state.json');
  mkdirSync(userData, { recursive: true });
  if (isDev) {
    // Dev-only: remember which port the window came up on so tooling can attach.
    try { writeFileSync(join(userData, 'debug-url.txt'), backendUrl + '\n'); } catch {}
  }

  // Development and packaged layouts both keep server.js one level above desktop/.
  const appRoot = join(__dirname, '..');
  const serverEntry = join(appRoot, 'server.js');
  const cwd = appRoot;
  const backendEnv = {
    ...process.env,
    PORT: String(port),
    SARAL_STATE: statePath,
    ELECTRON_RUN_AS_NODE: '1',
  };

  backend = spawn(process.execPath, [serverEntry], {
    cwd,
    env: backendEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  backend.stdout?.on('data', (d) => { if (isDev) process.stdout.write(`[saral-engine] ${d}`); });
  backend.stderr?.on('data', (d) => { if (isDev) process.stderr.write(`[saral-engine] ${d}`); });
  backend.on('exit', (code) => {
    backend = null;
    if (!quitting && mainWindow && !mainWindow.isDestroyed()) {
      dialog.showErrorBox(
        'Saral Download Manager',
        `The download engine stopped unexpectedly (exit code ${code ?? 'unknown'}).\n\nRestart the app to start it again. Your downloads are saved.`,
      );
    }
  });
  backend.on('error', (e) => {
    if (!quitting) dialog.showErrorBox('Saral Download Manager', `Could not start the download engine:\n${e.message}`);
  });

  const ok = await waitForBackend(backendUrl);
  if (!ok) throw new Error('The download engine did not respond in time.');
  registerCaptureExtension();
}

// ---------- capture extension ----------
// Saral Browser loads profile extensions from disk, so it is registered on every app start with
// no user action. Chrome / Edge / Brave are listed with their live state for the one-click
// "Add to …" flow in Settings → Browser extension.
let extInstallResult = { installed: [], failed: [] };
function registerCaptureExtension() {
  extInstallResult = installExtensionInSaralBrowser(backendUrl);
  writeExtensionStatusFile();
}
function extensionStatus() {
  return { endpoint: backendUrl, unpackedPath: extensionUnpackedPath(), browsers: detectBrowsers() };
}
function writeExtensionStatusFile() {
  try {
    writeFileSync(join(userData, 'extension-status.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      endpoint: backendUrl,
      unpackedPath: extensionUnpackedPath(),
      browsers: extInstallResult,
    }, null, 2));
  } catch {}
}

function stopBackend() {
  if (!backend || !backend.pid) return;
  const pid = backend.pid;
  backend = null;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

// ---------- window ----------
function createWindow() {
  const st = loadWindowState();
  mainWindow = new BrowserWindow({
    width: st.width,
    height: st.height,
    x: st.x,
    y: st.y,
    minWidth: 360,
    minHeight: 560,
    show: false,
    title: 'Saral Download Manager',
    backgroundColor: titleBarDark ? '#000000' : '#f5f5f7',
    autoHideMenuBar: true,
    ...(isWin ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(st.width) } : {}),
    icon: (() => { const p = join(__dirname, 'build', isWin ? 'icon.ico' : 'icon.png'); return existsSync(p) ? p : undefined; })(),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (st.maximized) mainWindow.maximize();
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('resize', () => { saveWindowState(mainWindow); syncTitleBarOverlay(); });
  mainWindow.on('move', () => saveWindowState(mainWindow));
  mainWindow.on('close', (e) => {
    saveWindowState(mainWindow);
    if (!quitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  // External links open in the default browser; the app window never navigates away.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!backendUrl || !url.startsWith(backendUrl)) {
      e.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.loadURL(backendUrl);
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

function showWindow() {
  if (!mainWindow) createWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

// ---------- tray ----------
function setupTray() {
  try {
    let icon = nativeImage.createFromPath(join(__dirname, 'build', 'tray.png'));
    if (icon.isEmpty()) icon = nativeImage.createFromPath(join(__dirname, 'build', 'icon.png'));
    if (icon.isEmpty()) return;
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    tray.setToolTip('Saral Download Manager');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Saral Download Manager', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
  } catch { /* tray is optional */ }
}

// ---------- app lifecycle ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another instance is already running: signal it to raise its window, then exit.
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  // Keep a hidden tray instance alive on Windows; standard quit from the menu still exits.
  app.on('window-all-closed', () => { if (process.platform !== 'win32') app.quit(); });
  app.on('activate', () => showWindow());

  if (!isDev) {
    // Packaged builds only accept the loopback origin; extra flags are ignored.
    app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');
  }
  app.whenReady().then(async () => {
    try {
      await startBackend();
    } catch (e) {
      dialog.showErrorBox('Saral Download Manager', String(e?.message || e));
      app.quit();
      return;
    }
    createWindow();
    setupTray();

    ipcMain.on('saral:titlebar-theme', (_event, dark) => { titleBarDark = !!dark; syncTitleBarOverlay(); });
    ipcMain.handle('saral:app-info', () => ({
      version: app.getVersion(),
      platform: process.platform,
      backendUrl,
      extension: { unpackedPath: extensionUnpackedPath() },
    }));
    ipcMain.handle('saral:ext-status', () => extensionStatus());
    ipcMain.handle('saral:ext-install', (_event, id) => {
      id = String(id || '');
      if (id === 'saral') {
        registerCaptureExtension();
        return { ok: extInstallResult.installed.length > 0, status: extensionStatus() };
      }
      // Chrome / Edge / Brave: the click is the permission. Copy the bundled folder path for the
      // "Load unpacked" dialog and bring the browser to the front for the 3-step guide.
      try { clipboard.writeText(extensionUnpackedPath()); } catch {}
      const launched = launchBrowser(id);
      return { ok: true, copied: true, opened: !!launched.opened, error: launched.error || null, status: extensionStatus() };
    });
    ipcMain.handle('saral:ext-copy', (_event, text) => {
      try { clipboard.writeText(typeof text === 'string' && text ? text : extensionUnpackedPath()); return true; } catch { return false; }
    });
    ipcMain.handle('saral:pick-folder', async (event, current) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const res = await dialog.showOpenDialog(win, {
        title: 'Choose a folder',
        defaultPath: typeof current === 'string' && current && existsSync(current) ? current : undefined,
        properties: ['openDirectory', 'createDirectory'],
      });
      return res.canceled ? null : (res.filePaths[0] || null);
    });
  });

  app.on('before-quit', () => { quitting = true; saveWindowState(mainWindow); stopBackend(); });
  app.on('will-quit', () => stopBackend());
}
