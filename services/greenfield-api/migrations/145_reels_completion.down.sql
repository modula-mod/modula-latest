-- 145_reels_completion (down)
--
-- Drops the P7 Reels tables and their event-schema registry rows and
-- restores schema version 144. Remixes, series, templates, trials and
-- view events are user-created content: dropping them loses that state.

DELETE FROM greenfield_event_schema_registry
WHERE event_version = '1.0.0'
  AND event_type IN (
    'reel.remix-created',
    'reel.series-created',
    'reel.series-updated',
    'reel.template-created',
    'reel.template-used',
    'reel.trial-started',
    'reel.trial-promoted',
    'reel.trial-discarded'
  );

DROP TABLE IF EXISTS greenfield_reel_views;
DROP TABLE IF EXISTS greenfield_reel_trials;
DROP TABLE IF EXISTS greenfield_reel_templates;
DROP TABLE IF EXISTS greenfield_reel_series_items;
DROP TABLE IF EXISTS greenfield_reel_series;
DROP TABLE IF EXISTS greenfield_reel_remixes;
DROP TABLE IF EXISTS greenfield_reel_settings;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '144')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
