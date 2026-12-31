# Network test matrix

Run on real devices against a deployed build. For each row: send text, send a file of 50 MB or more, and note whether the app says `direct` or `relayed`.

Nothing here has been run yet.

## Before starting

- `TURN_URLS` and `TURN_SECRET` (or `TURN_USERNAME` and `TURN_CREDENTIAL`) set on the server.
- Both devices on the same deployed version.

## Networks

| Scenario                             | Devices | Route | Text | File | Notes |
| ------------------------------------ | ------- | ----- | ---- | ---- | ----- |
| Same Wi-Fi                           |         |       |      |      |       |
| Wi-Fi to mobile data                 |         |       |      |      |       |
| Mobile data to mobile data           |         |       |      |      |       |
| Guest or office network              |         |       |      |      |       |
| Switch network during a transfer     |         |       |      |      |       |
| Lock the screen during a transfer    |         |       |      |      |       |
| Restart the server during a transfer |         |       |      |      |       |

## Devices

| Check                                | iOS Safari | Android Chrome | Desktop Chrome | Firefox | Desktop Safari |
| ------------------------------------ | ---------- | -------------- | -------------- | ------- | -------------- |
| Pair by QR code                      |            |                |                |         |                |
| Pair by typed code                   |            |                |                |         |                |
| Remembered device reconnects         |            |                |                |         |                |
| 500 MB file received and opens       |            |                |                |         |                |
| Interrupted file resumes             |            |                |                |         |                |
| Share menu (files and text)          | n/a        |                |                | n/a     | n/a            |
| Screen stays awake during a transfer |            |                |                |         |                |
