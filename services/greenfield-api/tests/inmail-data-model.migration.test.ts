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

// Migration 122 (In-Mail Phase 4 PR 2, DESIGN.md §4): greenfield_mail_messages
// + greenfield_mail_sync_state, nullable sender_actor_id with an exactly-one
// sender CHECK, send_status/send_error on messages, and send-as sender
// columns + 'inmail-send' on greenfield_mail_jobs. This test proves the
// migration applies cleanly over pre-existing internal messages (the CHECK
// holds because every existing row has an actor), the CHECK rejects
// both-null and both-set senders, and the dedup uniques reject a re-import.
describeIfDb.sequential('In-Mail data model migration 122', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `modula_inmail_data_model_${suffix}`
  const rollbackDatabase = `modula_inmail_data_model_rollback132_${suffix}`
  const accountId = `inmail-122-account-${suffix}`
  const actorId = `inmail-122-actor-${suffix}`
  const conversationId = `inmail-122-conv-${suffix}`
  const mailIdentityId = `inmail-122-identity-${suffix}`
  let adminPool: pg.Pool
  let url: string
  let rollbackUrl: string
  let migrationsThrough121: string
  let migrationsThrough132: string
  let migrationsThrough185: string

  async function fixtures(client: pg.Client): Promise<void> {
    const now = new Date()
    await client.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, 'active', $3, $3)`,
      [accountId, `inmail-122-${suffix}`, now],
    )
    await client.query(`INSERT INTO actors (id, kind) VALUES ($1, 'person')`, [actorId])
    await client.query(
      `INSERT INTO greenfield_conversations (conversation_id, kind, subject, created_by_actor_id) VALUES ($1, 'inmail', 'In-Mail proof', $2)`,
      [conversationId, actorId],
    )
    await client.query(
      `INSERT INTO greenfield_mail_identities (mail_identity_id, account_id, local_part, domain, address, state) VALUES ($1, $2, 'muse', 'modula.digital', 'muse@modula.digital', 'active')`,
      [mailIdentityId, accountId],
    )
  }

  async function insertMessage(
    client: pg.Client,
    messageId: string,
    senderActorId: string | null,
    senderMailAddress: string | null,
    extra: {sendStatus?: string | null} = {},
  ): Promise<void> {
    await client.query(
      `INSERT INTO greenfield_conversation_messages
         (message_id, conversation_id, sender_actor_id, sender_mail_address, send_status, body)
       VALUES ($1, $2, $3, $4, $5, 'hello')`,
      [messageId, conversationId, senderActorId, senderMailAddress, extra.sendStatus ?? null],
    )
  }

  // The 121-shape insert: used for the pre-existing row before 122 lands,
  // when sender_mail_address / send_status do not exist yet.
  async function insertLegacyMessage(client: pg.Client, messageId: string): Promise<void> {
    await client.query(
      `INSERT INTO greenfield_conversation_messages
         (message_id, conversation_id, sender_actor_id, body)
       VALUES ($1, $2, $3, 'hello')`,
      [messageId, conversationId, actorId],
    )
  }

  beforeAll(async () => {
    adminPool = new pg.Pool({connectionString: adminDatabaseUrl!})
    await adminPool.query(`CREATE DATABASE "${database}" OWNER modula_migrator`)
    await adminPool.query(`CREATE DATABASE "${rollbackDatabase}" OWNER modula_migrator`)
    const target = new URL(databaseUrl!)
    target.pathname = `/${database}`
    url = target.toString()
    const rollbackTarget = new URL(databaseUrl!)
    rollbackTarget.pathname = `/${rollbackDatabase}`
    rollbackUrl = rollbackTarget.toString()
    migrationsThrough121 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-121-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 121) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough121, migration.name))
    }
    migrationsThrough132 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-132-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 132) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough132, migration.name))
      const downName = migration.name.replace(/\.sql$/, '.down.sql')
      await fs.copyFile(migration.file.replace(/\.sql$/, '.down.sql'), path.join(migrationsThrough132, downName))
    }
    migrationsThrough185 = await fs.mkdtemp(path.join(os.tmpdir(), 'modula-migrations-185-'))
    for (const migration of await listMigrationFiles()) {
      if (Number(migration.id.slice(0, 3)) > 185) continue
      await fs.copyFile(migration.file, path.join(migrationsThrough185, migration.name))
    }
  }, 120_000)

  afterAll(async () => {
    if (adminPool) {
      for (const name of [database, rollbackDatabase]) {
        await adminPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [name])
        await adminPool.query(`DROP DATABASE IF EXISTS "${name}"`)
      }
      await adminPool.end()
    }
    if (migrationsThrough121) await fs.rm(migrationsThrough121, {recursive: true, force: true})
    if (migrationsThrough132) await fs.rm(migrationsThrough132, {recursive: true, force: true})
    if (migrationsThrough185) await fs.rm(migrationsThrough185, {recursive: true, force: true})
  }, 120_000)

  it('applies cleanly over pre-existing internal messages and reports tip 124', async () => {
    expect((await migrateUp(url, migrationsThrough121)).at(-1)).toBe('121_module_review_moderation')
    const before = new pg.Client({connectionString: url})
    await before.connect()
    await fixtures(before)
    // A pre-existing internal message: actor sender, no mail address.
    await insertLegacyMessage(before, `inmail-122-pre-${suffix}`)
    await before.end()

    expect((await migrateUp(url, migrationsThrough185)).at(-1)).toBe('185_explainable_notifications')
    const after = new pg.Client({connectionString: url})
    await after.connect()
    const version = await after.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(version.rows[0]?.value).toBe('185')
    const tip = await after.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    expect(tip.rows[0]?.id).toBe('185_explainable_notifications')
    const status = await migrateStatus(url, migrationsThrough185)
    // 125 and 126 apply with the rest of the chain now: nothing is pending.
    expect(status.pending).toEqual([])
    expect(status.unknown).toEqual([])
    // The pre-existing row is untouched: actor still set, no address, no send status.
    const rows = await after.query(
      `SELECT sender_actor_id, sender_mail_address, send_status, send_error FROM greenfield_conversation_messages WHERE message_id = $1`,
      [`inmail-122-pre-${suffix}`],
    )
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0]?.sender_actor_id).toBe(actorId)
    expect(rows.rows[0]?.sender_mail_address).toBeNull()
    expect(rows.rows[0]?.send_status).toBeNull()
    expect(rows.rows[0]?.send_error).toBeNull()
    await after.end()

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
    expect(await migrateDown(url)).toBe('147_creator_monetisation')
    expect(await migrateDown(url)).toBe('146_ads_reporting_settlement')
    expect(await migrateDown(url)).toBe('145_registry_product_monetisation')
    expect(await migrateDown(url)).toBe('144_audio_rooms')
    expect(await migrateDown(url)).toBe('143_broadcast_channels')
    expect(await migrateDown(url)).toBe('142_p10_discovery')
    expect(await migrateDown(url)).toBe('141_forge_draft_assets')
    expect(await migrateDown(url)).toBe('140_gubic_retro_emulation_runtime_category')
    expect(await migrateDown(url)).toBe('139_composer_panel_contributions')
    expect(await migrateDown(url)).toBe('138_browser_extension_contribution_type')
    expect(await migrateDown(url)).toBe('137_post_polls')
    expect(await migrateDown(url)).toBe('136_custom_feeds')
    await expect(migrateDown(url)).rejects.toThrow(/unsafe automated downgrade of 135 is prohibited/i)
    const hardened135 = new pg.Client({connectionString: url})
    await hardened135.connect()
    const hardened135Tip = await hardened135.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    const hardened135Version = await hardened135.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(hardened135Tip.rows[0]?.id).toBe('135_foundry_provenance')
    expect(hardened135Version.rows[0]?.value).toBe('135')
    await hardened135.end()

    // The 132..126 rollback coverage runs against a second database
    // migrated with the chain capped at 132: the second migrateDown rolls
    // 132 back to 131, the second rolls 131 back to 130, the third rolls
    // 130 back to 129, the fourth rolls 129 back to 128, the fifth rolls
    // 128 back to 127, the sixth rolls 127 back to 126, the seventh rolls
    // 126 back to 125; 125 is forward-only, so the next one refuses.
    expect((await migrateUp(rollbackUrl, migrationsThrough132)).at(-1)).toBe('132_greenfield_news_items')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('132_greenfield_news_items')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('131_developer_install_codes')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('130_newsroom_contribution_type')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('129_designer_organisation_role')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('128_newsroom_runtime_role_grants')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('127_newsroom_phase2_review')
    expect(await migrateDown(rollbackUrl, migrationsThrough132)).toBe('126_newsroom_data_model')
    await expect(migrateDown(rollbackUrl, migrationsThrough132)).rejects.toThrow(/unsafe automated downgrade of 125 is prohibited/i)
    const hardened = new pg.Client({connectionString: rollbackUrl})

    await hardened.connect()
    const hardenedTip = await hardened.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    const hardenedVersion = await hardened.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(hardenedTip.rows[0]?.id).toBe('125_mail_welcome_template')
    expect(hardenedVersion.rows[0]?.value).toBe('125')
    await hardened.end()

    // 126, 127, 128, 129, 130, 131 and 132 re-apply on the rollback DB after the rollback: the widened CHECK
    // still admits 'welcome' and 'inmail-send' (125 stays applied
    // throughout), and 126 adds 'newsroom-send' on top.
    expect(await migrateUp(rollbackUrl, migrationsThrough132)).toEqual(['126_newsroom_data_model', '127_newsroom_phase2_review', '128_newsroom_runtime_role_grants', '129_designer_organisation_role', '130_newsroom_contribution_type', '131_developer_install_codes', '132_greenfield_news_items'])
    const finalStatus = await migrateStatus(rollbackUrl, migrationsThrough132)

    expect(finalStatus.pending).toEqual([])
    expect(finalStatus.unknown).toEqual([])
    const finalClient = new pg.Client({connectionString: rollbackUrl})
    await finalClient.connect()
    const finalTip = await finalClient.query(`SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1`)
    const finalVersion = await finalClient.query(`SELECT value FROM schema_metadata WHERE key = 'schema_version'`)
    expect(finalTip.rows[0]?.id).toBe('132_greenfield_news_items')
    expect(finalVersion.rows[0]?.value).toBe('132')

    await finalClient.end()
  }, 180_000)

  it('CHECK rejects both-null and both-set senders, admits exactly one', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()
    // Neither sender set.
    await expect(
      insertMessage(client, `inmail-122-none-${suffix}`, null, null),
    ).rejects.toThrow(/greenfield_conversation_messages_sender_check/i)
    // Both senders set.
    await expect(
      insertMessage(client, `inmail-122-both-${suffix}`, actorId, 'someone@gmail.com'),
    ).rejects.toThrow(/greenfield_conversation_messages_sender_check/i)
    // Exactly one set: actor (internal) and mail address (inbound external).
    await insertMessage(client, `inmail-122-actor-${suffix}`, actorId, null)
    await insertMessage(client, `inmail-122-mail-${suffix}`, null, 'someone@gmail.com')
    // send_status admits the four send-as states and rejects anything else.
    await insertMessage(client, `inmail-122-queued-${suffix}`, actorId, null, {sendStatus: 'queued'})
    await expect(
      insertMessage(client, `inmail-122-badstatus-${suffix}`, actorId, null, {sendStatus: 'smoke-signal'}),
    ).rejects.toThrow(/send_status/i)
    const rows = await client.query(
      `SELECT message_id, sender_actor_id, sender_mail_address, send_status FROM greenfield_conversation_messages WHERE message_id LIKE $1 ORDER BY message_id`,
      [`inmail-122-%-${suffix}`],
    )
    // The pre-existing row plus the three accepted above (the two CHECK
    // rejections and the bad send_status never landed).
    expect(rows.rows.map(row => row.message_id).sort()).toEqual([
      `inmail-122-actor-${suffix}`,
      `inmail-122-mail-${suffix}`,
      `inmail-122-pre-${suffix}`,
      `inmail-122-queued-${suffix}`,
    ])
    await client.end()
  })

  it('dedup uniques reject a re-import, per identity', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()
    const firstMessageId = `inmail-122-sidecar-a-${suffix}`
    const secondMessageId = `inmail-122-sidecar-b-${suffix}`
    await insertMessage(client, firstMessageId, null, 'someone@gmail.com')
    await insertMessage(client, secondMessageId, null, 'someone@gmail.com')
    await client.query(
      `INSERT INTO greenfield_mail_messages
         (message_id, mail_identity_id, direction, rfc822_message_id, from_address, imap_uidvalidity, imap_uid)
       VALUES ($1, $2, 'inbound', '<msg-1@example.com>', 'someone@gmail.com', 100, 7)`,
      [firstMessageId, mailIdentityId],
    )
    // Same identity + same Message-ID: re-import rejected.
    await expect(
      client.query(
        `INSERT INTO greenfield_mail_messages
           (message_id, mail_identity_id, direction, rfc822_message_id, from_address, imap_uidvalidity, imap_uid)
         VALUES ($1, $2, 'inbound', '<msg-1@example.com>', 'someone@gmail.com', 100, 8)`,
        [secondMessageId, mailIdentityId],
      ),
    ).rejects.toThrow(/greenfield_mail_messages_mail_identity_id_rfc822_message_id_key/i)
    // Same identity + same UIDVALIDITY+UID (different Message-ID): rejected.
    // (Postgres truncates the auto-generated constraint name to 63 bytes,
    // so it ends '..._imap_uidvalidity__key', not '..._imap_uid_key'.)
    await expect(
      client.query(
        `INSERT INTO greenfield_mail_messages
           (message_id, mail_identity_id, direction, rfc822_message_id, from_address, imap_uidvalidity, imap_uid)
         VALUES ($1, $2, 'inbound', '<msg-2@example.com>', 'someone@gmail.com', 100, 7)`,
        [secondMessageId, mailIdentityId],
      ),
    ).rejects.toThrow(/greenfield_mail_messages_mail_identity_id_imap_uidvalidity__key/i)
    // A different identity may hold the same Message-ID (per-identity key).
    // It needs its own account: one active identity per account.
    const otherAccountId = `inmail-122-account-2-${suffix}`
    const otherIdentityId = `inmail-122-identity-2-${suffix}`
    await client.query(
      `INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ($1, $2, 'active', NOW(), NOW())`,
      [otherAccountId, `inmail-122-2-${suffix}`],
    )
    await client.query(
      `INSERT INTO greenfield_mail_identities (mail_identity_id, account_id, local_part, domain, address, state) VALUES ($1, $2, 'muse2', 'modula.digital', 'muse2@modula.digital', 'active')`,
      [otherIdentityId, otherAccountId],
    )
    await client.query(
      `INSERT INTO greenfield_mail_messages
         (message_id, mail_identity_id, direction, rfc822_message_id, from_address, imap_uidvalidity, imap_uid)
       VALUES ($1, $2, 'inbound', '<msg-1@example.com>', 'someone@gmail.com', 100, 7)`,
      [secondMessageId, otherIdentityId],
    )
    // NULL Message-IDs do not collide: two header-less imports may coexist.
    const nullA = `inmail-122-null-a-${suffix}`
    const nullB = `inmail-122-null-b-${suffix}`
    await insertMessage(client, nullA, null, 'someone@gmail.com')
    await insertMessage(client, nullB, null, 'someone@gmail.com')
    await client.query(
      `INSERT INTO greenfield_mail_messages (message_id, mail_identity_id, direction, from_address, imap_uidvalidity, imap_uid)
       VALUES ($1, $2, 'inbound', 'someone@gmail.com', 101, 1)`,
      [nullA, mailIdentityId],
    )
    await client.query(
      `INSERT INTO greenfield_mail_messages (message_id, mail_identity_id, direction, from_address, imap_uidvalidity, imap_uid)
       VALUES ($1, $2, 'inbound', 'someone@gmail.com', 101, 2)`,
      [nullB, mailIdentityId],
    )
    // Sync state: one row per mailbox, PK on the identity.
    await client.query(
      `INSERT INTO greenfield_mail_sync_state (mail_identity_id, uidvalidity, last_uid, consecutive_failures) VALUES ($1, 100, 7, 0)`,
      [mailIdentityId],
    )
    await expect(
      client.query(`INSERT INTO greenfield_mail_sync_state (mail_identity_id) VALUES ($1)`, [mailIdentityId]),
    ).rejects.toThrow(/duplicate key/i)
    await client.end()
  })

  it('mail jobs admit inmail-send with sender columns, keep transactional templates', async () => {
    const client = new pg.Client({connectionString: url})
    await client.connect()
    const base = {
      recipient_address: 'someone@gmail.com',
      recipient_hash: 'deadbeef',
      recipient_domain: 'gmail.com',
      recipient_safe: 's***@gmail.com',
      subject: 'hi',
      text_body: 'hello',
      html_body: '<p>hello</p>',
    }
    await client.query(
      `INSERT INTO greenfield_mail_jobs
         (mail_job_id, template_id, recipient_address, recipient_hash, recipient_domain, recipient_safe,
          subject, text_body, html_body, status, sender_account_id, sender_mail_identity_id,
          inmail_conversation_id, inmail_message_id)
       VALUES ($1, 'inmail-send', $2, $3, $4, $5, $6, $7, $8, 'queued', $9, $10, $11, $12)`,
      [
        `inmail-122-job-send-${suffix}`,
        base.recipient_address, base.recipient_hash, base.recipient_domain, base.recipient_safe,
        base.subject, base.text_body, base.html_body,
        accountId, mailIdentityId, conversationId, `inmail-122-mail-${suffix}`,
      ],
    )
    // Transactional templates still insert.
    await client.query(
      `INSERT INTO greenfield_mail_jobs
         (mail_job_id, template_id, recipient_address, recipient_hash, recipient_domain, recipient_safe,
          subject, text_body, html_body, status)
       VALUES ($1, 'verification', $2, $3, $4, $5, $6, $7, $8, 'queued')`,
      [
        `inmail-122-job-verify-${suffix}`,
        base.recipient_address, base.recipient_hash, base.recipient_domain, base.recipient_safe,
        base.subject, base.text_body, base.html_body,
      ],
    )
    // 'welcome' is admitted by this migration too (PR #265 collision note in
    // the migration header): whichever 122 lands first, the CHECK holds.
    await client.query(
      `INSERT INTO greenfield_mail_jobs
         (mail_job_id, template_id, recipient_address, recipient_hash, recipient_domain, recipient_safe,
          subject, text_body, html_body, status)
       VALUES ($1, 'welcome', $2, $3, $4, $5, $6, $7, $8, 'queued')`,
      [
        `inmail-122-job-welcome-${suffix}`,
        base.recipient_address, base.recipient_hash, base.recipient_domain, base.recipient_safe,
        base.subject, base.text_body, base.html_body,
      ],
    )
    // Unknown templates are still rejected.
    await expect(
      client.query(
        `INSERT INTO greenfield_mail_jobs
           (mail_job_id, template_id, recipient_address, recipient_hash, recipient_domain, recipient_safe,
            subject, text_body, html_body, status)
         VALUES ($1, 'bogus-template', $2, $3, $4, $5, $6, $7, $8, 'queued')`,
        [
          `inmail-122-job-bogus-${suffix}`,
          base.recipient_address, base.recipient_hash, base.recipient_domain, base.recipient_safe,
          base.subject, base.text_body, base.html_body,
        ],
      ),
    ).rejects.toThrow(/greenfield_mail_jobs_template_id_check/i)
    const jobs = await client.query(
      `SELECT mail_job_id, template_id, sender_account_id, sender_mail_identity_id, inmail_conversation_id, inmail_message_id
       FROM greenfield_mail_jobs WHERE mail_job_id LIKE $1 ORDER BY mail_job_id`,
      [`inmail-122-job-%-${suffix}`],
    )
    expect(jobs.rows.map(row => row.template_id).sort()).toEqual(['inmail-send', 'verification', 'welcome'])
    const send = jobs.rows.find(row => row.template_id === 'inmail-send')
    expect(send?.sender_account_id).toBe(accountId)
    expect(send?.sender_mail_identity_id).toBe(mailIdentityId)
    expect(send?.inmail_conversation_id).toBe(conversationId)
    expect(send?.inmail_message_id).toBe(`inmail-122-mail-${suffix}`)
    await client.end()
  })
})
