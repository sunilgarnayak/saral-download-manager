// Saral Browser Capture extension (MV3): hands downloads, magnets, YouTube and Instagram media
// to the Saral Download Manager desktop app over its loopback API.
const MANIFEST = {
  manifest_version: 3,
  name: 'Saral Browser Capture for Download Manager',
  version: '1.2.0',
  description: 'Send direct downloads, magnet links, YouTube videos and Instagram photos/reels to Saral Download Manager.',
  permissions: ['activeTab', 'contextMenus', 'notifications', 'storage', 'downloads'],
  host_permissions: ['http://127.0.0.1/*', 'https://*/*', 'http://*/*'],
  background: { service_worker: 'background.js' },
  action: { default_title: 'Saral Download Manager', default_popup: 'popup.html' },
  icons: { '16': 'icons/icon16.png', '32': 'icons/icon32.png', '48': 'icons/icon48.png', '128': 'icons/icon128.png' },
  content_scripts: [
    { matches: ['http://*/*', 'https://*/*'], js: ['content/intercept.js'], run_at: 'document_start', all_frames: true },
    { matches: ['*://*.youtube.com/*'], js: ['content/youtube.js'], run_at: 'document_idle' },
    { matches: ['*://*.instagram.com/*'], js: ['content/instagram.js'], run_at: 'document_idle' },
  ],
};

const BACKGROUND = String.raw`
// Endpoint discovery: config.json is rewritten by Saral Download Manager when it auto-installs this extension.
const state = { endpoint: 'http://127.0.0.1:4711' };
let configLoaded = false;
let preferredEndpoint = '';
async function loadConfig() {
  if (configLoaded) return;
  configLoaded = true;
  try {
    const r = await fetch(chrome.runtime.getURL('config.json'), { cache: 'no-store' });
    if (r.ok) {
      const cfg = await r.json();
      if (cfg && /^http:\/\/127\.0\.0\.1:\d+$/.test(cfg.endpoint || '')) { state.endpoint = cfg.endpoint; preferredEndpoint = cfg.endpoint; }
    }
  } catch (e) { /* keep default */ }
}
async function loadEndpoint() {
  await loadConfig();
  const stored = await chrome.storage.local.get(['endpoint']);
  if (stored.endpoint) state.endpoint = stored.endpoint;
  const candidates = [...new Set([state.endpoint, preferredEndpoint, 'http://127.0.0.1:4711', 'http://127.0.0.1:4712', 'http://127.0.0.1:4713'].filter(Boolean))];
  for (const candidate of candidates) {
    try {
      const r = await fetch(candidate + '/api/settings', { signal: AbortSignal.timeout(800) });
      if (r.ok) { state.endpoint = candidate; await chrome.storage.local.set({ endpoint: candidate }); return; }
    } catch (e) { /* try next */ }
  }
}
async function sendDownload(job) {
  const res = await fetch(state.endpoint + '/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-saral': '1' },
    body: JSON.stringify(job),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function notify(title, message) {
  try { if (chrome.notifications && chrome.notifications.create) chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon48.png', title, message }); } catch (e) {}
}

// ---------- YouTube formats ----------
// YouTube 2025+: the web player's progressive URLs are signature-ciphered, and only some clients
// still return unciphered URLs. The iOS InnerTube client returns direct googleusercontent URLs
// for muxed audio+video, or separate MP4 video + M4A audio tracks (always present, up to 1080p
// H.264) that Saral downloads in parallel and combines with its bundled FFmpeg.
const YT_CTX = { client: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en', gl: 'US' } };
const YT_KEYS = ['AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc', 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w'];
const YT_MUXED_KEYS = ['AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w'];
async function ytPlayer(videoId) {
  for (const key of YT_KEYS) {
    let res;
    try {
      res = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + key + '&prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-YouTube-Client-Name': '5', 'X-YouTube-Client-Version': '20.10.4', 'Origin': 'https://www.youtube.com' },
        body: JSON.stringify({ context: { client: YT_CTX.client }, videoId, contentCheckOk: true, racyCheckOk: true }),
        signal: AbortSignal.timeout(9000),
      });
    } catch (e) { continue; }
    const data = await res.json().catch(() => null);
    if (data && data.streamingData) return data;
  }
  return null;
}
function codecOf(mime) { const m = /codecs="?([^",;]+)/.exec(mime || ''); return m ? m[1] : ''; }
async function ytFormats(videoId) {
  const data = await ytPlayer(videoId);
  if (!data) return { title: '', formats: [], note: 'YouTube did not return any formats for this video.' };
  const title = (data.videoDetails && data.videoDetails.title) || '';
  const durationSec = Number((data.videoDetails && data.videoDetails.lengthSeconds) || 0);
  const sd = data.streamingData || {};
  const formats = [];
  // The Android muxed stream (itag 18) usually omits contentLength; estimate it from duration so the
  // option shows a size (the engine also probes the real length with a Range: 0-0 request).
  if (durationSec && !(sd.formats || []).some((f) => f && f.contentLength)) {
    const guessed = String(Math.round(durationSec * 140 * 1024));
    for (const f of sd.formats || []) if (f && f.url && /video\/mp4/.test(f.mimeType || '') && !f.contentLength) f.contentLength = guessed;
  }
  const seen = new Set();
  const push = (f) => { const k = f.label + '|' + (f.audio ? 'mux' : 'silent') + '|' + f.ext; if (!seen.has(k)) { seen.add(k); formats.push(f); } };
  // 1. muxed video+audio straight from the URL, when the client provides one
  for (const f of sd.formats || []) {
    if (!f || !f.url) continue;
    const ext = /webm/.test(f.mimeType || '') ? 'webm' : 'mp4';
    push({ url: f.url, label: f.qualityLabel || f.quality || 'video', height: Number(f.height) || 0, ext, size: Number(f.contentLength) || 0, audio: true, remux: true, itag: f.itag });
  }
  // 2. progressive 360p muxed stream via the Android client (works on most public videos)
  if (!formats.some((f) => f.audio)) {
    let muxed = null;
    for (const key of YT_MUXED_KEYS) {
      try {
        const r = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + key + '&prettyPrint=false', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-YouTube-Client-Name': '3', 'X-YouTube-Client-Version': '20.10.38', 'Origin': 'https://www.youtube.com' },
          body: JSON.stringify({ context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, osName: 'Android', osVersion: '11', hl: 'en', gl: 'US' } }, videoId, contentCheckOk: true, racyCheckOk: true }),
          signal: AbortSignal.timeout(9000),
        });
        const d = await r.json().catch(() => null);
        muxed = ((d && d.streamingData && d.streamingData.formats) || []).find((f) => f && f.url && /video\/mp4/.test(f.mimeType || ''));
        if (muxed) break;
      } catch (e) { /* try next */ }
    }
    if (muxed) push({ url: muxed.url, label: (muxed.qualityLabel || '360p') + ' · with sound', height: Number(muxed.height) || 0, ext: 'mp4', size: Number(muxed.contentLength) || 0, audio: true, remux: true, itag: muxed.itag });
  }
  // 3. separate MP4 video + M4A audio tracks (Saral merges them into one file)
  const tracks = (sd.adaptiveFormats || []).filter((f) => f && f.url);
  const videos = tracks.filter((f) => /video\/mp4/.test(f.mimeType || '')).sort((a, b) => (b.height || 0) - (a.height || 0) || (/avc1/.test(a.mimeType) ? -1 : 1));
  const audios = tracks.filter((f) => /audio\/mp4/.test(f.mimeType || '')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const audio = audios[0];
  const caps = [1080, 720, 480, 360, 240];
  for (const cap of caps) {
    const v = videos.find((f) => (Number(f.height) || 0) <= cap) || videos[videos.length - 1];
    if (!v || !audio) break;
    const h = Number(v.height) || 0;
    const ext = /webm/.test(v.mimeType || '') ? 'webm' : 'mp4';
    push({ url: v.url, audioUrl: audio.url, label: (v.qualityLabel || (h + 'p')) + ' · video+audio', height: h, ext, size: (Number(v.contentLength) || 0) + (Number(audio.contentLength) || 0), merged: true, itag: v.itag, videoCodec: codecOf(v.mimeType), audioCodec: codecOf(audio.mimeType) });
    if (!caps.includes(h)) caps.push(h);
    if (h === 0) break;
  }
  formats.sort((a, b) => (b.audio ? 1 : 0) - (a.audio ? 1 : 0) || b.height - a.height);
  // YouTube hands out stream URLs that may refuse ranged downloads (403) on some videos/CDNs.
  // Probe each candidate once before showing it so the menu never offers a link that cannot run.
  // Google's CDN caps unauthenticated stream URLs: it answers the first few MB and 403s deeper
  // ranges. Probe each candidate at 6 MB (or 60% of a smaller file): only formats that answer 206
  // there are offered, so the menu never lists a link the desktop app cannot finish.
  const works = async (f) => {
    const size = Number(f.size) || 0;
    const probeAt = size > 0 ? Math.min(6_000_000, Math.floor(size * 0.6)) : 6_000_000;
    const startAt = Math.max(0, probeAt);
    const range = 'bytes=' + startAt + '-' + (startAt + 1023);
    try {
      const res = await fetch(f.url, { headers: { Range: range }, signal: AbortSignal.timeout(7000) });
      try { await res.body?.cancel(); } catch (e) {}
      // 403 = the CDN cap (only the first MBs are served without a signed-in session) → unusable.
      return res.status === 206;
    } catch (e) { return false; }
  };
  const checks = await Promise.all(formats.map(works));
  const usable = formats.filter((_, i) => checks[i]);
  const note = usable.length
    ? ''
    : (formats.length
      ? 'YouTube is capping this video\'s stream links right now (only the first few MB are served without a signed-in session), so it cannot be downloaded here. Try a video that has a "with sound" option.'
      : ((data.playabilityStatus && data.playabilityStatus.reason) || 'No downloadable format was found for this video.'));
  return { title, formats: usable, note, videoId };
}

chrome.runtime.onInstalled.addListener(async () => {
  await loadEndpoint();
  try {
    if (chrome.contextMenus && chrome.contextMenus.create) {
      chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({ id: 'saral-download-link', title: 'Download with Saral', contexts: ['link'] });
        chrome.contextMenus.create({ id: 'saral-download-media', title: 'Download with Saral', contexts: ['video', 'audio', 'image'] });
      });
    }
  } catch (e) {}
});
chrome.runtime.onStartup.addListener(loadEndpoint);

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info) => {
    try {
      await loadEndpoint();
      const url = info.linkUrl || info.srcUrl;
      if (!url) return;
      await sendDownload({ url });
      notify('Saral Download Manager', 'Added to downloads');
    } catch (e) { notify('Saral Download Manager', 'Could not add: ' + e.message); }
  });
}

// Direct browser downloads (Chrome / Edge / Brave): cancel the browser copy and send the URL to Saral.
if (chrome.downloads && chrome.downloads.onCreated) {
  chrome.downloads.onCreated.addListener(async (item) => {
    try {
      if (!item || item.byExtensionId === chrome.runtime.id) return;
      const url = item.finalUrl || item.url || '';
      if (!/^https?:\/\//i.test(url)) return;
      await loadEndpoint();
      const res = await fetch(state.endpoint + '/api/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-saral': '1' },
        body: JSON.stringify({ url, headers: { Referer: item.referrer || undefined } }),
      });
      if (!res.ok) return; // keep the browser's own download if Saral rejects it
      await chrome.downloads.cancel(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
    } catch (e) { /* leave browser download alone */ }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg && msg.type === 'get-state') {
        await loadEndpoint();
        return { ok: true, endpoint: state.endpoint };
      }
      if (msg && msg.type === 'yt-formats') {
        const info = await ytFormats(String(msg.videoId || '').slice(0, 16));
        return { ok: true, ...info };
      }
      if (msg && msg.type === 'add') {
        await loadEndpoint();
        const job = { ...(msg.job || {}) };
        if (job.headers && typeof job.headers === 'object') {
          const clean = {};
          for (const k of ['Referer', 'Origin', 'Accept-Language', 'User-Agent']) if (typeof job.headers[k] === 'string') clean[k] = job.headers[k];
          job.headers = clean;
        }
        const result = await sendDownload(job);
        return { ok: true, job: result };
      }
      if (msg && msg.type === 'set-endpoint') {
        const v = String(msg.endpoint || '').replace(/\/+$/, '');
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(v)) throw new Error('Endpoint must be http://127.0.0.1:<port>');
        state.endpoint = v;
        await chrome.storage.local.set({ endpoint: v });
        return { ok: true, endpoint: v };
      }
      return { ok: false, error: 'Unknown message' };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  })().then(sendResponse);
  return true;
});
`;

const POPUP = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Saral Download Manager</title>
<style>
  :root { color-scheme: light dark; --bg:#fff; --ink:#121721; --muted:#5b6678; --line:rgba(15,23,42,.12); --brand:#0F6CBD; --brand-hover:#115EA3; --input:#f6f8fb; }
  @media (prefers-color-scheme: dark) { :root { --bg:#161a21; --ink:#f2f4f8; --muted:#9aa4b4; --line:rgba(255,255,255,.14); --brand:#62ABF5; --brand-hover:#77B7F7; --input:#1b2029; } }
  * { box-sizing: border-box; }
  body { width: 360px; margin: 0; padding: 14px; background: var(--bg); color: var(--ink); font: 13px/19px "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; }
  h1 { font-size: 14px; margin: 0 0 2px; font-weight: 600; }
  p { margin: 0 0 10px; color: var(--muted); font-size: 12px; }
  label { display: block; font-size: 11px; font-weight: 600; color: var(--muted); margin: 10px 0 4px; }
  input { width: 100%; height: 34px; padding: 0 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: var(--ink); font: 12px/1 "Cascadia Mono", Consolas, monospace; outline: 0; }
  input:focus { border-color: var(--brand); box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand) 18%, transparent); }
  .row { display: flex; gap: 7px; margin-top: 7px; }
  button { flex: 1; height: 34px; border: 1px solid var(--line); border-radius: 7px; background: transparent; color: var(--ink); font: 600 12.5px/1 inherit; cursor: pointer; }
  button.primary { background: linear-gradient(135deg, var(--brand), color-mix(in srgb, var(--brand) 78%, #000)); border-color: transparent; color: #fff; }
  button.primary:hover { filter: brightness(1.06); }
  button:hover { background: color-mix(in srgb, var(--ink) 6%, transparent); }
  .status { margin-top: 9px; min-height: 17px; font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
  .status.err { color: #c42b1c; }
  .status.ok { color: #0a6b3a; }
  @media (prefers-color-scheme: dark) { .status.err { color: #ff9a93; } .status.ok { color: #6ee7a0; } }
  .tips { margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--line); font-size: 11.5px; line-height: 16px; color: var(--muted); }
</style>
</head>
<body>
  <h1>Saral Download Manager</h1>
  <p>Send this page's media or a link to the desktop app.</p>
  <label for="url">Link, magnet or torrent URL</label>
  <input id="url" type="text" spellcheck="false" autocomplete="off" placeholder="https://… or magnet:?…">
  <label for="folder">Save folder <span style="font-weight:400">(optional)</span></label>
  <input id="folder" type="text" spellcheck="false" autocomplete="off" placeholder="Downloads">
  <div class="row">
    <button id="add" class="primary" type="button">Add to Saral</button>
    <button id="page" type="button">Use current tab</button>
  </div>
  <label for="endpoint">Desktop app endpoint</label>
  <input id="endpoint" type="text" spellcheck="false" autocomplete="off" placeholder="http://127.0.0.1:4711">
  <div class="row"><button id="save" type="button">Save endpoint</button></div>
  <div id="status" class="status" role="status"></div>
  <div class="tips">A Download Video button sits under YouTube videos and a Download button on Instagram posts. Magnet links, direct file links and browser downloads are captured automatically.</div>
  <script src="popup.js"></script>
</body>
</html>`;

const POPUP_JS = String.raw`
const $ = (s) => document.querySelector(s);
const status = $('#status');
function show(msg, cls) { status.textContent = msg; status.className = "status" + (cls ? " " + cls : ""); }
async function call(msg) { return chrome.runtime.sendMessage(msg); }
async function init() {
  const st = await call({ type: "get-state" });
  if (st && st.ok) $('#endpoint').value = st.endpoint;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && /^https?:|^magnet:/.test(tab.url)) $('#url').value = tab.url;
}
$('#page').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url) { $('#url').value = tab.url; show("Using current tab link"); }
});
$('#add').addEventListener('click', async () => {
  const url = $('#url').value.trim();
  if (!url) { show("Paste a link or choose current tab.", "err"); return; }
  if (!/^(https?:\/\/|magnet:\?)/i.test(url)) { show("Links must start with http://, https:// or magnet:?", "err"); return; }
  show("Adding…");
  const r = await call({ type: "add", job: { url, folder: $('#folder').value.trim() || undefined } });
  if (r && r.ok) show("Added to Saral Download Manager.", "ok");
  else show((r && r.error) || "Could not reach the desktop app.", "err");
});
$('#save').addEventListener('click', async () => {
  const r = await call({ type: "set-endpoint", endpoint: $('#endpoint').value.trim() });
  if (r && r.ok) show("Endpoint saved.", "ok"); else show((r && r.error) || "Invalid endpoint.", "err");
});
init();
`;

const INTERCEPT_JS = String.raw`
(() => {
  if (window.__saralIntercept) return;
  window.__saralIntercept = true;
  const DIRECT = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|iso|img|exe|msi|msix|apk|deb|rpm|dmg|pkg|mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp|mp3|flac|wav|ogg|m4a|aac|opus|wma|pdf|doc|docx|xls|xlsx|ppt|pptx|epub|mobi|torrent)$/i;
  let toastEl = null, toastTimer = 0;
  function toast(text, bad) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;padding:10px 14px;border-radius:10px;font:600 13px/1.35 "Segoe UI",system-ui,sans-serif;color:#fff;background:#121721;box-shadow:0 8px 24px rgba(0,0,0,.28);max-width:340px;pointer-events:none;transition:opacity .18s ease';
      (document.body || document.documentElement).appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.style.background = bad ? '#7f1d1d' : '#121721';
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (toastEl) toastEl.style.opacity = '0'; }, 2600);
  }
  async function send(job, okMsg) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'add', job });
      if (r && r.ok) toast(okMsg);
      else toast('Saral: ' + ((r && r.error) || 'Download Manager is not reachable'), true);
    } catch (e) { toast('Saral: ' + e.message, true); }
  }
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (e.target && e.target.closest && e.target.closest('#saral-yt-host, #saral-yt-inline, #saral-ig-float, .saral-ig-btn')) return;
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = a.getAttribute('href') || '';
    const abs = a.href || href;
    if (/^magnet:/i.test(href) || /^magnet:/i.test(abs)) {
      e.preventDefault(); e.stopPropagation();
      send({ url: abs }, 'Magnet added to Saral Download Manager');
      return;
    }
    if (!/^https?:\/\//i.test(abs)) return;
    let pathname = '';
    try { pathname = new URL(abs, location.href).pathname; } catch (ev) { return; }
    // Leave video-site stream URLs (googlevideo, cdninstagram) to the browser player.
    if (a.hasAttribute('download') || DIRECT.test(pathname)) {
      e.preventDefault(); e.stopPropagation();
      send({ url: abs, headers: { Referer: location.href } }, 'Added to Saral Download Manager');
    }
  }, true);
})();
`;

// YouTube: the "Download video" button lives in the page (right under the title/actions row, above
// the description) and in the player's video-info panel. Formats come from the extension's
// background worker (iOS/Android InnerTube clients), so the quality list works on current YouTube,
// including videos whose web progressive URLs are signature-ciphered.
const YOUTUBE_JS = String.raw`
(() => {
  if (window.top !== window) return;
  if (window.__saralYt) return;
  window.__saralYt = true;
  const INLINE_ID = 'saral-yt-inline';
  const GRAD = 'linear-gradient(135deg,#0071E3,#0A84FF)';
  const DLI = '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 4a1 1 0 0 1 2 0v9.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.4L11 13.6V4Zm-5 14a1 1 0 0 1 1-1h10a1 1 0 1 1 0 2H7a1 1 0 0 1-1-1Z"/></svg>';
  let panel = null;
  function toast(text, bad) {
    let el = document.getElementById('saral-yt-toast');
    if (!el) { el = document.createElement('div'); el.id = 'saral-yt-toast'; el.style.cssText = 'position:fixed;right:22px;bottom:22px;z-index:2147483647;padding:11px 15px;border-radius:12px;background:#1d1d1f;color:#fff;font:600 13px/1.35 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);max-width:360px;transition:opacity .2s ease;opacity:0;pointer-events:none'; document.documentElement.appendChild(el); }
    el.textContent = text; el.style.background = bad ? '#7f1d1d' : '#1d1d1f'; el.style.opacity = '1';
    clearTimeout(el._t); el._t = setTimeout(() => { el.style.opacity = '0'; }, 3000);
  }
  function videoIdFrom(loc) {
    const u = new URL(loc.href);
    if (u.pathname === '/watch') return u.searchParams.get('v') || '';
    const m = /^\/(shorts|live|embed)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
    return m ? m[2] : '';
  }
  function fmtSize(n) { if (!n) return ''; const u = ['B', 'KB', 'MB', 'GB']; let i = 0, v = n; while (v >= 1024 && i < 3) { v /= 1024; i++; } return (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' ' + u[i]; }
  function safeName(s) { return String(s || 'YouTube video').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'YouTube video'; }
  function panelOpen() { return !!panel && panel.isConnected && panel.classList.contains('open'); }
  function closePanel() { if (panel) { panel.classList.remove('open'); panel.innerHTML = '<div class="head">Download with Saral</div>'; } }

  async function loadFormats(vid) {
    if (!panelOpen()) { panel.innerHTML = '<div class="head">Download with Saral</div><div class="none">Reading video formats…</div>'; panel.classList.add('open'); }
    let res;
    try { res = await chrome.runtime.sendMessage({ type: 'yt-formats', videoId: vid }); } catch (e) { res = { ok: false, error: e.message }; }
    panel.querySelectorAll('.opt, .none').forEach((n) => n.remove());
    if (!res || !res.ok) { panel.insertAdjacentHTML('beforeend', '<div class="none">' + ((res && res.error) || 'Could not read formats from YouTube.') + '</div>'); return; }
    if (!res.formats.length) { panel.insertAdjacentHTML('beforeend', '<div class="none">' + (res.note || 'No downloadable format was found for this video.') + '</div>'); return; }
    const title = safeName(res.title || document.title.replace(/\s*-\s*YouTube\s*$/i, ''));
    for (const f of res.formats.slice(0, 8)) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'opt';
      const left = document.createElement('span'); left.textContent = f.label;
      const right = document.createElement('small'); right.textContent = [f.ext.toUpperCase(), fmtSize(f.size), f.audioUrl ? 'merged' : ''].filter(Boolean).join(' · ');
      b.append(left, right);
      b.addEventListener('click', async (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        if (b.dataset.busy === '1') return;
        b.dataset.busy = '1'; b.disabled = true;
        // Formats expire quickly: re-read the fresh URL for this format right before sending.
        let fresh = null;
        try {
          const again = await chrome.runtime.sendMessage({ type: 'yt-formats', videoId: vid });
          fresh = again && again.ok && (again.formats || []).find((x) => x.itag === f.itag && !!x.audioUrl === !!f.audioUrl);
        } catch (e) { fresh = null; }
        const use = fresh || f;
        const job = {
          url: use.url,
          filename: title + ' - ' + String(f.label).replace(/\s*·.*$/, '').replace(/\s+/g, ' ') + '.' + f.ext,
          headers: { Referer: location.href, Origin: 'https://www.youtube.com' },
          audioUrl: use.audioUrl || undefined,
          remux: use.remux ? true : undefined,
          videoCodec: use.videoCodec || undefined,
          audioCodec: use.audioCodec || undefined,
        };
        try {
          const r = await chrome.runtime.sendMessage({ type: 'add', job });
          if (r && r.ok) { toast('Added to Saral Download Manager'); closePanel(); }
          else { toast('Saral: ' + ((r && r.error) || 'Download Manager is not reachable'), true); b.disabled = false; b.dataset.busy = ''; }
        } catch (err) { toast('Saral: ' + err.message, true); b.disabled = false; b.dataset.busy = ''; }
      });
      panel.appendChild(b);
    }
  }
  function toggle(vid) {
    if (!vid) { toast('Open a video page first', true); return; }
    if (panelOpen()) { closePanel(); return; }
    panel.innerHTML = '<div class="head">Download with Saral</div>';
    loadFormats(vid);
  }

  // The button is injected into the page flow right below the title row (above the description).
  function ensureInline() {
    const below = document.querySelector('#below ytd-watch-metadata') || document.querySelector('ytd-watch-metadata');
    if (!below) return;
    let host = document.getElementById(INLINE_ID);
    const isNew = !host;
    if (isNew) {
      host = document.createElement('div');
      host.id = INLINE_ID;
      host.style.cssText = 'display:flex;align-items:center;margin:12px 0 0;position:relative;';
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>' +
        ':host{all:initial}' +
        '.row{display:flex;align-items:center;gap:10px}' +
        '#btn{font:600 14px/1 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;cursor:pointer;height:36px;padding:0 18px;border:0;border-radius:999px;background:' + GRAD + ';color:#fff;display:inline-flex;align-items:center;gap:8px;box-shadow:0 6px 16px rgba(0,113,227,.32),0 1px 3px rgba(0,0,0,.16);transition:transform .15s ease,filter .15s ease}' +
        '#btn:hover{filter:brightness(1.06);transform:translateY(-1px)}#btn:active{transform:scale(.97)}' +
        '.note{font:500 13px/1.4 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;color:#606060}' +
        '#panel{position:absolute;left:0;top:48px;width:280px;padding:8px;border-radius:16px;background:#fff;color:#1d1d1f;box-shadow:0 18px 44px rgba(0,0,0,.3);display:none;flex-direction:column;gap:2px;border:1px solid rgba(0,0,0,.1);z-index:2147483646}' +
        '#panel.open{display:flex}' +
        '.head{padding:8px 10px;font:700 11px/1.3 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#6e6e73}' +
        '.opt{display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;min-height:40px;padding:0 11px;border:0;border-radius:10px;background:transparent;color:#1d1d1f;text-align:left;font:600 13.5px/1 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;cursor:pointer}' +
        '.opt:hover{background:#eaf3ff}.opt:disabled{opacity:.5;cursor:default}' +
        '.opt small{color:#6e6e73;font-weight:500;font-size:12px;white-space:nowrap}' +
        '.none{padding:8px 10px 10px;font:500 12.5px/1.45 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;color:#6e6e73}' +
        '</style><div id="panel"><div class="head">Download with Saral</div></div>' +
        '<div class="row"><button id="btn" type="button" title="Download this video with Saral">' + DLI + '<span>Download video</span></button><span class="note">Saved by Saral</span></div>';
      const btn = shadow.getElementById('btn');
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggle(videoIdFrom(location)); });
    }
    panel = host.shadowRoot.getElementById('panel');
    // Sit right below the description box (title, owner, actions, description — all above it).
    // Signed-out sessions render no #description; the teaser/bottom-row below the actions is next best.
    const top = below.querySelector('#above-the-fold') || below;
    const desc = top.querySelector('#description');
    const bottomRow = top.querySelector('#bottom-row');
    if (desc && desc.parentElement && top.contains(desc.parentElement)) desc.insertAdjacentElement('afterend', host);
    else if (bottomRow) bottomRow.insertAdjacentElement('afterend', host);
    else top.appendChild(host);
    host.style.display = 'flex';
  }

  function refresh() {
    const watch = /^\/(watch|shorts\/|live\/|embed\/)/.test(location.pathname);
    const host = document.getElementById(INLINE_ID);
    if (!watch) { closePanel(); if (host) host.style.display = 'none'; return; }
    ensureInline();
  }
  let raf = 0;
  const schedule = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; try { refresh(); } catch (e) {} }); };
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('yt-navigate-finish', () => { closePanel(); schedule(); });
  window.addEventListener('popstate', schedule);
  window.addEventListener('resize', schedule);
  setInterval(schedule, 1500);
  schedule();
})();
`;

const INSTAGRAM_JS = String.raw`
(() => {
  if (window.top !== window) return;
  if (window.__saralIg) return;
  window.__saralIg = true;
  const GRAD = 'linear-gradient(135deg,#0071E3,#0A84FF)';
  function absUrl(u) { try { return new URL(u, location.href).href; } catch (e) { return ''; } }
  function baseName(u, fallbackExt) {
    try {
      const p = new URL(u).pathname.split('/').filter(Boolean).pop() || '';
      const clean = decodeURIComponent(p).replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '');
      if (clean && /\.[a-z0-9]{2,5}$/i.test(clean)) return clean;
    } catch (e) {}
    return 'instagram-' + Date.now() + '.' + fallbackExt;
  }
  function mediaIn(root) {
    const out = [], seen = new Set();
    if (!root) return out;
    for (const v of root.querySelectorAll('video')) {
      const src = absUrl(v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src) || '');
      if (/^https?:/i.test(src) && !seen.has(src)) { seen.add(src); out.push({ url: src, kind: 'video' }); }
    }
    for (const img of root.querySelectorAll('img')) {
      if (img.closest('header')) continue;
      const src = absUrl(img.currentSrc || img.src || '');
      if (!/^https?:/i.test(src) || seen.has(src)) continue;
      if (!/(cdninstagram\.com|fbcdn\.net)/i.test(src)) continue;
      const alt = String(img.alt || '').toLowerCase();
      if (/profile picture|avatar|icon/.test(alt)) continue;
      const w = img.naturalWidth || img.width || 0;
      if (w && w < 220) continue;
      seen.add(src); out.push({ url: src, kind: 'image' });
    }
    return out;
  }
  function toast(text, bad) {
    let el = document.getElementById('saral-ig-toast');
    if (!el) { el = document.createElement('div'); el.id = 'saral-ig-toast'; el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;padding:11px 15px;border-radius:12px;background:#1d1d1f;color:#fff;font:600 13px/1.35 "Segoe UI",system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);max-width:340px;pointer-events:none;transition:opacity .2s ease;opacity:0'; document.documentElement.appendChild(el); }
    el.textContent = text; el.style.display = 'block'; el.style.background = bad ? '#7f1d1d' : '#1d1d1f'; el.style.opacity = '1';
    clearTimeout(el._t); el._t = setTimeout(() => { el.style.opacity = '0'; }, 3000);
  }
  async function downloadItems(items) {
    if (!items.length) { toast('No downloadable photo or video found here', true); return; }
    let ok = 0, lastErr = '';
    for (const item of items) {
      const ext = item.kind === 'video' ? 'mp4' : 'jpg';
      try {
        const r = await chrome.runtime.sendMessage({ type: 'add', job: {
          url: item.url, filename: baseName(item.url, ext),
          headers: { Referer: 'https://www.instagram.com/' },
        } });
        if (r && r.ok) ok++; else lastErr = (r && r.error) || 'not reachable';
      } catch (e) { lastErr = e.message; }
    }
    if (ok) toast('Added ' + ok + ' item' + (ok === 1 ? '' : 's') + ' to Saral Download Manager');
    else toast('Saral: ' + lastErr, true);
  }
  function makeButton(label) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'saral-ig-btn';
    btn.style.cssText = 'height:34px;padding:0 13px;border:0;border-radius:999px;background:' + GRAD + ';color:#fff;font:600 13px/1 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 16px rgba(0,113,227,.32);display:inline-flex;align-items:center;gap:6px;';
    btn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M11 4a1 1 0 0 1 2 0v9.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.4L11 13.6V4Zm-5 14a1 1 0 0 1 1-1h10a1 1 0 1 1 0 2H7a1 1 0 0 1-1-1Z"/></svg><span></span>';
    btn.querySelector('span').textContent = label;
    return btn;
  }
  // Put the Download button in the post's action row (like / comment / share / save), below the media.
  function actionCard(article) {
    // The action row is the last <section> that actually contains buttons.
    const sections = [...article.querySelectorAll('section')];
    for (let i = sections.length - 1; i >= 0; i--) if (sections[i].querySelector('button, [role="button"]')) return sections[i];
    return null;
  }
  function scanArticles() {
    for (const article of document.querySelectorAll('article')) {
      if (article.dataset.saralIg === '1') continue;
      const items = mediaIn(article);
      if (!items.length) continue;
      article.dataset.saralIg = '1';
      const btn = makeButton('Download');
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); downloadItems(mediaIn(article)); }, true);
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;align-items:center;padding:2px 12px 8px;';
      wrap.appendChild(btn);
      const card = actionCard(article);
      (card || article).appendChild(wrap);
    }
  }
  function ensureReelFloat() {
    const isReel = /^\/(reels?|p)\//.test(location.pathname);
    let host = document.getElementById('saral-ig-float');
    const hasArticleBtn = !!document.querySelector('article[data-saral-ig="1"]');
    if (!isReel || hasArticleBtn) { if (host) host.style.display = 'none'; return; }
    if (!host) {
      host = document.createElement('div');
      host.id = 'saral-ig-float';
      host.style.cssText = 'position:fixed;right:22px;bottom:92px;z-index:2147483646';
      const btn = makeButton('Download');
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); downloadItems(mediaIn(document.querySelector('main') || document)); }, true);
      host.appendChild(btn);
      document.documentElement.appendChild(host);
    }
    host.style.display = 'block';
  }
  let t = 0;
  const schedule = () => { clearTimeout(t); t = setTimeout(() => { scanArticles(); ensureReelFloat(); }, 250); };
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  setInterval(() => { scanArticles(); ensureReelFloat(); }, 1500);
  schedule();
})();
`;

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
  <rect x="4" y="4" width="40" height="40" rx="11" fill="#0F6CBD"/>
  <path d="M24 13v15" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/>
  <path d="m17.5 22 6.5 6.5L30.5 22" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M14 36h20" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" opacity=".92"/>
</svg>`;

export { MANIFEST, BACKGROUND, POPUP, POPUP_JS, INTERCEPT_JS, YOUTUBE_JS, INSTAGRAM_JS, ICON_SVG };
