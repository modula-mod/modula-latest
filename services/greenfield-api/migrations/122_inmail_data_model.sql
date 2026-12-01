-- 122_inmail_data_model: In-Mail Phase 4 PR 2 — data model for external mail.
--
-- DESIGN.md §4 (per-user-email-and-in-mail-integration): external mail is
-- stored in the existing inmail conversations/messages tables with two new
-- sidecar tables, and the messages table gains a nullable actor sender plus
-- an external mail address, with a CHECK that exactly one is set.
--
-- Additive only. No DROP of a table or column, no data deletion, no change
-- to existing rows' semantics:
-- - greenfield_conversation_messages.sender_actor_id becomes nullable.
--   Every existing row has an actor and no address, so the new exactly-one
--   CHECK holds on existing data (proven by the migration test, which
--   migrates through 121 with a pre-existing internal message first).
-- - greenfield_mail_jobs gains four nullable sender columns and the
--   template_id CHECK admits 'inmail-send'. Nothing about the transactional
--   templates changes: the CHECK list is the 063 list plus two ids.
-- - 'welcome' is admitted here too. PR #265 (email templates, unmerged)
--   claims migration number 122 on its own branch and adds 'welcome' to
--   this same CHECK. Admitting it here keeps the CHECK correct whichever
--   122 lands first: if #265 lands first, this migration preserves
--   'welcome'; if this lands first, #265's merge-time renumber must carry
--   'inmail-send' forward into its widened CHECK (coordinator's job).
--
-- The job columns reference their owners with ON DELETE SET NULL: a mail
-- job is audit history (queued/sent/failed with retries), so deleting the
-- thread, message or identity must not delete the job row.

-- ---- new tables (DESIGN.md §4.2) ---------------------------------------

-- One row per imported/sent external message. The In-Mail message row
-- holds the plain-text excerpt; this holds everything email-shaped.
CREATE TABLE greenfield_mail_messages (
  message_id TEXT PRIMARY KEY REFERENCES greenfield_conversation_messages(message_id) ON DELETE CASCADE,
  mail_identity_id TEXT NOT NULL REFERENCES greenfield_mail_identities(mail_identity_id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  rfc822_message_id TEXT,                 -- <...> from Message-ID; NULL only if the sender omitted it
  in_reply_to TEXT,
  references_header TEXT,                 -- raw References header, for threading
  thread_root_message_id TEXT,            -- root Message-ID of the RFC thread
  from_address TEXT NOT NULL,
  from_display_name TEXT,
  to_addresses TEXT[] NOT NULL DEFAULT '{}',
  cc_addresses TEXT[] NOT NULL DEFAULT '{}',
  subject_raw TEXT,
  text_body_full TEXT,                    -- full plain-text body (no 20k cap)
  html_body_sanitized TEXT,               -- NULL in v1 (plain text only, DESIGN.md §4.4)
  has_attachments BOOLEAN NOT NULL DEFAULT FALSE,
  imap_uidvalidity BIGINT,
  imap_uid BIGINT,
  imap_folder TEXT NOT NULL DEFAULT 'INBOX',
  received_at TIMESTAMPTZ,                -- Date: header
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (mail_identity_id, rfc822_message_id),   -- dedup key 1 (NULLs don't collide)
  UNIQUE (mail_identity_id, imap_uidvalidity, imap_uid) -- dedup key 2
);
CREATE INDEX greenfield_mail_messages_thread_idx ON greenfield_mail_messages(mail_identity_id, thread_root_message_id);

-- One row per mailbox: poll cursor + health. The sweeper reads this.
CREATE TABLE greenfield_mail_sync_state (
  mail_identity_id TEXT PRIMARY KEY REFERENCES greenfield_mail_identities(mail_identity_id) ON DELETE CASCADE,
  uidvalidity BIGINT,
  last_uid BIGINT,
  last_polled_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  last_error_message TEXT,                -- redacted, never a credential
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON greenfield_mail_messages, greenfield_mail_sync_state TO modula_api, modula_worker;
GRANT SELECT ON greenfield_mail_messages, greenfield_mail_sync_state TO modula_backup;

-- ---- messages: nullable actor sender + external address ------------------
-- DESIGN.md §4.1: an inbound message from someone@gmail.com has no actor.
-- Shadow actors and owner-as-sender were both rejected; the minimal fix is
-- a nullable sender with exactly one of (actor, mail address) set. Outbound
-- send-as rows keep sender_actor_id = the owner and carry send_status
-- instead (NULL for internal/inbound messages).
ALTER TABLE greenfield_conversation_messages
  ALTER COLUMN sender_actor_id DROP NOT NULL,
  ADD COLUMN sender_mail_address TEXT,
  ADD CONSTRAINT greenfield_conversation_messages_sender_check
    CHECK ((sender_actor_id IS NULL) <> (sender_mail_address IS NULL)),
  ADD COLUMN send_status TEXT CHECK (send_status IN ('queued','sending','sent','failed')),
  ADD COLUMN send_error TEXT;

-- ---- mail jobs: send-as sender columns + 'inmail-send' -------------------
-- DESIGN.md §4.2: the send-as branch of mail.deliver reuses
-- greenfield_mail_jobs; these columns name the sender instead of the
-- system SMTP account. All nullable: transactional mail never sets them.
ALTER TABLE greenfield_mail_jobs
  ADD COLUMN sender_account_id TEXT REFERENCES greenfield_accounts(account_id) ON DELETE SET NULL,
  ADD COLUMN sender_mail_identity_id TEXT REFERENCES greenfield_mail_identities(mail_identity_id) ON DELETE SET NULL,
  ADD COLUMN inmail_conversation_id TEXT REFERENCES greenfield_conversations(conversation_id) ON DELETE SET NULL,
  ADD COLUMN inmail_message_id TEXT REFERENCES greenfield_conversation_messages(message_id) ON DELETE SET NULL;

-- Widen the template_id CHECK (063 pattern: drop + re-add). The list is the
-- 063 list plus 'welcome' (see the header note on the #265 collision) plus
-- 'inmail-send'.
ALTER TABLE greenfield_mail_jobs DROP CONSTRAINT IF EXISTS greenfield_mail_jobs_template_id_check;
ALTER TABLE greenfield_mail_jobs ADD CONSTRAINT greenfield_mail_jobs_template_id_check CHECK (template_id IN (
  'verification',
  'verification-code',
  'verify-email',
  'welcome',
  'password-reset',
  'password-changed',
  'passwordless-login',
  'new-sign-in',
  'email-changed',
  'contact-email-changed',
  'passkey-added',
  'passkey-removed',
  'authenticator-enabled',
  'authenticator-disabled',
  'recovery-used',
  'recovery-code-used',
  'sessions-revoked',
  'mail-forwarding-changed',
  'forwarding-changed',
  'modula-mail-activated',
  'invite',
  'account-deletion',
  'account-deletion-requested',
  'support-case',
  'digest-weekly',
  'digest-morning',
  'inmail-send'
));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '122')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
