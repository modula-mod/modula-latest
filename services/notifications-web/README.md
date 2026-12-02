# notifications.modula.digital — notification centre (redesign, 2026-11-29)

A notification centre, not a settings page: sign in, turn push on, read
your notifications, manage what you receive, see live service status —
and, for admins, send notifications and manage automations. The
subscription API lives on api.modula.digital; this site is static files
only. Full audit + design: `~/workspace/notifications-redesign/REPORT.md`.

## Files

- `index.html` / `app.js` — the centre: sign-in (with opt-in "stay signed
  in" via the refresh token), push on/off + a local test, your subscribed
  browsers and phones, the notifications list (All/Unread, load more,
  mark all read), and both preference systems.
- `site.css` — shared stylesheet for all pages (one visual identity).
- `common.js` — shared sign-in state, API helper (with one silent
  refresh on 401), live status strip. Loaded on every page.
- `send.html` / `send.js` — admin compose + send for the phone app:
  review-before-sending step, templates saved in this browser only,
  delivery polling, recent sends. "Everyone" means phone-app users with
  push on — browser-only subscribers are not included yet (server gap).
- `newsroom.html` / `newsroom.js` — Newsroom composer (admin only):
  editions list, block editor for the six design blocks (headline,
  standfirst, story paragraphs, summary list, one button — wordmark and
  footer are fixed), light + dark preview from the real render path,
  test-send, schedule, send (disabled until a test send succeeded for
  that edition, as the server enforces). Talks to the compose API
  (`/v1/admin/newsroom/editions`); until that API is deployed the page
  says so honestly, like the triggers page. Smoke test:
  `tests/newsroom-composer.test.mjs` (`node --test` under `tsx`, so the
  preview payload comes from the real API render).
- `builder.html` / `builder.js` — Builder dashboard (admin only):
  enrolments (approve/suspend), Forge review queue (approve/reject with
  reason), the Forge draft run (step 9:
  create/generate/validate/submit the fixed Newsroom draft, with the review
  queue refresh on submit), publishers & namespaces (verify), organisations, products,
  and install codes. Calls the step-3 admin list endpoints
  (`/v1/admin/developer/*`, `/v1/admin/forge/reviews`) plus the existing
  action endpoints; until the step-3 update is deployed each section says
  so honestly instead of inventing rows. The codes section is stubbed
  pending step 6 — the codes endpoint does not exist yet, so it renders
  the pending state and never a plaintext code. Smoke test:
  `tests/builder-dashboard.test.mjs` (`node --test` under `tsx`, with the
  API stubbed and every call recorded).
- `triggers.html` / `triggers.js` — admin automations (rules): list,
  on/off, config summary, recent firings. Needs the triggers API
  (separate PR); until it is deployed the page says so honestly.
- `status.html` — live status: reads `/v1/status` from the API (it
  allows this origin) and falls back to `health.json`; refreshes every
  minute; includes a mail row.
- `sw.js` — receives pushes and shows them; tapping one opens that
  notification in the centre (`/?notification=<id>`).
- `health.json` — static fallback status, updated by hand at each
  deploy. Keep it plain ASCII only — it is served without a charset, so
  any non-ASCII character renders as mojibake. The live API is the
  source of truth whenever it answers.
- `manifest.json`, `icon.svg` — installable as a standalone web app.

## What the server offers (and does not)

Live: web push end-to-end, the notifications list (cursor-paginated,
mark-read / mark-all-read), both preference systems, live `/v1/status`.
Live: admin sends + history + aggregate delivery counts (#232, merged and deployed 2026-11-29).
Not available yet: audience preview before sending, scheduled sends,
server-side drafts/templates, per-recipient delivery detail, admin
broadcasts in the centre list, unread-count endpoint, list filters,
deep links on list rows, actor names on list rows. See
`~/workspace/notifications-redesign/server-capabilities.md` (gap list
G1–G12) — each is a named follow-up PR.

## Deploy (operator)

1. DNS (Cloudflare): A record `notifications` → 87.106.40.136, proxied.
2. Hestia (as root over SSH):
   `v-add-web-domain andrei notifications.modula.digital`
   `v-add-letsencrypt-domain andrei notifications.modula.digital`
3. Bump the asset version: every asset URL carries `?v=YYYYMMDD-N`
   (`site.css`, `common.js`, `app.js`, `send.js`, `triggers.js`,
   `newsroom.js`, `builder.js`, and the service-worker registration
   inside `common.js`). Bump the number
   on every release — Cloudflare caches the old scripts otherwise (it
   served the pre-redesign `app.js`/`sw.js` for hours after the last
   update; the HTML itself is not cached, so a new `?v=` takes effect
   immediately). Then purge the Cloudflare cache for the site as well.
4. Back up the docroot first:
   `tar czf /root/modula-backups/notifications-site-<UTC timestamp>.tar.gz -C /home/andrei/web/notifications.modula.digital public_html`
   Then copy this directory to the document root:
   `/home/andrei/web/notifications.modula.digital/public_html/`
   (explicit files only — never a bare `.` entry — then `chmod 755` the
   docroot, `chmod 644` all files, `chown andrei:andrei` throughout.
   A bare-tar upload once left the docroot 2770/660 and 403'd the whole
   site for ~5 minutes.)
5. The API must allow this origin: `https://notifications.modula.digital`
   in `MODULA_ALLOWED_ORIGINS` (API env) + VAPID env in API + worker,
   containers recreated.
6. At each deploy, update `health.json` (`status`, `webPush`,
   `apnsSender`, `message`, `updatedAt`) to match what is actually live.
7. Verify: `curl -s https://notifications.modula.digital/health.json`
   returns 200; `curl -s 'https://notifications.modula.digital/app.js?v=<BUILD>'`
   returns the new bytes (not the cached old ones); open the site in a
   browser, sign in, turn notifications on, and send a test notification
   — it should arrive even with the tab closed.
