# Dera Share

Send text and files between your own devices, whatever their operating system. No account, no install, no cloud storage.

## What it does

- Pair with a QR code, a join link or a 6-digit code, and approve the other device
- Remember a device and reconnect to it in one tap
- Text and files are encrypted between the two devices
- Files go directly between devices, are verified on arrival, and can be cancelled or resumed
- Send from the Android Share menu, or paste or drop files anywhere
- Up to two devices per room, 500 MB per file

## Architecture

`client/` is a Next.js + TypeScript frontend. `server/` is a small Node.js + `ws` relay that pairs devices and passes encrypted messages between them. Rooms live only in server memory.

## Development

Requires Node.js 20+.

```bash
npm run install:all
npm run dev
```

Open `http://localhost:3000`. The WebSocket server runs on port `8080`.

### Checks

These run in CI (`.github/workflows/ci.yml`) on every push to `main` and every pull request:

```bash
npm run format:check                     # Prettier, whole repo (npm run format to fix)
npm --prefix server run typecheck        # server source and tests
npm --prefix server test                 # server integration tests
npm --prefix client run lint             # ESLint (Next.js rules)
npm --prefix client run typecheck
npm --prefix client test                 # encryption and transfer tests
npm run build
npm run test:e2e                         # two real browsers; once: npx playwright install chromium
```

### Layout

- `server/src/realtime.ts`: rooms, relay, presence, rate limits and heartbeat
- `client/lib/secure.ts`: key exchange and encryption
- `client/lib/transfer.ts`: file protocol (confirm, cancel, resume, verify)
- `client/hooks/useDeviceLink.ts`: ties the room, encryption, direct connection and approval together
- `client/public/sw.js`, `store-worker.js`: Share menu intake and on-disk storage of incoming files
- `e2e/`: browser tests

The app needs HTTPS (or `localhost`): browsers only allow encryption there. To try it between real devices during development, use a preview deployment or a local certificate.

## Environment

Copy `.env.example` to `client/.env.local`:

```env
NEXT_PUBLIC_WS_URL=ws://localhost:8080
```

Production must use a secure `wss://` endpoint.

Server environment variables (all optional):

| Variable                            | Purpose                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALLOWED_ORIGINS`                   | Comma-separated frontend origins allowed to connect, e.g. `https://derashare.vercel.app`. Unset allows any origin, which is only appropriate for local development. |
| `TRUST_PROXY`                       | Set to `1` behind a reverse proxy (Render, Railway) so rate limits use the client IP from `x-forwarded-for`.                                                        |
| `MAX_ROOMS`                         | Maximum concurrent rooms. Defaults to `10000`.                                                                                                                      |
| `TURN_URLS`                         | Comma-separated TURN URLs, e.g. `turn:turn.example.com:3478,turns:turn.example.com:5349`.                                                                           |
| `TURN_SECRET`                       | Shared secret for coturn's `use-auth-secret` mode. Each device gets credentials that expire after 12 hours.                                                         |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | Fixed credentials instead of `TURN_SECRET`, e.g. from a hosted TURN provider.                                                                                       |

Without TURN, files only transfer when the two devices can reach each other directly. That usually works on the same Wi-Fi and often fails between mobile networks. After 20 seconds without a connection the app says file sharing is unavailable; text keeps working through the server either way. Test results belong in [docs/NETWORK_TESTS.md](docs/NETWORK_TESTS.md).

## Security model

- Each session does a fresh ECDH exchange and encrypts with AES-GCM. The server relays ciphertext and stores no text.
- A QR code or join link carries a secret after `#`, which browsers don't send to web servers. It authenticates the exchange, and the room's creator still approves the device.
- With a typed code, both screens show a 6-digit number to compare. Skipping the comparison removes the protection against a server in the middle.
- Remembered devices share a secret stored in the browser as a non-extractable key.
- Files go over an encrypted WebRTC data channel, negotiated inside the encrypted session.
- Received files are written to private browser storage. They are deleted when cleared or on leaving the room, or, if the tab was just closed, the next time the app opens after 24 hours.
- Received files are only previewed when they are a known image type. Everything else is a plain download.
- The server limits each IP to 15 room attempts per minute and each connection to 300 messages per 10 seconds. It does see IP addresses, room codes, and when devices connect.
- None of this protects against a compromised web host serving altered code.

## Deployment

Deploy `client/` to Vercel. Deploy `server/` to a persistent Node.js host that supports WebSockets, such as Render or Railway. Set `NEXT_PUBLIC_WS_URL` on the frontend to the public WebSocket server URL, and set `ALLOWED_ORIGINS` on the server to the frontend URL.

Client and server must be deployed together when the protocol version changes; open tabs are then asked to refresh.

The server exposes `GET /health` for host health checks.
