import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {listMigrationFiles, migrateDown, migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = databaseUrl && adminDatabaseUrl ? describe : describe.skip

// The three tables migration 142 created without any GRANT/REVOKE
// statements, leaving the runtime roles unable to read them (Postgres
// 42501 on every public P10 discovery route in production).
const tables = [
  'greenfield_topic_feeds',
  'greenfield_hashtag_follows',
  'greenfield_algorithm_topic_controls',
] as const
const roles = ['modula_api', 'modula_worker', 'modula_backup', 'public'] as const
type PrivilegeSnapshot = Array<{
  table_name: string
  role_name: string
  can_select: boolean
  can_insert: boolean
  can_update: boolean
  can_delete: boolean
}>

async function snapshotPrivileges(connectionString: string): Promise<PrivilegeSnapshot> {
  const client = new pg.Client({connectionString})
  await client.connect()
  try {
    const result = await client.query<PrivilegeSnapshot[number]>(
      `SELECT c.relname AS table_name,
              role_name,
              has_table_privilege(role_name, c.oid, 'SELECT') AS can_select,
              has_table_privilege(role_name, c.oid, 'INSERT') AS can_insert,
              has_table_privilege(role_name, c.oid, 'UPDATE') AS can_update,
              has_table_privilege(role_name, c.oid, 'DELETE') AS can_delete
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN unnest($1::text[]) AS role_name
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relname = ANY($2::text[])
        ORDER BY c.relname, role_name`,
      [roles, tables],
    )
    return result.rows
  } finally {
    await client.end()
  }
}

function privilege(rows: PrivilegeSnapshot, table: string, role: string) {
  const row = rows.find(entry => entry.table_name === table && entry.role_name === role)
  expect(row, `${role} privileges on ${table}`).toBeTruthy()
  return row!
}

async function copyMigrationsThrough(sourceDir: string, destDir: string, maxId: number) {
  for (const name of await fs.readdir(sourceDir)) {
    if (!name.endsWith('.sql')) continue
    const numericId = Number(name.slice(0, 3))
    if (!Number.isInteger(numericId) || numericId > maxId) continue
    await fs.copyFile(path.join(sourceDir, name), path.join(destDir, name))
  }
}

async function readSchemaVersion(connectionString: string): Promise<string | undefined> {
  const client = new pg.Client({connectionString})
  await client.connect()
  try {
    const result = await client.query<{value: string}>(
      `SELECT value FROM schema_metadata WHERE key = 'schema_version'`,
    )
    return result.rows[0]?.value
  } finally {
    await client.end()
  }
}

async function readLedgerTip(connectionString: string): Promise<string | undefined> {
  const client = new pg.Client({connectionString})
  await client.connect()
  try {
    const result = await client.query<{id: string}>(
      `SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`,
    )
    return result.rows[0]?.id
  } finally {
    await client.end()
  }
}

describeIfDb.sequential('migration 148 P10 discovery grants', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const databaseName = `modula_p10_grants_${suffix}`
  let adminPool: pg.Pool
  let url: string
  let migrationsDir: string
  let dirThrough147: string
  let dirThrough185: string

  beforeAll(async () => {
    const files = await listMigrationFiles()
    if (files.length === 0) throw new Error('No migrations found')
    migrationsDir = path.dirname(files[0]!.file)
    if (!files.some(file => file.id === '148_p10_discovery_grants')) {
      throw new Error('148_p10_discovery_grants is required for this suite')
    }
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${databaseName}" OWNER modula_migrator`)
    const parsed = new URL(databaseUrl!)
    parsed.pathname = `/${databaseName}`
    url = parsed.toString()
    dirThrough147 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-147-'))
    await copyMigrationsThrough(migrationsDir, dirThrough147, 147)
    dirThrough185 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-185-'))
    await copyMigrationsThrough(migrationsDir, dirThrough185, 185)
  }, 60_000)

  afterAll(async () => {
    if (adminPool) {
      await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [databaseName])
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
      await adminPool.end()
    }
    if (dirThrough147) await fs.rm(dirThrough147, {recursive: true, force: true})
    if (dirThrough185) await fs.rm(dirThrough185, {recursive: true, force: true})
  }, 60_000)

  it('grants the runtime roles on the P10 discovery tables and repairs schema_version', async () => {
    // Pre-fix state: the chain through 147 only. Migration 142 created the
    // tables but granted nothing, so neither runtime role can touch them.
    // This is the defect as it shipped: it must fail if 148 ever loses its
    // grants (a fresh database built from the migrations reproduces it).
    const applied147 = await migrateUp(url, dirThrough147)
    expect(applied147.at(-1)).toBe('147_creator_monetisation')
    const before = await snapshotPrivileges(url)
    for (const table of tables) {
      expect(privilege(before, table, 'modula_api')).toMatchObject({
        can_select: false, can_insert: false, can_update: false, can_delete: false,
      })
      expect(privilege(before, table, 'modula_worker')).toMatchObject({
        can_select: false, can_insert: false, can_update: false, can_delete: false,
      })
      expect(privilege(before, table, 'public')).toMatchObject({
        can_select: false, can_insert: false, can_update: false, can_delete: false,
      })
    }

    // Production's recorded schema_version was '142', not '147': 142 applied
    // out of order (after 145/146/147) at deploy time. A plain migrateUp
    // applies in numeric order, so it ends at '147' — reproduce the
    // production value explicitly so the repair below is exercised.
    const versionClient = new pg.Client({connectionString: url})
    await versionClient.connect()
    try {
      await versionClient.query(`UPDATE schema_metadata SET value = '142' WHERE key = 'schema_version'`)
    } finally {
      await versionClient.end()
    }
    expect(await readSchemaVersion(url)).toBe('142')

    // Upgrade: 148 applies the REVOKE + GRANT blocks and re-asserts the
    // schema version; 149 then applies on top, 150 (P1 LIVE) applies, 155
    // (starter packs) applies, 156 (P12 long-form posts) applies, 157
    // (teen safety) applies, 158 (P19 verification tiers + Trusted
    // Verifiers) applies, 159 (P20 Year in Review / Recap) applies, and 160
    // (outbox unpublished index) applies, 161 (M12/M13 sync keys) applies, and 162
    // (quiet-hours canonical) applies, then 163-170 apply last, so the version ends at the ledger tip (173).
    expect(await migrateUp(url, dirThrough185)).toEqual(['148_p10_discovery_grants', '149_post_scheduling_drafts_edits', '150_live_streaming', '151_reels_completion', '152_community_notes', '153_stories_interactivity', '154_p9_effects', '155_starter_packs', '156_p12_long_form_posts', '157_teen_safety', '158_p19_verification_tiers_trusted_verifiers', '159_p20_year_in_review_recaps', '160_outbox_unpublished_index', '161_m12_m13_sync_keys', '162_quiet_hours_canonical', '163_m163_profile_assemblies', '164_profile_tabs', '165_p14_e2e_dms', '166_p9_stage2_ar_effects', '167_p18_miniapps_bots', '168_identity_transfer_badges', '169_focus_quiet_manual_and_presence', '170_company_pages', '171_post_edit_text_cap', '172_forge_universal_codegen', '173_inmail_story_drafts', '174_pqxdh_kem_prekey', '175_goals', '176_intelligence_knowledge', '177_intelligence_circuits_service', '178_intelligence_governance_tiers', '179_intelligence_ledger_privacy', '180_finance', '181_handle_marketplace', '182_product_page_metadata', '183_gubic_activity_sharing', '184_forge_checklist_answer_provenance', '185_explainable_notifications'])
    const afterUp = await snapshotPrivileges(url)
    for (const table of tables) {
      expect(privilege(afterUp, table, 'modula_api')).toMatchObject({
        can_select: true, can_insert: true, can_update: true, can_delete: true,
      })
      expect(privilege(afterUp, table, 'modula_worker')).toMatchObject({
        can_select: true, can_insert: false, can_update: false, can_delete: false,
      })
      expect(privilege(afterUp, table, 'modula_backup')).toMatchObject({
        can_select: true, can_insert: false, can_update: false, can_delete: false,
      })
      expect(privilege(afterUp, table, 'public')).toMatchObject({
        can_select: false, can_insert: false, can_update: false, can_delete: false,
      })
    }
    expect(await readSchemaVersion(url)).toBe('185')
    expect(await readLedgerTip(url)).toBe('185_explainable_notifications')

    // Rollback: 173 rolls back first, then 172, then 171, then 170, 169, 168, 167, 166, 165, 164, 163, 162, then 161, then 160, then 159, then 158, then 157, then 156, then 155, then 154, then 153, then 152, then 151, then 150, then 149, then the grants are revoked, the
    // version returns to the 147 tip, and the privilege state is exactly the
    // pre-fix state again.
    expect(await migrateDown(url)).toBe('185_explainable_notifications')
    expect(await migrateDown(url)).toBe('184_forge_checklist_answer_provenance')
    expect(await migrateDown(url)).toBe('183_gubic_activity_sharing')
    expect(await migrateDown(url)).toBe('182_product_page_metadata')
    expect(await migrateDown(url)).toBe('181_handle_marketplace')
    expect(await migrateDown(url)).toBe('180_finance')
    expect(await migrateDown(url)).toBe('179_intelligence_ledger_privacy')
    expect(await migrateDown(url)).toBe('178_intelligence_governance_tiers')
    expect(await migrateDown(url)).toBe('177_intelligence_circuits_service')
    expect(await migrateDown(url)).toBe('176_intelligence_knowledge')
    expect(await migrateDown(url)).toBe('175_goals')
    expect(await migrateDown(url)).toBe('174_pqxdh_kem_prekey')
    expect(await migrateDown(url)).toBe('173_inmail_story_drafts')
    expect(await migrateDown(url)).toBe('172_forge_universal_codegen')
    expect(await migrateDown(url)).toBe('171_post_edit_text_cap')
    expect(await migrateDown(url)).toBe('170_company_pages')
    expect(await migrateDown(url)).toBe('169_focus_quiet_manual_and_presence')
    expect(await migrateDown(url)).toBe('168_identity_transfer_badges')
    expect(await migrateDown(url)).toBe('167_p18_miniapps_bots')
    expect(await migrateDown(url)).toBe('166_p9_stage2_ar_effects')
    expect(await migrateDown(url)).toBe('165_p14_e2e_dms')
    expect(await migrateDown(url)).toBe('164_profile_tabs')
    expect(await migrateDown(url)).toBe('163_m163_profile_assemblies')
    expect(await migrateDown(url)).toBe('162_quiet_hours_canonical')
    expect(await migrateDown(url)).toBe('161_m12_m13_sync_keys')
    expect(await migrateDown(url)).toBe('160_outbox_unpublished_index')
    expect(await migrateDown(url)).toBe('159_p20_year_in_review_recaps')
    expect(await migrateDown(url)).toBe('158_p19_verification_tiers_trusted_verifiers')
    expect(await migrateDown(url)).toBe('157_teen_safety')
    expect(await migrateDown(url)).toBe('156_p12_long_form_posts')
    expect(await migrateDown(url)).toBe('155_starter_packs')
    expect(await migrateDown(url)).toBe('154_p9_effects')
    expect(await migrateDown(url)).toBe('153_stories_interactivity')
    expect(await migrateDown(url)).toBe('152_community_notes')
    expect(await migrateDown(url)).toBe('151_reels_completion')
    expect(await migrateDown(url)).toBe('150_live_streaming')
    expect(await migrateDown(url)).toBe('149_post_scheduling_drafts_edits')
    expect(await migrateDown(url)).toBe('148_p10_discovery_grants')
    const afterDown = await snapshotPrivileges(url)
    expect(afterDown).toEqual(before)
    expect(await readSchemaVersion(url)).toBe('147')
    expect(await readLedgerTip(url)).toBe('147_creator_monetisation')

    // Re-apply: the grants and the version come back.
    expect(await migrateUp(url, dirThrough185)).toEqual(['148_p10_discovery_grants', '149_post_scheduling_drafts_edits', '150_live_streaming', '151_reels_completion', '152_community_notes', '153_stories_interactivity', '154_p9_effects', '155_starter_packs', '156_p12_long_form_posts', '157_teen_safety', '158_p19_verification_tiers_trusted_verifiers', '159_p20_year_in_review_recaps', '160_outbox_unpublished_index', '161_m12_m13_sync_keys', '162_quiet_hours_canonical', '163_m163_profile_assemblies', '164_profile_tabs', '165_p14_e2e_dms', '166_p9_stage2_ar_effects', '167_p18_miniapps_bots', '168_identity_transfer_badges', '169_focus_quiet_manual_and_presence', '170_company_pages', '171_post_edit_text_cap', '172_forge_universal_codegen', '173_inmail_story_drafts', '174_pqxdh_kem_prekey', '175_goals', '176_intelligence_knowledge', '177_intelligence_circuits_service', '178_intelligence_governance_tiers', '179_intelligence_ledger_privacy', '180_finance', '181_handle_marketplace', '182_product_page_metadata', '183_gubic_activity_sharing', '184_forge_checklist_answer_provenance', '185_explainable_notifications'])
    const afterReup = await snapshotPrivileges(url)
    expect(afterReup).toEqual(afterUp)
    expect(await readSchemaVersion(url)).toBe('185')
    expect(await readLedgerTip(url)).toBe('185_explainable_notifications')
  }, 180_000)

  it('gives every other migrated table SELECT coverage for a runtime role', async () => {
    // The 142 defect was invisible because no check ever asked whether the
    // runtime roles could read a new table. This pins the invariant for
    // every table: at least one of modula_api / modula_worker must be able
    // to SELECT it, unless it is on the allowlist below.
    //
    // Allowlisted tables are migrator-owned authority/audit tables with no
    // runtime readers by design (their ACL is the migrator plus the backup
    // role's default-privileges SELECT). A future migration that adds a
    // table with no runtime reader must add it here deliberately — a table
    // missing from both the coverage and the list fails this test, which is
    // how the next 142-class omission gets caught before deploy.
    const authorityInternalTables = [
      'greenfield_backup_acl_reconciliation',
      'greenfield_backup_sequence_acl_reconciliation',
      'greenfield_module_quarantine_events',
      'greenfield_publication_failure_events',
      'greenfield_publisher_identity_lifecycle_transitions',
      'greenfield_publisher_identity_registration_transitions',
      'greenfield_publisher_release_authority_principals',
      'greenfield_publisher_release_signing_claims',
      'greenfield_publisher_signing_key_lifecycle_transitions',
      'greenfield_registry_authority_events',
      'greenfield_release_approval_decisions',
      'greenfield_release_approver_principal_events',
    ]
    await migrateUp(url, dirThrough185)
    const client = new pg.Client({connectionString: url})
    await client.connect()
    try {
      const result = await client.query<{table_name: string}>(
        `SELECT c.relname AS table_name
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND NOT has_table_privilege('modula_api', c.oid, 'SELECT')
            AND NOT has_table_privilege('modula_worker', c.oid, 'SELECT')
            AND NOT (c.relname = ANY($1::text[]))
          ORDER BY c.relname`,
        [authorityInternalTables],
      )
      expect(result.rows.map(row => row.table_name)).toEqual([])
    } finally {
      await client.end()
    }
  }, 120_000)
})
