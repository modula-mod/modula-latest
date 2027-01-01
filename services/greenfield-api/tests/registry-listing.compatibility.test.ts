import {randomUUID} from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {createDb} from '../src/database/client.js'
import {listMigrationFiles, migrateUp} from '../src/database/migrate.js'
import {GreenfieldModuleRegistryService} from '../src/modules/registry-service.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  publishAuthorizedRegistryFixture,
  seedLegacyMalformedRegistryRelease,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'
import {adapterManifest, configureRegistryTestEnv, evidenceFor} from './helpers/registry-fixtures.js'

const suppliedDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL ?? suppliedDatabaseUrl
const describeIfDb = suppliedDatabaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const namespace = `listing${suffix.replaceAll('-', '')}.modula`
const incompleteId = `${namespace}.incomplete`
const completeId = `${namespace}.complete`
const pendingId = `${namespace}.pending`

describeIfDb('GET /v1/registry/products tolerates a release with no manifest.compatibility', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let adminPool: pg.Pool
  let authorityRoles: AuthorizedPublicationRoleFixture
  let migrationsThrough091: string
  let databaseName: string
  let databaseUrl: string
  let validReleaseId: string
  let legacyReleaseId: string

  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error('MODULA_TEST_ADMIN_DATABASE_URL or an administrative MODULA_TEST_DATABASE_URL is required')
    databaseName = `modula_registry_listing_${suffix.replaceAll('-', '')}`
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl})
    const owner = new URL(suppliedDatabaseUrl!).username
    await adminPool.query(`CREATE DATABASE "${databaseName}" OWNER "${owner.replaceAll('"', '""')}"`)
    const isolated = new URL(suppliedDatabaseUrl!)
    isolated.pathname = `/${databaseName}`
    databaseUrl = isolated.toString()
    configureRegistryTestEnv(databaseUrl, '4157')

    migrationsThrough091 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-registry-listing-091-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 91) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough091, migration.name))
    }
    const appliedLegacy = await migrateUp(databaseUrl, migrationsThrough091)
    expect(appliedLegacy.at(-1)).toBe('091_greenfield_online_signing_authority')
    const legacyDb = createDb(databaseUrl, undefined, {max: 1, applicationName: 'r4a2-listing-legacy-seed'})
    try {
      const legacy = await seedLegacyMalformedRegistryRelease({db: legacyDb, moduleId: incompleteId, suffix})
      legacyReleaseId = legacy.releaseId
    } finally {
      await legacyDb.destroy()
    }
    expect((await migrateUp(databaseUrl))).toEqual([
      '092_publisher_release_runner_boundary',
      '093_publisher_release_governance_integrity',
      '094_publisher_signing_governance_hardening',
      '095_publisher_signing_integration_completion',
      '096_social_gaps_v1',
      '097_messaging_features_4',
      '098_messaging_expiry_index_concurrently',
      '099_moliboo_genesis_registry',
      '100_moliboo_genesis_first100_seed',
      '101_group_calls_and_call_ids',
      '102_cloud_model_providers',
      '103_nodus_model_releases',
      '104_nodus_kaizen', '105_gai02_dynamic_planner',
      '106_inmail_folders', '107_forge_codegen_publish', '108_nodus_encrypted_backup',
      '109_search_test_account_marker',
      '110_web_push_subscriptions',
      '111_push_admin_sends',
      '112_moliboo_marketplace',
      '113_module_ratings_reviews',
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

    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()

    authorityRoles = await provisionAuthorizedPublicationRoles({
      adminPool,
      targetDatabaseUrl: databaseUrl,
      targetDb: db,
      suffix,
    })
    const valid = await publishAuthorizedRegistryFixture({
      adminDb: db,
      authorityUrls: authorityRoles.urls,
      moduleId: completeId,
      suffix,
    })
    validReleaseId = valid.releaseId

    const pending = adapterManifest(pendingId, '1.0.0', {
      publisher: {publisherId: valid.publisherId, displayName: 'Registry Listing Test Publisher'},
      source: {
        provider: 'github', repository: `modula-test/registry-listing-${suffix}`,
        commit: '2'.repeat(40), manifestPath: 'module.manifest.json',
        releaseTag: `${pendingId}-v1.0.0`, releaseAssetName: `${pendingId}-1.0.0.tgz`,
      },
      license: {status: 'verified', evidenceIds: ['pending-registry-fixture']},
      trust: {requestedLevel: 'verifiedPublisher'},
    })
    await new GreenfieldModuleReleaseService(db).importPendingReview(pending, evidenceFor(pending))
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (adminPool && databaseName) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [databaseName])
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
      if (authorityRoles) await dropAuthorizedPublicationRoles(adminPool, authorityRoles)
      await adminPool.end()
    }
    if (migrationsThrough091) await fs.rm(migrationsThrough091, {recursive: true, force: true})
  }, 120_000)

  it('returns 200, skips the incomplete release, and still lists the other product', async () => {
    const warn = vi.fn()
    const before = await db.selectFrom('greenfield_module_releases').select(['release_id', 'release_state'])
      .where('module_id', 'in', [completeId, incompleteId, pendingId]).orderBy('release_id').execute()
    const items = (await new GreenfieldModuleRegistryService(db, {log: {warn}}).listModules({productKind: 'all', limit: 100})).items
    const ids = items.map(item => item.moduleId)
    expect(ids).toContain(completeId)
    expect(ids).not.toContain(incompleteId)
    expect(ids).not.toContain(pendingId)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        moduleId: incompleteId,
        releaseId: legacyReleaseId,
        version: '1.0.0',
        reason: 'missing_manifest_compatibility',
      }),
      'skipping registry listing entry with no manifest.compatibility',
    )
    const payload = JSON.stringify(warn.mock.calls)
    expect(payload).not.toMatch(/password|secret|token|authorization/i)

    const response = await app.inject({method: 'GET', url: '/v1/registry/products?productKind=all&limit=100'})
    expect(response.statusCode, response.body).toBe(200)
    const listed = (response.json().data.items as Array<{moduleId: string}>).map(item => item.moduleId)
    expect(listed).toContain(completeId)
    expect(listed).not.toContain(incompleteId)
    expect(listed).not.toContain(pendingId)

    const after = await db.selectFrom('greenfield_module_releases').select(['release_id', 'release_state'])
      .where('module_id', 'in', [completeId, incompleteId, pendingId]).orderBy('release_id').execute()
    expect(after).toEqual(before)
    expect(after).toEqual(expect.arrayContaining([
      {release_id: validReleaseId, release_state: 'published'},
      {release_id: legacyReleaseId, release_state: 'published'},
      expect.objectContaining({release_state: 'pendingReview'}),
    ]))
  })
})
