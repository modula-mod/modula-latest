-- 122_mail_welcome_template: admit the 'welcome' transactional template to greenfield_mail_jobs.
--
-- The premium email templates change added 'welcome' to MAIL_TEMPLATE_IDS and
-- queues it from activateVerifiedEmailInTransaction, but the
-- greenfield_mail_jobs.template_id CHECK (last widened in 063) still listed
-- only the previous 25 ids. The welcome insert violated the CHECK, the whole
-- verification transaction rolled back, and POST /v1/accounts/.../verify
-- returned 500 "Verification failed" for every new signup. This migration
-- widens the CHECK to the same 25 ids plus 'welcome', following the
-- 036/046/063 drop + re-add pattern.
--
-- Forward-only (see the .down file): a downgrade would silently drop queued
-- welcome emails owed to newly verified accounts.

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
  'digest-morning'
));

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '122')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
