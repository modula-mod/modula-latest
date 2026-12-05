-- 142_creator_monetisation (down)
--
-- Drops the creator-monetisation tables and their event-schema
-- registry rows and restores schema version 141. Subscriptions,
-- tips, gifts and payout requests are user-created money records:
-- dropping them loses them. The creator ledger itself
-- (greenfield_creator_ledger_entries, migration 063) is append-only
-- money history and is NOT touched by this rollback.

DELETE FROM greenfield_event_schema_registry
WHERE event_version = '1.0.0'
  AND event_type IN (
    'creator.subscription-created',
    'creator.subscription-cancelled',
    'creator.tip-settled',
    'creator.gift-sent',
    'creator.gift-settled',
    'creator.payout-requested',
    'creator.payout-completed'
  );

DROP TABLE IF EXISTS greenfield_creator_payouts;
DROP TABLE IF EXISTS greenfield_creator_gifts;
DROP TABLE IF EXISTS greenfield_creator_tips;
DROP TABLE IF EXISTS greenfield_creator_subscriptions;
DROP TABLE IF EXISTS greenfield_creator_gift_catalogue;
DROP TABLE IF EXISTS greenfield_creator_profiles;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '141')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
