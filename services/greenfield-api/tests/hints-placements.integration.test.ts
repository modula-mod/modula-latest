import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import Fastify from 'fastify'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {registerHintsPlacementsRoutes} from '../src/app/register-hints-placements-routes.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {HintsPlacementsService} from '../src/domains/hints-placements/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const jsonb = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`

describeIfDb('hints and placements DB (finds 495/497)', () => {
  let db: ModulaDb
  let svc: HintsPlacementsService
  let config: ReturnType<typeof loadConfig>
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const owner = `hints-owner-${suffix}`, other = `hints-other-${suffix}`
  const gameId = `test.hints${suffix}.game`
  // Registry publication itself is covered by the registry suites and a
  // published verified release cannot be seeded here (the same constraint
  // catalogue-truth records), so the published projection is stubbed at
  // getGame/versions exactly as gubic.play does. Everything downstream is
  // real: exactVersionAccess logic, offers/entitlements in the DB, the
  // approved submission, reveal state and placements.
  const projection = {availability: 'available', versions: ['1.2.0']}

  const manifest = (version: string) => ({
    schema: 'modula.gubic.game.v1', gameId, version, title: 'Gate', summary: 'A gate.',
    genre: 'Puzzle', categories: ['puzzle'], runtime: {engine: 'html5', entry: 'index.html', orientation: 'portrait'},
    bridge: {version: 1, capabilities: ['lifecycle']}, network: 'none', achievements: [],
    ageRating: '4+', monetisation: 'paid', packageSizeBytes: 1200,
    hintPack: {gameVersion: version, rightsAttested: true, objectives: [{id: 'gate', title: 'The gate', hints: [
      {level: 'nudge', text: 'Look at the lights.', spoiler: false},
      {level: 'steps', text: 'Match the order.', spoiler: false},
      {level: 'solution', text: 'Blue, green, blue.', spoiler: true},
    ]}]},
  })

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4032',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_PREVIEW_WRITES_ENABLED: 'true',
      MODULA_RATE_LIMIT_ENABLED: 'false',
    })
    svc = new HintsPlacementsService(db, config)
    svc.catalogue.getGame = async (id: string) => {
      if (id !== gameId) throw Object.assign(new Error('Published game not found'), {code: 'NOT_FOUND'})
      return {gameId, availability: projection.availability} as never
    }
    // versions() in production returns only published/superseded, verified,
    // unrevoked releases; the stub is that projection.
    svc.catalogue.versions = async () => ({gameId, items: projection.versions.map(version => ({version}))}) as never
    const now = new Date()
    for (const [id, handle] of [[owner, `ho${suffix}`], [other, `hx${suffix}`]]) {
      await db.insertInto('greenfield_accounts').values({account_id: id, primary_handle: handle,
        status: 'active', date_of_birth: null, created_at: now, updated_at: now}).execute()
    }
    await db.insertInto('greenfield_publishers').values({publisher_id: `hints-pub-${suffix}`, display_name: 'Hints',
      website: null, status: 'verified', trust_level: 'verifiedPublisher', created_at: now, updated_at: now,
      verified_at: now, suspended_at: null, revoked_at: null} as never).execute()
    for (const version of ['1.2.0', '2.0.0']) {
      await db.insertInto('greenfield_gubic_submissions').values({
        submission_id: `hints-sub-${suffix}-${version}`, game_id: gameId, publisher_id: `hints-pub-${suffix}`,
        submitted_by_account_id: owner, version, manifest: jsonb(manifest(version)),
        manifest_sha256: 'a'.repeat(64), monetisation: 'paid', status: 'approved',
        reviewer_account_id: null, decision_reason: null, created_at: now, updated_at: now, decided_at: now}).execute()
    }
    // Paid game: one active one-time offer, no free offer.
    await db.insertInto('greenfield_offers').values({
      offer_id: `hints-offer-${suffix}`, product_id: gameId, kind: 'ONE_TIME', display_name: 'Gate',
      capabilities: jsonb([]), commercial_terms: jsonb({}), trial_duration_seconds: null, state: 'ACTIVE',
      created_by_account_id: owner, created_at: now, updated_at: now}).execute()
  })
  afterAll(async () => { await db?.destroy() })

  it('paid, unreleased, revoked and unavailable all read as absence; entitled reveal is one level at a time', async () => {
    // Paid and not owned: no titles, no solutions, no reveal.
    const closed = await svc.hints(owner, gameId, {version: '1.2.0'})
    expect(closed.available).toBe(false)
    expect(JSON.stringify(closed)).not.toContain('gate')
    expect((await svc.reveal(owner, gameId, 'gate', {version: '1.2.0'})).available).toBe(false)

    const now = new Date()
    await db.insertInto('greenfield_entitlements').values({
      entitlement_id: `hints-ent-${suffix}`, owner_type: 'ACCOUNT', owner_account_id: owner,
      owner_organisation_id: null, product_id: gameId, offer_id: `hints-offer-${suffix}`, source: 'ADMIN',
      state: 'ACTIVE', external_receipt_id: null, provenance_reference: 'test', started_at: now,
      expires_at: null, created_at: now, updated_at: now}).execute()

    // Approved 2.0.0 submission, but no such registry release: closed.
    expect((await svc.hints(owner, gameId, {version: '2.0.0'})).available).toBe(false)
    // Region-restricted: closed even for the owner.
    projection.availability = 'region-restricted'
    expect((await svc.hints(owner, gameId, {version: '1.2.0'})).available).toBe(false)
    projection.availability = 'available'
    // Revoked/unverified releases never appear in versions(): closed.
    projection.versions = []
    expect((await svc.hints(owner, gameId, {version: '1.2.0'})).available).toBe(false)
    projection.versions = ['1.2.0']
    // The other account still owns nothing.
    expect((await svc.hints(other, gameId, {version: '1.2.0'})).available).toBe(false)

    const open = await svc.hints(owner, gameId, {version: '1.2.0'}) as any
    expect(open.available).toBe(true)
    expect(open.objectives[0].revealed).toEqual([])
    // Two concurrent first taps cannot skip a level or reach the solution.
    const taps = await Promise.all([
      svc.reveal(owner, gameId, 'gate', {version: '1.2.0'}),
      svc.reveal(owner, gameId, 'gate', {version: '1.2.0'}),
    ]) as any[]
    for (const tap of taps) expect(JSON.stringify(tap)).not.toContain('Blue, green')
    const row = await db.selectFrom('greenfield_gubic_hint_reveals').selectAll()
      .where('account_id', '=', owner).where('game_id', '=', gameId).executeTakeFirstOrThrow()
    expect(row.revealed_count).toBeGreaterThanOrEqual(1)
    expect(row.revealed_count).toBeLessThanOrEqual(2)
    // Reveal state is account-private.
    expect(await db.selectFrom('greenfield_gubic_hint_reveals').selectAll()
      .where('account_id', '=', other).execute()).toEqual([])
  })

  it('placements are own-record only, sharing needs confirmation, remove is not delete, backfill is equal', async () => {
    const now = new Date()
    const record = async (accountId: string, collection: string, id: string, visibility: string, data: unknown) => {
      await db.insertInto('greenfield_module_records').values({
        record_id: id, account_id: accountId, module_id: 'digital.modula.vault-notes', installation_id: null,
        collection, schema_ref: 'test', visibility: visibility as never, data: jsonb(data), search_text: '',
        folder_ref: null, source_uri: null, retained_after_uninstall: true, revision: 1,
        created_at: now, updated_at: now, deleted_at: null}).execute()
    }
    const note = `note-${suffix}`, folder = `folder-${suffix}`, publicFolder = `pubfolder-${suffix}`
    await record(owner, 'folder', folder, 'private', {name: 'Project'})
    await record(owner, 'folder', publicFolder, 'public', {name: 'Shared'})
    await record(owner, 'note', note, 'private', {title: 'Plan', folderId: folder})
    await record(other, 'folder', `other-folder-${suffix}`, 'private', {name: 'Theirs'})

    // The migration backfill statement itself, run against legacy data.
    const migration = await readFile(new URL('../migrations/188_hint_reveals_note_placements.sql', import.meta.url), 'utf8')
    const backfill = migration.slice(migration.indexOf('INSERT INTO greenfield_vault_note_placements'))
    await sql.raw(backfill.split('ON CONFLICT DO NOTHING;')[0] + 'ON CONFLICT DO NOTHING').execute(db)
    expect((await svc.placements(owner, note)).homes.map(h => h.folderId)).toEqual([folder])
    expect((await svc.placements(owner, note)).original).toBeNull()

    await expect(svc.placements(other, note)).rejects.toThrow(/not found/i)
    await expect(svc.place(owner, note, {folderId: `other-folder-${suffix}`})).rejects.toThrow(/not found/i)
    await expect(svc.place(owner, note, {folderId: publicFolder})).rejects.toThrow(/may expose/)
    const placed = await svc.place(owner, note, {folderId: publicFolder, confirmSharing: true})
    expect(placed.homes).toHaveLength(2)
    expect((await svc.folderNotes(owner, publicFolder)).notes.map(n => n.noteId)).toEqual([note])
    const preview = await svc.deletePreview(owner, note)
    expect(preview.deleteEverywhere).toContain('Project')
    const removed = await svc.removePlacement(owner, note, publicFolder)
    expect(removed).toMatchObject({removed: true, noteDeleted: false})
    expect(removed.homes.map(h => h.folderId)).toEqual([folder])
    const stillThere = await db.selectFrom('greenfield_module_records').select('deleted_at')
      .where('record_id', '=', note).executeTakeFirstOrThrow()
    expect(stillThere.deleted_at).toBeNull()
  })

  it('mutations-disabled mode fails the writes closed', async () => {
    const app = Fastify()
    await registerHintsPlacementsRoutes(app, db, config, {feedConfig: {}, writeConfig: {}, mutationsAllowed: false})
    for (const [method, url, payload] of [
      ['POST', `/v1/gubic/games/${gameId}/hints/gate/reveal`, {version: '1.2.0'}],
      ['POST', '/v1/vault-notes/notes/n1/placements', {folderId: 'f1'}],
      ['DELETE', '/v1/vault-notes/notes/n1/placements/f1', undefined],
    ] as const) {
      const res = await app.inject({method, url, payload})
      expect(res.body).toContain('CAPABILITY_DISABLED')
    }
    await app.close()
    // schema_metadata and grants landed with the migration.
    const meta = await sql<{value: string}>`SELECT value FROM schema_metadata WHERE key = 'schema_version'`.execute(db)
    expect(meta.rows[0]?.value).toBe('196')
    const grants = await sql<{grantee: string}>`
      SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_name IN ('greenfield_gubic_hint_reveals', 'greenfield_vault_note_placements')
        AND grantee IN ('modula_api', 'modula_backup')`.execute(db)
    expect(grants.rows.map(r => r.grantee).sort()).toEqual(['modula_api', 'modula_backup'])
  })
})
