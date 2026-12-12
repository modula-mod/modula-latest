import {createHash, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {DeveloperService} from '../src/developers/service.js'
import {PublisherGovernanceService} from '../src/developers/publisher-governance-service.js'
import {setAuthorizedPublisherTrust} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Greenfield Backend V1 developer domain', () => {
  let db: ModulaDb
  let service: DeveloperService
  let governance: PublisherGovernanceService
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = {accountId: `dev-owner-${suffix}`, handle: `devowner${suffix}`}
  const attacker = {accountId: `dev-attacker-${suffix}`, handle: `devattacker${suffix}`}
  const designer = {accountId: `dev-designer-${suffix}`, handle: `devdesigner${suffix}`}
  const admin = {accountId: `dev-admin-${suffix}`, handle: `devadmin${suffix}`}
  const publisherId = `publisher.${suffix}`
  const namespace = `example.${suffix}`
  const privateProductId = `${namespace}.private-product`
  let organisationId = ''

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    await seedAccount(db, owner)
    await seedAccount(db, attacker)
    await seedAccount(db, designer)
    const governanceUrl = process.env.MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL
    if (!governanceUrl) throw new Error('MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL is required')
    const operator = await db.selectFrom('greenfield_publisher_release_authority_principals')
      .select('account_id').where('database_role', '=', new URL(governanceUrl).username)
      .where('authority', '=', 'PUBLISHER_TRUST_AUTHORITY').where('active', '=', true).executeTakeFirstOrThrow()
    const operatorAccount = await db.selectFrom('greenfield_accounts').select('primary_handle')
      .where('account_id', '=', operator.account_id).executeTakeFirstOrThrow()
    admin.accountId = operator.account_id
    admin.handle = operatorAccount.primary_handle
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      MODULA_ENVIRONMENT: 'development',
      MODULA_DATABASE_URL: databaseUrl!,
      MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
      MODULA_API_HOST: '127.0.0.1',
      MODULA_API_PORT: '4091',
      MODULA_PUBLIC_API_URL: 'https://api.test.modula.digital',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
      MODULA_ADMIN_HANDLES: admin.handle,
      MODULA_PUBLISHER_GOVERNANCE_DATABASE_URL: governanceUrl,
    })
    service = new DeveloperService(db, config)
    governance = new PublisherGovernanceService(db, config)
  })

  afterAll(async () => db?.destroy())

  it('creates developer identity, organisations and account-owned publisher claims', async () => {
    const profile = await service.upsertProfile(owner.accountId, {displayName: 'Developer Owner', biography: 'Builds modules'})
    expect(profile.status).toBe('ACTIVE')
    const organisation = await service.createOrganisation(owner.accountId, {slug: `team-${suffix}`, displayName: 'Developer Team'})
    organisationId = organisation.organisationId
    expect(organisation.role).toBe('OWNER')
    expect((await service.inviteOrganisationMember(owner.accountId, organisationId, {accountId: attacker.accountId, role: 'VIEWER'})).state).toBe('INVITED')
    expect((await service.acceptOrganisationInvitation(attacker.accountId, organisationId)).state).toBe('ACTIVE')
    await service.createPublisher(owner.accountId, {publisherId, displayName: 'Example Publisher'})
    expect(await service.claimNamespace(owner.accountId, publisherId, namespace)).toMatchObject({verified: false})
    expect((await governance.verifyNamespace(admin.accountId, namespace, 'Independent fixture namespace review')).verified_at).toBeInstanceOf(Date)
    await expect(service.claimNamespace(owner.accountId, publisherId, 'digital.modula.evil')).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.claimNamespace(attacker.accountId, publisherId, `attacker.${suffix}`)).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('records exact agreement hashes and explicit programme transitions without legal text', async () => {
    const hash = createHash('sha256').update('developer-agreement-fixture-v1').digest('hex')
    const agreementId = `developer-programme-fixture-${suffix}`
    await db.insertInto('greenfield_developer_agreements').values({agreement_id: agreementId, version: '1.0.0', document_hash: hash, effective_at: new Date(Date.now() - 1_000), superseded_at: null, created_at: new Date()}).execute()
    const accepted = await service.acceptAgreement(owner.accountId, agreementId, '1.0.0', hash)
    expect(accepted.document_hash).toBe(hash)
    await expect(service.acceptAgreement(attacker.accountId, agreementId, '1.0.0', '0'.repeat(64))).rejects.toMatchObject({code: 'CONFLICT'})
    expect((await service.enrol(owner.accountId)).state).toBe('PENDING')
    expect((await governance.setProgrammeState(admin.accountId, owner.accountId, 'ACTIVE', 'Fixture operator approval')).state).toBe('ACTIVE')
    await expect(governance.setProgrammeState(attacker.accountId, owner.accountId, 'SUSPENDED', 'Unauthorized fixture review')).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('allows private development before publisher verification and gates public review', async () => {
    const privateProduct = await service.createProduct(owner.accountId, {productId: privateProductId, publisherId, kind: 'module', displayName: 'Private Product'})
    expect(privateProduct.visibility).toBe('PRIVATE')
    await expect(service.productDetail(attacker.accountId, privateProductId)).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.connectSource(owner.accountId, privateProductId, {provider: 'github', repository: 'example/private', credentialRef: 'plaintext-token'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    const source = await service.connectSource(owner.accountId, privateProductId, {provider: 'github', repository: 'example/private', credentialRef: `secret://developer.${suffix}/github`})
    expect(source.credential_ref).toMatch(/^secret:\/\/developer\./)

    const verifiedAt = new Date()
    await db.updateTable('greenfield_publishers').set({status: 'verified', verified_at: verifiedAt, updated_at: verifiedAt})
      .where('publisher_id', '=', publisherId).execute()
    await setAuthorizedPublisherTrust({
      authorityUrl: process.env.MODULA_PUBLISHER_TRUST_AUTHORITY_DATABASE_URL!,
      publisherId,
      expectedCurrentTrustLevel: 'untrustedManifest',
      trustLevel: 'verifiedPublisher',
      reason: 'Automated developer-domain fixture verification',
    })
    const publicProductId = `${namespace}.public-product`
    expect((await service.createProduct(owner.accountId, {productId: publicProductId, publisherId, kind: 'backend-service', displayName: 'Public Product', visibility: 'PUBLIC'})).visibility).toBe('PUBLIC')
    await service.createTestGroup(owner.accountId, publicProductId, {name: 'Beta testers', kind: 'BETA'})

    const now = new Date()
    const buildId = `build-${suffix}`
    const releaseId = `release-${suffix}`
    await db.insertInto('greenfield_developer_builds').values({build_id: buildId, product_id: publicProductId, source_connection_id: null, source_sha: 'a'.repeat(40), state: 'SUCCEEDED', builder_identity: 'test.builder', artifact_ref: 'artifact://fixture', artifact_sha256: 'b'.repeat(64), sbom_ref: 'sbom://fixture', provenance_ref: 'provenance://fixture', created_by_account_id: owner.accountId, created_at: now, started_at: now, finished_at: now}).execute()
    await db.insertInto('greenfield_developer_releases').values({developer_release_id: releaseId, product_id: publicProductId, build_id: buildId, module_release_id: null, version: '1.0.0', channel: 'BETA', state: 'CANDIDATE', released_at: null, created_at: now, updated_at: now}).execute()
    expect((await service.submitReview(owner.accountId, publicProductId, {developerReleaseId: releaseId, checks: {manifest: 'PASS', provenance: 'PASS'}})).state).toBe('SUBMITTED')
    const board = await service.board(owner.accountId)
    expect(board.counts).toMatchObject({products: 2, builds: 1, releases: 1, pendingReviews: 1})
    expect(JSON.stringify(board)).not.toContain('secret://')
  })

  it('lists programme enrolments for admins with state filter and cursor pagination', async () => {
    await service.enrol(attacker.accountId)
    // Admin lists are unscoped: other suites share this database in CI, so
    // assert containment (never exact global counts).
    const all = await service.listProgrammeEnrolments(admin.accountId, {})
    expect(all.items.map(item => item.accountId)).toContain(owner.accountId)
    expect(all.items.map(item => item.accountId)).toContain(attacker.accountId)
    const active = await service.listProgrammeEnrolments(admin.accountId, {state: 'ACTIVE'})
    expect(active.items.map(item => item.accountId)).toContain(owner.accountId)
    expect(active.items.every(item => item.state === 'ACTIVE')).toBe(true)
    expect(active.items.find(item => item.accountId === owner.accountId)?.stateReason).toBe('Fixture operator approval')
    const pending = await service.listProgrammeEnrolments(admin.accountId, {state: 'PENDING'})
    expect(pending.items.map(item => item.accountId)).toContain(attacker.accountId)
    expect(pending.items.every(item => item.state === 'PENDING')).toBe(true)
    const seenAccounts: string[] = []
    let cursor: string | null | undefined
    let pages = 0
    do {
      const page = await service.listProgrammeEnrolments(admin.accountId, {limit: 1, cursor})
      expect(page.items).toHaveLength(1)
      seenAccounts.push(page.items[0].accountId!)
      cursor = page.nextCursor
      pages += 1
    } while (cursor && pages < 10)
    expect(cursor).toBeNull()
    expect(seenAccounts).toContain(owner.accountId)
    expect(seenAccounts).toContain(attacker.accountId)
    await expect(service.listProgrammeEnrolments(admin.accountId, {state: 'NOPE'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.listProgrammeEnrolments(admin.accountId, {limit: 0})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.listProgrammeEnrolments(admin.accountId, {limit: 51})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.listProgrammeEnrolments(admin.accountId, {cursor: 'not-a-cursor'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.listProgrammeEnrolments(attacker.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.listProgrammeEnrolments(owner.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('lists organisations with member counts and roles for admins only', async () => {
    const orgs = await service.listAdminOrganisations(admin.accountId, {})
    const org = orgs.items.find(item => item.organisationId === organisationId)
    expect(org).toBeDefined()
    expect(org!.slug).toBe(`team-${suffix}`)
    expect(org!.memberCount).toBe(2)
    expect(org!.invitedMemberCount).toBe(0)
    expect(org!.roles).toEqual(['OWNER', 'VIEWER'])
    await expect(service.listAdminOrganisations(attacker.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.listAdminOrganisations(owner.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('lists publishers with status, trust level and namespaces for admins only', async () => {
    const publishers = await service.listAdminPublishers(admin.accountId, {})
    expect(publishers.items.length).toBeGreaterThanOrEqual(1)
    expect(publishers.hasMore).toBe(false)
    // The seeded first-party publisher is listed alongside developer-created ones.
    expect(publishers.items.some(item => item.publisherId === 'modula')).toBe(true)
    const publisher = publishers.items.find(item => item.publisherId === publisherId)
    expect(publisher).toBeDefined()
    expect(publisher!.status).toBe('verified')
    // Test 3's publisher-trust-authority transition moved this publisher to verifiedPublisher.
    expect(publisher!.trustLevel).toBe('verifiedPublisher')
    expect(publisher!.namespaces).toEqual([{namespace, verified: true}])
    expect(publisher!.owners).toEqual([{ownerType: 'ACCOUNT', accountId: owner.accountId, organisationId: null, actorId: null}])
    await expect(service.listAdminPublishers(attacker.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.listAdminPublishers(owner.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('links a publisher owner for admins only and grants publisher access', async () => {
    const orphanPublisherId = `orphan.${suffix}`
    const now = new Date()
    await db.insertInto('greenfield_publishers').values({publisher_id: orphanPublisherId, display_name: 'Orphan Publisher', website: null, status: 'pending', trust_level: 'untrustedManifest', created_at: now, updated_at: now, verified_at: null, suspended_at: null, revoked_at: null}).execute()
    // No owner row yet: nobody can act for this publisher.
    await expect(service.claimNamespace(owner.accountId, orphanPublisherId, `orphan.${suffix}`)).rejects.toMatchObject({code: 'FORBIDDEN'})
    const linked = await governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {accountId: owner.accountId})
    expect(linked).toMatchObject({publisherId: orphanPublisherId, ownerType: 'ACCOUNT', accountId: owner.accountId, organisationId: null})
    expect(linked.publisherOwnerId).toBeTruthy()
    // Idempotent: re-linking the same owner returns the same row, not a duplicate.
    const relinked = await governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {accountId: owner.accountId})
    expect(relinked.publisherOwnerId).toBe(linked.publisherOwnerId)
    // The link grants publisher access.
    expect(await service.claimNamespace(owner.accountId, orphanPublisherId, `orphan.${suffix}`)).toMatchObject({verified: false})
    // An organisation owner grants access to its ACTIVE members with a publisher role, not to VIEWERs.
    const developer = {accountId: `dev-member-${suffix}`, handle: `devmember${suffix}`}
    await seedAccount(db, developer)
    await service.inviteOrganisationMember(owner.accountId, organisationId, {accountId: developer.accountId, role: 'DEVELOPER'})
    await service.acceptOrganisationInvitation(developer.accountId, organisationId)
    const linkedOrg = await governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {organisationId})
    expect(linkedOrg).toMatchObject({publisherId: orphanPublisherId, ownerType: 'ORGANISATION', accountId: null, organisationId})
    expect(await service.claimNamespace(developer.accountId, orphanPublisherId, `dev.${suffix}`)).toMatchObject({verified: false})
    await expect(service.claimNamespace(attacker.accountId, orphanPublisherId, `attacker.${suffix}`)).rejects.toMatchObject({code: 'FORBIDDEN'})
    // The seeded first-party publisher has no owner row: link the fixture owner to it (the step-2 enrolment shape).
    const modula = await governance.linkPublisherOwner(admin.accountId, 'modula', {accountId: owner.accountId,
      reason: 'Independent fixture first-party owner review'})
    expect(modula).toMatchObject({publisherId: 'modula', ownerType: 'ACCOUNT', accountId: owner.accountId, organisationId: null})
    const publishers = await service.listAdminPublishers(admin.accountId, {})
    expect(publishers.items.find(item => item.publisherId === 'modula')!.owners).toContainEqual({ownerType: 'ACCOUNT', accountId: owner.accountId, organisationId: null, actorId: null})
    // Refusals: non-admin, unknown publisher, unknown owner, and ambiguous input.
    await expect(governance.linkPublisherOwner(attacker.accountId, orphanPublisherId, {accountId: attacker.accountId})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(governance.linkPublisherOwner(owner.accountId, orphanPublisherId, {accountId: owner.accountId})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(governance.linkPublisherOwner(admin.accountId, `missing.${suffix}`, {accountId: owner.accountId})).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {accountId: `missing-${suffix}`})).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {organisationId: `missing-${suffix}`})).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(governance.linkPublisherOwner(admin.accountId, orphanPublisherId, {accountId: owner.accountId, organisationId})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('lists all products for admins with visibility and state filters', async () => {
    const publicProductId = `${namespace}.public-product`
    // Admin lists are unscoped: other suites share this database in CI, so
    // assert containment (never exact global counts).
    const all = await service.listAdminProducts(admin.accountId, {})
    expect(all.items.map(item => item.productId)).toContain(privateProductId)
    expect(all.items.map(item => item.productId)).toContain(publicProductId)
    const publicOnly = await service.listAdminProducts(admin.accountId, {visibility: 'PUBLIC'})
    expect(publicOnly.items.map(item => item.productId)).toContain(publicProductId)
    expect(publicOnly.items.every(item => item.visibility === 'PUBLIC')).toBe(true)
    const privateOnly = await service.listAdminProducts(admin.accountId, {visibility: 'PRIVATE'})
    expect(privateOnly.items.map(item => item.productId)).toContain(privateProductId)
    expect(privateOnly.items.every(item => item.visibility === 'PRIVATE')).toBe(true)
    const drafts = await service.listAdminProducts(admin.accountId, {state: 'DRAFT'})
    expect(drafts.items.map(item => item.productId)).toContain(privateProductId)
    expect(drafts.items.map(item => item.productId)).toContain(publicProductId)
    expect(drafts.items.every(item => item.state === 'DRAFT')).toBe(true)
    const seenProducts: string[] = []
    let cursor: string | null | undefined
    let pages = 0
    do {
      const page = await service.listAdminProducts(admin.accountId, {limit: 1, cursor})
      expect(page.items).toHaveLength(1)
      seenProducts.push(page.items[0].productId)
      cursor = page.nextCursor
      pages += 1
    } while (cursor && pages < 10)
    expect(cursor).toBeNull()
    expect(seenProducts).toContain(privateProductId)
    expect(seenProducts).toContain(publicProductId)
    await expect(service.listAdminProducts(admin.accountId, {visibility: 'NOPE'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.listAdminProducts(admin.accountId, {state: 'NOPE'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.listAdminProducts(attacker.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.listAdminProducts(owner.accountId, {})).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('admits DESIGNER to listing edits and to nothing else', async () => {
    const designerProductId = `${namespace}.designer-product`
    // DESIGNER is a valid invite role; OWNER is not invitable; unknown roles are rejected.
    await expect(service.inviteOrganisationMember(owner.accountId, organisationId, {accountId: designer.accountId, role: 'SUPERUSER'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.inviteOrganisationMember(owner.accountId, organisationId, {accountId: designer.accountId, role: 'OWNER'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    expect((await service.inviteOrganisationMember(owner.accountId, organisationId, {accountId: designer.accountId, role: 'DESIGNER'})).role).toBe('DESIGNER')
    expect((await service.acceptOrganisationInvitation(designer.accountId, organisationId)).state).toBe('ACTIVE')
    expect((await service.board(designer.accountId)).organisations).toContainEqual(expect.objectContaining({organisationId, role: 'DESIGNER', state: 'ACTIVE'}))
    // The designer edits the listing of an organisation-owned product.
    const product = await service.createProduct(owner.accountId, {productId: designerProductId, publisherId, organisationId, kind: 'module', displayName: 'Designer Product', description: 'Before'})
    expect(product.ownerOrganisationId).toBe(organisationId)
    const edited = await service.updateProductListing(designer.accountId, designerProductId, {displayName: 'Designer Product 2.0', description: 'After'})
    expect(edited.displayName).toBe('Designer Product 2.0')
    expect(edited.description).toBe('After')
    // A partial edit leaves the untouched field alone.
    const partial = await service.updateProductListing(designer.accountId, designerProductId, {description: 'After, again'})
    expect(partial.displayName).toBe('Designer Product 2.0')
    expect(partial.description).toBe('After, again')
    await expect(service.updateProductListing(designer.accountId, designerProductId, {displayName: ''})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    await expect(service.updateProductListing(designer.accountId, designerProductId, {displayName: 'x'.repeat(121)})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    // The owner can edit the same listing; a VIEWER member cannot.
    expect((await service.updateProductListing(owner.accountId, designerProductId, {displayName: 'Designer Product'})).displayName).toBe('Designer Product')
    await expect(service.updateProductListing(attacker.accountId, designerProductId, {displayName: 'Hijacked'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    // Publisher authority itself still excludes DESIGNER, on an
    // organisation-owned publisher; the listing-level check admits them.
    const orgPublisherId = `orgpublisher.${suffix}`
    await service.createPublisher(owner.accountId, {publisherId: orgPublisherId, displayName: 'Org Publisher', organisationId})
    await expect(service.requirePublisherAccess(designer.accountId, orgPublisherId)).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.requirePublisherListingAccess(designer.accountId, orgPublisherId)).resolves.toBeUndefined()
    await expect(service.requirePublisherListingAccess(attacker.accountId, orgPublisherId)).rejects.toMatchObject({code: 'FORBIDDEN'})
    // And nothing else: no releases, reviews, sources, builds, test groups, members or publisher access.
    await expect(service.createRelease(designer.accountId, designerProductId, {buildId: 'no-such-build', version: '1.0.0', channel: 'BETA'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.submitReview(designer.accountId, designerProductId, {developerReleaseId: 'no-such-release'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.connectSource(designer.accountId, designerProductId, {provider: 'github', repository: 'example/designer'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.requestBuild(designer.accountId, designerProductId, {sourceConnectionId: 'no-such-source', sourceSha: 'a'.repeat(40), idempotencyKey: 'designer-build-1'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.createTestGroup(designer.accountId, designerProductId, {name: 'Designers', kind: 'TEAM'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.inviteOrganisationMember(designer.accountId, organisationId, {accountId: attacker.accountId, role: 'VIEWER'})).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.claimNamespace(designer.accountId, publisherId, `designer.${suffix}`)).rejects.toMatchObject({code: 'FORBIDDEN'})
    await expect(service.createProduct(designer.accountId, {productId: `${namespace}.designer-owned`, publisherId, kind: 'module', displayName: 'Designer Owned'})).rejects.toMatchObject({code: 'FORBIDDEN'})
  })
})

async function seedAccount(db: ModulaDb, identity: {accountId: string; handle: string}) {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: identity.accountId, primary_handle: identity.handle, status: 'active', created_at: now, updated_at: now}).execute()
}
