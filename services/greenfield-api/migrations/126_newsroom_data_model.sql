-- 126_newsroom_data_model: Newsroom phase 1 data model (NEWSROOM-DESIGN.md §10).
--
-- Widens the greenfield_mail_jobs.template_id CHECK with 'newsroom-send'
-- (drop + re-add, the 036/046/063/122/125 pattern) and creates
-- greenfield_newsroom_editions + greenfield_newsroom_sends.
--
-- The full CHECK is the 125 list (27 ids) + 'newsroom-send' (28 ids).
-- The morning/week papers reuse the digest pass and its digest-morning /
-- digest-weekly template ids; only composed editions (announcements,
-- module release notes) use 'newsroom-send'.
--
-- Reversible (see the .down file): the down migration drops both tables
-- and restores the 125 CHECK exactly. A downgrade refuses rather than
-- orphaning mail if any 'newsroom-send' job still exists (the narrowed
-- CHECK rejects it), so a rollback needs those jobs gone first.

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
  'inmail-send',
  'newsroom-send'
));

-- One row per edition (draft, scheduled, sent). The composed mail itself.
CREATE TABLE greenfield_newsroom_editions (
  edition_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('morning-paper', 'week-in-review', 'announcement', 'module-release-note')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled')),
  author_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id),
  module_id TEXT,                  -- set only for module-release-note; audience derives from it
  headline TEXT NOT NULL CHECK (char_length(headline) <= 90),
  subject TEXT NOT NULL CHECK (char_length(subject) <= 180),
  standfirst TEXT CHECK (char_length(standfirst) <= 280),
  blocks JSONB NOT NULL,           -- the edition's blocks (§3); rendered, never trusted as HTML
  audience TEXT NOT NULL CHECK (audience IN ('digest-readers', 'everyone', 'test-group', 'module-installers')),
  scheduled_for TIMESTAMPTZ,
  test_sent_at TIMESTAMPTZ,        -- last successful test-send; Send requires this set
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per (edition, recipient): the fan-out claim + per-leg state.
CREATE TABLE greenfield_newsroom_sends (
  edition_id TEXT NOT NULL REFERENCES greenfield_newsroom_editions(edition_id) ON DELETE CASCADE,
  recipient_account_id TEXT NOT NULL REFERENCES greenfield_accounts(account_id) ON DELETE CASCADE,
  mail_job_id TEXT REFERENCES greenfield_mail_jobs(mail_job_id),
  inmail_conversation_id TEXT REFERENCES greenfield_conversations(conversation_id),
  status TEXT NOT NULL CHECK (status IN ('claimed', 'queued', 'sent', 'failed')) DEFAULT 'claimed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (edition_id, recipient_account_id)
);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '126')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
