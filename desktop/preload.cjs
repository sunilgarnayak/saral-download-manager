// Minimal, safe bridge for the renderer: app metadata + native folder picker.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('saralDesktop', {
  platform: process.platform,
  isDesktop: true,
  pickFolder: (current) => ipcRenderer.invoke('saral:pick-folder', typeof current === 'string' ? current : ''),
  setTitleBarTheme: (dark) => ipcRenderer.send('saral:titlebar-theme', !!dark),
  // Browser capture extension: live per-browser state, one-click install, clipboard helper.
  extStatus: () => ipcRenderer.invoke('saral:ext-status'),
  extInstall: (id) => ipcRenderer.invoke('saral:ext-install', String(id || '')),
  extCopy: (text) => ipcRenderer.invoke('saral:ext-copy', typeof text === 'string' ? text : ''),
});
