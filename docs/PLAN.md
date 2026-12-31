# Dera Share plan

**Goal:** pair two devices once, then sending between them just works. No account, no install, no cloud storage.

Problems listed here come from reading the code as it was before this work.

## Status

| Phase | State                                                                       |
| ----- | --------------------------------------------------------------------------- |
| 1     | Built and tested in Chromium                                                |
| 2     | Built and tested in Chromium; not independently security reviewed           |
| 3     | Built and tested in Chromium                                                |
| 4     | Built; the Share menu is only simulated, not tried on an Android phone      |
| 5     | Built; tested with 300 MB on desktop Chromium, not on phones                |
| 6     | Direct/relayed label built; TURN setup and the network test matrix are open |

Changes from the text below: remembered devices are stored in IndexedDB as planned; text is no longer held on the server at all; after a server restart, paired devices find each other without a room code; if the receiver reloads, the sender has to send the file again (it continues from the partial copy).

Sizes are relative: S, M, L.

## Order

| Phase | What                            | Size | Depends on |
| ----- | ------------------------------- | ---- | ---------- |
| 1     | Transfers that don't lie or die | M    | none       |
| 2     | Secure pairing                  | L    | 1          |
| 3     | Remembered devices              | M    | 2          |
| 4     | Easy sharing                    | M    | 3          |
| 5     | Large files and resume          | L    | 1          |
| 6     | Cross-network qualification     | M    | 1          |

Deploying TURN and running a first network test (phase 6) can start alongside phase 1.

## Phase 1: transfers that don't lie or die

1. **Test harness first.** A Playwright test with two browser contexts that pairs them and transfers a file. Add it to CI.
2. **Receipt confirmation.** Give every transfer an `id` in `file-meta`. The receiver replies `file-ack` after the size check passes. The sender shows "Confirming…" until then, and "Failed" on timeout or disconnect.
3. **Cancel from either side.** Add a `file-cancel` message and a button on the transfer card. The receiver discards chunks until the next `file-meta`.
4. **Survive a server drop.** `page.tsx` closes the peer connection when the WebSocket drops. Keep an open data channel instead. Each tab sends a random instance ID so the other side can tell a reconnect from a new device, and leaving sends an explicit goodbye. A server restart (`ROOM_NOT_FOUND`) must not wipe a running transfer either.
5. **Recover from network blips.** Restore "Files ready" when the connection returns to `connected`, restart ICE on `failed`, and add a stall timeout.
6. **No stuck transfers.** Mark active and queued transfers "Failed" when the channel closes.

**Done when:** "Sent" appears only after the receiver confirms; cancel works on both sides; restarting the server mid-transfer doesn't interrupt it; no transfer stays "active" after a disconnect.

## Phase 2: secure pairing

1. **Join approval.** The host sees "Allow this device?" before anything, including the latest text, is sent to it.
2. **QR and link pairing.** Put the room and a random secret after `#` (`/#room=…&k=…`), so neither reaches the web host's logs. Keep reading `?room=` for old links.
3. **Encrypt with that secret.** Use Web Crypto (HKDF, AES-GCM) for text and for connection setup messages, so the server can't read text or swap connection fingerprints.
4. **Typed codes.** There is no secret, so show a comparison code on both devices. It needs a commit-then-reveal exchange; a plain hash of the fingerprints can be brute-forced.
5. **Protocol version.** Old and new clients must fail with "Refresh the page", not silently fall back to plain text.

Web Crypto needs HTTPS or `localhost`, so testing over a plain `http://` LAN address will stop working. Use a local certificate or a preview deployment.

This protects against someone who reads or alters server traffic. It doesn't protect against a compromised web host serving altered code.

**Done when:** the server only ever handles ciphertext for text, a tampered setup message is rejected, and an unapproved device receives nothing.

## Phase 3: remembered devices

1. After pairing, offer "Remember this device". Store a name and a pairing secret in IndexedDB.
2. Derive a long, unguessable meeting ID from the secret. Add a server message that joins that ID, creating it if needed.
3. Show remembered devices on the home screen, with online status, rename and forget.
4. Reconnect with fresh session keys and no scanning.

Limit: both devices need the app open. A web app can't reliably wake the other one without push notifications, which are out of scope.

**Done when:** two remembered devices reconnect after both browsers restart and after a server restart.

## Phase 4: easy sharing

1. Paste or drop files and screenshots anywhere on the page.
2. Android: accept files from the Share menu. This needs a `POST` share target and a service worker that holds the files until a device is connected.
3. Share to a remembered device in one tap.
4. Keep the screen awake during transfers (Wake Lock, where supported).
5. iPhone: Safari doesn't support web share targets. Make paste and file picking fast. A native wrapper is a separate, later decision.

**Done when:** on Android, sharing a screenshot to a remembered, online device takes two taps after choosing Dera Share.

## Phase 5: large files and resume

1. **Stop holding files in memory.** Write incoming chunks to browser storage (OPFS) from a worker, or straight to disk where the browser allows. Check free space first.
2. **Resume.** The receiver reports how many bytes it has, and the sender continues from there. Match files by size, modification time and a hash of sampled chunks, then verify the whole file.
3. After a sender page reload, ask the user to pick the same file again.
4. Delete partial files on cancel and after an expiry.
5. Raise the 500 MB limit only after phone testing.

**Done when:** a 500 MB transfer works on an iPhone and a mid-range Android, and an interrupted one resumes with a matching checksum.

## Phase 6: cross-network qualification

1. Confirm TURN is configured in production (`TURN_URLS` and `TURN_SECRET` are set by hand on Render).
2. Show whether a transfer is direct or relayed.
3. Test matrix: same Wi-Fi, Wi-Fi to mobile, mobile to mobile, guest or office network, network switch mid-transfer, screen locked.
4. Cover iOS Safari, Android Chrome, and desktop Chrome, Firefox and Safari.
5. Watch relay bandwidth, since it is the main running cost.

**Done when:** every matrix row has a recorded result, and each failure has a fix or a clear message in the app.

## Not doing

Cloud file storage, accounts, rooms with more than two devices, and native apps for now.

## Open decisions

- Who provides TURN (self-hosted coturn or a paid service), and the monthly budget.
- Whether typed codes stay once QR pairing is encrypted. Keeping them costs the comparison-code work.
