import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'

import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  buildMolibooWardrobeCatalogueItem,
  molibooWardrobeMetadataHash,
} from '../src/domains/moliboo-marketplace/p0-catalogue.js'
import {uuidv7} from '../src/lib/uuidv7.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('Moliboo wardrobe P0 catalogue pure logic', () => {
  const base = {
    itemId: 'moliboo.item.party_cone', name: 'Party Cone', slot: 'headwear',
    family: null, setId: null, iconKey: 'item_party_cone',
    palette: ['#FF8FB1'], access: 'free' as const, owned: false, unlockQuestId: null,
  }
  it('hashes descriptive metadata only, never state or access', () => {
    const item = buildMolibooWardrobeCatalogueItem(base)
    expect(item.catalogueId).toBe('modula:moliboo:wardrobe:moliboo.item.party_cone')
    expect(item.metadataHash).toMatch(/^[0-9a-f]{64}$/)
    expect(buildMolibooWardrobeCatalogueItem({...base, owned: true}).metadataHash).toBe(item.metadataHash)
    expect(buildMolibooWardrobeCatalogueItem({...base, access: 'earnable', unlockQuestId: 'q'}).metadataHash)
      .toBe(item.metadataHash)
    expect(buildMolibooWardrobeCatalogueItem({...base, name: 'Other'}).metadataHash).not.toBe(item.metadataHash)
    const {access: _a, state: _s, unlockQuestId: _u, metadataHash: _h, metadataHashAlgorithm: _g, ...metadata} = item
    expect(molibooWardrobeMetadataHash(metadata)).toBe(item.metadataHash)
    expect(Object.keys(item)).not.toContain('priceAmountMinor')
    expect(Object.keys(item)).not.toContain('rarity')
  })
  it('reports honest states and no unlock quest for free items', () => {
    expect(buildMolibooWardrobeCatalogueItem(base).state).toBe('free')
    expect(buildMolibooWardrobeCatalogueItem({...base, unlockQuestId: 'q'}).unlockQuestId).toBeNull()
    expect(buildMolibooWardrobeCatalogueItem({...base, access: 'earnable', unlockQuestId: 'q'}).state).toBe('earnable')
    expect(buildMolibooWardrobeCatalogueItem({...base, access: 'earnable', owned: true}).state).toBe('owned')
  })
})

describeIfDb('Moliboo wardrobe P0 catalogue integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let admin: {accountId: string; accessToken: string}

  async function createVerifiedAccount(prefix: string, handleOverride?: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = handleOverride
      ?? (`p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const mail = await db.selectFrom('greenfield_mail_jobs').select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', 'verification-code')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    const code = String(mail.text_body).match(/\b\d{6,8}\b/)![0]
    const verify = await app.inject({
      method: 'POST', url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, accessToken: login.json().data.accessToken as string}
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4025'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4025'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_ADMIN_HANDLES = 'p0admin'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    admin = await createVerifiedAccount('p0-admin-', 'p0admin')
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('catalogue: free/earnable only, exact quests, owned only for the caller, no prices', async () => {
    const res = await app.inject({method: 'GET', url: '/v1/moliboos/wardrobe/catalogue'})
    expect(res.statusCode).toBe(200)
    expect(res.json().data.schema).toBe('modula.moliboo.wardrobe-catalogue.v1')
    const items = res.json().data.items as any[]
    expect(items.length).toBeGreaterThanOrEqual(63)
    expect(items.every(i => i.access === 'free' || i.access === 'earnable')).toBe(true)
    expect(items.every(i => !('priceAmountMinor' in i) && !('rarity' in i) && !('supplyTotal' in i))).toBe(true)
    expect(items.every(i => /^[0-9a-f]{64}$/.test(i.metadataHash))).toBe(true)
    expect(items.find(i => i.itemId === 'moliboo.item.guardian_circlet')).toBeUndefined()
    expect(items.find(i => i.itemId === 'moliboo.1')).toBeUndefined()
    expect(items.find(i => i.itemId === 'moliboo.item.party_cone')).toMatchObject({
      state: 'free', unlockQuestId: null,
      catalogueId: 'modula:moliboo:wardrobe:moliboo.item.party_cone',
    })
    // The direct exact-piece quest, never the weekly surprise pool.
    expect(items.find(i => i.itemId === 'moliboo.item.leaf_skirt')).toMatchObject({
      state: 'earnable', unlockQuestId: 'moliboo.quest.collect_leaf_skirt',
    })
    const earnable = await app.inject({method: 'GET', url: '/v1/moliboos/wardrobe/catalogue?access=earnable'})
    expect(earnable.json().data.items.every((i: any) => i.access === 'earnable')).toBe(true)
    expect((await app.inject({method: 'GET', url: '/v1/moliboos/wardrobe/catalogue?access=premium'})).statusCode).toBe(400)

    const account = await createVerifiedAccount('p0-user-')
    await sql`INSERT INTO greenfield_moliboo_inventory (account_id, item_id, source, source_ref)
      VALUES (${account.accountId}, 'moliboo.item.leaf_skirt', 'quest', 'p0-test')
      ON CONFLICT DO NOTHING`.execute(db)
    const mine = await app.inject({method: 'GET', url: '/v1/moliboos/wardrobe/catalogue',
      headers: {authorization: `Bearer ${account.accessToken}`}})
    expect(mine.json().data.items.find((i: any) => i.itemId === 'moliboo.item.leaf_skirt').state).toBe('owned')
    const anonymous = await app.inject({method: 'GET', url: '/v1/moliboos/wardrobe/catalogue'})
    expect(anonymous.json().data.items.find((i: any) => i.itemId === 'moliboo.item.leaf_skirt').state).toBe('earnable')
  })

  it('fence: earnable, premium and limited accessories cannot be created or acquired', async () => {
    const headers = {authorization: `Bearer ${admin.accessToken}`}
    for (const payload of [
      {itemId: 'moliboo.item.leaf_skirt', sku: 'p0-leaf-skirt', distributionModel: 'open'},
      {itemId: 'moliboo.item.guardian_circlet', sku: 'p0-guardian', distributionModel: 'open'},
      {itemId: 'moliboo.item.party_cone', sku: 'p0-party-cone', distributionModel: 'one_of_one'},
    ]) {
      const res = await app.inject({method: 'POST', url: '/v1/admin/moliboos/marketplace/accessories', headers, payload})
      expect(res.statusCode).toBe(400)
    }
    // A legacy row created before the fence fails closed everywhere.
    const legacyId = uuidv7()
    await sql`INSERT INTO greenfield_moliboo_marketplace_accessories
      (accessory_id, item_id, sku, distribution_model, active)
      VALUES (${legacyId}, 'moliboo.item.cosy_leggings', 'p0-legacy-leggings', 'open', true)
      ON CONFLICT (item_id) DO NOTHING`.execute(db)
    const row = await sql<{accessory_id: string}>`
      SELECT accessory_id FROM greenfield_moliboo_marketplace_accessories
      WHERE item_id = 'moliboo.item.cosy_leggings'`.execute(db)
    const accessoryId = row.rows[0]!.accessory_id
    expect((await app.inject({method: 'GET', url: `/v1/moliboos/marketplace/accessories/${accessoryId}`})).statusCode).toBe(404)
    const listed = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/accessories?limit=50'})
    expect(listed.json().data.items.find((i: any) => i.accessoryId === accessoryId)).toBeUndefined()
    const account = await createVerifiedAccount('p0-legacy-')
    const acquire = await app.inject({method: 'POST',
      url: `/v1/me/moliboos/marketplace/accessories/${accessoryId}/acquire`,
      headers: {authorization: `Bearer ${account.accessToken}`}, payload: {}})
    expect(acquire.statusCode).toBe(409)
    const grant = await db.selectFrom('greenfield_moliboo_inventory').selectAll()
      .where('account_id', '=', account.accountId)
      .where('item_id', '=', 'moliboo.item.cosy_leggings').executeTakeFirst()
    expect(grant).toBeUndefined()
  })

  it('public reads force public statuses and omit listing prices', async () => {
    const headers = {authorization: `Bearer ${admin.accessToken}`}
    const draft = await app.inject({method: 'POST', url: '/v1/admin/moliboos/marketplace/listings', headers,
      payload: {listingType: 'adoption', characterId: 'moliboo.1', priceAmountMinor: 0,
        distributionModel: 'open', rarity: 'common', status: 'draft'}})
    expect(draft.statusCode).toBe(201)
    expect(draft.json().data.status).toBe('draft')
    expect((await app.inject({method: 'GET',
      url: `/v1/moliboos/marketplace/listings/${draft.json().data.listingId}`})).statusCode).toBe(404)
    const asked = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings?status=draft&limit=50'})
    expect(asked.json().data.items.find((i: any) => i.listingId === draft.json().data.listingId)).toBeUndefined()
    const upcoming = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/editions', headers,
      payload: {characterId: 'moliboo.1', name: 'P0 Upcoming Pip', distributionModel: 'limited',
        rarity: 'rare', supplyTotal: 2, status: 'upcoming'},
    })
    expect(upcoming.statusCode).toBe(201)
    expect((await app.inject({method: 'GET',
      url: `/v1/moliboos/marketplace/editions/${upcoming.json().data.editionId}`})).statusCode).toBe(404)
    const listings = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings?limit=50'})
    expect(listings.json().data.items.every((i: any) =>
      (i.status === 'active' || i.status === 'sold_out') && !('priceAmountMinor' in i))).toBe(true)
  })

  it('legacy non-open accessory listings and non-public editions fail closed on public listing reads', async () => {
    const headers = {authorization: `Bearer ${admin.accessToken}`}
    // Positive control: an open listing over an open free accessory.
    const accessory = await app.inject({method: 'POST', url: '/v1/admin/moliboos/marketplace/accessories', headers,
      payload: {itemId: 'moliboo.item.party_cone', sku: 'p0-party-cone-open', distributionModel: 'open'}})
    expect(accessory.statusCode).toBe(201)
    const accessoryId = accessory.json().data.accessoryId as string
    const openListing = await app.inject({method: 'POST', url: '/v1/admin/moliboos/marketplace/listings', headers,
      payload: {listingType: 'accessory', accessoryId, priceAmountMinor: 0,
        distributionModel: 'open', status: 'active'}})
    expect(openListing.statusCode).toBe(201)
    const openListingId = openListing.json().data.listingId as string
    // Legacy rows created before the fence: active non-open listings over
    // that same open free accessory. Accessory supply is enforced nowhere,
    // so neither scarcity claim may be shown publicly.
    const legacyListingIds: string[] = []
    for (const distributionModel of ['limited', 'one_of_one']) {
      const listingId = uuidv7()
      legacyListingIds.push(listingId)
      await sql`INSERT INTO greenfield_moliboo_marketplace_listings
        (listing_id, listing_type, status, accessory_id, distribution_model)
        VALUES (${listingId}, 'accessory', 'active', ${accessoryId}, ${distributionModel})`.execute(db)
    }
    const accessoryListings = await app.inject({
      method: 'GET', url: '/v1/moliboos/marketplace/listings?kind=accessory&limit=50'})
    expect(accessoryListings.statusCode).toBe(200)
    const accessoryListingIds = accessoryListings.json().data.items.map((i: any) => i.listingId)
    expect(accessoryListingIds).toContain(openListingId)
    for (const listingId of legacyListingIds) {
      expect(accessoryListingIds).not.toContain(listingId)
      expect((await app.inject({method: 'GET',
        url: `/v1/moliboos/marketplace/listings/${listingId}`})).statusCode).toBe(404)
    }
    expect((await app.inject({method: 'GET',
      url: `/v1/moliboos/marketplace/listings/${openListingId}`})).statusCode).toBe(200)

    // An active listing must not expose an edition a direct public edition
    // read would hide. Admin create still returns the row just created;
    // the fence is on the public reads.
    const editionListing = async (name: string, status: string) => {
      const edition = await app.inject({method: 'POST', url: '/v1/admin/moliboos/marketplace/editions', headers,
        payload: {characterId: 'moliboo.1', name, distributionModel: 'limited',
          rarity: 'rare', supplyTotal: 2, status}})
      expect(edition.statusCode).toBe(201)
      const listing = await app.inject({method: 'POST', url: '/v1/admin/moliboos/marketplace/listings', headers,
        payload: {listingType: 'limited_edition', editionId: edition.json().data.editionId,
          priceAmountMinor: 0, distributionModel: 'limited', rarity: 'rare', status: 'active'}})
      expect(listing.statusCode).toBe(201)
      return {
        editionId: edition.json().data.editionId as string,
        listingId: listing.json().data.listingId as string,
      }
    }
    const upcoming = await editionListing('P0 Upcoming Listing', 'upcoming')
    const closed = await editionListing('P0 Closed Listing', 'closed')
    const active = await editionListing('P0 Active Listing', 'active')
    const soldOut = await editionListing('P0 Sold Out Listing', 'active')
    await sql`UPDATE greenfield_moliboo_marketplace_editions
      SET claimed_count = supply_total, status = 'sold_out'
      WHERE edition_id = ${soldOut.editionId}`.execute(db)
    const editionListings = await app.inject({
      method: 'GET', url: '/v1/moliboos/marketplace/listings?kind=limited_edition&limit=50'})
    expect(editionListings.statusCode).toBe(200)
    const editionListingIds = editionListings.json().data.items.map((i: any) => i.listingId)
    expect(editionListingIds).toContain(active.listingId)
    expect(editionListingIds).toContain(soldOut.listingId)
    for (const hidden of [upcoming, closed]) {
      expect(editionListingIds).not.toContain(hidden.listingId)
      expect(editionListings.json().data.items
        .find((i: any) => i.target?.editionId === hidden.editionId)).toBeUndefined()
      expect((await app.inject({method: 'GET',
        url: `/v1/moliboos/marketplace/listings/${hidden.listingId}`})).statusCode).toBe(404)
    }
    for (const visible of [active, soldOut]) {
      expect((await app.inject({method: 'GET',
        url: `/v1/moliboos/marketplace/listings/${visible.listingId}`})).statusCode).toBe(200)
    }
  })
})
