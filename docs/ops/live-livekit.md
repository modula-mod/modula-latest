# P1 LIVE — LiveKit media plane deploy runbook

Status: **documented, not deployed.** Nothing here has been applied to the
VPS. Andy approves every step below before it runs.

Live streams stay hidden in every client until the API reports
`GET /v1/live/capabilities` → `enabled: true`. That only happens when
`MODULA_LIVE_ENABLED=true` **and** `MODULA_LIVEKIT_URL` (wss://) plus the
LiveKit API key and secret are all set. With any of them missing, every
live route answers `503 LIVE_UNAVAILABLE` and the capability endpoint
reports `enabled: false` with the missing pieces listed in `details`.

## What ships

| Piece | Where |
|---|---|
| Migration `141_live_streaming` (+ `.down.sql`) | `services/greenfield-api/migrations/` |
| Live domain: policy, service, LiveKit JWT minting | `services/greenfield-api/src/domains/live/` |
| REST routes `/v1/live/*` (26 routes) | `services/greenfield-api/src/app/register-live-routes.ts` |
| Live fan-out + lifecycle sweep | `services/greenfield-worker/src/notifications/live.ts`, `src/live/sweep.ts` |
| LiveKit compose service | `ops/docker/compose.livekit.yml` |
| LiveKit config template | `ops/livekit/livekit.yaml.template` |
| This runbook | `docs/ops/live-livekit.md` |

## 1. DNS and TLS

1. `live.modula.digital` → A `87.106.40.136` (and AAAA if IPv6 is wanted).
2. Issue a certificate for `live.modula.digital` (same tooling as the API
   cert). nginx terminates TLS and proxies wss:// to LiveKit on 7880 —
   see step 3. LiveKit itself does not need the certificate on this
   single-node layout.

## 2. Secrets and env

Generate once, store in the existing secrets location:

```sh
openssl rand -base64 48   # LiveKit API secret (>= 32 chars)
```

`/etc/modula/livekit.env` (0600, root only) — copy from
`livekit.env.template` in this bundle:

```sh
LIVEKIT_API_KEY=modula-livekit-01
LIVEKIT_API_SECRET=<generated secret>
```

`/etc/modula/greenfield-api.env` (add; keep `MODULA_LIVE_ENABLED=false`
until the smoke test passes):

```sh
MODULA_LIVE_ENABLED=false
MODULA_LIVEKIT_URL=wss://live.modula.digital
MODULA_LIVEKIT_API_KEY=modula-livekit-01
MODULA_LIVEKIT_API_SECRET=<same generated secret>
```

The same key/secret pair is the only shared secret between the API and
LiveKit: the API mints publisher/subscriber JWTs with it (HS256, 4h TTL),
LiveKit verifies them. Rotating it means updating both files and
restarting both services; in-flight streams drop.

## 3. nginx

Add a location to the API vhost (or a dedicated `live.modula.digital`
server block) proxying WebSocket + HTTP to `127.0.0.1:7880`:

```nginx
location / {
    proxy_pass http://127.0.0.1:7880;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 86400s;
}
```

`nginx -t` then reload. The 24h read timeout matches the 4h max stream
duration with headroom; LiveKit heartbeats keep the socket alive.

## 4. Start LiveKit

```sh
cp livekit.yaml.template /etc/modula/livekit.yaml   # review the placeholders first
docker compose -f ops/docker/compose.livekit.yml up -d
docker compose -f ops/docker/compose.livekit.yml ps
docker logs modula-livekit-livekit-1 --tail 50     # expect "starting LiveKit server"
```

LiveKit binds host networking: 7880 (HTTP/signalling), 7881 (RTC TCP),
UDP 50000–60000 (media). Confirm the firewall allows those before
declaring the deploy done.

## 5. Smoke test, then flip the flag

```sh
LIVEKIT_URL=wss://live.modula.digital API_URL=https://api.modula.digital \
  LIVEKIT_API_KEY=modula-livekit-01 LIVEKIT_API_SECRET=<secret> \
  ./smoke-test.sh
```

The script checks LiveKit health, that the API reports live enabled, and
that the LiveKit server API answers. Then, manually, with two accounts
(host + viewer) in the native app:

1. Host creates a stream and goes live (18+, 1,000 followers required).
2. Host publishes camera + mic; viewer joins and sees/hears the host.
3. Viewer sends a chat message and a reaction; host sees both.
4. Host ends the stream; the room closes and the stream shows `ended`.

Only after that round-trip passes, flip the flag and restart the API:

```sh
# /etc/modula/greenfield-api.env
MODULA_LIVE_ENABLED=true
# restart the API (greenfield-production.sh path or docker compose restart)
```

## 6. TURN

`docs/ops/calls-coturn.md` covers the coturn service (documented, not
deployed). When it lands, uncomment the `turn:` section of
`/etc/modula/livekit.yaml` and restart LiveKit. Until then, clients
behind symmetric NATs fall back to the TCP port (7881); some will fail
ICE — that is a known v1 limitation, not a misconfiguration.

## 7. Operations notes

- Max stream duration is 4h (`MODULA_LIVE_MAX_DURATION_MINUTES`, default
  240). The worker sweep ends over-long streams every minute.
- Viewer cap is 500 (`MODULA_LIVE_MAX_VIEWERS`); the cap is enforced on
  join and on subscriber token minting.
- Rooms are named `live-<streamId>`; a room with no participants closes
  after 5 minutes (`empty_timeout`).
- Recording/egress is v2 (P7 owns reels): streams end cleanly with no
  replay today. Do not enable LiveKit egress until P7 lands.
- Gifts settle through P2's ledger; the gifts endpoint is not part of P1.
