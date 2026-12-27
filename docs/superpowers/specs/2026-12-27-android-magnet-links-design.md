# Android app — magnet links from Chrome (design)

Status: approved approach (2026-12-27). Builds on
[2026-12-27-android-download-manager-design.md](2026-12-27-android-download-manager-design.md).

## Intent

Tapping a `magnet:?…` link in Chrome on Android should open Saral Download Manager and start
that download, the way clicking a magnet on desktop adds it to Saral. Today the Android app
accepts only `http(s)` URLs: nothing registers the `magnet:` scheme, and the engine has no
BitTorrent code (v1 excluded it).

## Goals

- Chrome (and any browser) hands `magnet:` links to Saral through a normal `VIEW` intent.
- The link becomes a job immediately: the app opens, the job appears at the top of the list,
  downloads over BitTorrent, saves under `Downloads/Saral`, and uses the same cards, progress
  bar, speed/ETA meta, status pills, notification, pause/resume/retry/remove.
- The composer accepts pasted `magnet:?` links; text containing a magnet link shared to Saral
  prefills the composer (as http links do today).
- Re-opening the same magnet does not create a second job.
- The job card shows the desktop torrents pack tile (`--pack-torrents`, the `i-pack-torrents`
  glyph from `public/index.html`).

## Non-goals

- `.torrent` file opening or a torrent-file picker (magnet links only).
- Choosing individual files inside a torrent (everything is downloaded).
- Seeding after completion (the desktop client keeps running; Android stops the torrent once the
  files are saved).
- Rate limits, sequential download, streaming, DHT/tracker settings UI.

## Constraints

- libtorrent4j `2.1.0-39` (MIT): `org.libtorrent4j:libtorrent4j` plus one native jar per ABI
  (`-android-arm64`, `-android-arm`; `-android-x86_64` for the emulator). Native code adds APK
  size and must be measured on the real build.
- `SessionManager` uses libtorrent's own threads; `start()`/`stop()` block and must not run on
  the main thread.
- Saved files go through MediaStore Downloads with `RELATIVE_PATH = Download/Saral[/<torrent>]`.
- Release build keeps `isMinifyEnabled = false`, so no ProGuard rules are needed.

## Approaches

- **A. libtorrent4j (chosen)** — JNI bindings of libtorrent, the engine LibreTorrent ships.
  Magnet, DHT, trackers, PEX and metadata exchange are proven. Cost: native code per ABI and a
  bigger APK.
- **B. Hand-written Kotlin BitTorrent client** — no native code, but DHT, peer wire protocol,
  metadata exchange and piece verification are a large, risky surface for one screen.
- **C. Register `magnet:` only and forward to another installed client** — not what was asked.

The user picked A ("Do the best").

## Design

### 1. Link intake

- `AndroidManifest.xml`: a `VIEW` + `DEFAULT` + `BROWSABLE` intent filter with
  `<data android:scheme="magnet" />` on `MainActivity`. `launchMode="singleTask"` means a link
  tapped while the app is open arrives in `onNewIntent`.
- `MainActivity.handleIntent()`:
  - `ACTION_VIEW` with a `magnet:` URI → `engine.addMagnet(uri)`, request the notification
    permission, toast "Magnet added to downloads" (desktop wording). An existing job for the
    same info hash is reused (resumed if paused or failed) — no duplicate row.
  - `ACTION_SEND` text → extract the first link (`magnet:?…` or `http(s)://…`) and prefill the
    composer, unchanged.
- `Format`:
  - `normalizeMagnet(raw)`: trims; needs `magnet:?` with `xt=urn:btih:` (40 hex or 32 base32)
    or `xt=urn:btmh:`; returns the trimmed URI or null.
  - `magnetInfoHash(magnet)`: lowercased 40-hex v1 hash (base32 decoded) or the `btmh:` value,
    used as the dedupe key.
  - `normalizeLink(raw)`: the magnet when `normalizeMagnet` passes, else `normalizeUrl`.
  - `extractUrl(text)`: first `magnet:?…` or `https?://…`, trailing punctuation trimmed.
  - Composer: validates with `normalizeLink`; hint "https://… or magnet:?…" (desktop
    placeholder); error "Enter a valid http://, https:// or magnet:? link.".

### 2. Job model (`DownloadJob.kt`)

- `enum class JobKind { HTTP, TORRENT }`, serialized as `"kind"` (missing → `HTTP`, so existing
  `jobs.json` files load unchanged).
- New fields: `kind: JobKind = HTTP`, `infoHash: String? = null` (persisted), `peers: Int = 0`
  (live only, not persisted).
- `url` holds the magnet URI. `name` starts as the magnet's `dn` (sanitized) or "Magnet
  download"; the real name replaces it when metadata arrives.

### 3. Torrent engine

`TorrentClient.kt` — a thin libtorrent4j wrapper, thread-safe, no Android UI knowledge:

- One `SessionManager`, started lazily on the first torrent add, stopped when no torrent job is
  active (paused jobs stay listed; resuming re-adds the magnet with the same save folder and
  libtorrent re-verifies the pieces already on disk).
- `add(jobId, magnet, saveDir): Boolean` — `session.download(magnet, saveDir,
  TorrentFlags.AUTO_MANAGED)`; an `ADD_TORRENT` alert maps the handle's info hash to `jobId`
  (key precomputed from `AddTorrentParams.parseMagnetUri(magnet).infoHashes.getBest().toHex()`);
  an unparsable magnet returns false.
- `pause(jobId)`, `resume(jobId): Boolean` (false when there is no live handle, so the caller
  re-adds), `remove(jobId)` (`session.remove(handle)`, caller deletes the folder),
  `status(jobId): TorrentStatus?`, `stop()`.

`DownloadEngine`:

- `addMagnet(raw): String?` — normalize, dedupe by `infoHash`, prepend a `TORRENT` job in
  `DOWNLOADING`, persist, `start(id)`.
- `start` / `pause` / `remove` branch on `job.kind`; save folder is
  `filesDir/torrents/<id>`.
- A ticker coroutine runs while any torrent job is active; every 600 ms it reads
  `handle.status()` for each active torrent job:
  - no metadata yet → `done = 0`, `total = -1`, `speed = 0`;
  - metadata → `name = status.name()`, `total = totalWanted()`, `done = totalWantedDone()`,
    `speed = downloadRate()`, `peers = numPeers()`;
  - `isFinished()` → finish once: copy every file from the save folder into MediaStore under
    `Download/Saral` (+ the torrent's relative folders), first saved URI becomes `job.uri`,
    remove the handle (stop seeding), delete the save folder, mark `DONE`, send the done
    notification;
  - `errorCode().isError()` → `FAILED` with "This magnet link couldn't be downloaded. Try
    again.".
- No metadata timeout: libtorrent keeps searching DHT/trackers like any BitTorrent client; the
  card shows "Looking for peers…" until metadata arrives.
- `DownloadService` notifications need no changes: they already follow active jobs.

### 4. UI

- `DownloadAdapter`: `kind == TORRENT` → torrents pack tile; meta line:
  - downloading, no metadata: "Looking for peers…";
  - downloading with metadata: same items as HTTP (`X of Y · P% · speed · ETA`) and "N peers"
    (plurals, NBSP between number and unit) instead of "N connections";
  - paused: as HTTP, plus "N peers" only when `peers > 0`;
  - done / failed: as HTTP.
- `SegmentedProgressView` already falls back to a single bar when `segments` is empty.
- Tokens: `pack_torrents` `#1E3A8A` light / `#3550B0` night (desktop values; white glyph stays
  above 3:1). `ic_pack_torrents.xml` vector from the desktop `i-pack-torrents` path.
- New strings: `magnet_added`, `status_finding_peers`, `meta_peers` plurals; updated
  `error_invalid_url`, `url_hint`.

### 5. Build

- `app/build.gradle.kts`: `implementation` for `libtorrent4j`, `libtorrent4j-android-arm64`,
  `libtorrent4j-android-arm`; `debugImplementation` for `libtorrent4j-android-x86_64` so the
  emulator runs it without shipping x86_64 in release.
- Verify the APK actually contains `lib/<abi>/libtorrent4j.so` after `assembleDebug`
  (libtorrent4j ships native jars with a `lib/<abi>/` layout; if AGP does not package it, that
  is fixed in the build file rather than by committing `.so` files).

## Left to the builder

- Handle lookup if `InfoHash.getBest()` is absent for some magnet (fallback: match on
  `handle.infoHash()` from alerts only).
- Exact wording of the torrent error line; keep it one short sentence.
- Whether the ticker lives in `TorrentClient` or `DownloadEngine`; keep all job-state writes in
  `DownloadEngine`.

## Verification

- JVM unit tests: `normalizeMagnet` (hex, base32, v2, rejects), `magnetInfoHash` base32
  decoding, `extractUrl` (magnet first, http, trailing punctuation), `normalizeLink`, job JSON
  round-trip with `kind`/`infoHash` and legacy JSON without them.
- Build: `:app:testDebugUnitTest :app:assembleDebug :app:bundleRelease` exit 0; APK lists
  `libtorrent4j.so` for the expected ABIs; measure APK size delta.
- Emulator `saral_phone` (x86_64 debug APK): a local WebTorrent seeder in the QA folder; launch
  with the same intent Chrome sends (`am start -a android.intent.action.VIEW -d
  "magnet:?…&x.pe=10.0.2.2:<port>"` with no component) → resolves to MainActivity; job appears,
  metadata arrives, progress/speed/peers tick, job completes, file in `Downloads/Saral` has the
  same SHA-256 as the seeded file. Pause/resume, resume after app restart, duplicate magnet →
  one job, invalid link error. Screenshot torrent downloading and done (light and dark).
- Contrast check for `pack_torrents` with the white glyph in both themes.
