-- 159_p20_year_in_review_recaps: Year in Review / Recap (P20, FEATURES.md §12).
--
-- YouTube Recap 2026 model, Modula way: a personalised annual recap of up
-- to 13 cards, generated from data that already exists — top posts, top
-- Moliboo moments, most-played games, year in numbers — and shareable via
-- an unguessable share token. No new data collection: every card reads
-- existing tables (posts, reactions, comments, follows, creator post
-- views, stories, reels, Gubic play sessions, Moliboo events / care
-- actions / Genesis instances).
--
-- One snapshot row per (account, year). The payload is the computed recap
-- DTO (see packages/api-contracts/src/recap.ts); the service recomputes
-- it on read while the year is still running (at most once an hour) and
-- treats a snapshot generated after the year ended as final — a stored
-- snapshot with complete = true is never recomputed on read. POST
-- /v1/me/recap/:year/regenerate always recomputes, for data corrections.
--
-- Sharing: share_token is an unguessable UUID. GET /v1/recap/share/:token
-- serves the snapshot to anyone holding the token; the owner rotates it
-- (POST .../share) or revokes it (DELETE .../share, token set NULL).
-- Sharing is opt-in per year: no token, no public read.
--
-- No sequences (avoids the ledger-security sequence-coverage check).
-- Reversible: dropping the table loses the generated snapshots only —
-- every card is recomputable from the source tables, so the down
-- migration is lossless in substance. The chain falls back to 158.
--
-- Atlas: R-year-recaps (account-private / non-replicable — a recap is the
-- owner's private year summary; a shared recap moves only via its
-- share token, never as a replicated row) in
-- tools/decentralisation-atlas/classifications.mjs. No outbox event is
-- emitted: generation is a private read-model snapshot of the owner's
-- own data, and share create/rotate/revoke are written to the audit log
-- by the service instead.

CREATE TABLE greenfield_year_recaps (
  recap_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  card_count INTEGER NOT NULL CHECK (card_count BETWEEN 0 AND 13),
  complete BOOLEAN NOT NULL DEFAULT FALSE,
  share_token TEXT UNIQUE,
  share_created_at TIMESTAMPTZ,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, year)
);

CREATE INDEX greenfield_year_recaps_account_idx
  ON greenfield_year_recaps (account_id, year);

CREATE INDEX greenfield_year_recaps_share_idx
  ON greenfield_year_recaps (share_token)
  WHERE share_token IS NOT NULL;

REVOKE ALL ON greenfield_year_recaps FROM PUBLIC, modula_api, modula_worker;
GRANT SELECT ON greenfield_year_recaps TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_year_recaps TO modula_api;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '159')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
