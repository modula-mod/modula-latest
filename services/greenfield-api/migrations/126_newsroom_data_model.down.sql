-- 126_newsroom_data_model (down)
--
-- Reversible by design (see the up migration): editions are drafts until
-- sent, and a sent edition's sends rows are fan-out claims that a re-send
-- re-creates, so dropping both tables on downgrade loses nothing that
-- cannot be re-composed. The template CHECK is restored to the exact 125
-- list (27 ids).
--
-- Fail-closed: if any greenfield_mail_jobs row still carries
-- template_id 'newsroom-send', re-adding the narrowed CHECK fails and the
-- whole downgrade rolls back instead of orphaning queued Newsroom mail.
-- Delete (or drain) those jobs first; a downgrade on a database with no
-- 'newsroom-send' jobs applies cleanly.

DROP TABLE IF EXISTS greenfield_newsroom_sends;
DROP TABLE IF EXISTS greenfield_newsroom_editions;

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

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '125')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
