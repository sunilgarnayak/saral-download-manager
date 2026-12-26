# Saral Download Manager (HTTP + BitTorrent) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A working local download manager: segmented resumable HTTP/HTTPS downloads + BitTorrent (magnet & .torrent), one dark UI window.

**Architecture:** Node 26 ESM. `engine.js` owns all download state/logic behind a plain-object job API (Rust-portable boundary, option C); `server.js` is a thin localhost JSON API + static UI host; `public/index.html` polls jobs and updates rows in place.

**Tech Stack:** Node ≥22 stdlib (fetch, fs), `webtorrent@3.0.21` (only dependency). No framework, no CDN.

**Spec:** `.ai/SARAL_SOURCE_ANALYSIS.md` §3.1 (DM) + user addition 2026-12-26: BitTorrent feature. Design tokens: icon-system dark palette, DM accent `#0EA5E9`.

## Global Constraints
- Bind `127.0.0.1` only; POSTs require header `x-saral: 1` (cheap CSRF guard).
- No telemetry/ads/accounts. State persisted as JSON (atomic tmp+rename), not SQLite — shortcut until Rust port.
- Legal: downloads whatever the user provides; no bundled torrents/indexes.

## Review Focus
- Server ignores Range (200 instead of 206) on resume → restart that segment from 0, never append garbage.
- Pause mid-segment → saved offsets must match bytes actually written (persist after write).
- Filename from URL/Content-Disposition with `../`, illegal chars, or empty → sanitized fallback, never escapes folder.
- Wrong SHA-256 → job `error`, partial file kept, final name not produced.
- Torrent with no peers/trackers → stays `downloading` at 0%, never crashes or falsely completes.

---

### Task 1: Failing self-check (TDD red)

**Files:** Create `test/selfcheck.mjs`

**Interfaces:**
- Consumes: `DownloadManager` from `../engine.js` — `new DownloadManager({statePath, torrentClientOptions})`, `await init()`, `await addHttp({url,folder,sha256?})`, `await addTorrent({magnet,folder})`, `list()`, `pause(id)`, `resume(id)`, `await shutdown()`, public `client`.
- Produces: the contract Tasks 2–3 must satisfy.

- [ ] Write selfcheck: local range-capable fixture server (3 MB `/fixture.bin`, dribbled `/slow.bin`, 100 KB `/small.bin`); assert (a) segmented HTTP download byte-identical (sha256), (b) pause→`.saralpart` partial→resume→identical, (c) wrong sha256→`error`, (d) magnet torrent from a separate local WebTorrent seeder (explicit `addPeer`) completes with identical content.
- [ ] Run: `node test/selfcheck.mjs` → FAIL (`engine.js` missing).
- [ ] No commit (not a git repo).

### Task 2: Engine (`engine.js`)

**Files:** Create `engine.js`, `package.json`

**Interfaces:**
- Produces: `DownloadManager` as in Task 1; public job `{id,type,name,status,downloadedBytes,totalBytes,speed,etaSec,folder,path,peers,uploadSpeed,connections,error,createdAt,verified}`.

- [ ] HEAD probe (size, `Accept-Ranges`, disposition filename); sanitize filename; preallocate `<name>.saralpart` to full size when ranges supported.
- [ ] Segments: 8 if ≥16 MB & ranges, else 4 if ≥1 MB & ranges, else 1; min segment 256 KB. Per-segment positional writes via file handle; save state ≤1×/s and on pause/complete.
- [ ] Pause = abort controllers + await workers; resume re-requests `Range: bytes=<current>-<end>`; 200-on-resume ⇒ truncate segment restart.
- [ ] Complete ⇒ optional sha256 of part file ⇒ rename to final (unique-ify `name (1).ext`), status `completed`/`error`.
- [ ] Torrent: `client.add(magnet|buffer,{path:folder})`; persist magnet or saved `.torrent` buffer file; pause/resume/destroy; `peers`/`uploadSpeed` from torrent; done⇒`completed`.
- [ ] Speed ticker 500 ms per active job; `init()` reloads state, resumes jobs that were `downloading`, re-adds torrents (paused stays paused); `remove(id,{deleteFiles})`.
- [ ] Run selfcheck → PASS (all four asserts).

### Task 3: Server + UI

**Files:** Create `server.js`, `public/index.html`

**Interfaces:**
- Consumes: Task 2 API. Produces: `GET /api/jobs`, `POST /api/jobs {url|magnet,folder?,sha256?}`, `POST /api/jobs/torrent {torrentBase64,folder?}`, `POST /api/jobs/:id/pause|resume|open`, `DELETE /api/jobs/:id?deleteFiles=1`; UI at `/`.

- [ ] `server.js`: stdlib http, JSON body limit 64 MB (for .torrent base64), 127.0.0.1, `PORT` env or 4711, `x-saral` required on mutations, open-folder via `explorer /select,` (Windows only, guarded).
- [ ] `index.html`: dark tokens from icon system (`--bg:#141518;--panel:#1B1D22;--ink:#E8EAEE;--accent:#0EA5E9`), Segoe/Cascadia, add-form (link incl. magnet, folder, optional hash, .torrent file picker), keyed job rows updated in place every 1 s (focus-safe), progressbar roles, labelled controls, visible focus, empty/error states, DM svg icon from File 2.
- [ ] Smoke: start server, `GET /api/jobs` via selfcheck-style fetch, confirm 200 HTML.

### Task 4: Verify + record

- [ ] Run full selfcheck; start server; screenshot desktop 1440 + mobile 375 (browser), fix overflow/console errors, re-shoot.
- [ ] Write `README.md` (run instructions, shortcuts/limits); update `D:\project software\.ai\` (DECISIONS/TASK_QUEUE/PROJECT_STATE/ARCHITECTURE).
