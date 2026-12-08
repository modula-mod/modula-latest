-- 167_p18_miniapps_bots: Mini Apps + Bots (P18, FEATURES.md section 12;
-- design ~/workspace/social-features-build/designs/P18-MINIAPPS-DESIGN.md).
--
-- Option A of the design: Mini Apps fit inside Modula's standing rule
-- (NO downloaded executable JavaScript). A Mini App is a Forge contribution
-- package class in the registry: a versioned, hash-pinned package whose
-- manifest (section 5.1 of the design) is the entire runtime contract.
-- Manifests that declare remote/executable content (a URL entry point, a
-- web/html/script URL, a wildcard network origin) are rejected by the
-- manifest validator in src/domains/miniapps/manifest.ts before a row can
-- exist here. Nothing in this migration or the routes downloads or
-- executes code at runtime.
--
-- Package class (design section 3.1): greenfield_mini_apps is the registry
-- record for the mini-app class, keyed by (namespaced id, version) because
-- a version is immutable. Submission rides the existing Forge pipeline:
-- forge_draft_id references the forge_drafts row the builder drove through
-- draft -> generate -> validate -> submit, and package_hash is taken from
-- that draft's package_sha256. Publishing stops at the existing signing
-- gate (design section 9): a row can reach published only when an
-- externally-made signature and its key id are recorded; this migration
-- creates no signing path and the server never signs.
--
-- Installs (design section 3.3): greenfield_mini_app_installs is its OWN
-- record, deliberately not entangled with Premium entitlements (the
-- entitlements endpoint sits inside the premium flag block and is not
-- live in production) -- a free Mini App must be installable by a free
-- user.
--
-- Bots (design section 4): a bot is an automated actor owned by an
-- account. greenfield_bots carries the bot identity; actor_id points at an
-- actors row of kind 'service' created with the bot, so the bot can be a
-- conversation member and the sender of real conversation messages through
-- the Bot API. Bot API tokens are secrets: only the SHA-256 hash is stored
-- (token_hash); the plaintext token is shown exactly once at creation.
-- webhook_signing_secret is the HMAC key for signed webhook deliveries
-- (design section 4.2); it is not an authentication credential, and table
-- grants below restrict the whole bots table to modula_api.
--
-- Declarative tier (design section 12): kind = 'declarative' rows carry a
-- declarative_schema inside the manifest JSON -- UI declared as data,
-- rendered by native components, logic on the builder's server through
-- the Bot API. No client code at all.
--
-- Bot events: callbacks (inline-keyboard taps) and Mini App data
-- submissions are recorded in greenfield_bot_events; message updates for
-- the long-poll endpoint are read from greenfield_conversation_messages
-- in conversations the bot belongs to. No new realtime infrastructure.
--
-- No sequences. Atlas: R-mini-apps and R-bots (account-private /
-- non-replicable) in tools/decentralisation-atlas/classifications.mjs.

CREATE TABLE greenfield_bots (
  bot_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL,
  webhook_url TEXT,
  webhook_signing_secret TEXT,
  commands JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(commands) = 'array'),
  linked_mini_app_ids JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(linked_mini_app_ids) = 'array'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_bots_owner_idx ON greenfield_bots (owner_account_id);
CREATE INDEX greenfield_bots_token_hash_idx ON greenfield_bots (token_hash);

CREATE TABLE greenfield_mini_apps (
  mini_app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  publisher_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  owner_bot_id TEXT REFERENCES greenfield_bots(bot_id) ON DELETE SET NULL,
  forge_draft_id TEXT,
  kind TEXT NOT NULL DEFAULT 'rn' CHECK (kind IN ('rn', 'declarative')),
  package_hash TEXT,
  signature TEXT,
  signature_key_id TEXT,
  manifest JSONB NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  surfaces JSONB NOT NULL CHECK (jsonb_typeof(surfaces) = 'array'),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'in_review', 'published', 'revoked', 'suspended')),
  category TEXT NOT NULL DEFAULT 'utilities',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon_url TEXT,
  install_count INTEGER NOT NULL DEFAULT 0 CHECK (install_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (mini_app_id, version)
);

CREATE INDEX greenfield_mini_apps_publisher_idx ON greenfield_mini_apps (publisher_account_id);
CREATE INDEX greenfield_mini_apps_status_idx ON greenfield_mini_apps (status, category);
CREATE INDEX greenfield_mini_apps_owner_bot_idx ON greenfield_mini_apps (owner_bot_id) WHERE owner_bot_id IS NOT NULL;

CREATE TABLE greenfield_mini_app_installs (
  install_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  mini_app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  installed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  uninstalled_at TIMESTAMPTZ,
  FOREIGN KEY (mini_app_id, version) REFERENCES greenfield_mini_apps(mini_app_id, version) ON DELETE CASCADE,
  UNIQUE (account_id, mini_app_id)
);

CREATE INDEX greenfield_mini_app_installs_account_idx
  ON greenfield_mini_app_installs (account_id) WHERE uninstalled_at IS NULL;

CREATE TABLE greenfield_bot_events (
  event_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES greenfield_bots(bot_id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('callback', 'mini_app_data', 'member_added', 'member_removed')),
  conversation_id TEXT,
  actor_id TEXT,
  message_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object'),
  webhook_status TEXT CHECK (webhook_status IN ('delivered', 'failed') OR webhook_status IS NULL),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX greenfield_bot_events_poll_idx ON greenfield_bot_events (bot_id, created_at);

-- Inline keyboards (design section 4.3): structured button data a bot
-- attached to one of its messages. The client renders these as native
-- buttons; a tap comes back as a callback event. No HTML, no WebView.
CREATE TABLE greenfield_bot_message_keyboards (
  message_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES greenfield_bots(bot_id) ON DELETE CASCADE,
  keyboard JSONB NOT NULL CHECK (jsonb_typeof(keyboard) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON greenfield_bots, greenfield_mini_apps, greenfield_mini_app_installs, greenfield_bot_events, greenfield_bot_message_keyboards FROM PUBLIC, modula_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_bots, greenfield_mini_apps, greenfield_mini_app_installs, greenfield_bot_events, greenfield_bot_message_keyboards TO modula_api;
GRANT SELECT ON greenfield_mini_apps TO modula_worker, modula_backup;
GRANT SELECT ON greenfield_mini_app_installs, greenfield_bot_events, greenfield_bot_message_keyboards TO modula_backup;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '167')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
