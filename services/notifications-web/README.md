# notifications.modula.digital — static site

Minimal web presence for Modula push notifications: a sign-in + subscribe
page, the service worker that displays incoming pushes, and the admin send
page for the native phone app. The subscription API lives on
api.modula.digital; this site is static files only.

## Files

- `index.html` — sign-in, subscribe/unsubscribe, recent notifications,
  service-status section.
- `app.js` — talks to the API: sign in, fetch the VAPID public key,
  subscribe/unsubscribe this browser, verify the server still has this
  browser registered, list + mark-read notifications. The access token is
  kept in `sessionStorage` only (closing the tab signs out); it is never
  stored on disk. Every failure path explains the state in plain words
  (including "not switched on yet" while the web-push backend is undeployed).
- `sw.js` — receives pushes and shows them; tapping one opens the centre
  (or the web URL the payload carries). A push with no usable payload shows
  a generic notification instead of an empty one.
- `send.html` / `send.js` — admin compose + send page for the phone app
  (PR #232). Same sign-in, live char counts, `modula://` deep-link
  validation, audience picker, delivery polling, recent sends.
- `health.json` — static service-status file, updated by hand at each
  deploy. The homepage reads it for its status section and notice. It must
  stay honest: `webPush` / `apnsSender` are `not_deployed` until the
  backend pieces land in production. Keep it plain ASCII only — the file is
  served without a charset, so any non-ASCII character renders as mojibake.
- `status.html` — the human-readable status page. It fetches
  `health.json` and renders each service with a clear state. The footer's
  "Service status" link points here, not at the raw JSON file.
- `manifest.json`, `icon.svg` — installable as a standalone web app.

## Deploy (operator)

1. DNS (Cloudflare): A record `notifications` → 87.106.40.136, proxied.
2. Hestia (as root over SSH):
   `v-add-web-domain andrei notifications.modula.digital`
   `v-add-letsencrypt-domain andrei notifications.modula.digital`
3. Copy this directory to the document root:
   `/home/andrei/web/notifications.modula.digital/public_html/`
   (all files, including `health.json`, `send.html` and `send.js`).
4. The API must allow this origin: add `https://notifications.modula.digital`
   to `MODULA_ALLOWED_ORIGINS` (API env) and recreate the API container.
5. At each deploy, update `health.json` (`status`, `webPush`,
   `apnsSender`, `message`, `updatedAt`) to match what is actually live.
6. Verify: `curl -s https://notifications.modula.digital/health.json`
   returns 200; open the site in a browser, sign in, turn notifications on,
   and send a test notification (DM yourself from another account) — it
   should arrive even with the tab closed.
