import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {evaluateBadgesForActor} from '../src/domains/identity-transfer/badges.js'
import {VerificationService} from '../src/premium/verification-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Identity Ownership Transfer + Profile Badges (migration 168; design
// sections 2-7, test plan section 9). The deed is the transfer row; only
// secondary identities move; badges are actor-keyed facts beside P19.
describeIfDb('Identity transfer + badges (migration 168)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const adminHandle = `it-admin-${suffix}`

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-identity-transfer-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4063'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4063'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  type User = {accountId: string; actorId: string; profileId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode, verified.body).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url,
      headers: {authorization: `Bearer ${user.accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })

  /** Give the user's sessions a fresh strong authentication (passkey-grade step-up state). */
  async function stepUp(user: User): Promise<void> {
    await db
      .updateTable('greenfield_sessions')
      .set({authentication_strength: 'strong' as never, recent_authentication_at: new Date()})
      .where('account_id', '=', user.accountId)
      .execute()
  }

  async function createIdentity(user: User, handle: string, kind: 'organisation' | 'team' = 'organisation') {
    const res = await authed(user, 'POST', '/v1/me/identities', {kind, handle, displayName: `Identity ${handle}`})
    expect(res.statusCode, res.body).toBe(201)
    return res.json().data as {actorId: string; handle: string; transferable: boolean; isPrimary: boolean}
  }

  async function profileOf(handle: string, viewer?: User) {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/profiles/${handle}`,
      ...(viewer ? {headers: {authorization: `Bearer ${viewer.accessToken}`}} : {}),
    })
    expect(res.statusCode, res.body).toBe(200)
    return res.json().data
  }

  async function grantOrgVerification(accountId: string): Promise<void> {
    const now = new Date()
    await db
      .insertInto('greenfield_verification_statuses')
      .values({
        account_id: accountId,
        state: 'verified',
        verification_type: 'organization',
        active_application_id: null,
        effective_at: now,
        reverification_due_at: null,
        revision: 1,
        updated_at: now,
        verified_via: 'application',
        verified_by_org_id: null,
      } as never)
      .onConflict(oc => oc.column('account_id').doUpdateSet({state: 'verified' as never, verification_type: 'organization' as never, updated_at: now}))
      .execute()
  }

  it('applies migration 168 and seeds the v1 badge definitions', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('179')
    const defs = await db.selectFrom('greenfield_badge_definitions').select(['badge_id', 'kind']).orderBy('badge_id', 'asc').execute()
    expect(defs).toEqual([
      {badge_id: 'builder', kind: 'granted'},
      {badge_id: 'ceo', kind: 'earned'},
      {badge_id: 'founder', kind: 'granted'},
      {badge_id: 'influencer', kind: 'earned'},
    ])
  })

  it('creates a secondary identity with platform handle rules and the cap', async () => {
    const owner = await createVerifiedUser(`it-owner-${suffix}`, 'Owner One')
    const identity = await createIdentity(owner, `acme-${suffix}`)
    expect(identity.actorId).toMatch(/^actor-/)
    expect(identity.actorId).not.toBe(owner.actorId)
    expect(identity.isPrimary).toBe(false)
    expect(identity.transferable).toBe(true)

    const list = await authed(owner, 'GET', '/v1/me/identities')
    expect(list.statusCode).toBe(200)
    const identities = list.json().data.identities
    expect(identities[0].isPrimary).toBe(true)
    expect(identities[0].transferable).toBe(false)
    expect(identities.some((item: any) => item.actorId === identity.actorId)).toBe(true)

    // Duplicate handle (an existing profile handle) is rejected.
    const duplicate = await authed(owner, 'POST', '/v1/me/identities', {kind: 'team', handle: `acme-${suffix}`, displayName: 'Dupe'})
    expect(duplicate.statusCode).toBe(409)
    // Another account's active primary handle is rejected.
    const primaryCollision = await authed(owner, 'POST', '/v1/me/identities', {kind: 'team', handle: owner.handle, displayName: 'Collision'})
    expect(primaryCollision.statusCode).toBe(409)
    // Reserved handle is rejected.
    const reserved = await authed(owner, 'POST', '/v1/me/identities', {kind: 'team', handle: 'support', displayName: 'Reserved'})
    expect([400, 409]).toContain(reserved.statusCode)
    // Invalid kind is rejected.
    const badKind = await authed(owner, 'POST', '/v1/me/identities', {kind: 'person', handle: `person-${suffix}`, displayName: 'Nope'})
    expect(badKind.statusCode).toBe(400)

    // Cap: 10 secondary identities per account.
    for (let i = 0; i < 9; i++) await createIdentity(owner, `cap-${i}-${suffix}`, 'team')
    const overCap = await authed(owner, 'POST', '/v1/me/identities', {kind: 'team', handle: `cap-over-${suffix}`, displayName: 'Over cap'})
    expect(overCap.statusCode).toBe(409)
  })

  it('summary: owner reads what an owned identity holds; a foreign account gets 404', async () => {
    const owner = await createVerifiedUser(`it-summary-${suffix}`, 'Summary Owner')
    const other = await createVerifiedUser(`it-summary-other-${suffix}`, 'Other')
    const identity = await createIdentity(owner, `summary-${suffix}`)

    const res = await authed(owner, 'GET', `/v1/me/identities/${identity.actorId}/summary`)
    expect(res.statusCode).toBe(200)
    expect(res.json().data.actorId).toBe(identity.actorId)
    const summary = res.json().data.summary
    expect(summary.handle).toBe(`summary-${suffix}`)
    expect(summary).toMatchObject({followers: 0, following: 0, posts: 0, communities: 0, broadcastChannels: 0, publishers: 0})
    expect(summary.notMoved).toContain('personal_moliboo')

    // The primary identity summarises too (the native detail asks for it).
    const primary = await authed(owner, 'GET', `/v1/me/identities/${owner.actorId}/summary`)
    expect(primary.statusCode).toBe(200)

    const foreign = await authed(other, 'GET', `/v1/me/identities/${identity.actorId}/summary`)
    expect(foreign.statusCode).toBe(404)
    const missing = await authed(owner, 'GET', '/v1/me/identities/actor-nope/summary')
    expect(missing.statusCode).toBe(404)
  })

  it('happy path: accept flips ownership, channels follow, the deed summary matches, nothing personal moves', async () => {
    const seller = await createVerifiedUser(`it-seller-${suffix}`, 'Seller')
    const buyer = await createVerifiedUser(`it-buyer-${suffix}`, 'Buyer')
    const identity = await createIdentity(seller, `widgets-${suffix}`)
    const actorId = identity.actorId
    const now = new Date()

    // Seed actor-keyed assets: 2 posts, a follower, a community, a channel.
    for (let i = 0; i < 2; i++) {
      await db.insertInto('posts').values({
        id: `post-it-${suffix}-${i}`, author_actor_id: actorId, kind: 'text', text: `post ${i}`,
        feed: 'forYou', audience: 'public', reply_permission: 'everyone', idempotency_key: null,
        link_domain: null, link_title: null, link_description: null, link_image: null,
        module_name: null, module_action_label: null, module_status: null, glow_colour: null,
        like_count: 0, reaction_count: 0, quote_count: 0, reply_count: 0, repost_count: 0,
        community_id: null, community_moderation_state: null, community_featured_at: null, edited_at: null,
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      } as never).execute()
    }
    await db.insertInto('follows').values({
      id: randomUUID(), follower_actor_id: buyer.actorId, followed_actor_id: actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    await db.insertInto('greenfield_communities').values({
      community_id: `community-it-${suffix}`, slug: `widgets-fans-${suffix}`, owner_actor_id: actorId,
      name: 'Widgets Fans', description: '', category: 'general', visibility: 'public',
      discoverable: true, featured: false, membership_policy: 'open', posting_policy: 'members',
      icon_attachment_id: null, cover_attachment_id: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    await db.insertInto('greenfield_broadcast_channels').values({
      channel_id: `channel-it-${suffix}`, owner_actor_id: actorId, owner_account_id: seller.accountId,
      title: 'Widgets News', description: '', icon: null,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as never).execute()
    // Publisher owned by the seller's account, then registered to the identity (section 5a).
    await db.insertInto('greenfield_publishers').values({
      publisher_id: `pub-it-${suffix}`, display_name: 'Widgets Publishing', website: null, status: 'verified',
      trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null,
    } as never).execute()
    await db.insertInto('greenfield_publisher_owners').values({
      publisher_owner_id: `pubowner-it-${suffix}`, publisher_id: `pub-it-${suffix}`, owner_type: 'ACCOUNT',
      account_id: seller.accountId, organisation_id: null, actor_id: null, created_at: now,
    } as never).execute()
    const attach = await authed(seller, 'POST', `/v1/me/identities/${actorId}/publishers`, {publisherId: `pub-it-${suffix}`})
    expect(attach.statusCode, attach.body).toBe(200)
    expect(attach.json().data.ownerType).toBe('IDENTITY')

    // Seller's personal, account-keyed state that must NOT move.
    await db.insertInto('greenfield_premium_memberships').values({
      account_id: seller.accountId, catalogue_version: 1, tier_id: 'plus', subscription_status: 'active',
      entitlement_source: 'qa_fixture', effective_at: now, expires_at: null, membership_since: now,
      revision: 1, provider_reference_hash: null, audit_metadata: {}, created_at: now, updated_at: now,
    } as never).execute()
    await grantOrgVerification(seller.accountId)
    await db.insertInto('greenfield_conversations').values({
      conversation_id: `conv-it-${suffix}`, kind: 'direct', subject: null, title: null, description: null,
      direct_key: `dm-${suffix}`, created_by_actor_id: seller.actorId,
      created_at: now, updated_at: now, last_message_at: now,
    } as never).execute()
    await db.insertInto('greenfield_conversation_members').values([
      {conversation_id: `conv-it-${suffix}`, actor_id: seller.actorId, state: 'active', last_read_at: null, joined_at: now, updated_at: now, muted_until: null, archived_at: null, typing_at: null} as never,
      {conversation_id: `conv-it-${suffix}`, actor_id: buyer.actorId, state: 'active', last_read_at: null, joined_at: now, updated_at: now, muted_until: null, archived_at: null, typing_at: null} as never,
    ]).execute()
    const premiumBefore = await db.selectFrom('greenfield_premium_memberships').selectAll().where('account_id', '=', seller.accountId).executeTakeFirstOrThrow()
    const verificationBefore = await db.selectFrom('greenfield_verification_statuses').selectAll().where('account_id', '=', seller.accountId).executeTakeFirstOrThrow()
    const membersBefore = await db.selectFrom('greenfield_conversation_members').selectAll().where('conversation_id', '=', `conv-it-${suffix}`).orderBy('actor_id', 'asc').execute()

    // Initiate requires step-up: the fresh password-only session is medium strength.
    const noStepUp = await authed(seller, 'POST', `/v1/me/identities/${actorId}/transfers`, {recipientHandle: buyer.handle})
    expect(noStepUp.statusCode, noStepUp.body).toBe(401)
    expect(noStepUp.json().error.code).toBe('STEP_UP_REQUIRED')

    await stepUp(seller)
    const initiated = await authed(seller, 'POST', `/v1/me/identities/${actorId}/transfers`, {recipientHandle: buyer.handle})
    expect(initiated.statusCode, initiated.body).toBe(201)
    const deed = initiated.json().data
    // PINNED native contract: nested identity object + state field.
    expect(deed.identity).toEqual({actorId, handle: `widgets-${suffix}`, displayName: `Identity widgets-${suffix}`})
    expect(deed.state).toBe('pending')
    expect(deed.status).toBeUndefined()
    expect(deed.summary).toMatchObject({handle: `widgets-${suffix}`, followers: 1, posts: 2, communities: 1, broadcastChannels: 1, publishers: 1})
    expect(deed.summary.notMoved).toContain('verification')
    expect(deed.summary.notMoved).toContain('signing_authorizations')
    const transferId = deed.transferId as string

    // A second pending transfer for the same identity is rejected; self-transfer too.
    const second = await authed(seller, 'POST', `/v1/me/identities/${actorId}/transfers`, {recipientHandle: buyer.handle})
    expect(second.statusCode).toBe(409)
    // The primary personal identity can never be initiated.
    const primaryAttempt = await authed(seller, 'POST', `/v1/me/identities/${seller.actorId}/transfers`, {recipientHandle: buyer.handle})
    expect([403, 404]).toContain(primaryAttempt.statusCode)

    // The recipient sees it in the inbox; a non-recipient cannot accept.
    const inbox = await authed(buyer, 'GET', '/v1/me/identity-transfers/incoming')
    expect(inbox.json().data.transfers.some((t: any) => t.transferId === transferId)).toBe(true)
    const stranger = await createVerifiedUser(`it-stranger-${suffix}`, 'Stranger')
    await stepUp(stranger)
    const strangerAccept = await authed(stranger, 'POST', `/v1/me/identity-transfers/${transferId}/accept`, {})
    expect(strangerAccept.statusCode).toBe(404)

    // Accept also requires step-up (buyer's session is still medium).
    const buyerNoStepUp = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId}/accept`, {})
    expect(buyerNoStepUp.statusCode).toBe(401)
    expect(buyerNoStepUp.json().error.code).toBe('STEP_UP_REQUIRED')

    await stepUp(buyer)
    const accepted = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId}/accept`, {})
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json().data.state).toBe('accepted')
    expect(accepted.json().data.movedSummary).toMatchObject({handle: `widgets-${suffix}`, followers: 1, posts: 2, communities: 1, broadcastChannels: 1, publishers: 1})
    expect(accepted.json().data.movedSummary.notMoved).toContain('signing_authorizations')
    expect(accepted.json().data.completedAt).toBeTruthy()

    const actorAfter = await db.selectFrom('actors').selectAll().where('id', '=', actorId).executeTakeFirstOrThrow()
    expect(actorAfter.account_id).toBe(buyer.accountId)
    const channelAfter = await db.selectFrom('greenfield_broadcast_channels').selectAll().where('channel_id', '=', `channel-it-${suffix}`).executeTakeFirstOrThrow()
    expect(channelAfter.owner_account_id).toBe(buyer.accountId)
    expect(channelAfter.owner_actor_id).toBe(actorId)
    const publisherOwner = await db.selectFrom('greenfield_publisher_owners').selectAll().where('publisher_id', '=', `pub-it-${suffix}`).executeTakeFirstOrThrow()
    expect(publisherOwner.owner_type).toBe('IDENTITY')
    expect(publisherOwner.actor_id).toBe(actorId)

    // Nothing personal moved: premium, verification and personal DMs are byte-identical.
    const premiumAfter = await db.selectFrom('greenfield_premium_memberships').selectAll().where('account_id', '=', seller.accountId).executeTakeFirstOrThrow()
    expect(JSON.stringify(premiumAfter)).toBe(JSON.stringify(premiumBefore))
    const verificationAfter = await db.selectFrom('greenfield_verification_statuses').selectAll().where('account_id', '=', seller.accountId).executeTakeFirstOrThrow()
    expect(JSON.stringify(verificationAfter)).toBe(JSON.stringify(verificationBefore))
    const membersAfter = await db.selectFrom('greenfield_conversation_members').selectAll().where('conversation_id', '=', `conv-it-${suffix}`).orderBy('actor_id', 'asc').execute()
    expect(JSON.stringify(membersAfter)).toBe(JSON.stringify(membersBefore))
    const buyerPremium = await db.selectFrom('greenfield_premium_memberships').selectAll().where('account_id', '=', buyer.accountId).execute()
    expect(buyerPremium).toHaveLength(0)

    // Double-accept is a conflict, never a no-op success.
    const doubleAccept = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId}/accept`, {})
    expect(doubleAccept.statusCode).toBe(409)

    // Publisher conversion back to account ownership by the new owner.
    const detach = await authed(buyer, 'DELETE', `/v1/me/identities/${actorId}/publishers`, {publisherId: `pub-it-${suffix}`})
    expect(detach.statusCode, detach.body).toBe(200)
    expect(detach.json().data.ownerType).toBe('ACCOUNT')
  })

  it('decline and cancel are terminal and change nothing; expired transfers cannot be accepted', async () => {
    const seller = await createVerifiedUser(`it-seller2-${suffix}`, 'Seller Two')
    const buyer = await createVerifiedUser(`it-buyer2-${suffix}`, 'Buyer Two')
    await stepUp(seller)
    await stepUp(buyer)

    const first = await createIdentity(seller, `decline-co-${suffix}`, 'team')
    const initiated = await authed(seller, 'POST', `/v1/me/identities/${first.actorId}/transfers`, {recipientHandle: buyer.handle})
    const transferId = initiated.json().data.transferId
    const pendingActor = await db.selectFrom('actors').select('account_id').where('id', '=', first.actorId).executeTakeFirstOrThrow()
    expect(pendingActor.account_id).toBe(seller.accountId)
    const declined = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId}/decline`, {})
    expect(declined.statusCode, declined.body).toBe(200)
    expect(declined.json().data.state).toBe('declined')
    const afterDecline = await db.selectFrom('actors').select('account_id').where('id', '=', first.actorId).executeTakeFirstOrThrow()
    expect(afterDecline.account_id).toBe(seller.accountId)
    const acceptDeclined = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId}/accept`, {})
    expect(acceptDeclined.statusCode).toBe(409)

    const second = await createIdentity(seller, `cancel-co-${suffix}`, 'team')
    const initiated2 = await authed(seller, 'POST', `/v1/me/identities/${second.actorId}/transfers`, {recipientHandle: buyer.handle})
    const transferId2 = initiated2.json().data.transferId
    const cancelled = await authed(seller, 'POST', `/v1/me/identity-transfers/${transferId2}/cancel`, {})
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect(cancelled.json().data.state).toBe('cancelled')
    const acceptCancelled = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId2}/accept`, {})
    expect(acceptCancelled.statusCode).toBe(409)

    const third = await createIdentity(seller, `expire-co-${suffix}`, 'team')
    const initiated3 = await authed(seller, 'POST', `/v1/me/identities/${third.actorId}/transfers`, {recipientHandle: buyer.handle})
    const transferId3 = initiated3.json().data.transferId
    await db.updateTable('greenfield_identity_transfers').set({expires_at: new Date(Date.now() - 60_000)}).where('transfer_id', '=', transferId3).execute()
    const acceptExpired = await authed(buyer, 'POST', `/v1/me/identity-transfers/${transferId3}/accept`, {})
    expect(acceptExpired.statusCode).toBe(409)
    const expiredRow = await db.selectFrom('greenfield_identity_transfers').select('state').where('transfer_id', '=', transferId3).executeTakeFirstOrThrow()
    expect(expiredRow.state).toBe('expired')
    const stillSeller = await db.selectFrom('actors').select('account_id').where('id', '=', third.actorId).executeTakeFirstOrThrow()
    expect(stillSeller.account_id).toBe(seller.accountId)

    // Self-transfer is rejected at initiation.
    const fourth = await createIdentity(seller, `self-co-${suffix}`, 'team')
    const selfTransfer = await authed(seller, 'POST', `/v1/me/identities/${fourth.actorId}/transfers`, {recipientHandle: seller.handle})
    expect(selfTransfer.statusCode).toBe(400)

    // Teen recipients are rejected (age-group helper, design section 2).
    const teen = await createVerifiedUser(`it-teen-${suffix}`, 'Teen Buyer')
    await db.updateTable('greenfield_accounts').set({date_of_birth: new Date('2012-06-01')}).where('account_id', '=', teen.accountId).execute()
    const teenTransfer = await authed(seller, 'POST', `/v1/me/identities/${fourth.actorId}/transfers`, {recipientHandle: teen.handle})
    expect(teenTransfer.statusCode).toBe(403)
  })

  it('badges: influencer hysteresis, CEO on verified organisation ownership and transfer, grantor-gated grants', async () => {
    const star = await createVerifiedUser(`it-star-${suffix}`, 'Star')
    const starIdentity = await createIdentity(star, `star-brand-${suffix}`, 'team')
    // Seed 10,000 followers directly, then evaluate from facts.
    await sql`
      INSERT INTO actors (id, account_id, kind, created_at, updated_at, deleted_at, version)
      SELECT 'actor-seed-' || g, NULL, 'person', NOW(), NOW(), NULL, 1 FROM generate_series(1, 10000) g
      ON CONFLICT (id) DO NOTHING`.execute(db)
    await sql`
      INSERT INTO follows (id, follower_actor_id, followed_actor_id, created_at, updated_at, deleted_at, version)
      SELECT gen_random_uuid(), 'actor-seed-' || g, ${starIdentity.actorId}, NOW(), NOW(), NULL, 1 FROM generate_series(1, 10000) g`.execute(db)
    await evaluateBadgesForActor(db, starIdentity.actorId)
    let profile = await profileOf(`star-brand-${suffix}`)
    expect(profile.badges?.map((b: any) => b.id)).toContain('influencer')
    // Hysteresis: 9,500 followers keeps the badge.
    await sql`DELETE FROM follows WHERE followed_actor_id = ${starIdentity.actorId} AND follower_actor_id IN (SELECT 'actor-seed-' || g FROM generate_series(9501, 10000) g)`.execute(db)
    await evaluateBadgesForActor(db, starIdentity.actorId)
    profile = await profileOf(`star-brand-${suffix}`)
    expect(profile.badges?.map((b: any) => b.id)).toContain('influencer')
    // Below 9,000 the badge is revoked.
    await sql`DELETE FROM follows WHERE followed_actor_id = ${starIdentity.actorId} AND follower_actor_id IN (SELECT 'actor-seed-' || g FROM generate_series(9000, 9500) g)`.execute(db)
    await evaluateBadgesForActor(db, starIdentity.actorId)
    profile = await profileOf(`star-brand-${suffix}`)
    expect(profile.badges?.map((b: any) => b.id) ?? []).not.toContain('influencer')

    // CEO: a verified account owning an organisation identity earns it.
    const ceoSeller = await createVerifiedUser(`it-ceo-seller-${suffix}`, 'CEO Seller')
    await grantOrgVerification(ceoSeller.accountId)
    const org = await createIdentity(ceoSeller, `ceo-org-${suffix}`, 'organisation')
    let sellerProfile = await profileOf(ceoSeller.handle)
    expect(sellerProfile.badges?.map((b: any) => b.id)).toContain('ceo')

    // Transfer to an unverified buyer: seller's CEO is revoked, buyer gains none.
    const plainBuyer = await createVerifiedUser(`it-ceo-buyer-${suffix}`, 'Plain Buyer')
    await stepUp(ceoSeller)
    await stepUp(plainBuyer)
    const initiated = await authed(ceoSeller, 'POST', `/v1/me/identities/${org.actorId}/transfers`, {recipientHandle: plainBuyer.handle})
    const accepted = await authed(plainBuyer, 'POST', `/v1/me/identity-transfers/${initiated.json().data.transferId}/accept`, {})
    expect(accepted.statusCode, accepted.body).toBe(200)
    sellerProfile = await profileOf(ceoSeller.handle)
    expect(sellerProfile.badges?.map((b: any) => b.id) ?? []).not.toContain('ceo')
    const buyerProfileAfter = await profileOf(plainBuyer.handle)
    expect(buyerProfileAfter.badges?.map((b: any) => b.id) ?? []).not.toContain('ceo')

    // Transfer back to the verified seller: the CEO badge is earned again.
    const back = await authed(plainBuyer, 'POST', `/v1/me/identities/${org.actorId}/transfers`, {recipientHandle: ceoSeller.handle})
    expect(back.statusCode, back.body).toBe(201)
    const backAccepted = await authed(ceoSeller, 'POST', `/v1/me/identity-transfers/${back.json().data.transferId}/accept`, {})
    expect(backAccepted.statusCode, backAccepted.body).toBe(200)
    sellerProfile = await profileOf(ceoSeller.handle)
    expect(sellerProfile.badges?.map((b: any) => b.id)).toContain('ceo')

    // Granted badges: non-grantors are rejected; the operator grant works; no self-award route exists.
    const plain = await createVerifiedUser(`it-plain-${suffix}`, 'Plain')
    const selfGrant = await authed(plain, 'POST', '/v1/admin/badges/founder/grant', {actorId: plain.actorId})
    expect(selfGrant.statusCode).toBe(403)
    const admin = await createVerifiedUser(adminHandle, 'Operator')
    const granted = await authed(admin, 'POST', '/v1/admin/badges/founder/grant', {actorId: plain.actorId})
    expect(granted.statusCode, granted.body).toBe(200)
    const plainProfile = await profileOf(plain.handle)
    expect(plainProfile.badges?.map((b: any) => b.id)).toContain('founder')
    const revoked = await authed(admin, 'POST', '/v1/admin/badges/founder/revoke', {actorId: plain.actorId, reason: 'test_cleanup'})
    expect(revoked.statusCode, revoked.body).toBe(200)
    const plainAfter = await profileOf(plain.handle)
    expect(plainAfter.badges?.map((b: any) => b.id) ?? []).not.toContain('founder')
    // Earned badges cannot be granted.
    const grantEarned = await authed(admin, 'POST', '/v1/admin/badges/influencer/grant', {actorId: plain.actorId})
    expect(grantEarned.statusCode).toBe(400)
  })

  it('profile DTO carries badges additively and keeps the P19 publicIdentity, actorId and tabs shapes', async () => {
    const user = await createVerifiedUser(`it-dto-${suffix}`, 'DTO User')
    const profile = await profileOf(user.handle)
    expect(profile.actorId).toBe(user.actorId)
    expect(Array.isArray(profile.badges)).toBe(true)
    expect(profile.publicIdentity).toBeDefined()
    expect(profile.publicIdentity.schemaVersion).toBe(1)
    expect(profile.publicIdentity.verification).toBeDefined()
    expect(Array.isArray(profile.tabs)).toBe(true)
  })

  it('badges: CEO follows verification state changes after the organisation identity exists (reordered)', async () => {
    // Normal order in the wild: the company identity is created first, the
    // account is verified afterwards. The CEO badge must follow the
    // verification transitions, not only identity creation.
    const owner = await createVerifiedUser(`it-ceo-late-${suffix}`, 'Late CEO')
    await createIdentity(owner, `late-org-${suffix}`, 'organisation')
    let profile = await profileOf(owner.handle)
    expect(profile.badges?.map((b: any) => b.id) ?? []).not.toContain('ceo')

    // Grant organisation verification through the real verification service
    // (application -> start_review -> approve), after the identity exists.
    const verification = new VerificationService(db as never)
    const applied = await verification.createApplication(owner.accountId, owner.actorId, {type: 'organization'})
    const applicationId = applied.applications[0].applicationId as string
    await verification.transition(owner.actorId, applicationId, {action: 'start_review'})
    await verification.transition(owner.actorId, applicationId, {action: 'approve'})
    profile = await profileOf(owner.handle)
    expect(profile.badges?.map((b: any) => b.id)).toContain('ceo')

    // Revoking the verification revokes the CEO badge.
    await verification.transition(owner.actorId, applicationId, {action: 'revoke', reason: 'test revocation'})
    profile = await profileOf(owner.handle)
    expect(profile.badges?.map((b: any) => b.id) ?? []).not.toContain('ceo')
  })
})
