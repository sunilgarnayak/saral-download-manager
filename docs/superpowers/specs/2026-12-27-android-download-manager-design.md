# Saral Download Manager for Android — design

Date: 2026-12-27
Status: approved in chat (user picked "Download Manager native app" MVP: add HTTP download by URL, job list, notifications)

## Intent

An Android version of Saral Download Manager that can be listed on Google Play: paste a link, the app
downloads it with parallel connections, keeps going in the background, and puts the finished file in
`Downloads/Saral`.

## Scope (v1)

- Add an HTTP(S) download by URL (inline composer card prefilled from the clipboard or from a shared text link).
- Up to 4 parallel range requests per file, resume after pause / process death, single-stream fallback.
- Foreground service + progress notification; completion and failure notifications.
- Job list: progress, speed, ETA, pause/resume/retry, remove, open finished file.
- Save to `Downloads/Saral` through MediaStore (no storage permission, minSdk 29).
- Signed Android App Bundle (`bundleRelease`) + GitHub Actions workflow + Play submission checklist.

## Non-goals (v1)

- BitTorrent / magnet links and YouTube capture. The desktop engine has them; Android v1 does not.
  YouTube downloaders violate the YouTube Terms of Service and are removed from Google Play; torrent
  support is deferred until it can be vetted against Play policy.
- Accounts, cloud sync, browser extension, scheduling.

## Approaches considered

1. **Native Kotlin app with an Android HTTP engine (picked).** Material 3 views, Kotlin coroutines,
   `HttpURLConnection`, MediaStore. Small APK, no native libraries, Play-policy-safe.
2. Reuse the desktop Node engine on Android — not viable: Node/BitTorrent/FFmpeg stack does not run in
   an Android app sandbox.
3. WebView wrapper of the desktop UI — the desktop UI talks to a local Node server; wrapping it still
   leaves the engine missing on-device.

## How it is built

- Module `android/` in this repo. AGP 8.13.2, Gradle 8.14.9, Kotlin 2.3.21, compileSdk/targetSdk 36,
  minSdk 29. Package `com.saral.downloadmanager`.
- **Desktop parity ("warm precision" on Android).** Material 3 DayNight structure with the desktop
  app's design tokens ported to resources: canvas `#F5F5F7` / `#000000` with a soft azure aura,
  pure-surface cards `#FFFFFF` / `#1C1C1E` with hairline strokes and 1–2dp soft shadows
  (`elevationOverlayEnabled=false`), ink `#1D1D1F`…`#6E6E73` / `#F5F5F7`…`#98989D`, brand azure
  `#0071E3` / `#0A84FF`, semantic ok/err/neutral pairs, pack-tile colours, pill buttons, 20–28dp card
  radii. Type: Inter (400–700) for UI, Plus Jakarta Sans (700) for display and numbers, bundled as
  static Latin TTFs (`android/FONT-LICENSES.md`, SIL OFL 1.1). No dynamic colour. Phosphor icons
  converted from `assets/icons/phosphor`, same family as the desktop app; brand mark `ic_brand.png`.
- Screen structure mirrors the desktop overview: brand lockup, "Downloads" hero + subtitle, bento
  overview (accent Active card + Idle/n running pill, Completed with done bar, Data received), the
  composer card (azure lead circle, borderless URL field, paste button, full-width Download pill,
  inline error line), "Your downloads" + count chip, job cards (pack tile, title, status pill, 4-chunk
  segmented progress, meta line with strong speed/percent, 48dp pause/retry/remove icons), empty card
  with CTA, local-only footer. The old add dialog is gone: the composer is the only add surface.
- State: `DownloadEngine` (application-scoped) owns `StateFlow<List<DownloadJob>>`; persisted to
  `filesDir/jobs.json` (atomic write). Partial data in `filesDir/partials/<id>.part`, written by
  `RandomAccessFile` at each segment's offset.
- Resume: segments store `start/end/done`; resume sends `Range` + `If-Range` with the stored ETag and
  validates the `Content-Range` start. Servers that ignore ranges fall back to a single stream and
  restart from zero on resume (recorded limit).
- `DownloadService` is a `dataSync` foreground service that collects engine state and updates the
  notification; it stops itself when no job is active. Android 15+ caps `dataSync` at 6 hours per run.
- No analytics, no accounts, no ads: the Play Data safety form is "no data collected".

## Adaptive layout (all screen sizes)

- **Window size classes by resource qualifiers** (no device checks, no extra dependency; the activity
  recreates on size/orientation/multi-window change and Android picks the matching resources):
  - `< 600dp` (phones): one scrolling `RecyclerView` (`ConcatAdapter`: header, jobs, footer), 16dp
    gutter. An extended FAB "New download" appears once the composer card scrolls off the top and
    scrolls back to it, focusing the field and raising the keyboard; hidden while the composer is
    visible (decided from the composer card's real window position, not the list's scroll estimate).
  - `600–839dp` (tablets portrait, foldable inner screens): same single column centred and capped at
    640dp (`R.dimen.content_max_width`), 24dp gutter.
  - `840dp+` (tablets landscape, foldable unfolded, `layout-w840dp`): two panes inside a rounded
    panel — the composer/overview panel sits on the start side and the downloads list fills the end
    side; no FAB. Shared-link intents and clipboard pre-fill target the inline field.
- **Insets**: `enableEdgeToEdge()` + one listener on the root applies status bar, navigation bar,
  display cutout and IME insets; text fields stay above the keyboard (`adjustResize`).
- **Type**: Inter / Plus Jakarta Sans in `sp` throughout (display 34sp Jakarta bold, section 20sp,
  job title 15.5sp semibold, meta 13sp with `tnum`, inputs 16sp). Numbers use tabular figures; unit
  and count tokens are joined with non-breaking spaces so meta lines break only between `·` items.
  Header grows/wraps instead of clipping at 200% font scale.
- **RTL**: start/end everywhere; composer, cards, pills and two-pane order flip with the layout
  direction. English copy in start-gravity full-width text follows the paragraph direction (standard
  Android behaviour), so the hero stays left-aligned while the brand block moves to the right.
- **Dark theme**: `values-night` palette; both themes verified for AA text contrast.
- **List updates**: `DiffUtil` with stable ids, no item animator, so 400–500 ms progress ticks only
  rebind changed rows and do not disturb scroll or pressed states.

## Verification

- JVM unit tests for pure helpers (`Format`, URL/filename parsing).
- `:app:assembleRelease` + `:app:bundleRelease`, inspected with `aapt2 dump badging` and `keytool`.
- Rendered UI needs an emulator or device; if neither is available this is stated, not claimed.
