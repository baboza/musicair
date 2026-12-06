# Music air

Music air is a small, Snapdrop-style sharing app. Open it in two or more browser
tabs, click a nearby device, and send messages or files. Messages and file bytes
travel **browser to browser over WebRTC DataChannels**. The server only provides
HTTP polling signaling, peer presence, ICE configuration, and anonymous metadata
counters.

- **No file uploads, no cloud storage, no CDN assets, no build step.**
- File bytes, message text, file names and IP addresses are never written to a
  server database or disk. No IP address is stored in admin stats or peer
  presence; raw IP is not stored (only hashed rate-limit key TTL 10 min).
  WebRTC ICE candidates can contain IPs and are transiently relayed/queued
  (TTL 60 s) as required by WebRTC; they are not message/file content.
- Admin dashboard stores only metadata counts; it does not show message/file
  contents, file names, IPs, or individual device names.
- **v2 serverless:** static `public/`, Node.js functions in `api/`, HTTP polling,
  and shared state in **Upstash Redis REST**. Localhost and tests use an
  in-memory store with no external services.

Original scope notes are preserved in `docs/`; this README documents the v2
serverless form.

## Requirements

- **Node.js 20 or newer** (tested with Node 22.15.0, npm 10.9.2).
- npm.
- A modern browser with WebRTC DataChannel support (Chrome, Edge, Firefox,
  Safari).
- For Vercel: **Upstash Redis Free** (or Vercel KV) so serverless instances share
  presence and signaling. Localhost does not need Redis.
- **Free tier target:** Vercel Hobby + Upstash Redis Free. Check both providers'
  current quotas; see [Quota estimate](#quota-estimate).

## Run locally

```bash
npm install
ADMIN_PASSWORD=choose-a-password npm start
```

Open <http://localhost:3000> in two or more tabs. The admin dashboard is at
<http://localhost:3000/admin>. There is nothing to build and no database file to
create; local mode uses in-memory state inside one Node process. The app does
**not** load `.env` files; export variables in your shell or prefix them before
`npm start`. See `.env.example`.

```bash
# Another port:
PORT=3001 ADMIN_PASSWORD=test123 npm start

# Optional local TURN test:
TURN_URL=turn:turn.example.com:3478 \
TURN_USERNAME=turn-user \
TURN_CREDENTIAL=turn-password \
npm start
```

`ADMIN_PASSWORD` is required for `/admin`. If omitted, the public sharing page
still works, `/admin` stays locked, and the login API returns `503`.
`test123` and `change-me-*` values are examples only; never commit real secrets.

### Development

```bash
npm run dev
```

## Deploy on Vercel (no build, no writable filesystem)

1. Create/import the project on Vercel. If this app is in a monorepo, set
   **Root Directory** to the `app` folder. Framework preset: **Other**; no build
   command; output directory: `public`. The repo already contains `vercel.json`.
2. Create an **Upstash Redis** database (Free) or add Vercel KV/Upstash
   integration. Copy the REST endpoint and token.
3. In Vercel **Project Settings -> Environment Variables**, set for Production
   and Preview as needed:
   - `ADMIN_PASSWORD` — non-trivial admin password.
   - `KV_REST_API_URL` — Upstash REST URL (`https://...upstash.io`).
   - `KV_REST_API_TOKEN` — Upstash REST token. Do not commit it.
   - Optional `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`.
   - Optional `POLL_IDLE_MS`, `POLL_HANDSHAKE_MS`, `PEER_TTL_MS`.
4. Deploy. No npm packages are required at runtime; `ws` and `better-sqlite3`
   are not dependencies. The API uses plain `fetch` to Upstash REST.
5. Verify:
   - `GET https://musicair.vercel.app/api/config` -> `"storage":"redis"`,
     `"degraded":false`, `iceServers`, `polling`.
   - `GET https://musicair.vercel.app/api/health` or `/healthz` -> `{ok:true}`.
   - Open two browser tabs on the same URL; they should see each other and send
     a message/file.
   - `/admin` -> login with `ADMIN_PASSWORD`; stats/CSV are metadata only.

**Without Redis on Vercel**, separate serverless instances cannot share peers
or signaling. `/api/config` and health still work, but joins/admin calls return
`503` with `"degraded":true`; the API uses in-memory fallback only for
localhost/tests. Vercel has no writable persistent filesystem; nothing is
written to `data/` in serverless mode. No `.env` file is read on Vercel.

### Vercel + Upstash wiring

`server/store.js` reads `KV_REST_API_URL` + `KV_REST_API_TOKEN` (Vercel KV
names) or `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`. It calls
`POST {KV_REST_API_URL}` and `POST {KV_REST_API_URL}/pipeline` with
`Authorization: Bearer KV_REST_API_TOKEN` and JSON Redis commands; no Upstash
SDK is used. `GET /api/config` never exposes those values. The admin rate-limit
key and session key are stored in Redis; a raw IP is not stored (only a
short SHA-256 hash with a 10-minute TTL for rate limiting).

## Using the app

1. Open the page in two tabs. Each tab gets a random device name and appears in
   the other tab's **Nearby devices** list automatically.
2. Click a device to open the conversation. The first message or file opens the
   WebRTC connection on demand.
3. Type a message and press **Send**, or click **Send files** / drop files onto a
   device.
4. The receiver must **Accept** a file before any bytes are sent. The sender can
   cancel; either side can cancel an active transfer. **Accept**, **Decline**,
   **Cancel**, and **Retry** behavior is unchanged from v1.
5. When a transfer finishes, the receiver verifies the **SHA-256 checksum** and
   can save the file with the browser's normal download flow. File bytes never
   touch the server.
6. If a device goes offline while a transfer is unfinished, the conversation
   stays open with a failed card and **Retry** on the sending side. Retry works
   if that same page reconnects; after a refresh, use the device's new entry in
   **Nearby devices**. No-transfer chat behavior and mid-transfer peer-loss
   recovery (`peer-offline`, `closed`, `connection`, `timeout`, `ice-failed`,
   `ack-timeout`, `offer-failed`, checksum/size failures) are preserved.

Messages are kept in memory for the life of the page. Refreshing a tab clears
its conversation. Files are not stored on the server. Keep both tabs open until
the receiver saves the file.

### Limits

| Limit | Value |
| --- | --- |
| Message size | 8,192 UTF-8 bytes per message. Larger messages are rejected with a visible notice. |
| File size | 2 GiB (2,147,483,648 bytes) per file. Larger files are rejected before sending. |
| Files per drop | 50; extra files are ignored with a notice. |
| Transfer queue | Files are sent one at a time per peer. Additional files show **Queued**. |
| API body | 160 KiB maximum for any HTTP API body. |
| Signaling payload | 120 KiB maximum per SDP/ICE message. |
| Signal queue | 200 messages per peer; 60-second TTL; safe targeted relay only. |
| Peers per server/room | 64 concurrent sessions; stale peers are pruned. |
| Peer liveness | ~30 s idle TTL (see `PEER_TTL_MS`); hidden tabs resume on visibility. |
| Stats retention | 90 days. Older daily fields are pruned; no raw event log. |
| Admin session | 12 h, `HttpOnly`, `SameSite=Lax`, `Path=/`. |
| Admin login | 5 wrong attempts per IP per 10 minutes -> `429 Retry-After`, stored in Redis when available. |

## Signaling: HTTP polling, not WebSockets

The v1 `/ws` WebSocket and SQLite stats are removed. There is no `ws` package
and no `better-sqlite3` package. All browser<->server coordination is same-origin
JSON over HTTP(S); all content is WebRTC P2P.

### Combined poll (cheapest)

```http
POST /api/poll
{ "peerId": "<8..64 safe id>", "name": "Silver Fox" }

200 { "peers": [...], "signals": [...], "now": 1730000000000, "storage": "redis" }
```

One `/api/poll` does, in a single atomic Redis `EVAL`, what used to need several
requests:

1. `HGETALL` peers;
2. conditional `HSET` of your own `{id,name,lastSeen}` (this is your
   **heartbeat**);
3. `LPOP` up to 200 targeted signaling messages for you.

So normal presence needs **one request and one Redis command per tick**.

Cadence used by `public/js/app.js` (tunable server-side; see env table):

| State | Poll interval | Notes |
| --- | --- | --- |
| Connected/idle | ~8 s (`POLL_IDLE_MS=8000`; clamped 6000-60000) | Presence + heartbeat; nothing is sent over the server after WebRTC is up. |
| `document.hidden` | **Stop polling** | `visibilitychange`; on becoming visible, poll immediately. In-flight WebRTC channels are kept; hidden tabs reappear via presence after rejoin. |
| `pagehide` | **Stop + `POST /api/leave`** | `keepalive`; presence TTL also expires the peer. |
| Rejoining | `POST /api/join` then immediate `/api/poll` | On `404 {rejoin:true}` or first load. |
| WebRTC connecting / pending handshake | ~700 ms (`POLL_HANDSHAKE_MS=700`; clamped 400-2000) | Signals arrive in `/api/poll`; offer/answer/ICE is `POST /api/signal`. Stop fast polling when DataChannel is `open`. |
| Signal-only | `POST /api/signal` as needed | Separate command; queued and drained in `/api/poll` or `GET /api/signal`. |

`/api/poll` response `signals` entries are `{type,from,payload,at}` where `type`
is `rtc-offer`, `rtc-answer`, or `rtc-ice`. Signaling stops when the WebRTC
DataChannel opens; once connected, polling reverts to presence only.

### Required v1-compatible API

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/join` | `POST {peerId,name}` | Join room; returns `{id,peers,pendingSignal,...}`. Sanitizes name; max 64 peers. |
| `/api/heartbeat` | `POST {peerId}` | Refresh `lastSeen`; `404 {rejoin:true}` if unknown. Still available; `/api/poll` already heartbeats. |
| `/api/leave` | `POST {peerId}` | Remove peer. |
| `/api/peers?self=...` | `GET` | `{peers,pendingSignal,now}`; filters stale; excludes self; prunes stale. |
| `/api/poll` | `POST {peerId,name}` | **v2 combined heartbeat+presence+signals**. |
| `/api/signal` | `POST {from,to,type,payload}` | Targeted `rtc-offer`/`rtc-answer`/`rtc-ice`; `202`. Unknown sender/offline target -> `404`. |
| `/api/signal?peer=...` | `GET` | Atomically drain `{messages}` (LPOP/EVAL); no content other than signaling. |
| `/api/stat` | `POST {peerId,event}` | Whitelisted metadata only; unknown types/`recorded:false`. |
| `/api/config` | `GET` | `{iceServers,polling,limits,storage,degraded}`; no secrets. |
| `/api/health`, `/healthz` | `GET` | `{ok:true,storage,...}`. `/healthz` redirects to `/api/health` on Vercel. |

Unknown `/api/*` returns JSON `404`. Errors are JSON. All API responses are
`no-store`. POST bodies are JSON, max 160 KiB. Security headers are applied.
Only `GET`, `HEAD`, `POST` are accepted.

### Admin API

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/admin/login` | `POST {password}` | Sets `ma_admin` cookie: `HttpOnly; SameSite=Lax; Path=/; Max-Age=43200`, `Secure` on HTTPS. |
| `/api/admin/logout` | `POST` | Deletes server session; clears cookie. |
| `/api/admin/session` | `GET` | `{authed:boolean}`. |
| `/api/admin/stats?range=today|7d|30d` | `GET` | Admin-only summary. `today`=1, `7d`=7, `30d`=30. |
| `/api/admin/export.csv?range=today|7d|30d` | `GET` | Admin-only `text/csv`, `attachment`, daily metadata. |
| `/admin` | `GET` | On Vercel, `302` to `/admin.html` or `/login.html`; local Node serves appropriate page. Direct admin page is guarded by `/api/admin/session`. |
| `/login.html` | `GET` | Admin login page. |

CSV header: `date,sessions,messages,files,bytes,failed`. Days are **UTC calendar
days**. Admin HTML/API responses are `no-store`.

### Admin stats: what is stored

Single Redis hash `ma:stats`; one daily row per UTC day. Only metadata. Stats
events whitelisted: `peer_connect`, `message_sent`, `file_offered`,
`file_accepted`, `file_declined`, `file_completed`, `file_failed`,
`file_cancelled`. Only `ok`, non-negative integer `bytes` and `durationMs`
are read; `direction`, `reason`, and unknown fields are ignored. Unknown event
types are ignored. **No message text, file name, file content, IP
address, peer display name, TURN secret, or session transcript is stored in stats.**

| Field | Meaning |
| --- | --- |
| Sessions | `POST /api/join` sessions in range (not hidden polls; reconnects count as a new session if not already present). |
| Peak peers | Highest concurrent presence count in range. |
| P2P connections | Initiating side `peer_connect` success/failure counts. |
| Messages | `message_sent` count; content never recorded. |
| Files sent | `file_completed`; total transferred = completed bytes. |
| Avg transfer time | Sender-measured `durationMs` mean for completed files. |
| Success rate | `completed / (completed + failed + declined + cancelled)`, one decimal. |
| Failed / declined / cancelled | File outcome counters. |

Counters retained **90 days**. Redis `EXPIRE` ~91 days on `ma:stats`, and
the first stat write each UTC day prunes older fields; local memory store uses
the same rules. Redis has no writable filesystem; local SQLite file
`data/musicair.db` is legacy and is not used or touched by v2.

## WebRTC / ICE / TURN

- `GET /api/config` returns `iceServers`. Default STUN:
  `{ urls: "stun:stun.l.google.com:19302" }`.
- Optional TURN: set `TURN_URL` (e.g. `turn:turn.example.com:3478`,
  `turns:turn.example.com:443`, or comma-separated), `TURN_USERNAME`,
  `TURN_CREDENTIAL`. If `TURN_URL` is empty, no TURN server is added.
- Public `musicair.vercel.app` is HTTPS, which is good for secure WebRTC; some
  networks still need TURN for UDP/ICE. Cross-network reliability depends on
  your TURN service; TURN carries encrypted media/data but is not used for
  message/file storage. Keep credentials in Vercel env, never in git. Free
  public TURN is usually quota-limited; use your own/Upstash-independent TURN
  provider for production. Localhost works without TURN.
- `RTCPeerConnection` receives `iceServers` from `/api/config`; signaling stops
  once the DataChannel opens. Offer/answer glare handling and pending-ICE
  queueing are preserved.

## Polling quota estimate (Upstash Free ~500k commands/month)

Assumes `POLL_IDLE_MS=8000`, visible tab, one Redis command per `/api/poll`.
There is no separate heartbeat/peers/signal-read request in idle because
`/api/poll` combines them.

Formula per always-visible tab:

`commands/month ~= (3,600,000 / idleMs) * activeHoursPerDay * 30`.

Rough 24/7 numbers before `/api/signal`, `/api/stat`, joins/admin:

| `POLL_IDLE_MS` | Polls/tab-month (24/7) | ~always-on tabs on 500k before events |
| --- | --- | --- |
| 6000 | 432,000 | ~1.15 |
| **8000 (default)** | **324,000** | **~1.5** |
| 15000 | 172,800 | ~2.9 |
| 30000 | 86,400 | ~5.8 |
| 60000 | 43,200 | ~11.6 |

- **Hidden tabs stop polling**, so real usage is active-time, not raw tab count.
  `pagehide` leaves; stale peers expire. Live P2P can continue while hidden;
  presence polling resumes on visibility.
- **Handshake is a short burst:** `POLL_HANDSHAKE_MS=700`; a short connection
  adds roughly `(handshake time / 0.7s)` polls + a few `/api/signal` pushes per
  peer; it stops immediately when DataChannel opens. Example: a 10 s handshake
  ~14 polls + ~4 signals ~18 commands.
- **Extra commands:** `/api/signal` ~1; `/api/stat` ~1 per message/file event;
  `/api/join` ~4; `/api/leave` ~1; `/api/heartbeat` ~2 if used instead of poll;
  `/api/peers` ~2-3 if used instead of poll; admin stats summary ~1 per refresh;
  CSV ~1. Admin dashboard auto-refresh every 15 s while visible adds ~1
  command/refresh; a 24/7 admin adds ~5,760/day.
- **Pipelines/EVAL reduce HTTP requests, not total Redis commands.** `/api/poll`
  uses one `EVAL` instead of separate `HGETALL`+`HSET`+`LPOP`. `LPOP count`
  drains up to 200 signals in that same command. `/api/signal` uses one `EVAL`.
  Stats use one `EVAL` per event. There is no scanning of many keys.
- **Free Vercel Hobby** still has function invocation, bandwidth, and duration
  limits. `/api/poll` also counts as a function invocation; at 500k polls/month
  this is a tight design, not a guarantee. Check current Vercel Hobby and
  Upstash Free quotas. To use less: increase `POLL_IDLE_MS` (e.g. 15000 or
  30000; `PEER_TTL_MS` is automatically at least 3x idle), close hidden tabs,
  close admin, avoid `/api/heartbeat`+`/api/peers` duplicates, or upgrade
  Upstash. `POLL_HANDSHAKE_MS` can stay 700.

Vercel `functions.maxDuration=10` is set for API routes; all operations are
short-lived HTTP calls with no long-running sockets, no timers on the server,
and no writable filesystem.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Local HTTP port. |
| `HOST` | `0.0.0.0` | Bind address; `127.0.0.1` restricts to this machine. |
| `ADMIN_PASSWORD` | *(empty)* | `/admin` password; empty locks admin. |
| `KV_REST_API_URL` | *(empty)* | Upstash/Vercel KV REST URL. Empty locally -> in-memory; **required on Vercel**. |
| `KV_REST_API_TOKEN` | *(empty)* | Upstash/Vercel KV REST token. Empty locally -> in-memory; **required on Vercel**. |
| `UPSTASH_REDIS_REST_URL` | *(empty)* | Alias for `KV_REST_API_URL`. |
| `UPSTASH_REDIS_REST_TOKEN` | *(empty)* | Alias for `KV_REST_API_TOKEN`. |
| `TURN_URL` | *(empty)* | Optional TURN URL or comma-separated list. |
| `TURN_USERNAME` | *(empty)* | Optional TURN username. |
| `TURN_CREDENTIAL` | *(empty)* | Optional TURN credential; keep secret. |
| `POLL_IDLE_MS` | `8000` | Presence poll idle interval; clamped 6000-60000. |
| `POLL_HANDSHAKE_MS` | `700` | Fast signaling poll while connecting; clamped 400-2000. |
| `PEER_TTL_MS` | `30000` | Peer liveness; clamped 15000-120000; effective >= 3x idle. |
| `VERCEL` | set by Vercel | On Vercel without Redis, shared API returns `503`; no memory fallback production. |

On Vercel set variables in Project Settings; `.env.example` is documentation
only. **No real secrets** are committed. Local app does not load `.env`.

## Project layout

```text
app/
  api/
    [...path].js       Vercel Node dispatcher for /api/*
    admin-page.js      /admin -> static admin/login page by cookie
  server/
    index.js           local dev server; mounts same shared API handlers
    app.js             local HTTP + static + admin-page adapter
    api.js             framework-neutral API (join/poll/signal/stat/admin)
    store.js           store interface; RedisStore (Upstash REST) + MemoryStore
    stats.js           metadata-only daily counters; 90-day retention
    auth.js            constant-time password, Redis sessions/rate limit, cookies
    vercel.js          Vercel (req,res) adapter
  public/
    index.html         sharing UI
    login.html         admin login
    admin.html         dashboard
    js/app.js          peer discovery, polling, WebRTC, transfer, checksum logic
    js/sha256.js       incremental SHA-256
    js/admin.js        dashboard
    js/login.js        login
  test/                Node built-in tests
  vercel.json          serverless routes/headers/functions
  data/                legacy local data; v2 does not open or modify SQLite
```

## Tests

```bash
npm test
```

Uses Node's built-in `node --test`. No external Redis/Upstash, no SQLite, no
WebSocket. Covers:

- join/leave/poll; presence; no-self; four-peer discovery; unknown peer rejoin;
- combined `/api/poll`; one-command signaling; targeted offer/answer/ICE;
  drained queues; signal/type/size validation;
- `/api/config`, STUN default + optional TURN; polling cadence values;
- admin `/admin`, login, `/api/admin/session`, 12h `HttpOnly SameSite=Lax`
  cookie, `Secure` on HTTPS, logout, `no-store`, `401`, `429 Retry-After`,
  `503`, CSV; rate limit stored in the store; no `ADMIN_PASSWORD` refusal;
- stats aggregation, CSV fields, privacy/schema, unknown event rejection,
  90-day retention, soft failure when store write fails, restart on same store;
- incremental SHA-256 vs Node `crypto` for empty, `abc`, Unicode, 1 MB, 100 MB;
- first page < 500 KB; CSP/security headers.

Last checked local run: **20 tests, 20 passed** (`node --test test/*.test.js`).
Cannot verify real Upstash/Vercel production without env; no deploy is performed
by this project. Real 2-tab browser check should be run on a Vercel deployment
with `KV_REST_API_*` + `ADMIN_PASSWORD`; localhost 2-tab check uses memory.

## Security and privacy notes

- **P2P only for user content.** No HTTP upload. Server sees only presence,
  display names/ids, signaling SDP/ICE, and `/api/stat` metadata; never file
  bytes, message text, file names, file contents. `POST /api/signal` payloads
  are limited to 120 KiB and TTL 60 s. No third-party CDN.
- **Admin metadata only.** No raw IP/filename/message content in stats. `ma:stats`
  has counters/bytes/durations/outcomes; `ma:peers` has id/name/lastSeen;
  signal lists short-lived; admin session token is a random 32-byte value keyed in
  Redis, not returned except in the `HttpOnly` cookie; raw IP is only in a
  hashed rate-limit key with TTL 10 min.
- **HTTPS on Vercel.** `Secure` cookie when `x-forwarded-proto=https`. Localhost
  HTTP uses non-Secure cookie. `SameSite=Lax`, `HttpOnly`, `Path=/`, 12h.
- **Constant-time** `ADMIN_PASSWORD` comparison (`timingSafeEqual` on SHA-256).
  No real secrets in repo/`.env.example`. Rate limit key hashes IP.
- **Serverless safe:** no `fs` writes; no `data/musicair.db`; no `ws`; no
  `better-sqlite3`; no build step; Node >=20. `data/` is not touched.
- **CSP** `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src
  'none'; base-uri 'none'; frame-ancestors 'none'`; `X-Content-Type-Options`,
  `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`. Local admin pages
  `no-store`. Static app has no inline scripts.
- **Original v1.1 behavior preserved:** peer discovery, accept/decline/cancel,
  queued sends, retry, failed states + reasons, SHA-256 checksum, size checks,
  backpressure, one-at-a-time, mid-transfer peer-loss fix, metadata-only admin,
  CSV, recent `docs/` preserved. v1 `docs/SCOPE.md` says SQLite/WebSocket for
  v1; v2 supersedes runtime but not the security requirements.

## Troubleshooting

- **Offline / no peers:** both tabs must use the same URL/room; check `/api/config`
  and `/api/health`; Online status needs `/api/join` + `/api/poll`. On Vercel,
  ensure `KV_REST_API_URL`/`KV_REST_API_TOKEN` (or Upstash aliases) are set for
  the environment and `"storage":"redis"`. Do not mix two Redis DBs.
- **Vercel 503 `Redis is not configured`:** add Upstash KV env; in-memory cannot
  span serverless instances. Redeploy. Local works without Redis.
- **"Connecting…" / no P2P:** check `/api/config` `iceServers`; allow UDP;
  configure `TURN_URL/USERNAME/CREDENTIAL`. Vercel HTTPS cannot fix UDP/TURN
  limits. `GET /api/signal`/`/api/poll` `404 rejoin` rejoins. Cross-network
  needs TURN; host-candidates-only is not used in v2 because STUN default is on.
- **Admin `503`:** set `ADMIN_PASSWORD`. **`429`:** five bad attempts/10 min per
  IP stored in Redis; wait `Retry-After`. **`401`:** wrong password/session.
- **Admin not authed direct `/admin.html`:** `/admin` is preferred; direct page
  checks `/api/admin/session` and redirects to `/login.html`.
- **Port in use:** `PORT=3001 npm start`. **`.env` not read:** export vars.
- **Slow large transfer:** backpressure + one-at-a-time; keep both tabs open;
  hidden tab stops presence polling but live channel may continue; in-flight
  transfers fail if channel closes. Retry when peer is back.
- **Vercel quota:** increase `POLL_IDLE_MS`, stop hidden/admin tabs, check
  Upstash `500k/month` and Vercel Hobby current limits. No server timers remain.

## Legacy

v1 used WebSocket `/ws`, `ws`, SQLite `better-sqlite3`, `DB_PATH`, and
`data/musicair.db`. v2 removes runtime usage and packages; a legacy
`data/musicair.db` file is not opened, migrated, deleted, or modified. No
migration is needed for v2 stats; previous v1 stats are not imported. Existing
`docs/` content is preserved; this README is updated for v2 and retains the
original local-run, privacy, limits, admin, test and troubleshooting material.
