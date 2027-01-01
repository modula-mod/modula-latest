import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {listMigrationFiles, migrateDown, migrateStatus, migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl && adminDatabaseUrl ? describe : describe.skip
const pre084PackageMediaTypes = [
  'application/vnd.modula.game-web+tgz',
  'application/vnd.modula.web-runtime+tgz',
  'application/vnd.modula.asset-pack+tgz',
] as const
const mediaTypesAfter084 = [...pre084PackageMediaTypes, 'application/vnd.modula.moliboo-asset-pack+json'] as const

function expectMediaTypes(definition: string | undefined, expected: readonly string[]) {
  expect(definition).toBeTruthy()
  for (const mediaType of expected) expect(definition).toContain(mediaType)
}

describeIfDb.sequential('API-FIX-01, module-platform, distribution, Premium and closeout migrations through 126', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const predecessorDatabase = `modula_api_fix_01_pre_${suffix}`
  const freshDatabase = `modula_api_fix_01_fresh_${suffix}`
  const rollbackDatabase = `modula_api_fix_01_rollback_${suffix}`
  const rollback132Database = `modula_api_fix_01_rollback132_${suffix}`
  const qaDatabase = `modula_api_fix_01_qa_${suffix}`
  let adminPool: pg.Pool
  let predecessorUrl: string
  let freshUrl: string
  let rollbackUrl: string
  let rollback132Url: string
  let qaUrl: string
  let predecessorMigrationsDir: string
  let migrationsThrough091: string
  let migrationsThrough132: string
  let migrationsThrough185: string
  let qaMigrationsDir: string

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${predecessorDatabase}" OWNER modula_migrator`)
    await adminPool.query(`CREATE DATABASE "${freshDatabase}" OWNER modula_migrator`)
    await adminPool.query(`CREATE DATABASE "${rollbackDatabase}" OWNER modula_migrator`)
    await adminPool.query(`CREATE DATABASE "${rollback132Database}" OWNER modula_migrator`)
    await adminPool.query(`CREATE DATABASE "${qaDatabase}" OWNER modula_migrator`)
    const predecessor = new URL(databaseUrl!)
    predecessor.pathname = `/${predecessorDatabase}`
    predecessorUrl = predecessor.toString()
    const fresh = new URL(databaseUrl!)
    fresh.pathname = `/${freshDatabase}`
    freshUrl = fresh.toString()
    const rollback = new URL(databaseUrl!)
    rollback.pathname = `/${rollbackDatabase}`
    rollbackUrl = rollback.toString()
    const rollback132 = new URL(databaseUrl!)
    rollback132.pathname = `/${rollback132Database}`
    rollback132Url = rollback132.toString()
    const qa = new URL(databaseUrl!)
    qa.pathname = `/${qaDatabase}`
    qaUrl = qa.toString()

    predecessorMigrationsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-065-'))
    migrationsThrough091 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-091-'))
    migrationsThrough132 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-132-'))
    migrationsThrough185 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-185-'))
    qaMigrationsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-qa-076-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 65) continue
      await fs.copyFile(migration.file, path.join(predecessorMigrationsDir, migration.name))
    }
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 75) continue
      await fs.copyFile(migration.file, path.join(qaMigrationsDir, migration.name))
    }
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 91) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough091, migration.name))
      const downName = migration.name.replace(/\.sql$/, '.down.sql')
      await fs.copyFile(migration.file.replace(/\.sql$/, '.down.sql'), path.join(migrationsThrough091, downName))
    }
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 132) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough132, migration.name))
      const downName = migration.name.replace(/\.sql$/, '.down.sql')
      await fs.copyFile(migration.file.replace(/\.sql$/, '.down.sql'), path.join(migrationsThrough132, downName))
    }
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 185) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough185, migration.name))
    }
    const optionalMediaMigration = (await listMigrationFiles()).find(migration => migration.id === '077_optional_package_media')
    if (!optionalMediaMigration) throw new Error('Canonical optional-package migration is missing')
    const canonicalOptionalMedia = await fs.readFile(optionalMediaMigration.file, 'utf8')
    await fs.writeFile(
      path.join(qaMigrationsDir, '076_optional_package_media.sql'),
      canonicalOptionalMedia.replace("VALUES ('schema_version', '077')", "VALUES ('schema_version', '076')"),
    )
  }, 120_000)

  afterAll(async () => {
    if (adminPool) {
      for (const database of [predecessorDatabase, freshDatabase, rollbackDatabase, rollback132Database, qaDatabase]) {
        await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
      await adminPool.end()
    }
    if (predecessorMigrationsDir) await fs.rm(predecessorMigrationsDir, {recursive: true, force: true})
    if (migrationsThrough091) await fs.rm(migrationsThrough091, {recursive: true, force: true})
    if (migrationsThrough132) await fs.rm(migrationsThrough132, {recursive: true, force: true})
    if (migrationsThrough185) await fs.rm(migrationsThrough185, {recursive: true, force: true})
    if (qaMigrationsDir) await fs.rm(qaMigrationsDir, {recursive: true, force: true})
  }, 120_000)

  it('migrates a production-like 065 database without granting or deleting relationship history', async () => {
    await migrateUp(predecessorUrl, predecessorMigrationsDir)
    const client = new pg.Client({connectionString: predecessorUrl})
    await client.connect()
    const now = new Date()
    await client.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at)
       VALUES ('migration-account-a', 'migrationa', 'active', $1, $1),
              ('migration-account-b', 'migrationb', 'active', $1, $1)`,
      [now],
    )
    await client.query(
      `INSERT INTO actors (id, account_id, kind, created_at, updated_at, deleted_at, version)
       VALUES ('migration-actor-a', 'migration-account-a', 'person', $1, $1, NULL, 1),
              ('migration-actor-b', 'migration-account-b', 'person', $1, $1, NULL, 1)`,
      [now],
    )
    await client.query(
      `INSERT INTO follows (id, follower_actor_id, followed_actor_id, created_at, updated_at, deleted_at, version)
       VALUES ('migration-follow', 'migration-actor-a', 'migration-actor-b', $1, $1, NULL, 1)`,
      [now],
    )
    await client.query(
      `INSERT INTO notifications (
         id, recipient_actor_id, actor_id, type, category, channels, dedupe_key, aggregate_count,
         aggregate_window_started_at, last_aggregated_at, resource_type, resource_id, body,
         read_at, created_at, updated_at, deleted_at, version
       ) VALUES (
         'migration-notification', 'migration-actor-b', 'migration-actor-a', 'like', 'social', '["in-app"]',
         'social:reaction:post:migration-post', 1, $1, $1, 'post', 'migration-post', 'reacted to your post',
         NULL, $1, $1, NULL, 1
       )`,
      [now],
    )
    await client.end()

    expect(await migrateUp(predecessorUrl)).toEqual([
      '066_trust_privacy_fail_closed', '067_legacy_duplicate_installation_versions',
      '068_module_platform_records', '069_module_platform_media_sharing',
      '070_module_platform_functions_actions', '071_module_record_search_projection',
      '072_module_distribution_protocol', '073_backup_sequence_acl_defaults',
      '074_greenfield_v1_query_indexes', '075_greenfield_messaging',
      '076_greenfield_premium_entitlements', '077_optional_package_media',
      '078_gubic_game_catalogue', '079_story_attachment_pipeline', '080_push_notifications', '081_messaging_v2', '082_gubic_play_platform', '083_moliboo_game_systems',
      '084_moliboo_signed_packs', '085_publisher_release_console', '086_greenfield_communities', '087_greenfield_collections_and_drafts', '088_greenfield_premium_apple_sandbox', '089_messaging_v3', '090_calls_v1', '091_greenfield_online_signing_authority', '092_publisher_release_runner_boundary', '093_publisher_release_governance_integrity', '094_publisher_signing_governance_hardening', '095_publisher_signing_integration_completion', '096_social_gaps_v1', '097_messaging_features_4', '098_messaging_expiry_index_concurrently', '099_moliboo_genesis_registry', '100_moliboo_genesis_first100_seed', '101_group_calls_and_call_ids', '102_cloud_model_providers', '103_nodus_model_releases', '104_nodus_kaizen', '105_gai02_dynamic_planner', '106_inmail_folders', '107_forge_codegen_publish', '108_nodus_encrypted_backup', '109_search_test_account_marker', '110_web_push_subscriptions', '111_push_admin_sends',
      '112_moliboo_marketplace', '113_module_ratings_reviews',
      '114_saved_items',
      '115_moliboo_care_actions',
      '116_admin_announcement_activity',
      '117_call_ids_user_chosen',
      '118_profile_replies_likes',
      '119_module_update_feed',
      '120_notification_rules',
      '121_module_review_moderation',
      '122_inmail_data_model',
      '123_greenfield_feed_pins',
      '124_greenfield_feed_likes',
      '125_mail_welcome_template',
      '126_newsroom_data_model',
      '127_newsroom_phase2_review',
      '128_newsroom_runtime_role_grants',
      '129_designer_organisation_role',
      '130_newsroom_contribution_type',
      '131_developer_install_codes',
      '132_greenfield_news_items',
      '133_trending_topics_score',
      '134_creator_view_tracking',
      '135_foundry_provenance',
      '136_custom_feeds',
      '137_post_polls',
      '138_browser_extension_contribution_type',
      '139_composer_panel_contributions',
      '140_gubic_retro_emulation_runtime_category',
      '141_forge_draft_assets',
      '142_p10_discovery',
      '143_broadcast_channels',
      '144_audio_rooms',
      '145_registry_product_monetisation',
      '146_ads_reporting_settlement',
      '147_creator_monetisation',
      '148_p10_discovery_grants',
      '149_post_scheduling_drafts_edits',
      '150_live_streaming',
      '151_reels_completion',
      '152_community_notes',
      '153_stories_interactivity',
      '154_p9_effects',
      '155_starter_packs',
      '156_p12_long_form_posts',
      '157_teen_safety',
      '158_p19_verification_tiers_trusted_verifiers',
      '159_p20_year_in_review_recaps',
      '160_outbox_unpublished_index',
      '161_m12_m13_sync_keys',
      '162_quiet_hours_canonical',
      '163_m163_profile_assemblies',
      '164_profile_tabs',
      '165_p14_e2e_dms',
      '166_p9_stage2_ar_effects',
      '167_p18_miniapps_bots',
      '168_identity_transfer_badges',
      '169_focus_quiet_manual_and_presence',
      '170_company_pages',
      '171_post_edit_text_cap',
      '172_forge_universal_codegen',
      '173_inmail_story_drafts',
      '174_pqxdh_kem_prekey',
      '175_goals',
      '176_intelligence_knowledge',
      '177_intelligence_circuits_service',
      '178_intelligence_governance_tiers',
      '179_intelligence_ledger_privacy',
      '180_finance',
      '181_handle_marketplace',
      '182_product_page_metadata',
      '183_gubic_activity_sharing',
      '184_forge_checklist_answer_provenance',
      '185_explainable_notifications',
      '186_publisher_signing_issuance',
      '187_founder_signing_approval',
      '188_hint_reveals_note_placements',
      '189_collect_links',
      '190_taught_routines',
      '191_channel_message_pin',
      '192_channel_message_views',
      '193_channel_notification_preferences',
      '194_gaia_memory',
      '195_aki_pipeline_runs',
      '196_articles_drafts_scheduling_subtitle',
      '197_article_tags_series',
      '198_article_view_counts',
      '199_greenfield_principals',
      '200_call_links_chat_checklists',
      '201_post_disclosures',
      '202_community_rules_search_feedback_declared_labels',
      '203_article_reading_progress',
      '204_article_co_authors',
      '205_page_hours_generic_notifications',
      '206_poll_choice_images',
      '207_notification_tray',
      '208_quiet_rules',
      '209_group_topics',
      '210_moliboo_inventory_scrolls',
      '211_moliboo_doors_trust_repair',
      '212_double_opt_in_introductions',
      '213_distribution_public_identity',
      '214_moliboo_presence',
      '215_switching_importers_wants_things',
      '216_catalogue_delisting',
      '217_moliboo_genesis_wardrobe',
      '218_release_diagnostics_compatibility_game_length',
      '219_safety_review_burst_calming_stop_ladder',
      '220_review_links_list_progress',
      '221_creator_surveys_event_changes',
      '222_identity_media',
      '223_thoughts',
      '224_locked_spaces_game_markers',
      '225_tempo_chat',
      '226_studio_rn_packages',
      '227_moliboo_genesis_uniqueness',
    ])
    const verified = new pg.Client({connectionString: predecessorUrl})
    await verified.connect()
    const version = await verified.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    const follows = await verified.query(`SELECT count(*)::int AS count FROM follows WHERE id = 'migration-follow' AND deleted_at IS NULL`)
    const notifications = await verified.query(`SELECT count(*)::int AS count FROM notifications WHERE id = 'migration-notification' AND deleted_at IS NULL`)
    const requests = await verified.query(`SELECT count(*)::int AS count FROM follow_requests`)
    expect(version.rows[0]?.value).toBe('227')
    expect(follows.rows[0]?.count).toBe(1)
    expect(notifications.rows[0]?.count).toBe(1)
    expect(requests.rows[0]?.count).toBe(0)
    await verified.end()
  }, 120_000)

  it('applies the full migration chain to a fresh database', async () => {
    const applied = await migrateUp(freshUrl, migrationsThrough185)
    expect(applied.at(-1)).toBe('185_explainable_notifications')
    const client = new pg.Client({connectionString: freshUrl})
    await client.connect()
    const table = await client.query(`SELECT to_regclass('public.follow_requests') AS name`)
    const constraints = await client.query(
      `SELECT count(*)::int AS count FROM pg_constraint
       WHERE conrelid = 'follow_requests'::regclass
         AND contype IN ('p', 'u', 'c', 'f')`,
    )
    expect(table.rows[0]?.name).toBe('follow_requests')
    expect(constraints.rows[0]?.count).toBeGreaterThanOrEqual(5)
    const optionalMedia = await client.query(`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'greenfield_release_asset_blobs_media_type_check'
    `)
    expectMediaTypes(optionalMedia.rows[0]?.definition, mediaTypesAfter084)
    const canonicalMolibooItems = await client.query(`
      SELECT count(*)::int AS count, count(*) FILTER (WHERE item_type = 'cosmetic')::int AS cosmetics
      FROM greenfield_moliboo_items
    `)
    expect(canonicalMolibooItems.rows[0]?.count).toBeGreaterThan(0)
    expect(canonicalMolibooItems.rows[0]?.cosmetics).toBe(canonicalMolibooItems.rows[0]?.count)
    // 098 runs outside the runner transaction: the CONCURRENTLY build must leave a valid index.
    const expiryIndex = await client.query(`
      SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i WHERE i.indexrelid = to_regclass('public.greenfield_conversation_messages_expiry_idx')
    `)
    expect(expiryIndex.rows[0]?.indisvalid).toBe(true)
    expect(expiryIndex.rows[0]?.indisready).toBe(true)
    expect(expiryIndex.rows[0]?.definition).toContain('(expires_at)')
    expect(expiryIndex.rows[0]?.definition).toContain('WHERE ((expires_at IS NOT NULL) AND (deleted_at IS NULL))')
    await client.end()


    // 160 is reversible (outbox unpublished partial index): the first migrateDown rolls it back to 159;
    // 159 is reversible (P20 Year in Review / Recap): the second migrateDown rolls it back to 158; 158 is
    // reversible (P19 verification tiers + Trusted Verifiers): the third migrateDown rolls it back to 157;
    // 157 is reversible (teen safety): the fourth migrateDown rolls it back to 156; 156 is reversible (P12
    // long-form posts): the fifth migrateDown rolls it back to 155; 155 is reversible (starter packs): the
    // sixth migrateDown rolls it back to 154; 154 is reversible (P9 AR effects, Stage 1): the seventh
    // migrateDown rolls it back to 153; 153 is reversible (Stories+ interactivity): the eighth migrateDown
    // rolls it back to 152; 152 is reversible (Community Notes): the ninth migrateDown rolls it back to 151;
    // 151 is reversible (P7 Reels completion): the tenth migrateDown rolls it back to 150; 150 is reversible
    // (P1 LIVE streaming): the eleventh migrateDown rolls it back to 149; 149 is reversible (post scheduling,
    // drafts and edits): the twelfth migrateDown rolls it back to 148; 148 is reversible (P10 discovery
    // grants): the thirteenth migrateDown rolls it back to 147; 147 is reversible (creator monetisation): the
    // fourteenth migrateDown rolls it back to 146; 146 is reversible (ads reporting + settlement): the
    // fifteenth migrateDown rolls it back to 145; 145 is reversible (registry product monetisation): the
    // sixteenth migrateDown rolls it back to 144; 144 is reversible (P5 audio rooms): the seventeenth
    // migrateDown rolls it back to 143; 143 is reversible (broadcast channels): the eighteenth migrateDown
    // rolls it back to 142; 142 is reversible (P10 discovery tables): the nineteenth migrateDown rolls it
    // back to 141; 141 is reversible (Forge draft assets): the twentieth migrateDown rolls it back to 140;
    // 140 is reversible (GBA retro-emulation runtime category): the twenty-first migrateDown rolls it back to
    // 139; 139 is reversible (composer panels): the twenty-second migrateDown rolls it back to 138; 138 is
    // reversible (browser-extension contribution type): the twenty-third migrateDown rolls it back to 137;
    // 137 is reversible (post polls): the twenty-fourth migrateDown rolls it back to 136; 136 is reversible
    // (custom feeds): the twenty-fifth migrateDown rolls it back to 135; 135 is forward-only (Foundry
    // provenance + the R7 backfill must never be auto-discarded), so the next migrateDown refuses and the
    // chain stays at 135.

    // 167 is reversible (P18 Mini Apps + Bots): the first migrateDown rolls it back to 166; 166 is reversible
    // (P9 Stage 2 AR effects): the next migrateDown rolls it back to 165; 165 is reversible (P14 E2E DMs):
    // the next migrateDown rolls it back to 164; 164 is reversible (profile tabs): the next migrateDown
    // rolls it back to 163; 163 is reversible (profile assemblies): the next migrateDown rolls it back to
    // 162; 162 is reversible (quiet hours canonical): the next migrateDown rolls it back to 161.
    // 173 is reversible (In-Mail and Story drafts): the first migrateDown rolls it back to 172;
    // 172 is reversible (Forge universal codegen): the next migrateDown rolls it back to 171;
    // 171 is reversible (post edit text cap): the next migrateDown rolls it back to 170,
    // and the sequence below then walks the chain back through 170, 169, 168 and on to 136.
    expect(await migrateDown(freshUrl)).toBe('185_explainable_notifications')
    expect(await migrateDown(freshUrl)).toBe('184_forge_checklist_answer_provenance')
    expect(await migrateDown(freshUrl)).toBe('183_gubic_activity_sharing')
    expect(await migrateDown(freshUrl)).toBe('182_product_page_metadata')
    expect(await migrateDown(freshUrl)).toBe('181_handle_marketplace')
    expect(await migrateDown(freshUrl)).toBe('180_finance')
    expect(await migrateDown(freshUrl)).toBe('179_intelligence_ledger_privacy')
    expect(await migrateDown(freshUrl)).toBe('178_intelligence_governance_tiers')
    expect(await migrateDown(freshUrl)).toBe('177_intelligence_circuits_service')
    expect(await migrateDown(freshUrl)).toBe('176_intelligence_knowledge')
    expect(await migrateDown(freshUrl)).toBe('175_goals')
    expect(await migrateDown(freshUrl)).toBe('174_pqxdh_kem_prekey')
    expect(await migrateDown(freshUrl)).toBe('173_inmail_story_drafts')
    expect(await migrateDown(freshUrl)).toBe('172_forge_universal_codegen')
    expect(await migrateDown(freshUrl)).toBe('171_post_edit_text_cap')
    expect(await migrateDown(freshUrl)).toBe('170_company_pages')
    expect(await migrateDown(freshUrl)).toBe('169_focus_quiet_manual_and_presence')
    expect(await migrateDown(freshUrl)).toBe('168_identity_transfer_badges')
    expect(await migrateDown(freshUrl)).toBe('167_p18_miniapps_bots')
    expect(await migrateDown(freshUrl)).toBe('166_p9_stage2_ar_effects')
    expect(await migrateDown(freshUrl)).toBe('165_p14_e2e_dms')
    expect(await migrateDown(freshUrl)).toBe('164_profile_tabs')
    expect(await migrateDown(freshUrl)).toBe('163_m163_profile_assemblies')
    expect(await migrateDown(freshUrl)).toBe('162_quiet_hours_canonical')
    expect(await migrateDown(freshUrl)).toBe('161_m12_m13_sync_keys')
    expect(await migrateDown(freshUrl)).toBe('160_outbox_unpublished_index')
    expect(await migrateDown(freshUrl)).toBe('159_p20_year_in_review_recaps')
    expect(await migrateDown(freshUrl)).toBe('158_p19_verification_tiers_trusted_verifiers')
    expect(await migrateDown(freshUrl)).toBe('157_teen_safety')
    expect(await migrateDown(freshUrl)).toBe('156_p12_long_form_posts')
    expect(await migrateDown(freshUrl)).toBe('155_starter_packs')
    expect(await migrateDown(freshUrl)).toBe('154_p9_effects')
    expect(await migrateDown(freshUrl)).toBe('153_stories_interactivity')
    expect(await migrateDown(freshUrl)).toBe('152_community_notes')
    expect(await migrateDown(freshUrl)).toBe('151_reels_completion')
    expect(await migrateDown(freshUrl)).toBe('150_live_streaming')
    expect(await migrateDown(freshUrl)).toBe('149_post_scheduling_drafts_edits')
    expect(await migrateDown(freshUrl)).toBe('148_p10_discovery_grants')
    expect(await migrateDown(freshUrl)).toBe('147_creator_monetisation')
    expect(await migrateDown(freshUrl)).toBe('146_ads_reporting_settlement')
    expect(await migrateDown(freshUrl)).toBe('145_registry_product_monetisation')
    expect(await migrateDown(freshUrl)).toBe('144_audio_rooms')
    expect(await migrateDown(freshUrl)).toBe('143_broadcast_channels')
    expect(await migrateDown(freshUrl)).toBe('142_p10_discovery')
    expect(await migrateDown(freshUrl)).toBe('141_forge_draft_assets')
    expect(await migrateDown(freshUrl)).toBe('140_gubic_retro_emulation_runtime_category')
    expect(await migrateDown(freshUrl)).toBe('139_composer_panel_contributions')
    expect(await migrateDown(freshUrl)).toBe('138_browser_extension_contribution_type')
    expect(await migrateDown(freshUrl)).toBe('137_post_polls')
    expect(await migrateDown(freshUrl)).toBe('136_custom_feeds')
    await expect(migrateDown(freshUrl)).rejects.toThrow(/unsafe automated downgrade of 135 is prohibited/i)
    const hardened135 = new pg.Client({connectionString: freshUrl})
    await hardened135.connect()
    const hardened135Tip = await hardened135.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    const hardened135Version = await hardened135.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(hardened135Tip.rows[0]?.id).toBe('135_foundry_provenance')
    expect(hardened135Version.rows[0]?.value).toBe('135')
    await hardened135.end()

    // The 132..126 rollback coverage runs against a second database
    // migrated with the chain capped at 132: 132, 131, 130, 129, 128, 127
    // and 126 are reversible, so the first seven migrateDowns roll them
    // back; 125 is forward-only, so the next migrateDown refuses and the
    // chain stays at 125; the 098 CONCURRENTLY index stays valid.
    expect((await migrateUp(rollback132Url, migrationsThrough132)).at(-1)).toBe('132_greenfield_news_items')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('132_greenfield_news_items')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('131_developer_install_codes')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('130_newsroom_contribution_type')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('129_designer_organisation_role')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('128_newsroom_runtime_role_grants')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('127_newsroom_phase2_review')
    expect(await migrateDown(rollback132Url, migrationsThrough132)).toBe('126_newsroom_data_model')
    await expect(migrateDown(rollback132Url, migrationsThrough132)).rejects.toThrow(/unsafe automated downgrade of 125 is prohibited/i)

    // 099/100, 109, 111, 116, 117-122 and 125 are forward-only, so migrateDown at tip 125 refuses
    // and the chain stays at 125; the 098 CONCURRENTLY index stays valid.
    const hardened = new pg.Client({connectionString: rollback132Url})
    await hardened.connect()
    const hardenedTip = await hardened.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    const hardenedVersion = await hardened.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(hardenedTip.rows[0]?.id).toBe('125_mail_welcome_template')
    expect(hardenedVersion.rows[0]?.value).toBe('125')
    await hardened.end()

    // 125 is forward-only, so migrateDown at tip 125 refuses (asserted above)
    // and the chain stays at 125; migrateUp re-applies 126, 127, 128, 129, 130, 131 and 132.
    expect(await migrateUp(rollback132Url, migrationsThrough132)).toEqual(['126_newsroom_data_model', '127_newsroom_phase2_review', '128_newsroom_runtime_role_grants', '129_designer_organisation_role', '130_newsroom_contribution_type', '131_developer_install_codes', '132_greenfield_news_items'])
    const reappliedFresh = new pg.Client({connectionString: rollback132Url})

    await reappliedFresh.connect()
    const restoredExpiryIndex = await reappliedFresh.query(`
      SELECT i.indisvalid FROM pg_index i
      WHERE i.indexrelid = to_regclass('public.greenfield_conversation_messages_expiry_idx')
    `)
    const restoredVersion = await reappliedFresh.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(restoredExpiryIndex.rows[0]?.indisvalid).toBe(true)
    expect(restoredVersion.rows[0]?.value).toBe('132')

    await reappliedFresh.end()


    expect((await migrateUp(rollbackUrl, migrationsThrough091)).at(-1)).toBe('091_greenfield_online_signing_authority')
    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('091_greenfield_online_signing_authority')
    const rolledBackOnlineSigning = new pg.Client({connectionString: rollbackUrl})
    await rolledBackOnlineSigning.connect()
    const signingIdentities = await rolledBackOnlineSigning.query(`SELECT to_regclass('public.greenfield_publisher_online_signing_identities') AS name`)
    const signingAudit = await rolledBackOnlineSigning.query(`SELECT to_regclass('public.greenfield_publisher_signing_audit_events') AS name`)
    const versionAfter091 = await rolledBackOnlineSigning.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    const callsStillPresent = await rolledBackOnlineSigning.query(`SELECT to_regclass('public.greenfield_calls') AS name`)
    expect(signingIdentities.rows[0]?.name).toBeNull()
    expect(signingAudit.rows[0]?.name).toBeNull()
    expect(versionAfter091.rows[0]?.value).toBe('090')
    expect(callsStillPresent.rows[0]?.name).toBe('greenfield_calls')
    await rolledBackOnlineSigning.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('090_calls_v1')
    const rolledBackCalls = new pg.Client({connectionString: rollbackUrl})
    await rolledBackCalls.connect()
    const callsTable = await rolledBackCalls.query(`SELECT to_regclass('public.greenfield_calls') AS name`)
    const voipTable = await rolledBackCalls.query(`SELECT to_regclass('public.greenfield_call_push_tokens') AS name`)
    const versionAfter090 = await rolledBackCalls.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(callsTable.rows[0]?.name).toBeNull()
    expect(voipTable.rows[0]?.name).toBeNull()
    expect(versionAfter090.rows[0]?.value).toBe('089')
    await rolledBackCalls.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('089_messaging_v3')
    const rolledBackMessagingV3 = new pg.Client({connectionString: rollbackUrl})
    await rolledBackMessagingV3.connect()
    const messagingPrivacy = await rolledBackMessagingV3.query(`SELECT to_regclass('public.greenfield_messaging_privacy') AS name`)
    const versionAfter089 = await rolledBackMessagingV3.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    const reactionsStillPresent = await rolledBackMessagingV3.query(`SELECT to_regclass('public.greenfield_message_reactions') AS name`)
    expect(messagingPrivacy.rows[0]?.name).toBeNull()
    expect(versionAfter089.rows[0]?.value).toBe('088')
    expect(reactionsStillPresent.rows[0]?.name).toBe('greenfield_message_reactions')
    await rolledBackMessagingV3.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('088_greenfield_premium_apple_sandbox')
    const rolledBackApplePremium = new pg.Client({connectionString: rollbackUrl})
    await rolledBackApplePremium.connect()
    const appleTransactions = await rolledBackApplePremium.query(`SELECT to_regclass('public.greenfield_premium_apple_transactions') AS name`)
    const versionAfter088 = await rolledBackApplePremium.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(appleTransactions.rows[0]?.name).toBeNull()
    expect(versionAfter088.rows[0]?.value).toBe('087')
    const collectionsStillPresentAfter088 = await rolledBackApplePremium.query(`SELECT to_regclass('public.greenfield_saved_collections') AS name`)
    expect(collectionsStillPresentAfter088.rows[0]?.name).toBe('greenfield_saved_collections')
    await rolledBackApplePremium.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('087_greenfield_collections_and_drafts')
    const rolledBackCollections = new pg.Client({connectionString: rollbackUrl})
    await rolledBackCollections.connect()
    const collectionsTable = await rolledBackCollections.query(`SELECT to_regclass('public.greenfield_saved_collections') AS name`)
    const draftsTable = await rolledBackCollections.query(`SELECT to_regclass('public.greenfield_post_drafts') AS name`)
    const versionAfter087 = await rolledBackCollections.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(collectionsTable.rows[0]?.name).toBeNull()
    expect(draftsTable.rows[0]?.name).toBeNull()
    expect(versionAfter087.rows[0]?.value).toBe('086')
    const communitiesStillPresent = await rolledBackCollections.query(`SELECT to_regclass('public.greenfield_communities') AS name`)
    expect(communitiesStillPresent.rows[0]?.name).toBe('greenfield_communities')
    await rolledBackCollections.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('086_greenfield_communities')
    const rolledBackCommunities = new pg.Client({connectionString: rollbackUrl})
    await rolledBackCommunities.connect()
    const communitiesTable = await rolledBackCommunities.query(`SELECT to_regclass('public.greenfield_communities') AS name`)
    const versionAfter086 = await rolledBackCommunities.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(communitiesTable.rows[0]?.name).toBeNull()
    expect(versionAfter086.rows[0]?.value).toBe('085')
    const publisherStillPresent = await rolledBackCommunities.query(`SELECT to_regclass('public.greenfield_publisher_release_jobs') AS jobs`)
    expect(publisherStillPresent.rows[0]?.jobs).toBe('greenfield_publisher_release_jobs')
    await rolledBackCommunities.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('085_publisher_release_console')
    const rolledBackConsole = new pg.Client({connectionString: rollbackUrl})
    await rolledBackConsole.connect()
    const consoleTables = await rolledBackConsole.query(`SELECT to_regclass('public.greenfield_publisher_release_jobs') AS jobs, to_regclass('public.greenfield_publisher_release_job_logs') AS logs`)
    const dispatchCheck = await rolledBackConsole.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'background_jobs_dispatch_mode_check'`)
    const versionAfterPublisher = await rolledBackConsole.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(consoleTables.rows[0]).toEqual({jobs: null, logs: null})
    expect(dispatchCheck.rows[0]?.definition).not.toContain('PUBLISHER_RELEASE_RUNNER')
    expect(versionAfterPublisher.rows[0]?.value).toBe('084')
    const molibooAfterPublisher = await rolledBackConsole.query(`
      SELECT to_regclass('public.greenfield_moliboo_characters') AS characters,
             to_regclass('public.greenfield_moliboo_pack_releases') AS packs
    `)
    const mediaAfterPublisher = await rolledBackConsole.query(`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'greenfield_release_asset_blobs_media_type_check'
    `)
    expect(molibooAfterPublisher.rows[0]).toEqual({
      characters: 'greenfield_moliboo_characters', packs: 'greenfield_moliboo_pack_releases',
    })
    expectMediaTypes(mediaAfterPublisher.rows[0]?.definition, mediaTypesAfter084)
    await rolledBackConsole.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('084_moliboo_signed_packs')
    const rolledBackMoliboo = new pg.Client({connectionString: rollbackUrl})
    await rolledBackMoliboo.connect()
    const molibooTable = await rolledBackMoliboo.query(`SELECT to_regclass('public.greenfield_moliboo_characters') AS name`)
    const canonicalTables = await rolledBackMoliboo.query(`
      SELECT to_regclass('public.greenfield_moliboo_items') AS items,
             to_regclass('public.greenfield_moliboo_inventory') AS inventory,
             to_regclass('public.greenfield_moliboo_equipped') AS equipped
    `)
    const extensionColumns = await rolledBackMoliboo.query(`
      SELECT count(*)::int AS count FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'greenfield_moliboo_items'
        AND column_name IN ('item_type', 'character_id', 'wearable', 'revoked_at', 'updated_at')
    `)
    const versionAfter084 = await rolledBackMoliboo.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    const mediaConstraintAfter084 = await rolledBackMoliboo.query(`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'greenfield_release_asset_blobs_media_type_check'
    `)
    expect(molibooTable.rows[0]?.name).toBeNull()
    expect(canonicalTables.rows[0]).toEqual({
      items: 'greenfield_moliboo_items', inventory: 'greenfield_moliboo_inventory', equipped: 'greenfield_moliboo_equipped',
    })
    expect(extensionColumns.rows[0]?.count).toBe(0)
    expectMediaTypes(mediaConstraintAfter084.rows[0]?.definition, pre084PackageMediaTypes)
    expect(versionAfter084.rows[0]?.value).toBe('083')
    await rolledBackMoliboo.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('083_moliboo_game_systems')

    const rolledBackMolibooGame = new pg.Client({connectionString: rollbackUrl})

    await rolledBackMolibooGame.connect()

    const molibooGameTable = await rolledBackMolibooGame.query(`SELECT to_regclass('public.greenfield_moliboo_inventory') AS name`)

    const versionAfter083 = await rolledBackMolibooGame.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)

    expect(molibooGameTable.rows[0]?.name).toBeNull()

    expect(versionAfter083.rows[0]?.value).toBe('082')

    await rolledBackMolibooGame.end()


    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('082_gubic_play_platform')

    const rolledBackGubicPlay = new pg.Client({connectionString: rollbackUrl})

    await rolledBackGubicPlay.connect()

    const gubicPlayTable = await rolledBackGubicPlay.query(`SELECT to_regclass('public.greenfield_gubic_lobbies') AS name`)

    const versionAfter082 = await rolledBackGubicPlay.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)

    expect(gubicPlayTable.rows[0]?.name).toBeNull()

    expect(versionAfter082.rows[0]?.value).toBe('081')

    await rolledBackGubicPlay.end()


    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('081_messaging_v2')

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('080_push_notifications')
    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('079_story_attachment_pipeline')
    const rolledBackStoryAttachments = new pg.Client({connectionString: rollbackUrl})
    await rolledBackStoryAttachments.connect()
    const attachmentColumn = await rolledBackStoryAttachments.query(`
      SELECT count(*)::int AS count FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'greenfield_story_items' AND column_name = 'attachment_id'
    `)
    const versionAfter079 = await rolledBackStoryAttachments.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(attachmentColumn.rows[0]?.count).toBe(0)
    expect(versionAfter079.rows[0]?.value).toBe('078')
    await rolledBackStoryAttachments.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('078_gubic_game_catalogue')
    const rolledBackGubic = new pg.Client({connectionString: rollbackUrl})
    await rolledBackGubic.connect()
    const gubicTable = await rolledBackGubic.query(`SELECT to_regclass('public.greenfield_game_catalogue_entries') AS name`)
    const versionAfter078 = await rolledBackGubic.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(gubicTable.rows[0]?.name).toBeNull()
    expect(versionAfter078.rows[0]?.value).toBe('077')
    await rolledBackGubic.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('077_optional_package_media')
    const rolledBackOptionalMedia = new pg.Client({connectionString: rollbackUrl})
    await rolledBackOptionalMedia.connect()
    const oldMediaConstraint = await rolledBackOptionalMedia.query(`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'greenfield_release_asset_blobs_media_type_check'
    `)
    const versionAfter077 = await rolledBackOptionalMedia.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(oldMediaConstraint.rows[0]?.definition).not.toContain('application/vnd.modula.web-runtime+tgz')
    expect(versionAfter077.rows[0]?.value).toBe('076')
    await rolledBackOptionalMedia.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('076_greenfield_premium_entitlements')
    const rolledBackPremium = new pg.Client({connectionString: rollbackUrl})
    await rolledBackPremium.connect()
    const premiumTable = await rolledBackPremium.query(`SELECT to_regclass('public.greenfield_premium_memberships') AS name`)
    const verificationTable = await rolledBackPremium.query(`SELECT to_regclass('public.greenfield_verification_statuses') AS name`)
    const versionAfter076 = await rolledBackPremium.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(premiumTable.rows[0]?.name).toBeNull()
    expect(verificationTable.rows[0]?.name).toBeNull()
    expect(versionAfter076.rows[0]?.value).toBe('075')
    await rolledBackPremium.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('075_greenfield_messaging')
    const rolledBackMessaging = new pg.Client({connectionString: rollbackUrl})
    await rolledBackMessaging.connect()
    const messagingTable = await rolledBackMessaging.query(`SELECT to_regclass('public.greenfield_conversations') AS name`)
    const versionAfter075 = await rolledBackMessaging.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(messagingTable.rows[0]?.name).toBeNull()
    expect(versionAfter075.rows[0]?.value).toBe('074')
    await rolledBackMessaging.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('074_greenfield_v1_query_indexes')
    const rolledBack = new pg.Client({connectionString: rollbackUrl})
    await rolledBack.connect()
    const recordIndex = await rolledBack.query(`SELECT to_regclass('public.greenfield_module_records_active_list_idx') AS name`)
    const versionAfter074 = await rolledBack.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(recordIndex.rows[0]?.name).toBeNull()
    expect(versionAfter074.rows[0]?.value).toBe('073')
    await rolledBack.end()

    expect(await migrateDown(rollbackUrl, migrationsThrough091)).toBe('073_backup_sequence_acl_defaults')
    const rolledBackBackupAcl = new pg.Client({connectionString: rollbackUrl})
    await rolledBackBackupAcl.connect()
    const sequencePrivilege = await rolledBackBackupAcl.query(
      `SELECT has_sequence_privilege(
         'modula_backup',
         'greenfield_module_record_changes_change_sequence_seq',
         'SELECT'
       ) AS allowed`,
    )
    const version = await rolledBackBackupAcl.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(sequencePrivilege.rows[0]?.allowed).toBe(false)
    expect(version.rows[0]?.value).toBe('072')
    await rolledBackBackupAcl.end()

    expect(await migrateUp(rollbackUrl, migrationsThrough091)).toEqual([
      '073_backup_sequence_acl_defaults', '074_greenfield_v1_query_indexes',
      '075_greenfield_messaging', '076_greenfield_premium_entitlements',
      '077_optional_package_media', '078_gubic_game_catalogue', '079_story_attachment_pipeline', '080_push_notifications', '081_messaging_v2', '082_gubic_play_platform', '083_moliboo_game_systems',
      '084_moliboo_signed_packs', '085_publisher_release_console', '086_greenfield_communities', '087_greenfield_collections_and_drafts', '088_greenfield_premium_apple_sandbox', '089_messaging_v3', '090_calls_v1', '091_greenfield_online_signing_authority',
    ])
    const reapplied = new pg.Client({connectionString: rollbackUrl})
    await reapplied.connect()
    const restoredPrivilege = await reapplied.query(
      `SELECT has_sequence_privilege(
         'modula_backup',
         'greenfield_module_record_changes_change_sequence_seq',
         'SELECT'
       ) AS allowed`,
    )
    expect(restoredPrivilege.rows[0]?.allowed).toBe(true)
    const restoredIndex = await reapplied.query(`SELECT to_regclass('public.greenfield_module_records_active_list_idx') AS name`)
    expect(restoredIndex.rows[0]?.name).toBe('greenfield_module_records_active_list_idx')
    await reapplied.end()
  }, 120_000)

  it('upgrades the legacy QA 076 package ledger without unknown migrations or record loss', async () => {
    await migrateUp(qaUrl, qaMigrationsDir)
    const before = new pg.Client({connectionString: qaUrl})
    await before.connect()
    await before.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at)
       VALUES ('qa-migration-account', 'qamigrationaccount', 'active', NOW(), NOW())`,
    )
    await before.end()

    expect(await migrateUp(qaUrl)).toEqual([
      '076_greenfield_premium_entitlements', '077_optional_package_media', '078_gubic_game_catalogue',
      '079_story_attachment_pipeline', '080_push_notifications', '081_messaging_v2', '082_gubic_play_platform', '083_moliboo_game_systems',
      '084_moliboo_signed_packs', '085_publisher_release_console', '086_greenfield_communities', '087_greenfield_collections_and_drafts', '088_greenfield_premium_apple_sandbox', '089_messaging_v3', '090_calls_v1', '091_greenfield_online_signing_authority', '092_publisher_release_runner_boundary', '093_publisher_release_governance_integrity', '094_publisher_signing_governance_hardening', '095_publisher_signing_integration_completion', '096_social_gaps_v1', '097_messaging_features_4', '098_messaging_expiry_index_concurrently', '099_moliboo_genesis_registry', '100_moliboo_genesis_first100_seed', '101_group_calls_and_call_ids', '102_cloud_model_providers', '103_nodus_model_releases', '104_nodus_kaizen', '105_gai02_dynamic_planner', '106_inmail_folders', '107_forge_codegen_publish', '108_nodus_encrypted_backup', '109_search_test_account_marker', '110_web_push_subscriptions', '111_push_admin_sends',
      '112_moliboo_marketplace', '113_module_ratings_reviews',
      '114_saved_items',
      '115_moliboo_care_actions',
      '116_admin_announcement_activity',
      '117_call_ids_user_chosen',
      '118_profile_replies_likes',
      '119_module_update_feed',
      '120_notification_rules',
      '121_module_review_moderation',
      '122_inmail_data_model',
      '123_greenfield_feed_pins',
      '124_greenfield_feed_likes',
      '125_mail_welcome_template',
      '126_newsroom_data_model',
      '127_newsroom_phase2_review',
      '128_newsroom_runtime_role_grants',
      '129_designer_organisation_role',
      '130_newsroom_contribution_type',
      '131_developer_install_codes',
      '132_greenfield_news_items',
      '133_trending_topics_score',
      '134_creator_view_tracking',
      '135_foundry_provenance',
      '136_custom_feeds',
      '137_post_polls',
      '138_browser_extension_contribution_type',
      '139_composer_panel_contributions',
      '140_gubic_retro_emulation_runtime_category',
      '141_forge_draft_assets',
      '142_p10_discovery',
      '143_broadcast_channels',
      '144_audio_rooms',
      '145_registry_product_monetisation',
      '146_ads_reporting_settlement',
      '147_creator_monetisation',
      '148_p10_discovery_grants',
      '149_post_scheduling_drafts_edits',
      '150_live_streaming',
      '151_reels_completion',
      '152_community_notes',
      '153_stories_interactivity',
      '154_p9_effects',
      '155_starter_packs',
      '156_p12_long_form_posts',
      '157_teen_safety',
      '158_p19_verification_tiers_trusted_verifiers',
      '159_p20_year_in_review_recaps',
      '160_outbox_unpublished_index',
      '161_m12_m13_sync_keys',
      '162_quiet_hours_canonical',
      '163_m163_profile_assemblies',
      '164_profile_tabs',
      '165_p14_e2e_dms',
      '166_p9_stage2_ar_effects',
      '167_p18_miniapps_bots',
      '168_identity_transfer_badges',
      '169_focus_quiet_manual_and_presence',
      '170_company_pages',
      '171_post_edit_text_cap',
      '172_forge_universal_codegen',
      '173_inmail_story_drafts',
      '174_pqxdh_kem_prekey',
      '175_goals',
      '176_intelligence_knowledge',
      '177_intelligence_circuits_service',
      '178_intelligence_governance_tiers',
      '179_intelligence_ledger_privacy',
      '180_finance',
      '181_handle_marketplace',
      '182_product_page_metadata',
      '183_gubic_activity_sharing',
      '184_forge_checklist_answer_provenance',
      '185_explainable_notifications',
      '186_publisher_signing_issuance',
      '187_founder_signing_approval',
      '188_hint_reveals_note_placements',
      '189_collect_links',
      '190_taught_routines',
      '191_channel_message_pin',
      '192_channel_message_views',
      '193_channel_notification_preferences',
      '194_gaia_memory',
      '195_aki_pipeline_runs',
      '196_articles_drafts_scheduling_subtitle',
      '197_article_tags_series',
      '198_article_view_counts',
      '199_greenfield_principals',
      '200_call_links_chat_checklists',
      '201_post_disclosures',
      '202_community_rules_search_feedback_declared_labels',
      '203_article_reading_progress',
      '204_article_co_authors',
      '205_page_hours_generic_notifications',
      '206_poll_choice_images',
      '207_notification_tray',
      '208_quiet_rules',
      '209_group_topics',
      '210_moliboo_inventory_scrolls',
      '211_moliboo_doors_trust_repair',
      '212_double_opt_in_introductions',
      '213_distribution_public_identity',
      '214_moliboo_presence',
      '215_switching_importers_wants_things',
      '216_catalogue_delisting',
      '217_moliboo_genesis_wardrobe',
      '218_release_diagnostics_compatibility_game_length',
      '219_safety_review_burst_calming_stop_ladder',
      '220_review_links_list_progress',
      '221_creator_surveys_event_changes',
      '222_identity_media',
      '223_thoughts',
      '224_locked_spaces_game_markers',
      '225_tempo_chat',
      '226_studio_rn_packages',
      '227_moliboo_genesis_uniqueness',
    ])
    const status = await migrateStatus(qaUrl)
    expect(status.pending).toEqual([])
    expect(status.unknown).toEqual([])
    expect(status.applied).toContain('076_optional_package_media')

    const after = new pg.Client({connectionString: qaUrl})
    await after.connect()
    const version = await after.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    const account = await after.query(`SELECT count(*)::int AS count FROM greenfield_accounts WHERE account_id = 'qa-migration-account'`)
    const optionalMedia = await after.query(`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'greenfield_release_asset_blobs_media_type_check'
    `)
    expect(version.rows[0]?.value).toBe('227')
    expect(account.rows[0]?.count).toBe(1)
    expectMediaTypes(optionalMedia.rows[0]?.definition, mediaTypesAfter084)
    await after.end()
  }, 120_000)
})
