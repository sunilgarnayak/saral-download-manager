# Android Magnet Links Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tapping a `magnet:?` link in Chrome opens Saral and downloads the torrent to `Downloads/Saral` through the existing job list, cards and notifications.

**Architecture:** Keep the existing job list, `DownloadEngine` and `DownloadService`; add a thin `TorrentClient` around libtorrent4j (`SessionManager`) that `DownloadEngine` ticks from a coroutine like an HTTP job. A new `VIEW` intent filter on `MainActivity` turns `magnet:` links into torrent jobs; the composer and share sheet accept magnets through the same `Format` helpers.

**Tech Stack:** Kotlin, Material 3 XML views, kotlinx-coroutines, libtorrent4j `2.1.0-39` (JNI), JUnit 4.

**Spec:** `docs/superpowers/specs/2026-12-27-android-magnet-links-design.md`

## Global Constraints

- libtorrent4j version `2.1.0-39`; release build keeps `isMinifyEnabled = false`; `minSdk 29`, `compileSdk/targetSdk 36`.
- All job-state writes stay in `DownloadEngine`; `TorrentClient` has no Android UI knowledge.
- Blocking libtorrent calls (`start`, `add`, `stop`) run on `Dispatchers.IO`, never the main thread.
- Saved files: `MediaStore` Downloads, `RELATIVE_PATH` starts `Download/Saral`.
- Copy strings exactly as the spec pins them: toast `Magnet added to downloads`, hint `https://… or magnet:?…`, error `Enter a valid http://, https:// or magnet:? link.`, metadata-less status `Looking for peers…`, default name `Magnet download`.
- New colour tokens: `pack_torrents` `#1E3A8A` (light), `#3550B0` (night) — white glyph must stay ≥ 3:1.
- Existing `jobs.json` files without `kind` load as HTTP jobs unchanged.

## Review Focus

1. Same info hash tapped twice (different case, hex vs base32, `dn` differs) → one job, existing job resumed if paused/failed.
2. Process restart with a torrent mid-download → row shows PAUSED; resume re-adds the magnet to the same folder and completes.
3. Malformed magnet (`xt` missing or bad length) → composer inline error / `addMagnet` returns null; magnet libtorrent rejects at add → job FAILED with one short sentence, no crash.
4. Multi-file torrent with nested folders → files land under `Download/Saral/<top folder>/<sub path>`; single-file torrent → `Download/Saral/<file>`.
5. Torrent file names containing `..` or `/` → sanitized, nothing written outside the job folder or `Downloads/Saral`.

---

### Task 1: Magnet parsing helpers

**Files:**
- Modify: `android/app/src/main/java/com/saral/downloadmanager/Format.kt`
- Test: `android/app/src/test/java/com/saral/downloadmanager/FormatTest.kt`

**Interfaces:**
- Produces (`Format` object):
  - `fun normalizeMagnet(raw: String): String?`
  - `fun magnetInfoHash(magnet: String): String?`
  - `fun magnetName(magnet: String): String?`
  - `fun normalizeLink(raw: String): String?`
  - `fun extractUrl(text: String?): String?` (existing signature; now also finds `magnet:?`)
- Rules:
  - `normalizeMagnet`: trimmed text must start with `magnet:?` (case-insensitive). Split the query on `&`; URL-decode each `name=value` pair; a pair counts when `name == "xt"` and value is `urn:btih:<40 hex>` (case-insensitive), `urn:btih:<32 base32 A-Z2-7>` or `urn:btmh:1220<64 hex>`. Returns the trimmed URI when at least one counts, else null.
  - `magnetInfoHash`: first counting `xt` in URI order → lowercase 40-hex (base32 decoded to 20 bytes) or lowercase 64-hex for `btmh`. Null otherwise.
  - `magnetName`: decoded `dn` parameter (first one), passed through `sanitizeFileName`; null when absent/blank.
  - `normalizeLink`: `normalizeMagnet(raw) ?: normalizeUrl(raw)`.
  - `extractUrl`: first occurrence of `magnet:\?[^\s"'<>]+` or `https?://\S+` in the text (whichever starts earlier), trailing `.,)]"';` trimmed.

- [ ] **Step 1: Write the failing tests** in `FormatTest.kt`

```kotlin
@Test fun magnetHexAndBase32Normalize() {
    val hex = "magnet:?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01&dn=Sample%20File"
    assertEquals(hex, Format.normalizeMagnet("  $hex "))
    assertEquals("abcdef0123456789abcdef0123456789abcdef01", Format.magnetInfoHash(hex))
    assertEquals("Sample File", Format.magnetName(hex))
    val b32 = "magnet:?xt=urn:btih:GAYTEMZUGU3DOOBZMFRGGZDFMZTWQ2LK"
    assertEquals("303132333435363738396162636465666768696a", Format.magnetInfoHash(b32))
}
@Test fun magnetV2AndEncodedXt() {
    val v2 = "magnet:?xt=urn%3Abtmh%3A1220" + "ab".repeat(32)
    assertEquals("ab".repeat(32), Format.magnetInfoHash(v2))
    assertNotNull(Format.normalizeMagnet(v2))
}
@Test fun magnetRejectsBadInput() {
    assertNull(Format.normalizeMagnet("magnet:?dn=onlyname"))
    assertNull(Format.normalizeMagnet("magnet:?xt=urn:btih:12345"))
    assertNull(Format.normalizeMagnet("http://example.com/a.torrent"))
    assertNull(Format.normalizeMagnet("magnet:?xt=urn:btih:" + "g".repeat(40)))
}
@Test fun extractUrlPrefersFirstLink() {
    assertEquals("magnet:?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        Format.extractUrl("Get it: magnet:?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01 (via https://example.com/x)."))
    assertEquals("https://example.com/x", Format.extractUrl("see https://example.com/x."))
    assertNull(Format.extractUrl("no links here"))
}
@Test fun normalizeLinkAcceptsBoth() {
    assertEquals("https://example.com/a", Format.normalizeLink("example.com/a"))
    assertEquals("magnet:?xt=urn:btih:" + "a".repeat(40), Format.normalizeLink("magnet:?xt=urn:btih:" + "a".repeat(40)))
    assertNull(Format.normalizeLink("magnet:?xt=urn:btih:short"))
}
```

- [ ] **Step 2: Run tests to verify they fail**

`cd android; gradlew.bat --console=plain --no-daemon :app:testDebugUnitTest --tests "com.saral.downloadmanager.FormatTest"` → compile error: `normalizeMagnet` unresolved.

- [ ] **Step 3: Implement the helpers in `Format.kt`**

Base32 decode: 32 chars × 5 bits = 20 bytes, `A-Z` → 0..25, `2-7` → 26..31. Query parsing: `substringAfter('?').split('&')`, each on the first `=`, name and value through `URLDecoder.decode(_, "UTF-8")` wrapped in runCatching; `xt` comparison scheme-free (`lowercase(Locale.US)`). Regex for `extractUrl`: `Regex("magnet:\\?[^\\s\"'<>]+|https?://\\S+")`, `find` returns the leftmost match.

- [ ] **Step 4: Run tests to verify they pass**

Same command → `BUILD SUCCESSFUL`; all `FormatTest` tests green.

- [ ] **Step 5: Commit**

```bash
git add android/app/src/main/java/com/saral/downloadmanager/Format.kt android/app/src/test/java/com/saral/downloadmanager/FormatTest.kt
git commit -m "Android: parse magnet links and pick them out of shared text"
```

---

### Task 2: Job model fields

**Files:**
- Modify: `android/app/src/main/java/com/saral/downloadmanager/DownloadJob.kt`
- Test: `android/app/src/test/java/com/saral/downloadmanager/DownloadJobTest.kt` (new)

**Interfaces:**
- Produces: `enum class JobKind { HTTP, TORRENT }`; `DownloadJob` gains `val kind: JobKind = JobKind.HTTP`, `val infoHash: String? = null`, `val peers: Int = 0` (not persisted).
- JSON: `"kind": kind.name` and `"infoHash": infoHash ?: JSONObject.NULL` written; on load missing/unknown `kind` → `HTTP`, missing `infoHash` → null. Existing fields unchanged.

- [ ] **Step 1: Write the failing test** in `DownloadJobTest.kt`

```kotlin
@Test fun torrentFieldsRoundTrip() {
    val job = DownloadJob(id = "1", url = "magnet:?xt=urn:btih:" + "a".repeat(40), name = "Magnet download",
        status = Status.PAUSED, kind = JobKind.TORRENT, infoHash = "a".repeat(40), peers = 3)
    val back = DownloadJob.fromJson(job.toJson())
    assertEquals(job.copy(peers = 0), back)
    assertEquals(JobKind.TORRENT, back.kind)
    assertEquals("a".repeat(40), back.infoHash)
}
@Test fun legacyJsonLoadsAsHttp() {
    val legacy = JSONObject().put("id", "1").put("url", "https://e.com/f.bin").put("name", "f.bin").put("status", "DONE")
    val job = DownloadJob.fromJson(legacy)
    assertEquals(JobKind.HTTP, job.kind)
    assertNull(job.infoHash)
    assertEquals(0, job.peers)
}
```

- [ ] **Step 2: Run it to verify it fails** — same test command → unresolved `JobKind` / `kind`.

- [ ] **Step 3: Add `JobKind` and the three fields + JSON mapping** in `DownloadJob.kt`.

- [ ] **Step 4: Run tests to verify they pass.**

- [ ] **Step 5: Commit**

```bash
git add android/app/src/main/java/com/saral/downloadmanager/DownloadJob.kt android/app/src/test/java/com/saral/downloadmanager/DownloadJobTest.kt
git commit -m "Android: download job kind and info hash fields"
```

---

### Task 3: libtorrent4j dependency and native packaging

**Files:**
- Modify: `android/app/build.gradle.kts`

**Interfaces:**
- Consumes: nothing.
- Produces: classes `org.libtorrent4j.*` on the compile classpath; native `libtorrent4j.so` per ABI packaged in the APK.

- [ ] **Step 1: Add dependencies and bump the version**

```kotlin
versionCode = 2
versionName = "1.1.0"
...
val libtorrent = "2.1.0-39"
implementation("org.libtorrent4j:libtorrent4j:$libtorrent")
implementation("org.libtorrent4j:libtorrent4j-android-arm64:$libtorrent")
implementation("org.libtorrent4j:libtorrent4j-android-arm:$libtorrent")
debugImplementation("org.libtorrent4j:libtorrent4j-android-x86_64:$libtorrent")
```

- [ ] **Step 2: Build debug and check the native library is in the APK**

Run: `gradlew.bat --console=plain --no-daemon :app:assembleDebug` then `jar tf android/app/build/outputs/apk/debug/app-debug.apk | Select-String libtorrent4j.so`.
Expected: `lib/x86_64/libtorrent4j.so` listed. If `lib/…` from a jar is not packaged automatically, set `packaging { jniLibs { useLegacyPackaging = true } }`? No — first try `packaging { jniLibs { pickFirsts += "**/libtorrent4j.so" } }`; if the jar layout is ignored, copy the extraction path `configurations` task is overkill — instead add `sourceSets["main"].jniLibs.srcDirs` pointing at an extracted dir via a Gradle `Sync` task; decide only if the check fails. Also run `:app:bundleRelease` and check the AAB contains `lib/arm64-v8a/libtorrent4j.so` and `lib/armeabi-v7a/libtorrent4j.so` and no x86_64 (`unzip -l app-release.aab | Select-String libtorrent4j.so`).

- [ ] **Step 3: Commit**

```bash
git add android/app/build.gradle.kts
git commit -m "Android: add libtorrent4j engine dependency (v1.1.0)"
```

---

### Task 4: `TorrentClient` wrapper

**Files:**
- Create: `android/app/src/main/java/com/saral/downloadmanager/TorrentClient.kt`

**Interfaces:**
- Produces: `class TorrentClient` with
  - `@Synchronized fun add(jobId: String, magnet: String, saveDir: File): Boolean` — starts the session lazily (`SessionManager().also { it.start(SessionParams()) }`), parses with `AddTorrentParams.parseMagnetUri(magnet)` (failure → `false`), calls `session.download(magnet, saveDir, TorrentFlags.AUTO_MANAGED)`, looks up `session.find(params.infoHashes.best)`; stores `handles[jobId]` (also `hashes[handle.infoHash().toHex()] = jobId`); if `find` returns null, stores the hash in `pending` and the alert listener attaches the handle on `ADD_TORRENT`. Returns true when a handle is stored.
  - `@Synchronized fun resume(jobId: String): Boolean` — live handle → `handle.resume(); true`, else `false`.
  - `@Synchronized fun pause(jobId: String)` — live handle → `handle.pause()`.
  - `@Synchronized fun remove(jobId: String)` — live handle → `session.remove(handle)`; drop maps.
  - `@Synchronized fun status(jobId: String): TorrentStatus?` — `handles[jobId]?.takeIf { it.isValid() }?.status()`.
  - `@Synchronized fun stop()` — `session.removeListener(listener); session.stop(); session = null; handles.clear(); hashes.clear(); pending.clear()`; no-op when no session.
- No ticker here. No Android imports.

- [ ] **Step 1: Write `TorrentClient.kt`** as above; alert listener (`AlertListener`) returns `intArrayOf(AlertType.ADD_TORRENT.swig(), AlertType.TORRENT_FINISHED.swig(), AlertType.TORRENT_ERROR.swig(), AlertType.TORRENT_REMOVED.swig())` and on `ADD_TORRENT` attaches the handle: `val a = alert as AddTorrentAlert; val key = a.handle().infoHash().toHex(); hashes[key]?.let { handles.putIfAbsent(it, a.handle()) }`. Wrap alert body in `runCatching` so a listener exception never kills the session thread.
- [ ] **Step 2: Compile** — `gradlew.bat :app:compileDebugKotlin` → `BUILD SUCCESSFUL`. (Real behaviour is verified on the emulator in Task 8; the native lib does not load on the Windows host.)
- [ ] **Step 3: Commit**

```bash
git add android/app/src/main/java/com/saral/downloadmanager/TorrentClient.kt
git commit -m "Android: libtorrent4j torrent client wrapper"
```

---

### Task 5: `DownloadEngine` torrent pipeline

**Files:**
- Modify: `android/app/src/main/java/com/saral/downloadmanager/DownloadEngine.kt`

**Interfaces:**
- Consumes: `TorrentClient` (Task 4), `Format.normalizeMagnet/magnetInfoHash/magnetName` (Task 1), `DownloadJob.kind/infoHash/peers` (Task 2).
- Produces: `fun addMagnet(raw: String): String?`; `start/pause/remove` honour `JobKind.TORRENT`.

- [ ] **Step 1: Add the fields and `addMagnet`**

  - `private val torrents = TorrentClient()`, `private val torrentsDir = File(app.filesDir, "torrents").apply { mkdirs() }`, `private val torrentJobs = HashMap<String, Job>()` (live ticker coroutines, same pattern as `handles`).
  - `addMagnet`: `val magnet = Format.normalizeMagnet(raw) ?: return null`; `val hash = Format.magnetInfoHash(magnet)`; existing job with `kind == TORRENT && infoHash == hash` → if status is `PAUSED`/`FAILED` call `start(existing.id)`; return `existing.id`. Else new job `kind = TORRENT`, `url = magnet`, `name = Format.magnetName(magnet) ?: "Magnet download"`, `infoHash = hash`; prepend, persist, `start(id)`, return id.

- [ ] **Step 2: Branch `start/pause/remove`**

  - `start(id)`: if `job.kind == TORRENT` → run the same guard/status update/service start, then launch a lazy coroutine `torrentLoop(id)` stored in `torrentJobs[id]`; failure path like HTTP (describe(t) for `IllegalArgumentException` → `"This magnet link couldn't be downloaded. Try again."`).
  - `pause(id)`: if torrent job → `scope.launch(Dispatchers.IO) { torrents.pause(id) }`? No: `pause` must be synchronous in state; call `torrents.pause(id)` directly (libtorrent `pause()` is non-blocking), then update PAUSED, cancel `torrentJobs[id]`, `syncService()`. Order: cancel coroutine first, then `torrents.pause(id)` so the loop cannot tick a DONE/FAILED state after the user paused.
  - `remove(id)`: cancel ticker, `torrents.remove(id)`, delete `torrentsDir.resolve(id)` unless `DONE`.
  - `syncService()`: when no job `isActive`, also `scope.launch(Dispatchers.IO) { torrents.stop() }` (only if there are torrent jobs) so a paused/idle app holds no libtorrent session.

- [ ] **Step 3: `torrentLoop(id)` and `finishTorrent(id, dir)`**

  - `torrentLoop`: `val job = find(id)`, `val dir = torrentsDir.resolve(id)`, `if (!torrents.add(id, job.url, dir)) throw IllegalArgumentException()`; then `while (coroutineContext.isActive)`: `delay(500)`; `val st = torrents.status(id) ?: continue`; `if (st.errorCode().isError()) throw IOException("This magnet link couldn't be downloaded. Try again.")`; `if (st.isFinished && st.hasMetadata()) { finishTorrent(id, job.url, dir, st); return }`; else update: `name = if (st.hasMetadata && st.name().isNotBlank()) Format.sanitizeFileName(st.name()) else it.name` — careful: `sanitizeFileName` would rename `Folder/File`? `st.name()` is the torrent name (single component); sanitize OK. `totalWanted = if (st.hasMetadata) st.totalWanted() else -1`, `done = if (st.hasMetadata) st.totalWantedDone() else 0`, `speed = if (st.hasMetadata) st.downloadRate().toLong() else 0`, `peers = st.numPeers()`.
  - On cancel: nothing extra (pause already persisted PAUSED).
  - `finishTorrent(id, magnet, dir, st)`: stop seeding first — `torrents.remove(id)`; copy files: walk `dir` files (regular files only); for each: `rel = file.relativeTo(dir).invariantSeparatorsPath`; if only one file → `RELATIVE_PATH = "Download/Saral"`, `DISPLAY_NAME = sanitizeFileName(file.name)`; else `top = rel.substringBefore('/')` sanitized, `sub = rel.substringAfter('/', "")`, `RELATIVE_PATH = "Download/Saral/$top" + (if sub has parent dirs "…/${sub.substringBeforeLast('/')}")`, `DISPLAY_NAME = sanitizeFileName(file.name)`; each through `MediaStore.Downloads` with `IS_PENDING = 1` → copy → `IS_PENDING = 0`; delete uri on error. Empty dir → throw IOException. First saved uri → `job.uri`; `mime` from name (reuse `mimeFor`). Update `DONE` with `done = max(st.totalWantedDone(), 0)`, `total = max(st.totalWanted(), job.total)` (if total ≤ 0 use done), `speed = 0`, `peers = 0`, `error = null`; delete `dir` recursively; `runCatching { DownloadService.notifyDone(app, finished.name, uri) }`.
  - Reuse the existing MediaStore insert block by extracting `saveToDownloads(name: String, relativePath: String, source: File): Uri`.

- [ ] **Step 4: Compile and run unit tests** — `gradlew.bat :app:testDebugUnitTest :app:compileDebugKotlin` → `BUILD SUCCESSFUL`.

- [ ] **Step 5: Commit**

```bash
git add android/app/src/main/java/com/saral/downloadmanager/DownloadEngine.kt
git commit -m "Android: torrent jobs in the download engine"
```

---

### Task 6: Chrome intent, composer and clipboard

**Files:**
- Modify: `android/app/src/main/AndroidManifest.xml`
- Modify: `android/app/src/main/java/com/saral/downloadmanager/MainActivity.kt`

**Interfaces:**
- Consumes: `DownloadEngine.addMagnet` (Task 5), `Format.normalizeMagnet/normalizeLink/extractUrl` (Task 1).
- Produces: `magnet:` links resolve to `MainActivity`; `handleIntent` handles `ACTION_VIEW` + `magnet:`.

- [ ] **Step 1: Manifest** — add a filter on `MainActivity`:

```xml
<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="magnet" />
</intent-filter>
```

- [ ] **Step 2: `MainActivity.handleIntent`**

  - `ACTION_VIEW` with `intent.dataString` starting `magnet:` (case-insensitive): `val id = engine.addMagnet(uri)`; when non-null → `requestNotificationPermission()`, toast `R.string.magnet_added`; when null → toast `R.string.error_invalid_url`? No: use `R.string.magnet_failed` (`"That magnet link can't be opened."`). Do not prefill the composer.
  - `ACTION_SEND` text/plain stays prefill, now finding magnets through `Format.extractUrl`.

- [ ] **Step 3: Composer and clipboard**

  - `add` click: validate `Format.normalizeLink(raw)`; if it starts with `magnet:` (case-insensitive) call `engine.addMagnet(raw)` (toast `clipboard_empty`-style? no: toast `magnet_added` on success, else set inline error) else `engine.add(raw)`; invalid → `error_invalid_url`.
  - `clipboardUrl()` keeps `Format.extractUrl` (magnets now included).
  - `pendingUrl` for shares works for magnets too.

- [ ] **Step 4: Compile** — `gradlew.bat :app:compileDebugKotlin`.

- [ ] **Step 5: Commit**

```bash
git add android/app/src/main/AndroidManifest.xml android/app/src/main/java/com/saral/downloadmanager/MainActivity.kt
git commit -m "Android: open magnet links from Chrome in Saral"
```

---

### Task 7: Torrent tile, strings and card meta

**Files:**
- Create: `android/app/src/main/res/drawable/ic_pack_torrents.xml`
- Modify: `android/app/src/main/res/values/colors.xml`, `android/app/src/main/res/values-night/colors.xml`
- Modify: `android/app/src/main/res/values/strings.xml`
- Modify: `android/app/src/main/java/com/saral/downloadmanager/DownloadAdapter.kt`

**Interfaces:**
- Consumes: `DownloadJob.kind/peers` (Task 2), `R.string.*` below.
- Produces: torrent cards show the torrents tile and peer-aware meta.

- [ ] **Step 1: Resources**

  - `ic_pack_torrents.xml`: vector 24×24, white fill, `pathData` copied from the desktop `i-pack-torrents` symbol (`public/index.html` line 1384).
  - `colors.xml`: `<color name="pack_torrents">#1E3A8A</color>`; `values-night/colors.xml`: `<color name="pack_torrents">#3550B0</color>`.
  - `strings.xml`:
    - `url_hint` → `https://… or magnet:?…`
    - `error_invalid_url` → `Enter a valid http://, https:// or magnet:? link.`
    - `magnet_added` → `Magnet added to downloads`
    - `magnet_failed` → `That magnet link can't be opened.`
    - `status_finding_peers` → `Looking for peers…`
    - `<plurals name="meta_peers"><item quantity="one">%1$d\u00A0peer</item><item quantity="other">%1$d\u00A0peers</item></plurals>`

- [ ] **Step 2: `DownloadAdapter`**

  - `packFor(job)`: `if (job.kind == JobKind.TORRENT) TORRENT else packFor(job.name, job.mime)` with `TORRENT = Pack(R.color.pack_torrents, R.drawable.ic_pack_torrents)`.
  - Meta (`metaFor`): when `job.kind == TORRENT`:
    - DOWNLOADING and `total <= 0` → `item(status_finding_peers)`; plus `peers` plural when `peers > 0`.
    - DOWNLOADING with total → the HTTP items except connections, then `peers` plural when `peers > 0`.
    - PAUSED → HTTP items, plus `peers` plural when `peers > 0`.
    - QUEUED / DONE / FAILED → unchanged.

- [ ] **Step 3: Compile** — `gradlew.bat :app:assembleDebug`.

- [ ] **Step 4: Commit**

```bash
git add android/app/src/main/res android/app/src/main/java/com/saral/downloadmanager/DownloadAdapter.kt
git commit -m "Android: torrent pack tile, peer meta and magnet copy"
```

---

### Task 8: Emulator verification, docs and release

**Files:**
- QA scripts (outside repo): `%TEMP%\opencode\saral-android-qa\torrent-seed.mjs` (WebTorrent seeder: TCP server + HTTP tracker on `0.0.0.0:<port>` using a tiny `createServer` tracker or WebTorrent's client tracker? simplest: an HTTP `/announce` endpoint returning bencoded peers list `d8:intervali30e5:peers6:<ip><port>e`; magnet carries `&tr=http://10.0.2.2:<port>/announce` and `&x.pe=10.0.2.2:<peerPort>`)
- Docs: `docs/PRIVACY.md`, `docs/GOOGLE_PLAY.md`, `README.md` (mention magnet links / BitTorrent peers), `.ai/*` (outside repo), `docs/screenshots/android/`.

**Interfaces:** none.

- [ ] **Step 1: Install and seed** — install debug APK on `emulator-5554`; start the seeder; build a magnet for a 3-file torrent (`sample/readme.txt`, `sample/sub/data.bin`≥ 1 MB, `sample/empty.txt` optional) and for a single-file torrent.
- [ ] **Step 2: Browser-style launch** — `adb shell am start -a android.intent.action.VIEW -d "<magnet>"` with no component → output shows `com.saral.downloadmanager/.MainActivity`; job appears at top, meta shows "Looking for peers…" then progress/speed/peers; pause → PAUSED; resume → completes; `adb shell content query --uri content://media/external/downloads --projection _display_name:relative_path` shows files under `Download/Saral/...`; pull and compare SHA-256 with the seeded files.
- [ ] **Step 3: Edge cases** — duplicate magnet → one row; `adb shell am force-stop` mid-download then relaunch → PAUSED row, resume completes; invalid magnet via composer → inline error; valid-but-dead magnet → stays "Looking for peers…" and can be paused/removed; remove mid-download deletes job folder; multi-file nested paths preserved; single-file goes straight to `Download/Saral/<file>`.
- [ ] **Step 4: Screenshots + contrast** — torrent downloading (light, dark) and done; compute white-on-`pack_torrents` contrast for both themes with `contrast.py` (≥ 3:1).
- [ ] **Step 5: Docs + full build** — update `docs/PRIVACY.md` (BitTorrent: the app connects to peers/trackers in the magnet link and the BitTorrent DHT to fetch the files), `docs/GOOGLE_PLAY.md`, `README.md`; `gradlew.bat --console=plain --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:bundleRelease` → `BUILD SUCCESSFUL`; append decisions to `.ai/DECISIONS.md`, status to `.ai/PROJECT_STATE.md`, row to `.ai/TASK_QUEUE.md`.
- [ ] **Step 6: Commit and push** — `git add` the touched files (never build outputs / keystores), commit `Android 1.1.0: magnet links open in Saral (BitTorrent engine)`, push, rebuild the release workflow for a new APK asset.
