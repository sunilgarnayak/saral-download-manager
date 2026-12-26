# Publishing Saral Download on Google Play

The Android app lives in `android/` and is built into a signed Android App Bundle (`.aab`), which is
what Play Console accepts. CI builds it on every `v*` tag (`.github/workflows/android-release.yml`).

## What is in the box (v1)

- Add an HTTP(S) download by URL (clipboard pre-fill, shared links from other apps).
- Up to 4 parallel range requests per file with resume; single-stream fallback for servers that
  don't support ranges.
- Foreground service + progress notification; completion notification.
- Pause / resume / retry / remove; tap a finished item to open it.
- Files saved to `Downloads/Saral` via MediaStore (no storage permission, Android 10+).

Not in v1: BitTorrent and YouTube downloads. Play removes apps that download from YouTube (it
violates YouTube's Terms of Service), and torrent support is deferred until it can be vetted
against Play policy. The desktop app keeps both.

## 1. One-time Play Console setup

1. Create a Google Play developer account at <https://play.google.com/console> (one-time $25 fee)
   and verify your identity.
2. Create the app: name **Saral Download**, default language English, type **App**, **Free**.
3. Package name: `com.saral.downloadmanager` (already set in `android/app/build.gradle.kts`).

## 2. Upload key (signing)

Create the upload key once and keep it safe — every future update must be signed with it.

```powershell
cd "D:\project software\saral-download-manager\android"
New-Item -ItemType Directory -Force keystore | Out-Null
& "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.10002-hotspot\bin\keytool.exe" -genkeypair -v `
  -keystore keystore\upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000 `
  -dname "CN=Saral Download, O=Saral, C=IN"
```

`android/keystore/` and `android/keystore.properties` are gitignored. For local release builds create
`android/keystore.properties`:

```properties
storeFile=keystore/upload.jks
storePassword=<store password>
keyAlias=upload
keyPassword=<key password>
```

For GitHub Actions, add four repository secrets (Settings → Secrets and variables → Actions):

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | `[Convert]::ToBase64String([IO.File]::ReadAllBytes("keystore\upload.jks"))` |
| `ANDROID_KEYSTORE_PASSWORD` | store password |
| `ANDROID_KEY_ALIAS` | `upload` |
| `ANDROID_KEY_PASSWORD` | key password |

The workflow decodes the keystore to `android/keystore/upload.jks` and writes
`android/keystore.properties` before building; without the secrets it still builds an unsigned
bundle so the workflow stays green.

## 3. Build and verify locally

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.10002-hotspot"
$env:ANDROID_HOME = "D:\project software\tools\android-sdk"
cd "D:\project software\saral-download-manager\android"
.\gradlew.bat --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:bundleRelease
```

Outputs:

- `android/app/build/outputs/bundle/release/app-release.aab` — upload this to Play Console.
- `android/app/build/outputs/apk/debug/app-debug.apk` — install on a phone with
  `adb install -r app-debug.apk` to try it.
- `android/app/build/outputs/apk/release/app-release.apk` — sideload build (only when the keystore
  is configured).

Check the bundle's manifest with `aapt2 dump badging` (build-tools 36.0.0) or let Play Console
validate it on upload.

## 4. Store listing assets

| Asset | Requirement | Where |
| --- | --- | --- |
| App icon | 512×512 PNG, 32-bit | `assets/brand/logo.png` (already exported at that size) |
| Feature graphic | 1024×500 PNG/JPG, no alpha | needs to be made |
| Phone screenshots | 2–8 images, 16:9 or 9:16, min 1080 px on the long side | capture from a phone/emulator |
| App name | max 30 characters | "Saral Download" |
| Short description | max 80 characters | e.g. "Fast parallel downloads with resume. No account, no ads." |
| Full description | max 4000 characters | mention parallel connections, resume, background downloads, Downloads/Saral |

## 5. Play Console forms

- **App content → Privacy policy**: `https://github.com/sunilgarnayak/saral-download-manager/blob/main/docs/PRIVACY.md`
- **Data safety**: no data collected or shared (the app has no analytics, accounts or ads).
  Declare that users can request deletion of the local list by removing the app / removing items
  from the list.
- **Ads**: app contains no ads.
- **Content rating**: fill the questionnaire (utility app, no user-generated content).
- **Target audience**: 18+ is simplest (avoids the Families policy).
- **Government apps / financial features / health**: none.
- **Permissions**: only Internet, foreground service (data sync), notifications, wake lock. The
  foreground-service declaration in Play Console: "Data sync — user-initiated file downloads that
  continue in the background."
- **Sensitive permissions**: none requested (no storage permission thanks to MediaStore).
- **App access**: all functionality is available without login — "No restrictions".

## 6. Testing and release

1. New personal Play accounts must run a **closed test** with at least 12 testers for 14 days
   before production access is granted. Upload the AAB to *Testing → Closed testing*, add testers
   by email list.
2. Install the Play-signed build from the opt-in link on a real phone, confirm a download
   completes, pause/resume works, and the file lands in `Downloads/Saral`.
3. Apply for production, choose countries, roll out.

## Version bumps

Change `versionCode` (integer, must increase on every upload) and `versionName` in
`android/app/build.gradle.kts` before each release.
