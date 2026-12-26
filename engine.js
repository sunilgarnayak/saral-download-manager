// Saral Download Manager engine: segmented resumable HTTP + BitTorrent jobs.
// Transport-agnostic plain-object job API (server.js adapts it to HTTP) so this
// core can be ported to Rust/Tauri later without touching the UI.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import WebTorrent from 'webtorrent';

// Bundled static ffmpeg (GPL build) — used only to combine separate video + audio streams.
const FFMPEG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'build', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const segBytes = (arr) => (arr || []).reduce((a, s) => a + Math.max(0, Math.min(s.current, s.end ?? s.current) - s.start), 0);

const MIN_SEGMENT = 256 * 1024;
const MAX_ATTEMPTS = 5;
const ACCENTS = ['azure', 'lagoon', 'sage', 'amber', 'rose', 'slate'];
const DEFAULT_SETTINGS = { maxConcurrent: 3, maxConnections: 4, speedLimitKbps: 0, defaultFolder: null, accent: 'azure' };
// Only plain request headers a media host legitimately needs; Range/If-Range stay engine-owned.
const ALLOWED_HEADERS = new Set(['referer', 'user-agent', 'accept', 'accept-language', 'origin', 'cache-control', 'pragma']);
function cleanHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  let n = 0;
  for (const [k, v] of Object.entries(input)) {
    const name = String(k).toLowerCase();
    if (n >= 12 || !ALLOWED_HEADERS.has(name) || typeof v !== 'string' || !v || v.length > 1024 || /[\r\n]/.test(v)) continue;
    out[name] = v; n++;
  }
  return out;
}
// shortcut: global pacing clock approximates a token bucket per chunk; swap for a real
// token-bucket queue if per-connection fairness ever matters.
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export function sanitizeFilename(name, fallback = 'download.bin') {
  let n = '';
  try { n = decodeURIComponent(String(name || '')); } catch { n = String(name || ''); }
  n = n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/^\.+|\.+$/g, '').trim();
  return n && n !== '.' && n !== '..' ? n.slice(0, 180) : fallback;
}

function filenameFromHeaders(url, headers) {
  const cd = headers.get('content-disposition') || '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (star) return star[1];
  const plain = /filename="?([^";]+)"?/i.exec(cd);
  if (plain) return plain[1];
  try {
    const seg = new URL(url).pathname.split('/').filter(Boolean).pop();
    return seg || '';
  } catch { return ''; }
}

function normalizeSettings(input = {}, fallback = {}) {
  const s = { ...DEFAULT_SETTINGS, ...fallback, ...input };
  const int = (v, lo, hi, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
  };
  let defaultFolder = null;
  if (typeof s.defaultFolder === 'string' && s.defaultFolder.trim()) {
    try { defaultFolder = path.resolve(s.defaultFolder.trim()); } catch { defaultFolder = null; }
  }
  return {
    maxConcurrent: int(s.maxConcurrent, 1, 10, DEFAULT_SETTINGS.maxConcurrent),
    maxConnections: int(s.maxConnections, 1, 16, DEFAULT_SETTINGS.maxConnections),
    speedLimitKbps: int(s.speedLimitKbps, 0, 1048576, DEFAULT_SETTINGS.speedLimitKbps),
    defaultFolder,
    accent: ACCENTS.includes(s.accent) ? s.accent : DEFAULT_SETTINGS.accent,
  };
}

async function pathExists(p) {
  try { await fs.stat(p); return true; } catch { return false; }
}

async function uniqueFinalPath(folder, name) {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  for (let i = 1; await pathExists(path.join(folder, candidate)); i++) candidate = `${stem} (${i})${ext}`;
  return candidate;
}

// Also avoid names held by in-progress jobs in the same folder (their final file is not on disk yet).
async function uniqueJobName(folder, name, jobs) {
  const taken = new Set(
    [...jobs.values()].filter((j) => j.type === 'http' && j.folder === folder).map((j) => String(j.name || '').toLowerCase()),
  );
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  for (let i = 1; await pathExists(path.join(folder, candidate)) || taken.has(candidate.toLowerCase()); i++) {
    candidate = `${stem} (${i})${ext}`;
  }
  return candidate;
}

function segmentPlan(total, ranges, maxConnections) {
  if (!total || !ranges || total <= MIN_SEGMENT) {
    return [{ start: 0, end: ranges && total ? total - 1 : null, current: 0 }];
  }
  const fit = Math.max(2, Math.floor(total / MIN_SEGMENT));
  const count = Math.min(Math.max(1, maxConnections), total >= 16 * 1024 * 1024 ? fit : Math.min(4, fit));
  if (count <= 1) return [{ start: 0, end: total - 1, current: 0 }];
  const size = Math.ceil(total / count);
  const segs = [];
  for (let s = 0; s < total; s += size) {
    segs.push({ start: s, end: Math.min(s + size - 1, total - 1), current: s });
  }
  return segs;
}

export class DownloadManager {
  constructor({ statePath, torrentClientOptions = {}, defaultFolder } = {}) {
    if (!statePath) throw new Error('statePath is required');
    this.statePath = statePath;
    this.fallbackFolder = defaultFolder || path.join(homedir(), 'Downloads');
    this.settings = normalizeSettings({}, { defaultFolder: defaultFolder || null });
    this.client = new WebTorrent(torrentClientOptions);
    this.jobs = new Map();
    this._saveTimer = null;
    this._saveChain = null;
    this._rateClock = 0;
    this._pumping = false;
    this._ticker = setInterval(() => this._tickSpeed(), 500);
    this._ticker.unref?.();
  }

  async init() {
    try {
      const raw = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
      this.settings = normalizeSettings(raw.settings || {}, { defaultFolder: this.settings.defaultFolder });
      for (const j of raw.jobs || []) {
        j._lastBytes = null; j._lastT = null; j.speed = 0; j._rangeFallback = false; j._audioRangeFallback = false; j.phase = null;
        this.jobs.set(j.id, j);
      }
    } catch { /* first run: no state yet */ }
    await this._saveNow();
    for (const job of [...this.jobs.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))) {
      if (job.type === 'torrent') {
        if (job.status === 'downloading' || job.status === 'verifying') {
          if (!this._hasSlot()) job.status = 'queued';
        }
        const paused = job.status === 'paused' || job.status === 'queued' || job.status === 'error';
        await this._attachTorrent(job, paused);
      } else if (job.status === 'downloading' || job.status === 'verifying') {
        job.status = 'queued';
      }
    }
    this._pump();
  }

  // ---------- settings ----------
  getSettings() {
    return { ...this.settings, fallbackFolder: this.fallbackFolder };
  }
  async updateSettings(patch = {}) {
    const prevLimit = this.settings.speedLimitKbps;
    this.settings = normalizeSettings(patch, this.settings);
    if (this.settings.speedLimitKbps !== prevLimit) this._rateClock = 0;
    await this._saveNow();
    this._pump();
    return this.getSettings();
  }
  _folderFor(folder) {
    return path.resolve(folder || this.settings.defaultFolder || this.fallbackFolder);
  }

  // ---------- persistence ----------
  _persisted(job) {
    const { _torrent, _abort, _workers, _mergeChild, _lastBytes, _lastT, _rangeFallback, _audioRangeFallback, phase, ...rest } = job;
    return rest;
  }
  _saveNow() {
    // Serialize writes: concurrent requests share one temp file and would race on rename.
    const run = async () => {
      const data = JSON.stringify({
        settings: this.settings,
        jobs: [...this.jobs.values()].map((j) => this._persisted(j)),
      }, null, 2);
      await fs.mkdir(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, this.statePath);
    };
    const p = (this._saveChain || Promise.resolve()).catch(() => {}).then(run);
    this._saveChain = p;
    return p;
  }
  _saveSoon() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this._saveNow().catch(() => {}); }, 1000);
    this._saveTimer.unref?.();
  }

  // ---------- queue & pacing ----------
  _activeCount() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === 'downloading' || j.status === 'verifying') n++;
    return n;
  }
  _hasSlot() { return this._activeCount() < this.settings.maxConcurrent; }

  _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      let slots = this.settings.maxConcurrent - this._activeCount();
      if (slots <= 0) return;
      const queued = [...this.jobs.values()]
        .filter((j) => j.status === 'queued')
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      for (const job of queued) {
        if (slots <= 0) break;
        slots--;
        job.status = 'downloading';
        job.error = null;
        if (job.type === 'http') {
          this._startHttp(job).catch(() => {});
        } else if (job._torrent) {
          job._torrent.resume();
        } else {
          this._attachTorrent(job, false).catch((e) => {
            job.status = 'error'; job.error = String(e?.message || e);
            this._saveSoon(); this._pump();
          });
        }
        this._saveSoon();
      }
    } finally { this._pumping = false; }
  }

  _sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
      const t = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async _throttle(bytes, signal) {
    const rate = this.settings.speedLimitKbps * 1024;
    if (!rate) return;
    const now = Date.now();
    if (this._rateClock < now) this._rateClock = now;
    const wait = this._rateClock - now;
    this._rateClock += (bytes / rate) * 1000;
    if (wait > 0) await this._sleep(wait, signal);
  }

  // ---------- public view ----------
  list() {
    return [...this.jobs.values()].map((j) => this._public(j));
  }
  _public(j) {
    let downloaded = 0, total = j.totalBytes || 0, speed = 0, peers = 0, uploadSpeed = 0, etaSec = null, jobPath = null;
    if (j.type === 'http') {
      total = (j.totalBytes || 0) + (j.audioTotalBytes || 0);
      downloaded = segBytes(j.segments) + segBytes(j.audioSegments);
      speed = j.status === 'downloading' ? (j.speed || 0) : 0;
      jobPath = j.path || null;
      if (j.status === 'verifying') downloaded = total;
    } else if (j._torrent) {
      const t = j._torrent;
      total = t.length || 0;
      downloaded = t.downloaded || 0;
      speed = t.downloadSpeed || 0;
      uploadSpeed = t.uploadSpeed || 0;
      peers = t.numPeers || 0;
      if (t.files?.length) jobPath = path.join(j.folder, t.files[0].path);
    }
    if (speed > 0 && total > downloaded) etaSec = Math.round((total - downloaded) / speed);
    const out = {
      id: j.id, type: j.type, name: j.name || 'Preparing…',
      status: j.status, downloadedBytes: downloaded, totalBytes: total,
      speed: Math.round(speed), uploadSpeed: Math.round(uploadSpeed), etaSec,
      folder: j.folder, path: jobPath, peers,
      connections: j.type === 'http' ? j.segments.length + (j.audioSegments?.length || 0) : peers,
      phase: j.phase || null,
      merged: !!(j.status === 'completed' && (j.audioUrl || j.remux)),
      error: j.error || null, verified: j.verified ?? null,
      sha256: j.sha256 || null, createdAt: j.createdAt,
      completedAt: j.completedAt || null,
      url: j.url || null, magnet: j.magnet || null,
      etag: j.etag || null, lastModified: j.lastModified || null,
      infoHash: j.infoHash || null,
      ratio: j._torrent?.ratio ?? null,
      uploadedBytes: Math.round(j._torrent?.uploaded || 0),
    };
    if (j.type === 'http') {
      out.segments = j.segments.map((s) => ({
        start: s.start, end: s.end,
        current: Math.max(s.start, Math.min(s.current, s.end === null ? s.current : s.end + 1)),
      }));
    }
    return out;
  }
  _tickSpeed() {
    const now = Date.now();
    for (const j of this.jobs.values()) {
      if (j.type !== 'http' || j.status !== 'downloading') continue;
      const bytes = segBytes(j.segments) + segBytes(j.audioSegments);
      if (j._lastBytes != null && now > j._lastT) {
        const inst = Math.max(0, (bytes - j._lastBytes) / ((now - j._lastT) / 1000));
        j.speed = j.speed ? j.speed * 0.55 + inst * 0.45 : inst;
      }
      j._lastBytes = bytes; j._lastT = now;
    }
  }

  // ---------- HTTP ----------
  _probeInfo(res) {
    return {
      total: Number(res.headers.get('content-length')) || 0,
      ranges: /bytes/i.test(res.headers.get('accept-ranges') || ''),
      name: filenameFromHeaders(res.url || '', res.headers),
      etag: res.headers.get('etag') || null,
      lastModified: res.headers.get('last-modified') || null,
      contentType: res.headers.get('content-type') || null,
    };
  }

  async _probe(url, reqHeaders = {}) {
    const head = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: reqHeaders }).catch(() => null);
    const headInfo = head && head.status >= 200 && head.status < 400 ? this._probeInfo(head) : null;
    if (headInfo && headInfo.ranges && headInfo.total) return headInfo;
    let res;
    try {
      res = await fetch(url, { headers: { ...reqHeaders, Range: 'bytes=0-0' }, redirect: 'follow' });
    } catch (e) {
      if (headInfo) return headInfo;
      throw new Error('Could not reach that URL');
    }
    if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status} from server`);
    const rangeTotal = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1];
    const out = {
      total: Number(rangeTotal || res.headers.get('content-length')) || 0,
      ranges: res.status === 206,
      name: filenameFromHeaders(res.url || url, res.headers),
      etag: res.headers.get('etag') || headInfo?.etag || null,
      lastModified: res.headers.get('last-modified') || headInfo?.lastModified || null,
      contentType: res.headers.get('content-type') || headInfo?.contentType || null,
    };
    await res.body?.cancel().catch(() => {});
    if (!out.name) out.name = headInfo?.name || '';
    return out;
  }

  async addHttp({ url, folder, sha256, headers, filename, audioUrl, remux, videoCodec, audioCodec } = {}) {
    if (!/^https?:\/\//i.test(url || '')) throw new Error('Enter an http(s) URL');
    if (audioUrl && !/^https?:\/\//i.test(audioUrl)) throw new Error('Invalid audio URL');
    const destFolder = this._folderFor(folder);
    const reqHeaders = cleanHeaders(headers);
    const probe = await this._probe(url, reqHeaders);
    const audioProbe = audioUrl ? await this._probe(audioUrl, reqHeaders) : null;
    await fs.mkdir(destFolder, { recursive: true });
    const custom = typeof filename === 'string' && filename.trim() ? sanitizeFilename(filename, '') : '';
    const name = await uniqueJobName(destFolder, custom || sanitizeFilename(probe.name), this.jobs);
    const canStart = this._hasSlot();
    const job = {
      id: randomUUID(), type: 'http', url, folder: destFolder, name,
      totalBytes: probe.total || 0, status: canStart ? 'downloading' : 'queued',
      segments: segmentPlan(probe.total, probe.ranges, this.settings.maxConnections),
      sha256: sha256 ? String(sha256).toLowerCase() : null, verified: null,
      error: null, speed: 0, path: null, createdAt: Date.now(), completedAt: null,
      etag: probe.etag, lastModified: probe.lastModified, contentType: probe.contentType,
      headers: reqHeaders,
      _lastBytes: null, _lastT: null, _rangeFallback: false,
    };
    if (audioUrl) {
      // Separate audio track (YouTube DASH): downloaded alongside the video, then muxed into one file.
      job.audioUrl = audioUrl;
      job.audioTotalBytes = audioProbe.total || 0;
      job.audioSegments = segmentPlan(audioProbe.total, audioProbe.ranges, Math.min(2, this.settings.maxConnections));
      job.audioHeaders = reqHeaders;
      job.audioEtag = audioProbe.etag;
      job.audioLastModified = audioProbe.lastModified;
      job._audioRangeFallback = false;
      job.phase = 'downloading';
    }
    if (remux && !audioUrl) {
      job.remux = true;
      job.videoCodec = typeof videoCodec === 'string' ? videoCodec.slice(0, 40) : '';
      job.audioCodec = typeof audioCodec === 'string' ? audioCodec.slice(0, 40) : '';
    }
    if (probe.total && probe.ranges) {
      const h = await fs.open(this._partPath(job), 'w');
      await h.truncate(probe.total);
      await h.close();
    }
    if (job.remux) { job.phase = 'downloading'; job.merged = false; }
    if (audioUrl && audioProbe.total && audioProbe.ranges) {
      const h = await fs.open(this._audioPath(job), 'w');
      await h.truncate(audioProbe.total);
      await h.close();
    }
    this.jobs.set(job.id, job);
    await this._saveNow();
    if (canStart) this._startHttp(job).catch(() => {});
    return job;
  }

  _partPath(job) { return path.join(job.folder, `${job.name}.saralpart`); }
  _audioPath(job) { return path.join(job.folder, `${job.name}.saralaudio`); }

  _startHttp(job) {
    job.status = 'downloading';
    job.error = null;
    job.merged = false;
    if (job.audioUrl || job.remux) job.phase = 'downloading';
    job._lastBytes = null; job._lastT = null;
    const ctrl = new AbortController();
    job._abort = ctrl;
    const track = (label) => (s) => this._runSegment(job, s, ctrl.signal, {
      url: label === 'video' ? job.url : job.audioUrl,
      partPath: label === 'video' ? this._partPath(job) : this._audioPath(job),
      headers: label === 'video' ? job.headers : job.audioHeaders,
      etag: label === 'video' ? job.etag : job.audioEtag,
      lastModified: label === 'video' ? job.lastModified : job.audioLastModified,
      expectedTotal: label === 'video' ? job.totalBytes : job.audioTotalBytes,
      label,
    });
    const results = [...job.segments.map(track('video')), ...(job.audioSegments || []).map(track('audio'))];
    job._workers = Promise.allSettled(results)
      .then(async (settled) => {
        if (job.status !== 'downloading' || job._abort !== ctrl) return;
        const failed = settled.find((r) => r.status === 'rejected');
        if (failed) {
          const err = failed.reason;
          if (err?.code === 'RANGE_IGNORED') {
            if (err.label === 'audio' && !job._audioRangeFallback) {
              job._audioRangeFallback = true;
              job.audioSegments = [{ start: 0, end: null, current: 0 }];
              await fs.rm(this._audioPath(job), { force: true }).catch(() => {});
              if (job.status === 'downloading') this._startHttp(job).catch(() => {});
              return;
            }
            if (err.label === 'video' && !job._rangeFallback) {
              // Server sent the full file for a ranged request (e.g. If-Range validator changed):
              // drop to a single clean connection, like IDM's corruption fallback.
              job._rangeFallback = true;
              job.segments = [{ start: 0, end: null, current: 0 }];
              await fs.rm(this._partPath(job), { force: true }).catch(() => {});
              if (job.status === 'downloading') this._startHttp(job).catch(() => {});
              return;
            }
          }
          job.status = 'error';
          job.error = String(err?.message || err || 'Download failed');
          job.speed = 0;
          await this._saveNow();
          this._pump();
          return;
        }
        await this._finishHttp(job);
      });
    return job._workers;
  }

  async _runSegment(job, seg, signal, track = {}) {
    const url = track.url || job.url;
    const partPath = track.partPath || this._partPath(job);
    const baseHeaders = track.headers || job.headers || {};
    const etag = track.etag ?? job.etag;
    const lastModified = track.lastModified ?? job.lastModified;
    const expectedTotal = track.expectedTotal ?? job.totalBytes;
    const label = track.label || 'video';
    let failures = 0;
    const fail = async (err, retryAfterSeconds = 0) => {
      failures++;
      if (failures >= MAX_ATTEMPTS) throw err;
      let wait = retryAfterSeconds > 0
        ? Math.min(retryAfterSeconds * 1000, 15000)
        : Math.min(4000, 400 * 2 ** (failures - 1));
      // Capped media hosts (YouTube) reject bursts; back off further before the next try.
      if (cappedHost && /HTTP 403/.test(String(err?.message || ''))) wait = Math.max(wait, 1200 * failures);
      await this._sleep(wait, signal);
    };
    const cappedHost = /googlevideo\.com|googleusercontent\.com/i.test(url);
    const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
    while (!signal.aborted) {
      if (seg.end !== null && seg.current > seg.end) return;
      const wantsRange = seg.end !== null || seg.current > seg.start;
      const headers = { ...baseHeaders };
      headers['accept-encoding'] = 'identity';
      if (wantsRange) {
        headers.Range = `bytes=${seg.current}-${seg.end ?? ''}`;
        const validator = etag || lastModified;
        if (validator) headers['If-Range'] = validator;
      }
      let res;
      try {
        res = await fetch(url, { headers, redirect: 'follow', signal });
        // Capped media hosts (YouTube's googleusercontent/googlevideo URLs) refuse ranges at some
        // offsets when the request looks like an anonymous bot: retry once with a browser UA and
        // the page referer the caller supplied.
        if (cappedHost && res.status === 403 && (headers['user-agent'] || '') !== BROWSER_UA) {
          await res.body?.cancel().catch(() => {});
          await this._sleep(350, signal);
          if (signal.aborted) return;
          res = await fetch(url, { headers: { ...headers, 'user-agent': BROWSER_UA, referer: headers.referer || 'https://www.youtube.com/' }, redirect: 'follow', signal });
        }
      } catch (e) {
        if (signal.aborted) return;
        await fail(e);
        continue;
      }
      if (res.status === 200 && wantsRange) {
        await res.body?.cancel().catch(() => {});
        const err = new Error('Server ignored the range request');
        err.code = 'RANGE_IGNORED';
        err.label = label;
        throw err;
      }
      if (res.status === 416 && seg.current > seg.start) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      if (res.status === 206) {
        const cr = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(res.headers.get('content-range') || '');
        const start = cr ? Number(cr[1]) : null;
        const crTotal = cr && cr[3] !== '*' ? Number(cr[3]) : null;
        if (start !== null && start !== seg.current) {
          await res.body?.cancel().catch(() => {});
          await fail(new Error('Server returned a different byte range than requested'));
          continue;
        }
        if (crTotal !== null && expectedTotal && crTotal !== expectedTotal) {
          await res.body?.cancel().catch(() => {});
          throw new Error('The file on the server changed size');
        }
      } else if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const retryable = res.status === 429 || res.status === 503 || res.status === 500 || res.status === 502 || res.status === 504 || (res.status === 403 && cappedHost);
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        const err = new Error(`HTTP ${res.status} from server`);
        if (!retryable) throw err;
        await fail(err, retryAfter);
        continue;
      }

      const existed = await pathExists(partPath);
      const handle = await fs.open(partPath, existed ? 'r+' : 'w+');
      let streamError = null;
      try {
        for await (const rawChunk of res.body || []) {
          if (signal.aborted) return;
          let chunk = rawChunk;
          if (seg.end !== null) {
            const remaining = seg.end + 1 - seg.current;
            if (remaining <= 0) break;
            if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
          }
          await handle.write(chunk, 0, chunk.length, seg.current);
          seg.current += chunk.length;
          this._saveSoon();
          await this._throttle(chunk.length, signal);
          if (signal.aborted) return;
          if (seg.end !== null && seg.current > seg.end) break;
        }
      } catch (e) {
        if (!signal.aborted) streamError = e;
      } finally {
        await handle.close().catch(() => {});
      }
      if (signal.aborted) return;
      if (streamError) { await fail(streamError); continue; }
      if (seg.end !== null && seg.current <= seg.end) {
        await fail(new Error('Connection dropped repeatedly'));
        continue;
      }
      return;
    }
  }

  async _tracksComplete(job) {
    try {
      const v = (await fs.stat(this._partPath(job))).size;
      const a = job.audioUrl ? (await fs.stat(this._audioPath(job))).size : 0;
      const videoDone = job.segments.every((s) => s.end === null ? s.current >= v : s.current > s.end);
      if (!job.audioUrl) return videoDone && v > 0;
      const audioDone = job.audioSegments.every((s) => s.end === null ? s.current >= a : s.current > s.end);
      return videoDone && audioDone;
    } catch { return false; }
  }

  // Combine downloaded tracks into one playable file. Two inputs = separate video + audio (copy
  // when the codecs are broadly playable in the container, transcode only the offending stream).
  // One input (audioPart null) = clean remux of a YouTube progressive stream (itag 18/22 arrive
  // as fragmented MP4 behind a normal header, which some players refuse to seek in).
  async _mergeAv(videoPart, audioPart, outPath, videoCodec = '', audioCodec = '') {
    const ext = path.extname(outPath).toLowerCase() || '.mp4';
    const container = ext === '.webm' ? 'matroska' : 'mp4';
    const inputs = audioPart
      ? ['-i', videoPart, '-i', audioPart, '-map', '0:v:0', '-map', '1:a:0?']
      : ['-i', videoPart, '-map', '0:v:0', '-map', '0:a:0?'];
    const vOk = ext === '.webm' || !videoCodec || !/^(av01|av1|vp0?9|vp8)/i.test(videoCodec);
    const aOk = ext === '.webm' || !audioCodec || /^(mp4a|aac|opus)/i.test(audioCodec);
    const vArgs = vOk ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
    const aArgs = aOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k'];
    const args = ['-y', '-hide_banner', '-loglevel', 'error', ...inputs, ...vArgs, ...aArgs, '-movflags', '+faststart', '-f', container, outPath];
    await new Promise((resolve, reject) => {
      const child = spawn(FFMPEG, args, { windowsHide: true });
      let stderr = '';
      child.stderr?.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
      child.on('error', (e) => reject(new Error(e?.code === 'ENOENT' ? 'FFmpeg is missing from this build' : String(e?.message || e))));
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`Could not combine video and audio (FFmpeg exit ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`)));
      this._mergeChild = child;
    }).finally(() => { this._mergeChild = null; });
  }

  async _finishHttp(job) {
    if (!this.jobs.has(job.id)) return;
    const part = this._partPath(job);
    const audioPart = job.audioUrl ? this._audioPath(job) : null;
    // Remux-only jobs: a single YouTube progressive stream (fragmented MP4 + regular header).
    const needsFinalize = !!audioPart || !!job.remux;
    let source = part;
    let merged = false;
    if (needsFinalize) {
      job.phase = 'merging';
      this._saveSoon();
      const mergedPath = path.join(job.folder, `${job.name}.merged`);
      try {
        await this._mergeAv(part, audioPart, mergedPath, job.videoCodec || '', job.audioCodec || '');
        source = mergedPath;
        merged = true;
      } catch (e) {
        // Keep the downloaded tracks as-is; Retry (resume) re-runs only the finalize step.
        job.phase = 'merging';
        job.error = String(e?.message || e);
      }
    }
    job.status = 'verifying';
    job.speed = 0;
    await this._saveNow();
    if (needsFinalize && !merged) {
      job.status = 'error';
      job.error = job.error || 'Could not combine video and audio';
      job.speed = 0;
      await this._saveNow();
      this._pump();
      return;
    }
    if (job.sha256) {
      const hash = await new Promise((resolve, reject) => {
        const h = createHash('sha256');
        const rs = createReadStream(source);
        rs.on('data', (c) => h.update(c));
        rs.on('error', reject);
        rs.on('end', () => resolve(h.digest('hex')));
      }).catch(() => null);
      job.verified = hash === job.sha256;
      if (!job.verified) {
        job.status = 'error';
        job.error = 'SHA-256 mismatch — file did not match the expected hash';
        job.speed = 0;
        await fs.rm(path.join(job.folder, `${job.name}.merged`), { force: true }).catch(() => {});
        await this._saveNow();
        this._pump();
        return;
      }
    }
    if (!this.jobs.has(job.id)) return;
    const finalName = await uniqueFinalPath(job.folder, job.name);
    if (finalName !== job.name) job.name = finalName;
    const finalPath = path.join(job.folder, job.name);
    await fs.rename(source, finalPath);
    if (needsFinalize) {
      if (audioPart) await fs.rm(audioPart, { force: true }).catch(() => {});
      if (merged) await fs.rm(part, { force: true }).catch(() => {});
    }
    job.error = null;
    if (merged) job.merged = true;
    job.path = finalPath;
    job.status = 'completed';
    job.completedAt = Date.now();
    job.speed = 0;
    job.phase = null;
    await this._saveNow();
    this._pump();
  }

  // ---------- BitTorrent ----------
  async addTorrent({ magnet, torrentBase64, folder } = {}) {
    const isMagnet = /^magnet:\?/i.test(magnet || '');
    if (!isMagnet && !torrentBase64) throw new Error('Provide a magnet link or a .torrent file');
    const destFolder = this._folderFor(folder);
    await fs.mkdir(destFolder, { recursive: true });
    let input = magnet, torrentFile = null;
    if (!isMagnet) {
      const buf = Buffer.from(torrentBase64, 'base64');
      if (buf.length < 10) throw new Error('That does not look like a .torrent file');
      torrentFile = `${randomUUID()}.torrent`;
      const store = path.join(path.dirname(this.statePath), 'torrents');
      await fs.mkdir(store, { recursive: true });
      await fs.writeFile(path.join(store, torrentFile), buf);
      input = buf;
    } else {
      const m = /xt=urn:btih:([a-z0-9]+)/i.exec(magnet);
      if (m) {
        const dup = [...this.jobs.values()].find((j) => j.type === 'torrent' && (j.infoHash || '').toLowerCase() === m[1].toLowerCase());
        if (dup) return dup;
      }
    }
    const canStart = this._hasSlot();
    const job = {
      id: randomUUID(), type: 'torrent', magnet: isMagnet ? magnet : null, torrentFile,
      folder: destFolder, name: '', totalBytes: 0, status: canStart ? 'downloading' : 'queued',
      infoHash: null, error: null, verified: null, path: null, createdAt: Date.now(), completedAt: null,
    };
    this.jobs.set(job.id, job);
    await this._attachTorrent(job, !canStart, input);
    await this._saveNow();
    return job;
  }

  async _attachTorrent(job, startPaused, inputOverride) {
    let input = inputOverride;
    if (!input) {
      input = job.magnet || (await fs.readFile(path.join(path.dirname(this.statePath), 'torrents', job.torrentFile)));
    }
    const torrent = this.client.add(input, { path: job.folder, announce: [] });
    job._torrent = torrent;
    job.infoHash = torrent.infoHash || job.infoHash;
    const shouldPause = () => startPaused || job.status === 'paused' || job.status === 'queued';
    torrent.once('ready', () => {
      job.name = torrent.name;
      job.infoHash = torrent.infoHash;
      job.totalBytes = torrent.length || 0;
      if (shouldPause()) torrent.pause();
      this._saveSoon();
    });
    torrent.on('done', () => {
      job.status = 'completed';
      job.completedAt = Date.now();
      job.name = torrent.name || job.name;
      this._saveSoon();
      this._pump();
    });
    torrent.on('error', (e) => {
      job.status = 'error';
      job.error = String(e?.message || e);
      this._saveSoon();
      this._pump();
    });
    torrent.on('metadata', () => { job.infoHash = torrent.infoHash; });
    if (shouldPause()) torrent.pause();
  }

  // ---------- controls ----------
  async pause(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (job.type === 'http') {
      if (job.status === 'verifying') return;
      job.status = 'paused';
      job.speed = 0;
      job.phase = null;
      job._abort?.abort();
      if (job._mergeChild) { try { job._mergeChild.kill(); } catch {} }
      await job._workers?.catch(() => {});
    } else {
      const wasActive = job.status === 'downloading';
      job.status = 'paused';
      job._torrent?.pause();
      if (wasActive) this._pump();
    }
    await this._saveNow();
    this._pump();
  }

  async resume(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (job.status === 'completed' || job.status === 'downloading' || job.status === 'verifying') return;
    if (job.status === 'queued') return;
    job.error = null;
    if (job.type === 'http') {
      if (job.status === 'error' && job.verified === false) {
        // Bytes are complete but wrong: restart segments from scratch.
        job.segments.forEach((s) => { s.current = s.start; });
        job.verified = null;
        if (job.totalBytes) {
          const h = await fs.open(this._partPath(job), 'w');
          await h.truncate(job.totalBytes);
          await h.close();
        }
        if (job.audioSegments) {
          job.audioSegments.forEach((s) => { s.current = s.start; });
          if (job.audioTotalBytes) {
            const h = await fs.open(this._audioPath(job), 'w');
            await h.truncate(job.audioTotalBytes);
            await h.close();
          }
        }
      }
      if ((job.audioUrl || job.remux) && job.phase === 'merging' && await this._tracksComplete(job)) {
        // Combining failed earlier: the tracks are already complete, retry only the merge step.
        job.error = null;
        job.status = 'downloading';
        job.phase = 'merging';
        this._finishHttp(job).catch(() => {});
        await this._saveSoon();
        return;
      }
      job._rangeFallback = false;
      if (!this._hasSlot()) {
        job.status = 'queued';
        await this._saveNow();
        return;
      }
      this._startHttp(job).catch(() => {});
    } else {
      if (!this._hasSlot()) {
        job.status = 'queued';
        await this._saveNow();
        return;
      }
      job.status = 'downloading';
      if (job._torrent) job._torrent.resume();
      else await this._attachTorrent(job, false);
    }
    await this._saveSoon();
  }

  async pauseAll() {
    for (const j of [...this.jobs.values()]) {
      if (j.status === 'downloading' || j.status === 'queued') await this.pause(j.id).catch(() => {});
    }
  }

  async resumeAll() {
    for (const j of [...this.jobs.values()]) {
      if (j.status === 'paused' || j.status === 'error') await this.resume(j.id).catch(() => {});
    }
  }

  async remove(id, { deleteFiles = false } = {}) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');
    this.jobs.delete(id);
    if (job.type === 'http') {
      job.status = 'paused';
      job._abort?.abort();
      await job._workers?.catch(() => {});
      if (deleteFiles) {
        await fs.rm(this._partPath(job), { force: true });
        await fs.rm(this._audioPath(job), { force: true });
        await fs.rm(path.join(job.folder, `${job.name}.merged`), { force: true });
        if (job.path) await fs.rm(job.path, { force: true });
      }
    } else {
      const files = job._torrent?.files?.map((f) => path.join(job.folder, f.path)) || [];
      await new Promise((r) => (job._torrent ? job._torrent.destroy(() => r()) : r()));
      job._torrent = null;
      if (job.torrentFile) await fs.rm(path.join(path.dirname(this.statePath), 'torrents', job.torrentFile), { force: true });
      if (deleteFiles) {
        for (const f of files) await fs.rm(f, { force: true });
        if (job.name) await fs.rm(path.join(job.folder, job.name), { recursive: true, force: true }).catch(() => {});
      }
    }
    await this._saveNow();
    this._pump();
  }

  async shutdown() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    clearInterval(this._ticker);
    for (const j of this.jobs.values()) {
      if (j.type === 'http' && j.status === 'downloading') j._abort?.abort();
    }
    await this._saveNow().catch(() => {});
    await new Promise((r) => this.client.destroy(() => r())).catch(() => {});
  }
}
