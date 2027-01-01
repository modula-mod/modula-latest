import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {DIMON_ASSET_KINDS, DIMON_CAPABILITIES} from '@modula/dimon-contracts'
import {RESERVED_DIMON_PERMISSIONS, validatePermissionRequest} from '@modula/greenfield-module-manifest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {deriveDna, generateDnaSeed} from '../src/domains/moliboo-genesis/dna.js'
import {GreenfieldAccountDataService} from '../src/account-data/service.js'
import {AccountExportService} from '../src/domains/account-export/service.js'
import {GreenfieldPolicyEngine} from '../src/domains/policy/engine.js'
import {readMolibooAccountData} from '../src/domains/account-export/moliboo-data.js'

/**
 * DIMON slices 1-2, inactive preparation. Slice 2 is unit-tested with no
 * database: DIMON denied by default, one capability list, the wardrobe
 * kind and no kind for a bonded Personal. Slice 1 runs against the
 * disposable test database: both export paths carry the account's own
 * Moliboo rows and nothing of anyone else's, and deletion erases what
 * the API role can erase while leaving registry and provenance rows
 * exactly as they were (the erasure migration is documented, not faked).
 */

describe('DIMON slice 2 stub hygiene', () => {
  it('denies every dimon action and capability, confirmed or otherwise', async () => {
    const policy = new GreenfieldPolicyEngine({} as never)
    for (const input of [
      {action: 'dimon.transaction.submit', currentState: 'prepared'},
      {action: 'dimon.transaction.submit', currentState: 'confirmation-confirmed'},
      {action: 'dimon.account.read'},
      {action: 'dimon.asset.mint', capability: 'admin:ops'},
      {action: 'dimon.anything.at.all'},
      {action: 'module.execute', capability: 'dimon:asset:transfer:request'},
      {action: 'profile.read', capability: 'dimon:account:read'},
    ]) {
      expect(await policy.evaluate(input)).toMatchObject({
        allowed: false, code: 'DIMON_INACTIVE', obligations: [], auditRequired: true,
      })
    }
  })

  it('keeps one capability list, mirrored exactly by the manifest package', () => {
    expect([...RESERVED_DIMON_PERMISSIONS]).toEqual([...DIMON_CAPABILITIES])
    expect(DIMON_CAPABILITIES).toHaveLength(9)
    for (const permission of DIMON_CAPABILITIES) {
      const errors = validatePermissionRequest({permission, reason: 'Reserved and inactive'})
      expect(errors.join(' ')).toContain('cannot request reserved DIMON permission')
      expect(errors.join(' ')).not.toContain('Unknown module permission')
    }
  })

  it('names the wardrobe kind once and gives a bonded Personal no kind', () => {
    expect(DIMON_ASSET_KINDS).toContain('wardrobe-cosmetic-edition-copy')
    for (const kind of DIMON_ASSET_KINDS) {
      expect(kind).not.toMatch(/genesis|bonded|personal|dna|origin|essential|earned|awakening|specialist/)
    }
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
const accountA = `dimon12-a-${suffix}`
const accountB = `dimon12-b-${suffix}`
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
// Each run needs a fresh identity because deletion retains the uniqueness claims.
const dnaSeed = generateDnaSeed()
const dna = deriveDna(dnaSeed)
const eventKey = `idem-secret-${suffix}`
const instanceId = randomUUID()
const itemId = `moliboo.item.dim12_${suffix}`
const accessoryItemId = `moliboo.item.dim12acc_${suffix}`
const creatorCharacterId = randomUUID()
const editionId = randomUUID()
const copyId = randomUUID()
const listingId = randomUUID()
const adoptionId = randomUUID()
const certificateId = randomUUID()
const accessoryId = randomUUID()

describeIfDb('DIMON slice 1 Moliboo export and deletion', () => {
  let db: ModulaDb

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const now = new Date()
    await db.insertInto('greenfield_accounts').values([
      {account_id: accountA, primary_handle: `dim12a${suffix}`, status: 'active', created_at: now, updated_at: now},
      {account_id: accountB, primary_handle: `dim12b${suffix}`, status: 'active', created_at: now, updated_at: now},
    ]).execute()

    // Catalogue fixtures owned by this suite, so a shared disposable
    // database can never collide with another file's rows.
    for (const id of [itemId, accessoryItemId]) {
      await sql`INSERT INTO greenfield_moliboo_items (item_id, name, slot, rarity, access, icon_key)
        VALUES (${id}, 'Slice 1 fixture', 'headwear', 'common', 'earnable', ${id})`.execute(db)
    }
    await sql`INSERT INTO greenfield_moliboo_buff_definitions (buff_id, name, description, duration_seconds, stack_rule, effects)
      VALUES (${`moliboo.buff.dim12_${suffix}`}, 'Fixture glow', 'Visual only', 3600, 'refresh', ${jsonb({fx: 'fixture'})})`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_quests (quest_id, kind, title, description, event_type, target, reward)
      VALUES (${`moliboo.quest.dim12_${suffix}`}, 'daily', 'Fixture', 'Fixture', 'care', 3, ${jsonb({type: 'friendship_xp', amount: 5})})`.execute(db)
    await db.insertInto('greenfield_moliboo_characters').values({
      character_id: 'moliboo.9999', character_number: 9999, character_key: 'dim12-fixture',
      display_name: 'Slice 1 Fixture', family_id: 'fixture', series: 99, wearable: true,
      created_at: now, updated_at: now,
    }).onConflict(oc => oc.column('character_id').doNothing()).execute()

    await db.insertInto('greenfield_moliboo_genesis_instances').values({
      instance_id: instanceId, account_id: accountA, registry_id: `MLB-GEN-${randomUUID()}`,
      character_id: null, name: 'Private Companion Name', origin: 'Modula Genesis', bond: 'Original',
      transfer_status: 'non-transferable', born_at: now, revealed_at: now, created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_moliboo_genesis_dna').values({
      instance_id: instanceId, dna_version: 1, dna_seed: dnaSeed,
      appearance: jsonb(dna.appearance), temperament: jsonb(dna.temperament), personality: jsonb(dna.personality),
      aptitudes: jsonb(dna.aptitudes), lineage: jsonb(dna.lineage), created_at: now, updated_at: now,
    }).execute()
    const instance = await db.selectFrom('greenfield_moliboo_genesis_instances').select('registry_id')
      .where('instance_id', '=', instanceId).executeTakeFirstOrThrow()
    await db.insertInto('greenfield_moliboo_genesis_certificates').values({
      certificate_id: randomUUID(), registry_id: `MLB-CERT-${randomUUID()}`, instance_id: instanceId,
      certificate_type: 'origin', instance_registry_id: instance.registry_id, born_at: now,
      origin: 'Modula Genesis', family: 'Unique lineage', bond: 'Original',
      transfer_status: 'non-transferable', immutable_hash: 'b'.repeat(64), signature: null,
      signature_key_id: null, signature_state: 'unsigned', issued_at: now, verified_at: null,
      created_at: now, updated_at: now,
    }).execute()
    await sql`INSERT INTO greenfield_moliboo_care_actions (account_id, moliboo_instance_id, action, performed_at)
      VALUES (${accountA}, ${instanceId}, 'feed', CURRENT_DATE)`.execute(db)

    await sql`INSERT INTO greenfield_moliboo_inventory (account_id, item_id, source, source_ref)
      VALUES (${accountA}, ${itemId}, 'quest', 'fixture-quest'), (${accountB}, ${itemId}, 'quest', 'other-quest')`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_user_outfits (outfit_id, account_id, name, character_id, item_ids)
      VALUES (${`outfit-${suffix}`}, ${accountA}, 'My look', 'moliboo.fixture.one', ${jsonb([itemId])})`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_equipped (account_id, character_id, item_ids, is_active)
      VALUES (${accountA}, 'moliboo.fixture.one', ${jsonb([itemId])}, TRUE)`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_active_buffs (account_id, character_id, buff_id, source, expires_at)
      VALUES (${accountA}, 'moliboo.fixture.one', ${`moliboo.buff.dim12_${suffix}`}, 'care', NOW() + INTERVAL '1 hour')`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_events (event_id, account_id, event_type, character_id, detail, idempotency_key)
      VALUES (${`mev_${suffix}`}, ${accountA}, 'care', 'moliboo.fixture.one', ${jsonb({action: 'feed'})}, ${eventKey})`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_quest_progress (account_id, quest_id, period_key, progress)
      VALUES (${accountA}, ${`moliboo.quest.dim12_${suffix}`}, '2026-12-13', 2)`.execute(db)
    await sql`INSERT INTO greenfield_moliboo_friendship (account_id, character_id, xp)
      VALUES (${accountA}, 'moliboo.fixture.one', 42), (${accountB}, 'moliboo.fixture.one', 7)`.execute(db)
    await sql`INSERT INTO greenfield_mascot_progress (account_id, progress, version)
      VALUES (${accountA}, ${jsonb({streak: 3, wardrobe: [itemId]})}, 2)`.execute(db)

    // Reviewed by the other account: its id must never reach the export.
    await db.insertInto('greenfield_moliboo_creator_characters').values({
      creator_character_id: creatorCharacterId, registry_id: `MLB-CRT-${randomUUID()}`,
      creator_account_id: accountA, name: 'Fixture Creator Character', description: null,
      personality: jsonb({trait: 'calm'}), status: 'approved', review_note: 'Looks good',
      reviewed_by: accountB, reviewed_at: now, created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_moliboo_marketplace_editions').values({
      edition_id: editionId, registry_id: `MLB-EDT-${randomUUID()}`, character_id: 'moliboo.9999',
      name: 'Fixture Edition', distribution_model: 'limited', rarity: 'rare', supply_total: 10,
      claimed_count: 1, status: 'active', created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_moliboo_marketplace_listings').values({
      listing_id: listingId, listing_type: 'limited_edition', status: 'active', character_id: null,
      creator_character_id: null, edition_id: editionId, accessory_id: null, price_amount_minor: null,
      price_currency: 'GBP', distribution_model: 'limited', rarity: 'rare', supply_total: 10,
      supply_claimed: 1, created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_moliboo_marketplace_edition_copies').values({
      copy_id: copyId, edition_id: editionId, edition_number: 1, holder_account_id: accountA,
      listing_id: listingId, adopted_at: now, created_at: now,
    }).execute()
    await db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_moliboo_marketplace_certificates').values({
        certificate_id: certificateId, registry_id: `MLB-CERT-${randomUUID()}`,
        certificate_type: 'limited_edition', adoption_id: adoptionId, edition_copy_id: null,
        creator_character_id: null, subject_registry_id: copyId, immutable_hash: 'c'.repeat(64),
        signature: null, signature_key_id: null, signature_state: 'unsigned', issued_at: now,
        verified_at: null, created_at: now, updated_at: now,
      }).execute()
      await trx.insertInto('greenfield_moliboo_marketplace_adoptions').values({
        adoption_id: adoptionId, account_id: accountA, character_id: null, creator_character_id: null,
        edition_copy_id: copyId, listing_id: listingId, certificate_id: certificateId,
        adopted_at: now, created_at: now, updated_at: now,
      }).execute()
    })
    await db.insertInto('greenfield_moliboo_marketplace_accessories').values({
      accessory_id: accessoryId, item_id: accessoryItemId, sku: `dim12-${suffix}`,
      price_amount_minor: null, price_currency: 'GBP', distribution_model: 'open', active: true,
      created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_moliboo_marketplace_accessory_ownership').values({
      ownership_id: randomUUID(), account_id: accountA, accessory_id: accessoryId,
      source_listing_id: null, acquired_at: now,
    }).execute()
    // First issue to A, and a historical copy transfer away from A: the
    // other party's account id must not be exported either way.
    await db.insertInto('greenfield_moliboo_marketplace_transfers').values([
      {transfer_id: randomUUID(), adoption_id: adoptionId, edition_copy_id: null, from_account_id: null,
        to_account_id: accountA, reason: 'first issue', transferred_at: now},
      {transfer_id: randomUUID(), adoption_id: null, edition_copy_id: copyId, from_account_id: accountA,
        to_account_id: accountB, reason: 'fixture history', transferred_at: now},
    ]).execute()
  })

  afterAll(async () => db?.destroy())

  function expectNoLeaks(serialised: string) {
    expect(serialised).not.toContain(dnaSeed)
    expect(serialised).not.toContain(eventKey)
    expect(serialised).not.toContain(accountB)
    expect(serialised).not.toContain('other-quest')
    expect(serialised).not.toContain('dna_seed')
  }

  it('exports the account own Moliboo rows on demand, and nothing of anyone else', async () => {
    const exported = await new AccountExportService(db).getAccountExport(accountA)
    expect(exported.moliboo).toMatchObject({
      instanceId, name: 'Private Companion Name', transferStatus: 'non-transferable',
    })
    const data = exported.molibooData
    expect(data.careActions).toHaveLength(1)
    expect(data.inventory).toEqual([expect.objectContaining({itemId, source: 'quest'})])
    expect(data.userOutfits).toHaveLength(1)
    expect(data.equipped).toHaveLength(1)
    expect(data.activeBuffs).toHaveLength(1)
    expect(data.events).toHaveLength(1)
    expect(data.questProgress).toHaveLength(1)
    expect(data.friendship).toEqual([expect.objectContaining({xp: 42})])
    expect(data.mascotProgress).toMatchObject({version: 2})
    expect(data.creatorCharacters).toEqual([
      expect.objectContaining({creatorCharacterId, status: 'approved', reviewNote: 'Looks good'}),
    ])
    expect(data.marketplaceAdoptions).toEqual([expect.objectContaining({adoptionId, editionCopyId: copyId})])
    expect(data.marketplaceEditionCopies).toEqual([
      expect.objectContaining({copyId, editionNumber: 1, supplyTotal: 10}),
    ])
    expect(data.marketplaceAccessoryOwnership).toEqual([
      expect.objectContaining({accessoryId, itemId: accessoryItemId}),
    ])
    expect(data.marketplaceCertificates).toEqual([expect.objectContaining({certificateId, signatureState: 'unsigned'})])
    expect(data.marketplaceTransfers).toHaveLength(2)
    expect(data.marketplaceTransfers).toContainEqual(
      expect.objectContaining({adoptionId, received: true, firstIssue: true}),
    )
    expect(data.marketplaceTransfers).toContainEqual(
      expect.objectContaining({editionCopyId: copyId, received: false, firstIssue: false}),
    )
    expect(exported.truncated.molibooInventory).toBe(false)
    // A capped section is reported, never silently cut.
    const capped = await readMolibooAccountData(db, accountA, 1)
    expect(capped.data.marketplaceTransfers).toHaveLength(1)
    expect(capped.truncated.molibooMarketplaceTransfers).toBe(true)
    expect(capped.truncated.molibooInventory).toBe(false)
    expectNoLeaks(JSON.stringify(exported))
  })

  it('carries the same Moliboo data in the Greenfield core artifact', async () => {
    const service = new GreenfieldAccountDataService(db)
    const request = await service.requestExport(accountA, `dim12-export-${suffix}`)
    await service.advance(accountA, request.data_request_id)
    const {artifacts} = await service.artifacts(accountA, request.data_request_id)
    const core = artifacts.find(artifact => artifact.domainKey === 'greenfield.core')!
    const payload = core.payload as any
    expect(payload.moliboo.genesis).toMatchObject({instanceId, transferStatus: 'non-transferable'})
    expect(payload.moliboo.inventory).toHaveLength(1)
    expect(payload.moliboo.marketplaceEditionCopies).toHaveLength(1)
    expect(payload.moliboo.creatorCharacters).toHaveLength(1)
    expect(payload.moliboo.mascotProgress).toMatchObject({version: 2})
    expectNoLeaks(JSON.stringify(payload))
  })

  it('pins the grants the deletion split rests on', async () => {
    // This suite connects as the migrator, so deletion passing here does
    // not prove the API role could do it in production. The privilege
    // split is the proof: DELETE on exactly the tables deleteCore
    // erases, and none on the registry rows the migration must reach.
    const privilege = async (table: string) => {
      const rows = await sql<any>`SELECT has_table_privilege('modula_api', ${table}, 'DELETE') AS ok`.execute(db)
      return rows.rows[0].ok as boolean
    }
    for (const table of [
      'greenfield_moliboo_inventory', 'greenfield_moliboo_user_outfits', 'greenfield_moliboo_equipped',
      'greenfield_moliboo_active_buffs', 'greenfield_moliboo_quest_progress',
      'greenfield_moliboo_friendship', 'greenfield_mascot_progress',
    ]) expect(await privilege(table), table).toBe(true)
    for (const table of [
      'greenfield_moliboo_genesis_instances', 'greenfield_moliboo_genesis_dna',
      'greenfield_moliboo_genesis_certificates', 'greenfield_moliboo_care_actions',
      'greenfield_moliboo_events', 'greenfield_moliboo_creator_characters',
      'greenfield_moliboo_marketplace_adoptions', 'greenfield_moliboo_marketplace_edition_copies',
      'greenfield_moliboo_marketplace_accessory_ownership', 'greenfield_moliboo_marketplace_certificates',
      'greenfield_moliboo_marketplace_transfers',
    ]) expect(await privilege(table), table).toBe(false)
  })

  it('deletes what the API role can erase and leaves registry and provenance true', async () => {
    const service = new GreenfieldAccountDataService(db)
    const request = await service.requestDeletion(
      accountA, `dim12-delete-${suffix}`, {at: new Date(), strength: 'strong'}, true,
    )
    await db.updateTable('greenfield_account_data_requests').set({not_before: new Date(0)})
      .where('data_request_id', '=', request.data_request_id).execute()
    const completed = await service.advance(accountA, request.data_request_id)
    expect(completed.request.state).toBe('COMPLETED')

    for (const table of [
      'greenfield_moliboo_inventory', 'greenfield_moliboo_user_outfits', 'greenfield_moliboo_equipped',
      'greenfield_moliboo_active_buffs', 'greenfield_moliboo_quest_progress',
      'greenfield_moliboo_friendship', 'greenfield_mascot_progress',
    ]) {
      const rows = await sql<any>`SELECT count(*)::int AS n FROM ${sql.table(table)} WHERE account_id = ${accountA}`.execute(db)
      expect(rows.rows[0].n, table).toBe(0)
    }
    // The other account is untouched.
    const other = await sql<any>`SELECT count(*)::int AS n FROM greenfield_moliboo_inventory WHERE account_id = ${accountB}`.execute(db)
    expect(other.rows[0].n).toBe(1)

    // Name scrubbed; the bonded record itself is not rewritten, moved or
    // made transferable, and provenance is not falsified to look deleted.
    const genesis = await db.selectFrom('greenfield_moliboo_genesis_instances')
      .select(['name', 'account_id', 'transfer_status', 'bond'])
      .where('instance_id', '=', instanceId).executeTakeFirstOrThrow()
    expect(genesis).toMatchObject({
      name: null, account_id: accountA, transfer_status: 'non-transferable', bond: 'Original',
    })
    const copy = await db.selectFrom('greenfield_moliboo_marketplace_edition_copies')
      .select(['holder_account_id', 'edition_number']).where('copy_id', '=', copyId).executeTakeFirstOrThrow()
    expect(copy).toMatchObject({holder_account_id: accountA, edition_number: 1})
    const edition = await db.selectFrom('greenfield_moliboo_marketplace_editions')
      .select('claimed_count').where('edition_id', '=', editionId).executeTakeFirstOrThrow()
    expect(edition.claimed_count).toBe(1)
    const transfers = await db.selectFrom('greenfield_moliboo_marketplace_transfers').select('transfer_id')
      .where(eb => eb.or([eb('from_account_id', '=', accountA), eb('to_account_id', '=', accountA)])).execute()
    expect(transfers).toHaveLength(2)
  })
})
