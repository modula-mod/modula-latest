# notifications.modula.digital — static site

Minimal web presence for Modula push notifications: a sign-in + subscribe
page and the service worker that displays incoming pushes. The subscription
API lives on api.modula.digital; this site is static files only.

## Files

- `index.html` — sign-in, subscribe/unsubscribe, recent notifications.
- `app.js` — talks to the API: sign in, fetch the VAPID public key,
  subscribe/unsubscribe this browser, list + mark-read notifications.
  The access token is kept in `sessionStorage` only (closing the tab signs
  out); it is never stored on disk.
- `sw.js` — receives pushes and shows them; tapping one opens the centre
  (or the web URL the payload carries).
- `manifest.json`, `icon.svg` — installable as a standalone web app.
- `health.json` — served by Hestia alongside these files (see below).

## Deploy (operator)

1. DNS (Cloudflare): A record `notifications` → 87.106.40.136, proxied.
2. Hestia (as root over SSH):
   `v-add-web-domain andrei notifications.modula.digital`
   `v-add-letsencrypt-domain andrei notifications.modula.digital`
3. Copy this directory to the document root:
   `/home/andrei/web/notifications.modula.digital/public_html/`
   and place a `health.json` next to it, e.g.
   `{"status":"ok","service":"notifications-web","version":"1.0.0"}`.
4. The API must allow this origin: add `https://notifications.modula.digital`
   to `MODULA_ALLOWED_ORIGINS` (API env) and recreate the API container.
5. Verify: `curl -s https://notifications.modula.digital/health.json`
   returns 200; open the site in a browser, sign in, turn notifications on,
   and send a test notification (DM yourself from another account) — it
   should arrive even with the tab closed.
