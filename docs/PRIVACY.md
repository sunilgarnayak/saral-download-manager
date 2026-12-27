# Privacy policy — Saral Download (Android)

Last updated: 27 December 2026

Saral Download is a download manager for Android. It does not collect, transmit or share any
personal data.

## What the app stores on your device

- **Download list**: the link (web address or magnet link), file name, progress and status of each
  download you start. Stored only in the app's private storage on your device.
- **Partial downloads**: unfinished file data, stored in the app's private storage until the
  download completes or you remove it.
- **Finished files**: saved to `Downloads/Saral` on your device (multi-file torrents keep their
  folder, e.g. `Downloads/Saral/<name>/`). Removing the app does not delete finished files.

Nothing in this list is uploaded anywhere. There is no account, no analytics, no advertising and
no crash reporting SDK.

## Network connections

The app connects only to the server of the link you choose to download from (or that you
share to the app). Like any download, that server can see your IP address and the request
headers needed to fetch the file. The developer does not operate a server and receives nothing.

## BitTorrent (magnet links)

When you open a magnet link, the app joins that torrent. It contacts the trackers listed in the
link, the peers those trackers report, and peers found through the public BitTorrent DHT, and it
exchanges file pieces with them. As in any BitTorrent client, those peers and trackers see your IP
address and the torrent's info hash. Nothing is sent to the developer. The torrent session stops
when no torrent download is active.

## Clipboard and shared links

When you open the "Add download" dialog, the app reads the clipboard once to pre-fill a link if it
contains one. Links shared to the app from another app, or opened from a browser (web addresses and
magnet links), are used only to start that download. The clipboard is not stored or sent anywhere.

## Notifications

While a download is running, a foreground-service notification shows progress. If you allow
notifications, a notification also tells you when a download finishes. You can turn notifications
off in Android settings.

## Permissions

- Internet: to download the files you request.
- Foreground service (data sync) and wake lock: to keep downloads running while the app is in the
  background.
- Notifications: to show progress and completion.

## Children

The app is not directed at children and does not knowingly collect data from anyone.

## Changes

Changes to this policy will be published on this page. The current version is always at
<https://github.com/sunilgarnayak/saral-download-manager/blob/main/docs/PRIVACY.md>.

## Contact

Questions about this policy: <garnayak.sunil@gmail.com>
