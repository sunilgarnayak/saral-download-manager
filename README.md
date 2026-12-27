# Saral Download Manager

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Segmented, resumable HTTP downloads + BitTorrent (magnet links and `.torrent` files) in a desktop app.
No account, no ads, no telemetry. The engine is bound to `127.0.0.1` only.

> Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by
> [SignPath Foundation](https://signpath.org/).

## Run

Requires Node.js ≥ 22.

```powershell
cd "D:\project software\saral-download-manager"
npm install
npm start          # Electron desktop window (native shell, tray, single instance)
npm run server     # engine + browser UI only: http://127.0.0.1:4711/
```

Packaged build: `release\Saral Download Manager\Saral Download Manager.exe` (portable folder).
Installer: `release\Saral Download Manager Setup.exe`, also copied to the Desktop as
`Saral Download Manager Setup.exe`. It installs per-user (no admin) into
`%LOCALAPPDATA%\Programs\Saral Download Manager`, adds Desktop and Start Menu shortcuts, registers an
uninstaller, and offers to launch the app. Rebuild with `npm run package` then `npm run installer`
(NSIS at `C:\Program Files (x86)\NSIS\makensis.exe`); the installer is unsigned, so SmartScreen may warn.

> Native-module note: WebTorrent needs install scripts (`node-datachannel`,
> `utp-native`, …). If this npm blocks them and torrent errors with
> `Cannot find module ... node_datachannel.node`, run:
> `npm install-scripts approve node-datachannel utp-native bufferutil utf-8-validate`
> then `npm install` and `npm rebuild node-datachannel utp-native bufferutil utf-8-validate`.

Environment: `PORT` (default `4711`), `SARAL_STATE` (state file path, default `data\state.json`).

## Features

- **HTTP/HTTPS:** paste a link (or several, one per line) → filename/size detected; file split into
  parallel byte-range segments (configurable 1–16, default 4; capped by size), written at exact
  offsets into a `.saralpart` file. Pause/resume anywhere, resumes after restart.
  - Sends `If-Range` with the stored `ETag` / `Last-Modified`; validates `Content-Range` and total
    size; retries transient errors with backoff and honours `Retry-After`.
  - If a server ignores ranges (or the file changed), falls back to one clean connection rather than
    corrupting the file. Segment writes are capped to their byte range.
  - Optional SHA-256: the finished file is verified before it is renamed into place (mismatch = error,
    partial kept).
- **Queue + limits:** simultaneous active downloads (1–10) with a waiting queue, and a global speed
  limit in KB/s (0 = unlimited). Settings persist in the state file.
- **BitTorrent:** paste a magnet link, choose a `.torrent` file, or drop it on the window. Files land in
  `<folder>\<torrent name>\` (single-file torrents directly in `<folder>`). Shows peers, upload speed,
  ratio and info hash; pause/resume/remove; magnets and `.torrent` files persist across restarts.
- **UI:** Apple-clear × Airbnb-warm redesign — self-hosted Inter + Plus Jakarta Sans, warm neutral
  canvas (true-black dark mode), frosted sidebar island and top-bar pill cluster, big tight-tracked
  "Downloads" hero, bento overview (accent-gradient Active card, Completed progress bar, Data
  received), pill composer with gradient Download button, tinted file-kind job cards, gradient-ring
  details drawer, grouped settings, light / dark / system themes. Six accent gradients — Azure,
  Lagoon, Sage, Amber, Coral, Slate — are saved and cross-fade live when picked. Live throughput chart
  in the sidebar; per-segment progress map; search, filter, sort; multi-link add; clipboard paste;
  drag-and-drop links or `.torrent` files; toasts; confirm-before-delete with a keep/delete file
  choice. Save-folder fields are read-only Browse pickers (native folder dialog in the desktop app).
  Sidebar counts appear only when non-zero. Icons: **Saral's flat icon pack** (solid colour tiles
  with white glyphs — Video, Documents, Archives, Audio, Images, Installers, Torrents, Cloud, Speed
  Boost, Queue, Completed, Settings) is used for job-kind tiles, Sources, Completed, Speed limit,
  Settings and the empty state; **Phosphor Icons** (MIT) supply the pure UI controls (search, pause,
  close, chevrons, copy, folder…). The brand logo (navy tile with the S-download mark) is used for
  the sidebar mark, favicon, window/taskbar icon, tray, installer, shortcuts and the exe icon. The
  desktop window fuses its title bar into the glass top bar: native minimize/maximize/close controls
  overlay the top-right corner with theme-synced glyphs.
- **Accessibility:** native dialogs with focus trap, labelled icon buttons and progressbars, visible
  focus rings, WCAG AA contrast, `prefers-reduced-motion`, 44px coarse-pointer targets, responsive
  from 320px up.
- **Keyboard:** press `n` (outside a field) to jump to the composer, `/` to search, `Esc` to clear
  search / close the sidebar, dialogs and drawer.

## Browser extension

The capture extension lives in `extension/unpacked/` (MV3, built by `npm run extension`) and is bundled
into the packaged app. On every app start the desktop shell copies it into the **Saral Browser** profile
(`%APPDATA%\Saral Browser\extensions\saral-capture`) and registers it in `extensions.json`, bound to
the live engine endpoint (`config.json`), so Saral Browser loads it on next start — no user action.

**Chrome, Edge and Brave** refuse to let any app or installer add a local unpacked extension silently
(only a Chrome Web Store / Edge Add-ons listing, or an admin-managed force-install policy, can do that).
Settings → Browser extension therefore shows one clean row per browser detected on the device
(Saral Browser, Chrome, Edge, Brave) with its live state:

- **Installed** — Saral Browser is filled in automatically; for Chrome/Edge/Brave the app checks each
  profile’s `Secure Preferences` / `Preferences` and `Extensions\<id>` folder (unpacked id = first
  16 bytes of SHA-256 of the UTF-16LE folder path) so the row flips to Installed on its own.
- **Add to Chrome / Edge / Brave** — the user’s click is the permission: the app copies the bundled
  folder path to the clipboard, opens the browser, and reveals a three-step guide (go to
  `chrome://extensions`, switch on Developer mode, Load unpacked → paste → Enter). While the settings
  dialog is open the app polls every 2.5 s and marks the browser Installed as soon as the browser
  writes the extension to its profile.

No endpoint, version, or path text is shown in the panel anymore; only the two copy buttons inside
the guide (`Copy extensions address`, `Copy folder path`).

The popup adds the current tab’s URL/magnet or a pasted link; right-click “Download with Saral” on links
and media sends them to the desktop app. Magnet links and direct file downloads are intercepted and
handed to Saral; YouTube watch pages get a “Download video” button directly below the description
(1080p/720p/480p/360p/240p H.264 + M4A via InnerTube clients; separate tracks are merged by the
bundled FFmpeg, muxed 360p is remuxed to clean MP4) and Instagram posts / reels get a download button
for photos and videos. Every request uses the local `x-saral: 1` guard. YouTube may refuse direct
streams for some videos (the menu then says so); selectors/streams may change over time.

## Settings (UI → Settings, or `GET/PATCH /api/settings`)

| Key | Default | Meaning |
|---|---|---|
| `maxConnections` | `4` | Parallel byte-range connections per HTTP download (1–16) |
| `maxConcurrent` | `3` | Simultaneous active downloads; extras wait in a queue (1–10) |
| `speedLimitKbps` | `0` | Global download speed limit in KB/s; `0` is unlimited |
| `defaultFolder` | `null` | Default save folder; `null` uses the system Downloads folder |
| `accent` | `azure` | Accent gradient: `azure`, `lagoon`, `sage`, `amber`, `rose` (shown as Coral), `slate` |

## Test

```powershell
npm test            # engine self-check + API contract + extension manifest/content-script checks
npm run test:desktop  # Electron dev shell + packaged exe smoke (needs a desktop session)
```

Self-check (`test/selfcheck.mjs`) uses a local fixture server plus a local torrent seed/leech pair and
asserts byte-identical results for: segmented HTTP, pause→resume, SHA-256 rejection, magnet transfer,
queue + `pauseAll`/`resumeAll`, settings clamp + `maxConnections` + effective speed limit,
range-ignored fallback, serialized concurrent saves, and unique names for concurrent same-name jobs.
No internet needed.

## Layout / shortcuts

- `engine.js` — all download logic (HTTP segments, queue, limiter, torrents, JSON state). This is the
  Rust-portable boundary: `server.js` only adapts it to HTTP JSON.
- `server.js` — localhost API (`/api/jobs…`, `/api/settings`), requires `x-saral: 1` on mutations;
  serves `/icon.svg` and the self-hosted woff2 fonts from `public/fonts/`.
- `public/index.html` — the whole UI (single file, no build step; updates rows in place).
- `public/fonts/` — `inter-latin.woff2` + `jakarta-latin.woff2` (OFL, self-hosted; no CDN, offline).
- `assets/icons/phosphor/` — vendored Phosphor Icons sources (MIT) for UI controls;
  `assets/icons/saral-pack.json` — Saral's 12-icon flat pack (user-provided). `scripts/build-icons.mjs`
  (`npm run sprite`) regenerates the inline sprite in `public/index.html` from both.
- `assets/brand/logo.png` — 512px logo master (transparent corners) derived from
  `logo-source.png`; `public/logo.png` is the 192px copy served at `/logo.png`.
- `scripts/icon-worker.cjs` — Electron helper that resizes the logo; `scripts/make-icon.mjs` writes
  `build/icon.png`, `tray.png`, `icon-16…256.png`, `icon.ico` and `icon.svg`.
- `tools/rcedit-x64.exe` — optional; `scripts/package.mjs` uses it to embed `icon.ico` into the
  packaged exe (otherwise the exe file icon stays Electron's while window/tray/shortcuts show the logo).
- `installer/installer.nsi` — NSIS installer script (per-user, shortcuts, uninstaller registry keys).
- `desktop/main.js` — Electron shell: frameless-on-Windows window with `titleBarOverlay` native
  controls fused into the UI (theme-synced glyph colour), bounds persistence, tray, single-instance
  lock, engine child-process lifecycle, external-link guard. `desktop/preload.cjs` exposes only a
  tiny metadata bridge (app info, folder picker, title-bar theme).
- `scripts/make-icon.mjs` — generates `build/icon.svg`, `icon.png`, `tray.png` (no external tools).
- `scripts/package.mjs` — builds the portable `release/Saral Download Manager/` folder from the
  installed Electron binary and the bundled engine; no code signing yet.
- `extension/` - capture extension source (`src.mjs`) + built `unpacked/`; `scripts/build-extension.mjs`
  builds it and `desktop/browser-extensions.mjs` installs it into Saral Browser on app start and
  reports per-browser state for Chrome/Edge/Brave. `scripts/build-crx.mjs` packs a signed CRX3 into
  `extension/dist/` from `extension/key.pem` (id `kmhifcppdfkehnacjcmhfhleejenjmnl`) for a future
  store or enterprise-policy release; it is not packaged into the app.
- `release/` is generated output and can be deleted/rebuilt at any time.

Deliberate shortcuts (see `.ai/DECISIONS.md`): JSON state instead of SQLite, polling (0.8 s while
active, 2.5 s idle) instead of push, no transfer scheduler yet, HTTP(S) + BitTorrent only (no FTP),
no auto-update. Only download content you have the right to download.

## Android app (Google Play)

A native Kotlin app lives in `android/` (`com.saral.downloadmanager`, Android 10+, Material 3,
light/dark, phones / tablets / foldables). It mirrors the desktop app's "warm precision" UI: Inter +
Plus Jakarta Sans, azure accent, bento overview, inline composer card and segmented progress job cards
(see [android/FONT-LICENSES.md](android/FONT-LICENSES.md) and the emulator captures in
[docs/screenshots/android](docs/screenshots/android)). HTTP(S) downloads by URL with up to 4
parallel range segments and resume, foreground-service progress notifications,
pause/resume/retry/remove, files saved to `Downloads/Saral` via MediaStore. No account, no ads, no
analytics.

Since v1.1.0 the app also handles **BitTorrent magnet links**: tapping a `magnet:` link in Chrome
(Android shows the link chooser, pick Saral once) or pasting it into the composer starts a real
BitTorrent download with libtorrent4j (v1/v2 info hashes, hex or base32, TCP). The row shows peers
and speed; a finished torrent lands in `Downloads/Saral` (single file) or
`Downloads/Saral/<torrent name>/…` (multi-file). Pause/resume, force-stop resume, remove and
duplicate handling work the same as for web downloads; torrent downloads need a tracker or peer
reachable from the phone. Captures: `magnet-downloading*.png`, `magnet-paused*.png`,
`magnet-done-*.png` in [docs/screenshots/android](docs/screenshots/android). YouTube capture stays
desktop-only (Play policy).

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.10002-hotspot"   # any JDK 17+
cd android
.\gradlew.bat --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:bundleRelease
```

The release bundle is `android/app/build/outputs/bundle/release/app-release.aab`. CI
(`.github/workflows/android-release.yml`) builds it on every `v*` tag and signs it when the
`ANDROID_KEYSTORE_*` secrets exist. Play Console steps (upload key, data safety, privacy policy,
listing assets, testing): [docs/GOOGLE_PLAY.md](docs/GOOGLE_PLAY.md) and
[docs/PRIVACY.md](docs/PRIVACY.md).

## License

[MIT](LICENSE). Third-party components keep their own licenses: Electron (MIT), WebTorrent (MIT),
Inter + Plus Jakarta Sans (OFL), Phosphor Icons (MIT), rcedit (MIT), libtorrent4j (MIT) with
libtorrent (BSD-3-Clause) on Android, and the static FFmpeg build downloaded by the build script
(GPL, not stored in the repository).

## Code signing (open-source, free via SignPath Foundation)

Local `npm run installer` builds an unsigned installer. The public CI workflow
`.github/workflows/windows-installer.yml` builds the same installer on a clean Windows runner and,
once the project has been accepted by [SignPath Foundation](https://signpath.org/foundation), signs
it with a publicly trusted certificate at no cost. Signing is skipped automatically until the
`SIGNPATH_API_TOKEN` secret exists. Step-by-step instructions: [docs/SIGNPATH.md](docs/SIGNPATH.md).

The workflow pins its build inputs: FFmpeg (`b6.1.1`) and rcedit (`v2.0.0`) are downloaded and
checked against fixed SHA-256 hashes; `extension/key.pem` (the CRX signing key) is never published.
