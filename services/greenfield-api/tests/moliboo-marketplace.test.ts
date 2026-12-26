import {generateKeyPairSync, randomUUID, sign} from 'node:crypto'
import {sql} from 'kysely'
import pg from 'pg'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {uuidv7} from '../src/lib/uuidv7.js'
import {
  dropAuthorizedPublicationRoles,
  provisionAuthorizedPublicationRoles,
  registerAuthorizedSigningIdentity,
  revokeAuthorizedSigningIdentity,
  type AuthorizedPublicationRoleFixture,
} from './helpers/authorized-publication-fixture.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {
  buildMarketplaceCertificateStatement,
  isCreatorRegistryId,
  isEditionRegistryId,
  marketplaceCertificateStatementHash,
  newCreatorRegistryId,
  newEditionRegistryId,
  verifyMarketplaceCertificateSignature,
} from '../src/domains/moliboo-marketplace/certificates.js'
import {MolibooMarketplaceService} from '../src/domains/moliboo-marketplace/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4024',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4024',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    MODULA_ADMIN_HANDLES: 'mktadmin',
    ...overrides,
  }
}

describe('Moliboo Marketplace pure logic', () => {
  it('builds certificate statements over immutable fields only', () => {
    const statement = buildMarketplaceCertificateStatement({
      certificateRegistryId: 'MLB-CERT-11111111-1111-4111-8111-111111111111',
      certificateType: 'adoption',
      subjectId: '33333333-3333-4333-8333-333333333333',
      subjectRegistryId: 'moliboo.1',
      issuedAt: '2026-11-28T14:00:00.000Z',
    })
    expect(Object.keys(statement).sort()).toEqual([
      'certificateRegistryId', 'certificateType', 'issuedAt', 'subjectId', 'subjectRegistryId',
    ])
    expect(marketplaceCertificateStatementHash(statement)).toMatch(/^[0-9a-f]{64}$/)
    expect(marketplaceCertificateStatementHash(statement)).toBe(marketplaceCertificateStatementHash(statement))
    const moved = buildMarketplaceCertificateStatement({...statement, issuedAt: '2026-11-29T14:00:00.000Z'})
    expect(marketplaceCertificateStatementHash(moved)).not.toBe(marketplaceCertificateStatementHash(statement))
  })

  it('verifies Ed25519 signatures over the canonical statement', () => {
    const {publicKey, privateKey} = generateKeyPairSync('ed25519')
    const statement = buildMarketplaceCertificateStatement({
      certificateRegistryId: 'MLB-CERT-11111111-1111-4111-8111-111111111111',
      certificateType: 'limited_edition',
      subjectId: '33333333-3333-4333-8333-333333333333',
      subjectRegistryId: 'MLB-EDT-22222222-2222-4222-8222-222222222222',
      issuedAt: '2026-11-28T14:00:00.000Z',
    })
    const signature = sign(null, Buffer.from(canonicalJsonStringify(statement), 'utf8'), privateKey).toString('base64url')
    const pem = publicKey.export({type: 'spki', format: 'pem'}).toString()
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/)
    expect(verifyMarketplaceCertificateSignature({statement, signature, publicKeyPem: pem})).toBe(true)
    const tampered = buildMarketplaceCertificateStatement({...statement, subjectRegistryId: 'moliboo.0002'})
    expect(verifyMarketplaceCertificateSignature({statement: tampered, signature, publicKeyPem: pem})).toBe(false)
    expect(verifyMarketplaceCertificateSignature({statement, signature: 'not-a-signature', publicKeyPem: pem})).toBe(false)
  })

  it('issues registry ids in the MLB-CRT / MLB-EDT namespaces', () => {
    expect(newCreatorRegistryId()).toMatch(/^MLB-CRT-[0-9a-f-]{36}$/)
    expect(isCreatorRegistryId(newCreatorRegistryId())).toBe(true)
    expect(isCreatorRegistryId('MLB-GEN-11111111-1111-4111-8111-111111111111')).toBe(false)
    expect(newEditionRegistryId()).toMatch(/^MLB-EDT-[0-9a-f-]{36}$/)
    expect(isEditionRegistryId(newEditionRegistryId())).toBe(true)
    expect(isEditionRegistryId('MLB-CRT-11111111-1111-4111-8111-111111111111')).toBe(false)
  })
})

describeIfDb('Moliboo Marketplace integration', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let marketplace: MolibooMarketplaceService
  let adminPool: pg.Pool
  let authorityFixture: AuthorizedPublicationRoleFixture
  let signingKey: {keyId: string; identityId: string; privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']; publicKeyPem: string}
  let otherSigningKey: {keyId: string; identityId: string; privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']; publicKeyPem: string}

  // Fixture ids, created once in beforeAll.
  let freeAdoptionListingId: string
  let pricedAdoptionListingId: string
  let freeAccessoryId: string
  let pricedAccessoryId: string
  let freeAccessoryListingId: string
  let editionListingId: string
  let editionId: string

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string, handleOverride?: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = handleOverride
      ?? (`g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string}
  }

  let admin: {accountId: string; accessToken: string}

  async function createListingAsAdmin(body: Record<string, unknown>) {
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/listings',
      headers: {authorization: `Bearer ${admin.accessToken}`}, payload: body,
    })
    expect(res.statusCode).toBe(201)
    return res.json().data
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4024'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4024'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_ADMIN_HANDLES = 'mktadmin'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    marketplace = new MolibooMarketplaceService(db)
    await app.ready()
    adminPool = new pg.Pool({connectionString: process.env.MODULA_TEST_ADMIN_DATABASE_URL!})
    authorityFixture = await provisionAuthorizedPublicationRoles({
      adminPool,
      targetDatabaseUrl: databaseUrl!,
      targetDb: db,
      suffix: randomUUID(),
    })
    const registerTestKey = async (publisherId: string) => {
      const {publicKey, privateKey} = generateKeyPairSync('ed25519')
      const publicKeyPem = publicKey.export({type: 'spki', format: 'pem'}).toString()
      const keyId = `marketplace-test-key-${uuidv7()}`
      const registered = await registerAuthorizedSigningIdentity({
        authorityUrl: authorityFixture.urls.signingIdentityAuthority,
        publisherId,
        signingKeyId: keyId,
        publicKeyPem,
        providerKeyRef: `test/marketplace-${uuidv7()}`,
        purpose: 'PUBLISHER',
        provider: 'DISPOSABLE_TEST',
      })
      return {keyId, identityId: registered.identityId, privateKey, publicKeyPem}
    }
    // A distinct fixture publisher: the ('modula', 'PUBLISHER') ACTIVE
    // slot belongs to the Genesis suite when suites share a database.
    // The publisher must be verified first-party before an identity can
    // be registered for it (migration 094 governance guard).
    await authorizeFirstPartyPublisherFixture(db, 'marketplace-test', 'Marketplace Test Publisher', 'marketplace-test')
    await authorizeFirstPartyPublisherFixture(db, 'marketplace-test-2', 'Marketplace Test Publisher 2', 'marketplace-test-2')
    signingKey = await registerTestKey('marketplace-test')
    otherSigningKey = await registerTestKey('marketplace-test-2')

    admin = await createVerifiedAccount('mkt-admin-', 'mktadmin')

    // Catalogue items (migration 083 models accessories; 100 seeds Pip).
    // A character item for Pip, so adoption grants something equippable.
    await db.insertInto('greenfield_moliboo_items').values({
      item_id: 'moliboo.1', name: 'Pip', slot: 'character', rarity: 'common',
      access: 'earnable', icon_key: 'pip', item_type: 'character', character_id: 'moliboo.1',
      wearable: true, active: true,
    }).execute()
    await db.insertInto('greenfield_moliboo_items').values({
      item_id: 'moliboo.item.test_cap', name: 'Test Cap', slot: 'headwear', rarity: 'rare',
      access: 'free', icon_key: 'test-cap', item_type: 'cosmetic', character_id: null,
      wearable: true, active: true,
    }).execute()
    await db.insertInto('greenfield_moliboo_items').values({
      item_id: 'moliboo.item.gold_crown', name: 'Gold Crown', slot: 'headwear', rarity: 'legendary',
      access: 'free', icon_key: 'gold-crown', item_type: 'cosmetic', character_id: null,
      wearable: true, active: true,
    }).execute()

    // Admin catalogue: a limited Pip edition (supply 3), a free accessory,
    // a priced accessory, and the listings the tests adopt/acquire from.
    const edition = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/editions',
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {characterId: 'moliboo.1', name: 'Pip Signature Edition', distributionModel: 'limited', rarity: 'rare', supplyTotal: 3},
    })
    expect(edition.statusCode).toBe(201)
    editionId = edition.json().data.editionId
    expect(edition.json().data.registryId).toMatch(/^MLB-EDT-[0-9a-f-]{36}$/)
    expect(edition.json().data.status).toBe('active')

    const freeAccessory = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/accessories',
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {itemId: 'moliboo.item.test_cap', sku: 'test-cap', distributionModel: 'open'},
    })
    expect(freeAccessory.statusCode).toBe(201)
    freeAccessoryId = freeAccessory.json().data.accessoryId
    const pricedAccessory = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/accessories',
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {itemId: 'moliboo.item.gold_crown', sku: 'gold-crown', priceAmountMinor: 50000, priceCurrency: 'GBP', distributionModel: 'open'},
    })
    expect(pricedAccessory.statusCode).toBe(201)
    pricedAccessoryId = pricedAccessory.json().data.accessoryId

    const freeListing = await createListingAsAdmin({
      listingType: 'adoption', characterId: 'moliboo.1', priceAmountMinor: 0,
      distributionModel: 'open', rarity: 'common',
    })
    freeAdoptionListingId = freeListing.listingId
    const pricedListing = await createListingAsAdmin({
      listingType: 'adoption', characterId: 'moliboo.1', priceAmountMinor: 50000,
      distributionModel: 'open', rarity: 'common',
    })
    pricedAdoptionListingId = pricedListing.listingId
    const editionListing = await createListingAsAdmin({
      listingType: 'limited_edition', editionId, priceAmountMinor: 0,
      distributionModel: 'limited', rarity: 'rare',
    })
    editionListingId = editionListing.listingId
    expect(editionListing.supplyTotal).toBe(3)
    const freeAccessoryListing = await createListingAsAdmin({
      listingType: 'accessory', accessoryId: freeAccessoryId, priceAmountMinor: 0,
      distributionModel: 'open', rarity: 'rare',
    })
    freeAccessoryListingId = freeAccessoryListing.listingId
    await createListingAsAdmin({
      listingType: 'accessory', accessoryId: pricedAccessoryId, priceAmountMinor: 50000,
      distributionModel: 'open', rarity: 'legendary',
    })
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    if (authorityFixture && signingKey) {
      await revokeAuthorizedSigningIdentity({
        authorityUrl: authorityFixture.urls.signingIdentityAuthority,
        identityId: signingKey.identityId,
        reason: 'Moliboo Marketplace disposable fixture cleanup',
      }).catch(() => undefined)
    }
    if (authorityFixture && otherSigningKey) {
      await revokeAuthorizedSigningIdentity({
        authorityUrl: authorityFixture.urls.signingIdentityAuthority,
        identityId: otherSigningKey.identityId,
        reason: 'Moliboo Marketplace disposable fixture cleanup',
      }).catch(() => undefined)
    }
    if (authorityFixture) await dropAuthorizedPublicationRoles(adminPool, authorityFixture).catch(() => undefined)
    await app?.close()
    await db?.destroy()
    await adminPool?.end()
  })

  it('lists public listings with filters', async () => {
    const all = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings'})
    expect(all.statusCode).toBe(200)
    expect(all.json().data.items.length).toBeGreaterThanOrEqual(5)
    expect(all.json().data.hasMore).toBe(false)
    const adoptions = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings?kind=adoption'})
    expect(adoptions.json().data.items.every((item: any) => item.listingType === 'adoption')).toBe(true)
    const byCharacter = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings?characterId=moliboo.1'})
    expect(byCharacter.json().data.items.length).toBeGreaterThanOrEqual(2)
    const limited = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings?kind=limited_edition'})
    expect(limited.json().data.items).toHaveLength(1)
    expect(limited.json().data.items[0].target.kind).toBe('edition')
    expect(limited.json().data.items[0].target.supplyTotal).toBe(3)
    const one = await app.inject({method: 'GET', url: `/v1/moliboos/marketplace/listings/${freeAdoptionListingId}`})
    expect(one.statusCode).toBe(200)
    expect(one.json().data.target.kind).toBe('character')
    expect(one.json().data.target.name).toBe('Pip')
  })

  it('404s unknown listings and 400s malformed ids', async () => {
    const unknown = await app.inject({
      method: 'GET', url: '/v1/moliboos/marketplace/listings/99999999-9999-4999-8999-999999999999',
    })
    expect(unknown.statusCode).toBe(404)
    const malformed = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings/not-a-listing'})
    expect(malformed.statusCode).toBe(400)
  })

  it('lists public editions and accessories', async () => {
    const editions = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/editions'})
    expect(editions.statusCode).toBe(200)
    expect(editions.json().data.items).toHaveLength(1)
    expect(editions.json().data.items[0].character.name).toBe('Pip')
    const edition = await app.inject({method: 'GET', url: `/v1/moliboos/marketplace/editions/${editionId}`})
    expect(edition.statusCode).toBe(200)
    expect(edition.json().data.supplyTotal).toBe(3)
    expect(edition.json().data.claimedCount).toBe(0)
    const accessories = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/accessories'})
    expect(accessories.statusCode).toBe(200)
    expect(accessories.json().data.items).toHaveLength(2)
    const cap = accessories.json().data.items.find((item: any) => item.sku === 'test-cap')
    expect(cap.name).toBe('Test Cap')
    expect(cap.slot).toBe('headwear')
    expect(cap.rarity).toBe('rare')
    // Public P0 reads omit prices entirely: no payment rails are chosen,
    // so a recorded admin price is not an offer a caller can act on.
    expect(cap).not.toHaveProperty('priceAmountMinor')
    expect(cap).not.toHaveProperty('priceCurrency')
    const crown = accessories.json().data.items.find((item: any) => item.sku === 'gold-crown')
    expect(crown).not.toHaveProperty('priceAmountMinor')
  })

  it('adopts a free listing: certificate issued, hash verifies, transfer logged, item granted', async () => {
    const account = await createVerifiedAccount('mkt-adopt-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const res = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers, payload: {listingId: freeAdoptionListingId},
    })
    expect(res.statusCode).toBe(201)
    const adoption = res.json().data
    expect(adoption.characterId).toBe('moliboo.1')
    expect(adoption.target.name).toBe('Pip')
    expect(adoption.certificate.registryId).toMatch(/^MLB-CERT-[0-9a-f-]{36}$/)
    expect(adoption.certificate.type).toBe('adoption')
    expect(adoption.certificate.signatureState).toBe('unsigned')
    // Public verification recomputes the hash from immutable fields.
    const verify = await app.inject({
      method: 'GET', url: `/v1/moliboos/marketplace/certificates/${adoption.certificate.registryId}`,
    })
    expect(verify.statusCode).toBe(200)
    expect(verify.json().data.verification.recordValid).toBe(true)
    expect(verify.json().data.verification.signatureStatus).toBe('unsigned-awaiting-signature')
    expect(verify.json().data.verification.verified).toBe(false)
    const body = JSON.stringify(verify.json())
    expect(body).not.toContain(account.accountId)
    // First provenance entry: from NULL = first issue.
    const transfers = await db.selectFrom('greenfield_moliboo_marketplace_transfers')
      .selectAll().where('adoption_id', '=', adoption.adoptionId).execute()
    expect(transfers).toHaveLength(1)
    expect(transfers[0]!.from_account_id).toBeNull()
    expect(transfers[0]!.to_account_id).toBe(account.accountId)
    expect(transfers[0]!.reason).toBe('adoption')
    // The character item is granted, so the adopted character is equippable.
    const grant = await db.selectFrom('greenfield_moliboo_inventory')
      .selectAll().where('account_id', '=', account.accountId).where('item_id', '=', 'moliboo.1').executeTakeFirst()
    expect(grant).toBeDefined()
    expect(grant!.source).toBe('marketplace')
    // My adoptions lists it.
    const mine = await app.inject({method: 'GET', url: '/v1/me/moliboos/marketplace/adoptions', headers})
    expect(mine.statusCode).toBe(200)
    expect(mine.json().data.items).toHaveLength(1)
    expect(mine.json().data.items[0].adoptionId).toBe(adoption.adoptionId)
  })

  it('refuses a priced adoption with 409 PURCHASE_NOT_AVAILABLE', async () => {
    const account = await createVerifiedAccount('mkt-priced-')
    const res = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers: {authorization: `Bearer ${account.accessToken}`},
      payload: {listingId: pricedAdoptionListingId},
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('PURCHASE_NOT_AVAILABLE')
    expect(res.json().error.message).toMatch(/payment is not wired yet/i)
    // Nothing was recorded.
    const mine = await app.inject({
      method: 'GET', url: '/v1/me/moliboos/marketplace/adoptions',
      headers: {authorization: `Bearer ${account.accessToken}`},
    })
    expect(mine.json().data.items).toHaveLength(0)
  })

  it('refuses a second adoption of the same character', async () => {
    const account = await createVerifiedAccount('mkt-double-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const first = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers, payload: {listingId: freeAdoptionListingId},
    })
    expect(first.statusCode).toBe(201)
    const second = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers, payload: {listingId: freeAdoptionListingId},
    })
    expect(second.statusCode).toBe(409)
    expect(second.json().error.code).toBe('CONFLICT')
  })

  it('never lets a Genesis companion be adopted', async () => {
    const account = await createVerifiedAccount('mkt-genesis-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const genesis = await app.inject({method: 'GET', url: '/v1/me/moliboo/genesis', headers})
    expect(genesis.statusCode).toBe(200)
    const genesisRegistryId = genesis.json().data.registryId as string
    expect(genesisRegistryId).toMatch(/^MLB-GEN-/)
    // Naming the companion as the adoption target fails validation: no
    // Marketplace listing can ever reference a Genesis instance.
    const attempt = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers, payload: {listingId: genesisRegistryId},
    })
    expect(attempt.statusCode).toBe(400)
    expect(attempt.json().error.code).toBe('VALIDATION_FAILED')
    expect(attempt.json().error.message).toMatch(/non-transferable/i)
    // And the companion is untouched: still one instance, still personal.
    const instances = await db.selectFrom('greenfield_moliboo_genesis_instances')
      .selectAll().where('account_id', '=', account.accountId).execute()
    expect(instances).toHaveLength(1)
  })

  it('claims limited-edition numbers in order and sells out at supply', async () => {
    const holders = await Promise.all([
      createVerifiedAccount('mkt-ed1-'),
      createVerifiedAccount('mkt-ed2-'),
      createVerifiedAccount('mkt-ed3-'),
    ])
    const numbers: number[] = []
    for (const holder of holders) {
      const res = await app.inject({
        method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
        headers: {authorization: `Bearer ${holder.accessToken}`},
        payload: {listingId: editionListingId},
      })
      expect(res.statusCode).toBe(201)
      expect(res.json().data.certificate.type).toBe('limited_edition')
      expect(res.json().data.target.kind).toBe('edition')
      numbers.push(res.json().data.editionNumber)
    }
    expect([...numbers].sort()).toEqual([1, 2, 3])
    const edition = await app.inject({method: 'GET', url: `/v1/moliboos/marketplace/editions/${editionId}`})
    expect(edition.json().data.claimedCount).toBe(3)
    expect(edition.json().data.status).toBe('sold_out')
    const listing = await app.inject({method: 'GET', url: `/v1/moliboos/marketplace/listings/${editionListingId}`})
    expect(listing.json().data.status).toBe('sold_out')
    expect(listing.json().data.supplyClaimed).toBe(3)
    const fourth = await createVerifiedAccount('mkt-ed4-')
    const soldOut = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers: {authorization: `Bearer ${fourth.accessToken}`},
      payload: {listingId: editionListingId},
    })
    expect(soldOut.statusCode).toBe(409)
  })

  it('never double-claims an edition number under concurrency', async () => {
    const raceEdition = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/editions',
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {characterId: 'moliboo.1', name: 'Pip Race Edition', distributionModel: 'limited', rarity: 'epic', supplyTotal: 5},
    })
    expect(raceEdition.statusCode).toBe(201)
    const raceListing = await createListingAsAdmin({
      listingType: 'limited_edition', editionId: raceEdition.json().data.editionId,
      priceAmountMinor: 0, distributionModel: 'limited', rarity: 'epic',
    })
    const racers = await Promise.all(
      Array.from({length: 8}, (_, i) => createVerifiedAccount(`mkt-race${i}-`)),
    )
    const results = await Promise.all(
      racers.map(racer =>
        app.inject({
          method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
          headers: {authorization: `Bearer ${racer.accessToken}`},
          payload: {listingId: raceListing.listingId},
        }),
      ),
    )
    const succeeded = results.filter(res => res.statusCode === 201)
    const failed = results.filter(res => res.statusCode === 409)
    expect(succeeded).toHaveLength(5)
    expect(failed).toHaveLength(3)
    const numbers = succeeded.map(res => res.json().data.editionNumber as number).sort()
    expect(numbers).toEqual([1, 2, 3, 4, 5])
    const copies = await db.selectFrom('greenfield_moliboo_marketplace_edition_copies')
      .select(['edition_number', 'holder_account_id'])
      .where('edition_id', '=', raceEdition.json().data.editionId)
      .orderBy('edition_number', 'asc').execute()
    expect(copies).toHaveLength(5)
    expect(new Set(copies.map(copy => copy.holder_account_id)).size).toBe(5)
  })

  it('runs the creator flow: submit, approve, list, adopt', async () => {
    const creator = await createVerifiedAccount('mkt-creator-')
    const creatorHeaders = {authorization: `Bearer ${creator.accessToken}`}
    const created = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/creator-characters',
      headers: creatorHeaders,
      payload: {name: 'Nibbles', description: 'A curious crumb-collector.', personality: {humour: 'playful', patience: 'high'}},
    })
    expect(created.statusCode).toBe(201)
    expect(created.json().data.registryId).toMatch(/^MLB-CRT-[0-9a-f-]{36}$/)
    expect(created.json().data.status).toBe('submitted')
    const creatorCharacterId = created.json().data.creatorCharacterId as string
    const mine = await app.inject({
      method: 'GET', url: '/v1/me/moliboos/marketplace/creator-characters', headers: creatorHeaders,
    })
    expect(mine.json().data.items).toHaveLength(1)
    const queue = await app.inject({
      method: 'GET', url: '/v1/admin/moliboos/marketplace/creator-characters?status=submitted',
      headers: {authorization: `Bearer ${admin.accessToken}`},
    })
    expect(queue.json().data.items.some((item: any) => item.creatorCharacterId === creatorCharacterId)).toBe(true)
    const reviewed = await app.inject({
      method: 'POST', url: `/v1/admin/moliboos/marketplace/creator-characters/${creatorCharacterId}/review`,
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {decision: 'approve', note: 'Lovely. Approved.'},
    })
    expect(reviewed.statusCode).toBe(200)
    expect(reviewed.json().data.creatorCharacter.status).toBe('approved')
    expect(reviewed.json().data.creationCertificate).not.toBeNull()
    expect(reviewed.json().data.creationCertificate.type).toBe('creation')
    const certVerify = await app.inject({
      method: 'GET',
      url: `/v1/moliboos/marketplace/certificates/${reviewed.json().data.creationCertificate.registryId}`,
    })
    expect(certVerify.json().data.verification.recordValid).toBe(true)
    // Approval does NOT make it official: still absent from the catalogue.
    const official = await db.selectFrom('greenfield_moliboo_characters')
      .select('character_id').where('character_id', '=', creatorCharacterId).executeTakeFirst()
    expect(official).toBeUndefined()
    // A second review is a conflict.
    const again = await app.inject({
      method: 'POST', url: `/v1/admin/moliboos/marketplace/creator-characters/${creatorCharacterId}/review`,
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {decision: 'approve'},
    })
    expect(again.statusCode).toBe(409)
    const listing = await createListingAsAdmin({
      listingType: 'creator', creatorCharacterId, priceAmountMinor: 0,
      distributionModel: 'creator_release',
    })
    const adopter = await createVerifiedAccount('mkt-adoptcr-')
    const adopted = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers: {authorization: `Bearer ${adopter.accessToken}`},
      payload: {listingId: listing.listingId},
    })
    expect(adopted.statusCode).toBe(201)
    expect(adopted.json().data.creatorCharacterId).toBe(creatorCharacterId)
    expect(adopted.json().data.certificate.type).toBe('adoption')
  })

  it('rejects a Creator character and refuses to list it', async () => {
    const creator = await createVerifiedAccount('mkt-reject-')
    const created = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/creator-characters',
      headers: {authorization: `Bearer ${creator.accessToken}`},
      payload: {name: 'Nope', personality: {humour: 'dry'}},
    })
    const creatorCharacterId = created.json().data.creatorCharacterId as string
    const reviewed = await app.inject({
      method: 'POST', url: `/v1/admin/moliboos/marketplace/creator-characters/${creatorCharacterId}/review`,
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {decision: 'reject', note: 'Not a fit for the catalogue.'},
    })
    expect(reviewed.statusCode).toBe(200)
    expect(reviewed.json().data.creatorCharacter.status).toBe('rejected')
    expect(reviewed.json().data.creationCertificate).toBeNull()
    const listing = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/listings',
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {listingType: 'creator', creatorCharacterId, distributionModel: 'creator_release'},
    })
    expect(listing.statusCode).toBe(400)
    // Rejecting without a reason is refused.
    const creator2 = await createVerifiedAccount('mkt-reject2-')
    const created2 = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/creator-characters',
      headers: {authorization: `Bearer ${creator2.accessToken}`},
      payload: {name: 'Nope2', personality: {humour: 'dry'}},
    })
    const noReason = await app.inject({
      method: 'POST',
      url: `/v1/admin/moliboos/marketplace/creator-characters/${created2.json().data.creatorCharacterId}/review`,
      headers: {authorization: `Bearer ${admin.accessToken}`},
      payload: {decision: 'reject'},
    })
    expect(noReason.statusCode).toBe(400)
  })

  it('submits a draft Creator character', async () => {
    const creator = await createVerifiedAccount('mkt-draft-')
    const draftId = uuidv7()
    await db.insertInto('greenfield_moliboo_creator_characters').values({
      creator_character_id: draftId, registry_id: `MLB-CRT-${randomUUID()}`,
      creator_account_id: creator.accountId, name: 'Drafty', description: null,
      personality: sql`${JSON.stringify({humour: 'gentle'})}::jsonb`, status: 'draft',
      review_note: null, reviewed_by: null, reviewed_at: null,
      created_at: new Date(), updated_at: new Date(),
    }).execute()
    const res = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/creator-characters/${draftId}/submit`,
      headers: {authorization: `Bearer ${creator.accessToken}`},
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.status).toBe('submitted')
    const again = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/creator-characters/${draftId}/submit`,
      headers: {authorization: `Bearer ${creator.accessToken}`},
    })
    expect(again.statusCode).toBe(409)
  })

  it('acquires a free accessory, refuses a priced one, and equips through the existing outfit', async () => {
    const account = await createVerifiedAccount('mkt-acc-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const acquired = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/accessories/${freeAccessoryId}/acquire`,
      headers, payload: {},
    })
    expect(acquired.statusCode).toBe(201)
    expect(acquired.json().data.sku).toBe('test-cap')
    const mine = await app.inject({method: 'GET', url: '/v1/me/moliboos/marketplace/accessories', headers})
    expect(mine.json().data.items).toHaveLength(1)
    expect(mine.json().data.items[0].accessoryId).toBe(freeAccessoryId)
    const grant = await db.selectFrom('greenfield_moliboo_inventory')
      .selectAll().where('account_id', '=', account.accountId).where('item_id', '=', 'moliboo.item.test_cap').executeTakeFirst()
    expect(grant).toBeDefined()
    expect(grant!.source).toBe('marketplace')
    const twice = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/accessories/${freeAccessoryId}/acquire`,
      headers, payload: {},
    })
    expect(twice.statusCode).toBe(409)
    const priced = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/accessories/${pricedAccessoryId}/acquire`,
      headers, payload: {},
    })
    expect(priced.statusCode).toBe(409)
    expect(priced.json().error.code).toBe('PURCHASE_NOT_AVAILABLE')
    // Adopt Pip, then equip character + acquired cap through the EXISTING
    // outfit endpoint — no second equip path was built.
    const adopted = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers, payload: {listingId: freeAdoptionListingId},
    })
    expect(adopted.statusCode).toBe(201)
    const outfit = await app.inject({
      method: 'PUT', url: '/v1/me/moliboos/outfit', headers,
      payload: {items: [
        {slot: 'character', itemId: 'moliboo.1'},
        {slot: 'headwear', itemId: 'moliboo.item.test_cap'},
      ]},
    })
    expect(outfit.statusCode).toBe(200)
    expect(outfit.json().data.items).toHaveLength(2)
  })

  it('refuses acquiring a free accessory through a priced listing', async () => {
    const account = await createVerifiedAccount('mkt-acc-priced-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    // Review-FAIL reproduction: the accessory itself is free, but the
    // listing it is acquired through is priced — that must refuse 409.
    const pricedListing = await createListingAsAdmin({
      listingType: 'accessory', accessoryId: freeAccessoryId, priceAmountMinor: 50000,
      distributionModel: 'open', rarity: 'rare',
    })
    const res = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/accessories/${freeAccessoryId}/acquire`,
      headers, payload: {listingId: pricedListing.listingId},
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('PURCHASE_NOT_AVAILABLE')
    const ownership = await db.selectFrom('greenfield_moliboo_marketplace_accessory_ownership')
      .select('ownership_id')
      .where('account_id', '=', account.accountId)
      .where('accessory_id', '=', freeAccessoryId)
      .executeTakeFirst()
    expect(ownership).toBeUndefined()
  })

  it('acquires a free accessory through a free listing', async () => {
    const account = await createVerifiedAccount('mkt-acc-free-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    const res = await app.inject({
      method: 'POST', url: `/v1/me/moliboos/marketplace/accessories/${freeAccessoryId}/acquire`,
      headers, payload: {listingId: freeAccessoryListingId},
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().data.accessoryId).toBe(freeAccessoryId)
    expect(res.json().data.sourceListingId).toBe(freeAccessoryListingId)
  })

  it('refuses an adoption through the accessory endpoint shape and vice versa', async () => {
    const account = await createVerifiedAccount('mkt-shape-')
    const headers = {authorization: `Bearer ${account.accessToken}`}
    // An accessory listing is not adoptable as a character.
    const accessoryListings = await app.inject({method: 'GET', url: '/v1/moliboos/marketplace/listings?kind=accessory'})
    const freeAccessoryListing = accessoryListings.json().data.items.find((item: any) => item.listingId === freeAccessoryListingId)
    expect(freeAccessoryListing).toBeDefined()
    const accessoryListingId = freeAccessoryListing.listingId as string
    const wrong = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers, payload: {listingId: accessoryListingId},
    })
    expect(wrong.statusCode).toBe(400)
    expect(wrong.json().error.code).toBe('VALIDATION_FAILED')
  })

  it('requires auth for owner endpoints and admin capability for admin endpoints', async () => {
    expect((await app.inject({method: 'GET', url: '/v1/me/moliboos/marketplace/adoptions'})).statusCode).toBe(401)
    expect((await app.inject({method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions', payload: {listingId: freeAdoptionListingId}})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/me/moliboos/marketplace/accessories'})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/admin/moliboos/marketplace/creator-characters'})).statusCode).toBe(401)
    const user = await createVerifiedAccount('mkt-noadmin-')
    const asUser = await app.inject({
      method: 'GET', url: '/v1/admin/moliboos/marketplace/creator-characters',
      headers: {authorization: `Bearer ${user.accessToken}`},
    })
    expect(asUser.statusCode).toBe(403)
    const asUserCreate = await app.inject({
      method: 'POST', url: '/v1/admin/moliboos/marketplace/listings',
      headers: {authorization: `Bearer ${user.accessToken}`},
      payload: {listingType: 'adoption', characterId: 'moliboo.1', distributionModel: 'open'},
    })
    expect(asUserCreate.statusCode).toBe(403)
  })

  it('applies an offline signature to a Marketplace certificate and verifies as signed', async () => {
    const account = await createVerifiedAccount('mkt-sign-')
    const adopted = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers: {authorization: `Bearer ${account.accessToken}`},
      payload: {listingId: freeAdoptionListingId},
    })
    expect(adopted.statusCode).toBe(201)
    const certificate = adopted.json().data.certificate
    const statement = buildMarketplaceCertificateStatement({
      certificateRegistryId: certificate.registryId,
      certificateType: 'adoption',
      subjectId: adopted.json().data.adoptionId,
      subjectRegistryId: 'moliboo.1',
      issuedAt: certificate.issuedAt,
    })
    const signature = sign(null, Buffer.from(canonicalJsonStringify(statement), 'utf8'), signingKey.privateKey).toString('base64url')
    const applied = await marketplace.applySignature({
      certificateRegistryId: certificate.registryId, signature, keyId: signingKey.keyId,
    })
    expect(applied.signatureState).toBe('signed')
    const verified = await app.inject({
      method: 'GET', url: `/v1/moliboos/marketplace/certificates/${certificate.registryId}`,
    })
    expect(verified.json().data.verification.signatureStatus).toBe('signed')
    expect(verified.json().data.verification.signatureValid).toBe(true)
    expect(verified.json().data.verification.verified).toBe(true)
    await expect(marketplace.applySignature({
      certificateRegistryId: certificate.registryId, signature, keyId: signingKey.keyId,
    })).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('rejects a signature that does not match the statement', async () => {
    const account = await createVerifiedAccount('mkt-badsig-')
    const adopted = await app.inject({
      method: 'POST', url: '/v1/me/moliboos/marketplace/adoptions',
      headers: {authorization: `Bearer ${account.accessToken}`},
      payload: {listingId: freeAdoptionListingId},
    })
    const certificate = adopted.json().data.certificate
    const statement = buildMarketplaceCertificateStatement({
      certificateRegistryId: certificate.registryId,
      certificateType: 'adoption',
      subjectId: adopted.json().data.adoptionId,
      subjectRegistryId: 'moliboo.1',
      issuedAt: certificate.issuedAt,
    })
    // Signed with the right key but presented as the other key: must fail.
    const signature = sign(null, Buffer.from(canonicalJsonStringify(statement), 'utf8'), signingKey.privateKey).toString('base64url')
    await expect(marketplace.applySignature({
      certificateRegistryId: certificate.registryId, signature, keyId: otherSigningKey.keyId,
    })).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const verified = await app.inject({
      method: 'GET', url: `/v1/moliboos/marketplace/certificates/${certificate.registryId}`,
    })
    expect(verified.json().data.verification.signatureStatus).toBe('unsigned-awaiting-signature')
  })

  it('migrated to schema 135', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('193')
    const tables = await db
      .selectFrom('information_schema.tables')
      .select('table_name')
      .where('table_schema', '=', 'public')
      .where('table_name', 'like', 'greenfield_moliboo_marketplace%')
      .execute()
    expect(tables.map(row => row.table_name).sort()).toEqual([
      'greenfield_moliboo_marketplace_accessories',
      'greenfield_moliboo_marketplace_accessory_ownership',
      'greenfield_moliboo_marketplace_adoptions',
      'greenfield_moliboo_marketplace_certificates',
      'greenfield_moliboo_marketplace_edition_copies',
      'greenfield_moliboo_marketplace_editions',
      'greenfield_moliboo_marketplace_listings',
      'greenfield_moliboo_marketplace_transfers',
    ])
  })
})
