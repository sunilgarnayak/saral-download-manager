// Saral Download Manager â€” localhost server + JSON API over engine.js.
// shortcut: JSON-file state (engine.js) instead of SQLite, until the Rust port.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DownloadManager } from './engine.js';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const statePath = process.env.SARAL_STATE || path.join(rootDir, 'data', 'state.json');
const port = Number(process.env.PORT || 4711);

const dm = new DownloadManager({ statePath });
await dm.init();

const sendJson = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
};

async function readJson(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('Request too large');
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const isMutation = req.method !== 'GET';
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = await readFile(path.join(rootDir, 'public', 'index.html'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(html);
    }
    if (url.pathname === '/icon.svg') {
      const svg = await readFile(path.join(rootDir, 'build', 'icon.svg'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
      return res.end(svg);
    }
    if (url.pathname === '/logo.png' && req.method === 'GET') {
      const buf = await readFile(path.join(rootDir, 'public', 'logo.png'));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(buf);
    }
    const fontFile = /^\/fonts\/([a-z0-9-]+\.woff2)$/.exec(url.pathname);
    if (fontFile && req.method === 'GET') {
      try {
        const buf = await readFile(path.join(rootDir, 'public', 'fonts', fontFile[1]));
        res.writeHead(200, { 'Content-Type': 'font/woff2', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
        return res.end(buf);
      } catch {}
    }
    if (url.pathname === '/api/jobs' && req.method === 'GET') {
      return sendJson(res, 200, dm.list());
    }
    if (url.pathname === '/api/settings' && req.method === 'GET') {
      return sendJson(res, 200, dm.getSettings());
    }
    if (url.pathname === '/api/extension-status' && req.method === 'GET') {
      const p = path.join(path.dirname(statePath), 'extension-status.json');
      let status = null;
      try { status = JSON.parse(await readFile(p, 'utf8')); } catch {}
      return sendJson(res, 200, {
        name: 'Saral Browser Capture for Download Manager',
        version: '1.0.0',
        endpoint: `http://127.0.0.1:${server.address()?.port || port}`,
        unpackedPath: status?.unpackedPath || path.join(rootDir, 'extension', 'unpacked'),
        profiles: status?.browsers || { installed: [], failed: [] },
        chromeStoreUrl: null,
        note: 'Saral Browser auto-installs the profile extension on app start. Chrome, Edge and Brave require one-click "Load unpacked" from chrome://extensions because they block silent sideloading.',
      });
    }
    if (isMutation && req.headers['x-saral'] !== '1') {
      return sendJson(res, 403, { error: 'Missing x-saral header' });
    }
    if (url.pathname === '/api/settings' && req.method === 'PATCH') {
      const b = await readJson(req);
      return sendJson(res, 200, await dm.updateSettings(b));
    }
    if (url.pathname === '/api/jobs/pause-all' && req.method === 'POST') {
      await dm.pauseAll();
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/jobs/resume-all' && req.method === 'POST') {
      await dm.resumeAll();
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/jobs' && req.method === 'POST') {
      const b = await readJson(req);
      const magnet = b.magnet || (/^magnet:\?/i.test(b.url || '') ? b.url : null);
      const job = magnet
        ? await dm.addTorrent({ magnet, folder: b.folder || undefined })
        : await dm.addHttp({ url: b.url, folder: b.folder || undefined, sha256: b.sha256 || undefined, headers: b.headers, filename: b.filename, audioUrl: b.audioUrl, remux: b.remux, videoCodec: b.videoCodec, audioCodec: b.audioCodec });
      return sendJson(res, 201, dm.list().find((j) => j.id === job.id));
    }
    if (url.pathname === '/api/jobs/torrent' && req.method === 'POST') {
      const b = await readJson(req);
      const job = await dm.addTorrent({ torrentBase64: b.torrentBase64, folder: b.folder || undefined });
      return sendJson(res, 201, dm.list().find((j) => j.id === job.id));
    }
    const m = /^\/api\/jobs\/([^/]+)\/(pause|resume|open)$/.exec(url.pathname);
    if (m && req.method === 'POST') {
      const [, id, action] = m;
      if (action === 'pause') await dm.pause(id);
      else if (action === 'resume') await dm.resume(id);
      else {
        if (process.platform !== 'win32') return sendJson(res, 501, { error: 'Open folder is Windows-only in v1' });
        const job = dm.list().find((j) => j.id === id);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });
        const target = job.path || job.folder;
        spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' }).unref();
      }
      return sendJson(res, 200, dm.list().find((j) => j.id === id) || { ok: true });
    }
    if (req.method === 'DELETE' && /^\/api\/jobs\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split('/').pop();
      await dm.remove(id, { deleteFiles: url.searchParams.get('deleteFiles') === '1' });
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    return sendJson(res, 400, { error: String(e?.message || e) });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Saral Download Manager: http://127.0.0.1:${port}/  (state: ${statePath})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await dm.shutdown().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}

