# Music air

Music air is a small, local, Snapdrop-style sharing app. Open it in two or more
browser tabs (or on several computers on the same LAN), click a nearby device,
and send messages or files. Messages and file bytes travel **browser to browser
over WebRTC DataChannels**. The Node server only introduces peers to each other
and keeps anonymous usage counters.

- No file uploads, no cloud storage, no CDN assets, no build step.
- File bytes, message text, file names and IP addresses are never written to the
  database or to disk by the server.
- The admin dashboard stores only metadata: session counts, peak peer counts,
  P2P success/failure, message count, file count/bytes, transfer duration, and
  outcomes.

## Requirements

- Node.js **20 or newer** (tested with Node **22.15.0**, npm 10.9.2).
- npm.
- A modern browser with WebRTC DataChannel support (Chrome, Edge, Firefox,
  Safari). The app is designed for tabs on the same machine and for devices on
  the same local network.

## Run

```bash
git clone https://github.com/baboza/musicair.git
cd musicair
npm install
ADMIN_PASSWORD=choose-a-password npm start
```

Open <http://localhost:3000> in two or more tabs. The admin dashboard is at
<http://localhost:3000/admin>.

`ADMIN_PASSWORD` is required to use the dashboard. If it is omitted, the public
sharing page still works, but `/admin` stays locked and the login API returns
`503` until the server is restarted with a password.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket port. |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` to restrict to this machine. |
| `ADMIN_PASSWORD` | *(empty)* | Password for `/admin`. Empty means the dashboard is locked. |
| `DB_PATH` | `./data/musicair.db` | SQLite file for metadata. Relative paths are resolved from the current directory. |

Example with a different port and an explicit database path:

```bash
PORT=8080 ADMIN_PASSWORD=test123 DB_PATH=./data/test.db npm start
```

The app does **not** load `.env` files. Export variables in the shell or put
them before `npm start`.

## Using the app

1. Open the page in two tabs. Each tab gets a random device name and appears in
   the other tab's **Nearby devices** list automatically.
2. Click a device to open the conversation. The first message or file opens the
   WebRTC connection on demand.
3. Type a message and press **Send**, or click **Send files** / drop files onto a
   device.
4. The receiver must **Accept** a file before any bytes are sent. The sender can
   cancel; either side can cancel an active transfer.
5. When a transfer finishes, the receiver verifies the SHA-256 checksum and can
   save the file with the browser's normal download flow.
6. If a device goes offline while a transfer is unfinished, the conversation
   stays open with a failed card and a **Retry** button on the sending side.
   Retry works if that same page reconnects; after a refresh, use the device's
   new entry in **Nearby devices** to send the file again.

Messages are kept in memory for the life of the page. Refreshing a tab clears
its conversation. Files are not stored on the server, so they are gone if the
page is closed before the receiver saves them.

### Limits

| Limit | Value |
| --- | --- |
| Message size | 8,192 UTF-8 bytes per message. Larger messages are rejected with a visible notice and are not sent. |
| File size | 2 GiB (2,147,483,648 bytes) per file. Larger files are rejected before sending. |
| Files per drop | 50; extra files are ignored with a notice. |
| Transfer queue | Files are sent one at a time per peer. Additional files show **Queued**. |
| WebSocket frame | 128 KiB maximum (signaling only). |
| Peers per server | 64 concurrent sessions. |
| Stats retention | 90 days. Older metadata is deleted automatically. |

## Admin dashboard

- `/admin` shows the login form until a valid session cookie is present.
- Successful login sets an `HttpOnly`, `SameSite=Lax`, `Path=/` cookie with a
  12-hour lifetime (`Max-Age=43200`). The cookie is not readable by JavaScript.
- Five wrong passwords from the same IP within 10 minutes return `429` with a
  `Retry-After` header. The counter is held in memory only, so **restarting the
  server resets it**.
- The dashboard has **Today**, **7 days** and **30 days** views, an SVG bar
  chart, a daily table, and a **CSV export**.
- Days are **UTC calendar days**. The "today" view includes today only.
- All dashboard responses and the admin HTML are sent with `no-store` caching.

### What the numbers mean

| Field | Meaning |
| --- | --- |
| Sessions | Signaling sessions started in the selected range (one per page load / reconnect). |
| Peak peers | Highest number of peers connected at the same time on any day in the range. |
| P2P connections | Successful and failed WebRTC connection attempts reported by the initiating side. |
| Messages | Messages successfully sent (one event per message). Content is never recorded. |
| Files sent | Files that completed and passed checksum verification. |
| Total transferred | Sum of bytes for completed files only. |
| Avg transfer time | Mean sender-measured duration of completed files. |
| Success rate | `completed / (completed + failed + declined + cancelled)`, rounded to one decimal. |
| Failed / declined / cancelled | Outcome counters for file offers. |

The server accepts only a whitelist of event types and numeric/enumerated
fields. Unknown event types and unknown fields are ignored. File names, message
text, IP addresses and file contents have no column in the schema and are never
accepted by the stats channel.

## Tests

```bash
npm test
```

The suite uses Node's built-in test runner (`node --test`) and covers:

- peer join/leave broadcasts and four-peer discovery;
- targeted relay of SDP offers/answers and ICE candidates;
- admin login, cookie flags, 12-hour lifetime, 401/429 behavior, and
  rate-limit reset after a restart;
- stats aggregation, schema privacy, 90-day cleanup, and graceful behavior when
  SQLite is locked;
- incremental SHA-256 against Node's `crypto` for empty, 1 MB and 100 MB inputs;
- the first-page payload staying below 500 KB.

Last run: **16 tests, 16 passed** (`node --test test/*.test.js`).

## Project layout

```
app/
  server/
    index.js       startup, environment variables
    app.js         HTTP routes, static files, admin API, security headers
    signaling.js   WebSocket peer registry and SDP/ICE relay
    stats.js       SQLite schema, aggregation, retention
    auth.js        password check, rate limiter, cookie sessions
  public/
    index.html     sharing UI
    login.html     admin login
    admin.html     dashboard
    js/app.js      peer discovery, chat, WebRTC, file transfer
    js/sha256.js   incremental SHA-256
    js/admin.js    dashboard rendering and SVG chart
    js/login.js    login form
  test/            automated tests
  data/            SQLite metadata (created on first start; gitignored)
```

## Security and privacy notes

- There is no HTTP upload endpoint. The server never receives file bytes or
  message text; it only relays small signaling frames between browsers.
- The stats database contains device names, browser family, timestamps, counts,
  byte totals and outcome codes. It does not contain IP addresses, file names,
  message text or file content.
- The app speaks plain HTTP/WebSocket by default. Run it on a trusted local
  network, or put a TLS reverse proxy in front of it if you need transport
  encryption for the page and signaling.
- WebRTC uses host candidates only (`iceServers: []`). This is intentional for
  offline/local use, but it means connections across restrictive NATs or the
  public internet are not guaranteed. There is no TURN server.
- `ADMIN_PASSWORD` is compared in constant time. Choose a non-trivial value; the
  test value `test123` is only for local verification.
- To reset statistics, stop the server and delete `data/musicair.db` (plus any
  `-wal`/`-shm` files). No other data is stored there.

## Troubleshooting

- **Port already in use**: start with `PORT=3001 npm start`.
- **Admin says the password is not configured**: restart with
  `ADMIN_PASSWORD=... npm start`; `.env` is not read automatically.
- **Devices do not appear**: both tabs must be on the same server URL. Check the
  status pill in the header; it should say **Online**. A WebSocket-blocking proxy
  will prevent discovery.
- **Connection stays "Connecting…"**: host-only ICE can fail across subnets or
  VPNs. Try tabs on the same machine first.
- **A large transfer is slow**: transfers are deliberately backpressured and
  one-at-a-time. Keep both tabs open until the receiver saves the file.
