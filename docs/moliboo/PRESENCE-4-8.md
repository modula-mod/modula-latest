# Moliboo Presence — Matei's ideas 4–8 (server first slice)

Migration 187 provisional (parallel clusters may claim it; renumber at merge).
Own-account only on every route; account from auth, never body/path.

- **4 Stillness** `POST /v1/me/moliboo/presence/return`, `GET .../presence`.
  Still after 14 days. Return reports only governed `intelligence_runs`
  finished in the gap, or "Nothing ran while you were away." No mood, decay,
  streak or guilt field exists.
- **5 Communication Passport** `GET/PUT /v1/me/moliboo/passport` — language
  (system/en/ro/ro-en), plain language, literal-first, pace, verbosity,
  captions, humour. Explicit prefs, no diagnosis. Consumed in the AI Moliboo
  fragment loader; captions/pace also need native consumption (owed).
- **6 Quiet Company** `POST/DELETE .../presence/quiet` (max 72h). Suppresses
  Moliboo-care push server-side and instructs the fragment: no advice, goals,
  reminders or sales unless asked. Company, not treatment — no therapy claim.
  Native greeting/celebration presentation must also read this state (owed,
  blocked behind Alive A0 native draft).
- **7 Our Dictionary** `GET/PUT/DELETE /v1/me/moliboo/dictionary` + export.
  Private by construction (no visibility column). Only `useInChat` entries,
  capped at 20, reach the owner's own fragment.
- **8 Keys on the Ring** `GET /v1/me/keys`, `POST /v1/me/keys/revoke`. Real
  rows only: module permission states (exact reason, risk, required,
  last-used stamped on real enforcement) and AI remote-cloud. Remove =
  revoke the row, with the consequence stated. Moliboo tool grants are not
  user-held rows yet, so none are shown or invented.

Owed: native UI (after Alive A0), captions/pace native consumption, greeting
suppression client-side, Trust Ladder grants joining the ring when they exist,
signing boundary tip test update by its owner (any post-186 migration breaks
its rollback expectation; untouched here).
