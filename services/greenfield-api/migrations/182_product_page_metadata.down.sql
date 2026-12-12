-- Rollback for 182_product_page_metadata: drop the two new tables and
-- restore the prior schema version (181). Reviewed product pages and developer
-- responses exist only from 182 onward, so nothing needs converting back;
-- releases, presentation assets and reviews are untouched.

DROP TABLE IF EXISTS greenfield_review_developer_responses;
DROP TABLE IF EXISTS greenfield_product_page_revisions;

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '181')
ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();
