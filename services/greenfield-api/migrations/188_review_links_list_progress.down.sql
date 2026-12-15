-- 188 (provisional) down: drop review rooms/links/notes/approvals and
-- Gubic played marks, restore 187.
DROP TABLE IF EXISTS greenfield_community_event_form_exports;
DROP TABLE IF EXISTS greenfield_community_event_form_submissions;
DROP TABLE IF EXISTS greenfield_community_event_form_versions;
DROP TABLE IF EXISTS greenfield_gubic_played_marks;
DROP TABLE IF EXISTS greenfield_review_approvals;
DROP TABLE IF EXISTS greenfield_review_notes;
DROP TABLE IF EXISTS greenfield_review_links;
DROP TABLE IF EXISTS greenfield_review_room_versions;
DROP TABLE IF EXISTS greenfield_review_rooms;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '187')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
