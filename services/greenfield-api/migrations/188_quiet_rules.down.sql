-- 188 down: quiet rules are re-creatable preference state. Namespaced
-- registry pins in greenfield_feed_pins are left alone -- they predate no
-- schema here and deleting a person's pins is not a schema reversal.
DROP TABLE IF EXISTS greenfield_author_content_quiet;
DROP TABLE IF EXISTS greenfield_topic_rests;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
