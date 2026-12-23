import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {assertHandleAvailable, canonicalHandle, handleConflict, isUniqueViolation, lockHandleForClaim, validateHandle} from '../../accounts/handle.js'
import {ageGroupForDateOfBirth} from '../teen-safety/policy.js'
import {TEEN_SAFETY_DEFAULTS} from '../../config/env.js'
import {invalidatePublicIdentity} from '../../premium/badges.js'
import {evaluateBadgesAfterOwnershipChange, evaluateBadgesForActor} from './badges.js'
import {applyPageTransferEffects, pageTransferSummary} from '../company-pages/service.js'

/**
 * Identity ownership transfer + secondary identities (design sections
 * 2-5a). An identity is an actor; a transfer flips actors.account_id plus
 * the denormalised greenfield_broadcast_channels.owner_account_id copy,
 * atomically, and the completed greenfield_identity_transfers row is the
 * deed. Only secondary identities transfer — the primary personal identity
 * (actor-<accountId>) and kind='service' actors never do.
 *
 * Nothing account-keyed moves: credentials, premium, P19 verification and
 * signing authorizations stay with the seller's account and are named in
 * the deed's not_moved list. This service never reads or writes
 * greenfield_publisher_signing_authorizations or any signing machinery.
 */

export const MAX_SECONDARY_IDENTITIES_PER_ACCOUNT = 10
export const IDENTITY_TRANSFER_TTL_MS = 72 * 60 * 60 * 1000

export const NOT_MOVED_ITEMS = [
  'verification',
  'signing_authorizations',
  'premium_membership',
  'payment_and_payout_details',
  'account_credentials_and_sessions',
  'personal_moliboo',
] as const

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

type AccountRow = {account_id: string; status: string; date_of_birth: Date | null; primary_handle: string}

async function loadAccount(db: ModulaDb, accountId: string): Promise<AccountRow> {
  const row = await db
    .selectFrom('greenfield_accounts')
    .select(['account_id', 'status', 'date_of_birth', 'primary_handle'])
    .where('account_id', '=', accountId)
    .executeTakeFirst()
  if (!row) throw domainError('NOT_FOUND', 'Account not found')
  return row as AccountRow
}

/** Both parties to a transfer must be active, non-teen accounts (design section 2). */
function assertEligibleParty(account: AccountRow, role: string): void {
  if (account.status !== 'active') throw domainError('FORBIDDEN', `The ${role} account is not active`)
  const ageGroup = ageGroupForDateOfBirth(account.date_of_birth ?? null, new Date(), TEEN_SAFETY_DEFAULTS)
  if (ageGroup === 'teen' || ageGroup === 'young-teen') {
    throw domainError('FORBIDDEN', `Teen accounts cannot take part in identity transfers (${role})`)
  }
}

export function isTransferableActor(actor: {id: string; kind: string; account_id: string | null}): boolean {
  if (!actor.account_id) return false
  if (actor.id === `actor-${actor.account_id}`) return false
  if (actor.kind === 'service') return false
  return true
}

type IdentityRow = {
  actor: {id: string; kind: string; account_id: string | null}
  profile: {id: string; handle: string; display_name: string} | null
}

function identityDto(row: IdentityRow, accountId: string) {
  const isPrimary = row.actor.id === `actor-${accountId}`
  return {
    actorId: row.actor.id,
    profileId: row.profile?.id ?? null,
    handle: row.profile?.handle ?? null,
    displayName: row.profile?.display_name ?? null,
    kind: row.actor.kind,
    isPrimary,
    transferable: isTransferableActor(row.actor),
  }
}

export class IdentityTransferService {
  constructor(private readonly db: ModulaDb) {}

  // ------------------------------------------------------------ identities

  async listIdentities(accountId: string) {
    const rows = await this.db
      .selectFrom('actors')
      .leftJoin('profiles', join => join.onRef('profiles.actor_id', '=', 'actors.id').on('profiles.deleted_at', 'is', null))
      .select([
        'actors.id as actor_id',
        'actors.kind as actor_kind',
        'actors.account_id as actor_account_id',
        'profiles.id as profile_id',
        'profiles.handle as profile_handle',
        'profiles.display_name as profile_display_name',
      ])
      .where('actors.account_id', '=', accountId)
      .where('actors.deleted_at', 'is', null)
      .orderBy('actors.created_at', 'asc')
      .execute()
    const identities = rows.map(row =>
      identityDto(
        {
          actor: {id: row.actor_id, kind: row.actor_kind, account_id: row.actor_account_id},
          profile: row.profile_id ? {id: row.profile_id, handle: row.profile_handle!, display_name: row.profile_display_name!} : null,
        },
        accountId,
      ),
    )
    identities.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
    return {identities}
  }

  async createIdentity(accountId: string, input: {kind?: unknown; handle?: unknown; displayName?: unknown; bio?: unknown}) {
    const account = await loadAccount(this.db, accountId)
    assertEligibleParty(account, 'owning')
    const kind = input.kind
    if (kind !== 'organisation' && kind !== 'team') {
      throw domainError('VALIDATION_FAILED', 'kind must be organisation or team')
    }
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
    if (!displayName || displayName.length > 120) throw domainError('VALIDATION_FAILED', 'displayName is required (max 120 characters)')
    const bio = typeof input.bio === 'string' ? input.bio.trim().slice(0, 500) : ''
    if (typeof input.handle !== 'string') throw domainError('VALIDATION_FAILED', 'handle is required')
    // Handle rules are the platform's (design section 3): canonical-unique
    // across profiles.handle, not reserved, not another account's active
    // primary handle — enforced by the shared helpers plus the profile
    // uniqueness check below.
    const handle = validateHandle(input.handle)
    // The one namespace resolver (Handles v1 design 2.2): primary,
    // profile/page, bot, blocked, reserved and released-hold in a
    // single answer. The old check never saw bots. Re-resolved under
    // the per-handle lock inside the transaction below.
    await assertHandleAvailable(this.db, handle, {forAccountId: accountId})

    const secondaryCount = await this.db
      .selectFrom('actors')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('account_id', '=', accountId)
      .where('id', '<>', `actor-${accountId}`)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if ((secondaryCount?.count ?? 0) >= MAX_SECONDARY_IDENTITIES_PER_ACCOUNT) {
      throw domainError('CONFLICT', `An account may hold at most ${MAX_SECONDARY_IDENTITIES_PER_ACCOUNT} secondary identities`)
    }

    const now = new Date()
    const actorId = `actor-${randomUUID()}`
    const profileId = `profile-${randomUUID()}`
    try {
    await this.db.transaction().execute(async trx => {
      await lockHandleForClaim(trx, handle)
      await assertHandleAvailable(trx, handle, {forAccountId: accountId})
      await trx
        .insertInto('actors')
        .values({id: actorId, account_id: accountId, kind, created_at: now, updated_at: now, deleted_at: null, version: 1})
        .execute()
      await trx
        .insertInto('profiles')
        .values({
          id: profileId,
          actor_id: actorId,
          handle,
          display_name: displayName,
          kind: kind as never,
          bio,
          avatar_url: null,
          cover_url: null,
          cover_colour: null,
          pronouns: null,
          location_label: null,
          location_visibility: null,
          website_label: null,
          website_url: null,
          website_domain: null,
          website_visibility: null,
          focus_status_id: 'available',
          focus_status_label: 'Available',
          focus_status_message: 'Ready in Modula',
          focus_status_updated_at: now,
          visibility: 'public',
          module_count: 0,
          featured_module_ids: [],
          identity_claims: [],
          joined_at: now,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          version: 1,
        })
        .execute()
    })
    } catch (error) {
      if (isUniqueViolation(error)) throw handleConflict()
      throw error
    }
    await evaluateBadgesForActor(this.db, `actor-${accountId}`)
    const created = await this.listIdentities(accountId)
    return created.identities.find(item => item.actorId === actorId)!
  }

  /** GET /v1/me/identities/:actorId/summary — what an identity this
   * account owns holds, in the exact shape the transfer deed records.
   * The native identity detail has called this since PR #525; the route
   * was never built, so every summary 404d. Owner-only: a foreign or
   * missing actor is NOT_FOUND, never another account's counts. */
  async identitySummary(accountId: string, actorId: string) {
    const actor = await this.db
      .selectFrom('actors')
      .select(['id', 'account_id'])
      .where('id', '=', actorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!actor || actor.account_id !== accountId) throw domainError('NOT_FOUND', 'Identity not found')
    return {actorId, summary: await this.summaryForActor(this.db, actorId)}
  }

  // ------------------------------------------------------------- transfers

  private async summaryForActor(db: ModulaDb, actorId: string, pageEffects?: {revokedRoles: Array<{personActorId: string; handle: string | null; role: string}>; cancelledAffiliationInvites: number}) {
    const [profile, followers, following, posts, communities, channels, publishers, page] = await Promise.all([
      db.selectFrom('profiles').select('handle').where('actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst(),
      db.selectFrom('follows').select(sql<number>`count(*)::int`.as('count')).where('followed_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst(),
      db.selectFrom('follows').select(sql<number>`count(*)::int`.as('count')).where('follower_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst(),
      db.selectFrom('posts').select(sql<number>`count(*)::int`.as('count')).where('author_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst(),
      db.selectFrom('greenfield_communities').select(sql<number>`count(*)::int`.as('count')).where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst(),
      db.selectFrom('greenfield_broadcast_channels').select(sql<number>`count(*)::int`.as('count')).where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst(),
      db.selectFrom('greenfield_publisher_owners').select(sql<number>`count(*)::int`.as('count')).where('actor_id', '=', actorId).where('owner_type', '=', 'IDENTITY').executeTakeFirst(),
      // Company Pages section 4: the deed gains the page line — has page,
      // category, team counts, and the note that team access ends on
      // transfer. On the moved summary (accept), the roles whose access
      // ended and the cancelled invites are recorded from the effects.
      pageTransferSummary(db, actorId),
    ])
    return {
      handle: profile?.handle ?? null,
      followers: followers?.count ?? 0,
      following: following?.count ?? 0,
      posts: posts?.count ?? 0,
      communities: communities?.count ?? 0,
      broadcastChannels: channels?.count ?? 0,
      publishers: publishers?.count ?? 0,
      page: pageEffects
        ? {...page, admins: 0, editors: 0, roleHolders: [], pendingAffiliationInvites: 0, revokedRoles: pageEffects.revokedRoles, cancelledAffiliationInvites: pageEffects.cancelledAffiliationInvites}
        : page,
      notMoved: [...NOT_MOVED_ITEMS],
    }
  }

  private async transferDto(row: {
    transfer_id: string; actor_id: string; from_account_id: string; to_account_id: string; state: string
    summary: unknown; moved_summary: unknown; expires_at: Date; created_at: Date; completed_at: Date | null
  }) {
    const profile = await this.db
      .selectFrom('profiles')
      .select(['handle', 'display_name'])
      .where('actor_id', '=', row.actor_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    const [from, to] = await Promise.all([
      this.db.selectFrom('greenfield_accounts').select('primary_handle').where('account_id', '=', row.from_account_id).executeTakeFirst(),
      this.db.selectFrom('greenfield_accounts').select('primary_handle').where('account_id', '=', row.to_account_id).executeTakeFirst(),
    ])
    // PINNED native contract (PR #525 decoder): nested `identity` object
    // {actorId, handle, displayName} and a `state` field (not `status`).
    return {
      transferId: row.transfer_id,
      identity: {actorId: row.actor_id, handle: profile?.handle ?? null, displayName: profile?.display_name ?? null},
      actorId: row.actor_id,
      fromAccountId: row.from_account_id,
      fromHandle: from?.primary_handle ?? null,
      toAccountId: row.to_account_id,
      toHandle: to?.primary_handle ?? null,
      state: row.state,
      summary: row.summary ?? {},
      movedSummary: row.moved_summary ?? null,
      expiresAt: row.expires_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      completedAt: row.completed_at?.toISOString() ?? null,
    }
  }

  /** Lazily expire a pending transfer whose TTL has passed (design section 4). */
  private async expireIfDue(transferId: string): Promise<void> {
    await this.db
      .updateTable('greenfield_identity_transfers')
      .set({state: 'expired', updated_at: new Date()})
      .where('transfer_id', '=', transferId)
      .where('state', '=', 'pending')
      .where('expires_at', '<=', new Date())
      .execute()
  }

  async initiateTransfer(accountId: string, actorId: string, input: {recipientHandle?: unknown}) {
    const sender = await loadAccount(this.db, accountId)
    assertEligibleParty(sender, 'sending')
    const actor = await this.db
      .selectFrom('actors')
      .selectAll()
      .where('id', '=', actorId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!actor || actor.account_id !== accountId) throw domainError('NOT_FOUND', 'Identity not found')
    if (!isTransferableActor(actor)) {
      throw domainError('FORBIDDEN', 'This identity cannot be transferred')
    }
    if (typeof input.recipientHandle !== 'string' || !input.recipientHandle.trim()) {
      throw domainError('VALIDATION_FAILED', 'recipientHandle is required')
    }
    const recipientHandle = canonicalHandle(input.recipientHandle)
    const recipientProfile = await this.db
      .selectFrom('profiles')
      .innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .select(['profiles.actor_id as actor_id', 'actors.account_id as account_id'])
      .where(sql`lower(profiles.handle)`, '=', recipientHandle)
      .where('profiles.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!recipientProfile?.account_id) throw domainError('NOT_FOUND', 'Recipient not found')
    if (recipientProfile.account_id === accountId) throw domainError('VALIDATION_FAILED', 'You cannot transfer an identity to yourself')
    const recipient = await loadAccount(this.db, recipientProfile.account_id)
    assertEligibleParty(recipient, 'receiving')

    const pending = await this.db
      .selectFrom('greenfield_identity_transfers')
      .select('transfer_id')
      .where('actor_id', '=', actorId)
      .where('state', '=', 'pending')
      .executeTakeFirst()
    if (pending) throw domainError('CONFLICT', 'This identity already has a pending transfer')

    const now = new Date()
    const summary = await this.summaryForActor(this.db, actorId)
    const transferId = `transfer-${randomUUID()}`
    try {
      await this.db
        .insertInto('greenfield_identity_transfers')
        .values({
          transfer_id: transferId,
          actor_id: actorId,
          from_account_id: accountId,
          to_account_id: recipientProfile.account_id,
          state: 'pending',
          summary: summary as never,
          moved_summary: null,
          expires_at: new Date(now.getTime() + IDENTITY_TRANSFER_TTL_MS),
          created_at: now,
          updated_at: now,
          completed_at: null,
        })
        .execute()
    } catch (error: unknown) {
      // The partial unique index is the authoritative guard against races.
      if (error && typeof error === 'object' && 'code' in error && (error as {code?: string}).code === '23505') {
        throw domainError('CONFLICT', 'This identity already has a pending transfer')
      }
      throw error
    }
    const row = await this.db.selectFrom('greenfield_identity_transfers').selectAll().where('transfer_id', '=', transferId).executeTakeFirstOrThrow()
    return this.transferDto(row as never)
  }

  async listTransfers(accountId: string, direction: 'all' | 'incoming' | 'outgoing') {
    let query = this.db.selectFrom('greenfield_identity_transfers').selectAll().orderBy('created_at', 'desc').limit(100)
    if (direction === 'incoming') query = query.where('to_account_id', '=', accountId)
    else if (direction === 'outgoing') query = query.where('from_account_id', '=', accountId)
    else query = query.where(({or, eb}) => or([eb('from_account_id', '=', accountId), eb('to_account_id', '=', accountId)]))
    const rows = await query.execute()
    for (const row of rows) {
      if (row.state === 'pending' && row.expires_at.getTime() <= Date.now()) await this.expireIfDue(row.transfer_id)
    }
    const fresh = rows.length ? await this.db.selectFrom('greenfield_identity_transfers').selectAll().where('transfer_id', 'in', rows.map(r => r.transfer_id)).orderBy('created_at', 'desc').execute() : []
    return {transfers: await Promise.all(fresh.map(row => this.transferDto(row as never)))}
  }

  private async loadTransfer(transferId: string) {
    const row = await this.db.selectFrom('greenfield_identity_transfers').selectAll().where('transfer_id', '=', transferId).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Transfer not found')
    return row
  }

  async declineTransfer(accountId: string, transferId: string) {
    await this.expireIfDue(transferId)
    const row = await this.loadTransfer(transferId)
    if (row.to_account_id !== accountId) throw domainError('NOT_FOUND', 'Transfer not found')
    if (row.state === 'expired') throw domainError('CONFLICT', 'This transfer has expired')
    if (row.state !== 'pending') throw domainError('CONFLICT', 'This transfer is already closed')
    await this.db
      .updateTable('greenfield_identity_transfers')
      .set({state: 'declined', updated_at: new Date(), completed_at: new Date()})
      .where('transfer_id', '=', transferId)
      .where('state', '=', 'pending')
      .execute()
    return this.transferDto((await this.loadTransfer(transferId)) as never)
  }

  async cancelTransfer(accountId: string, transferId: string) {
    await this.expireIfDue(transferId)
    const row = await this.loadTransfer(transferId)
    if (row.from_account_id !== accountId) throw domainError('NOT_FOUND', 'Transfer not found')
    if (row.state === 'expired') throw domainError('CONFLICT', 'This transfer has expired')
    if (row.state !== 'pending') throw domainError('CONFLICT', 'This transfer is already closed')
    await this.db
      .updateTable('greenfield_identity_transfers')
      .set({state: 'cancelled', updated_at: new Date(), completed_at: new Date()})
      .where('transfer_id', '=', transferId)
      .where('state', '=', 'pending')
      .execute()
    return this.transferDto((await this.loadTransfer(transferId)) as never)
  }

  /**
   * Accept executes design section 5 in one transaction: lock rows,
   * re-verify state/expiry/ownership/recipient status, flip the actor and
   * the broadcast-channel owner copy, re-evaluate badges, store the deed's
   * moved_summary, mark accepted. Signing authorizations are never read
   * or written here — they stay with the seller and are named in notMoved.
   */
  async acceptTransfer(accountId: string, transferId: string) {
    // Lazy expiry first (outside the transaction, so the expired marking
    // is not rolled back when the accept then conflicts).
    await this.expireIfDue(transferId)
    const outcome = await this.db.transaction().execute(async trx => {
      const transfer = await trx
        .selectFrom('greenfield_identity_transfers')
        .selectAll()
        .where('transfer_id', '=', transferId)
        .forUpdate()
        .executeTakeFirst()
      if (!transfer || transfer.to_account_id !== accountId) throw domainError('NOT_FOUND', 'Transfer not found')
      if (transfer.state === 'pending' && transfer.expires_at.getTime() <= Date.now()) {
        throw domainError('CONFLICT', 'This transfer has expired')
      }
      if (transfer.state !== 'pending') throw domainError('CONFLICT', 'This transfer is already closed')

      const actor = await trx
        .selectFrom('actors')
        .selectAll()
        .where('id', '=', transfer.actor_id)
        .forUpdate()
        .executeTakeFirst()
      if (!actor || actor.deleted_at) throw domainError('NOT_FOUND', 'Identity not found')
      if (actor.account_id !== transfer.from_account_id) throw domainError('CONFLICT', 'The identity is no longer owned by the sender')
      if (!isTransferableActor(actor)) throw domainError('FORBIDDEN', 'This identity cannot be transferred')

      const [sender, recipient] = await Promise.all([
        trx.selectFrom('greenfield_accounts').select(['account_id', 'status', 'date_of_birth', 'primary_handle']).where('account_id', '=', transfer.from_account_id).executeTakeFirstOrThrow(),
        trx.selectFrom('greenfield_accounts').select(['account_id', 'status', 'date_of_birth', 'primary_handle']).where('account_id', '=', transfer.to_account_id).executeTakeFirstOrThrow(),
      ])
      assertEligibleParty(sender as AccountRow, 'sending')
      assertEligibleParty(recipient as AccountRow, 'receiving')

      const now = new Date()
      await trx
        .updateTable('actors')
        .set({account_id: transfer.to_account_id, updated_at: now, version: actor.version + 1})
        .where('id', '=', actor.id)
        .execute()
      await trx
        .updateTable('greenfield_broadcast_channels')
        .set({owner_account_id: transfer.to_account_id, updated_at: now})
        .where('owner_actor_id', '=', actor.id)
        .execute()

      // Company Pages section 4.2: inside the same transaction, the
      // page's roles are deleted (recorded in the deed below), pending
      // affiliation invites are cancelled, and active affiliations
      // survive untouched.
      const pageEffects = await applyPageTransferEffects(trx as unknown as ModulaDb, actor.id)

      // Badge re-evaluation (section 5 step 5): the seller's CEO basis may
      // be gone, the buyer is evaluated, and the identity's own earned
      // badges are re-checked against its (moved) facts.
      await evaluateBadgesAfterOwnershipChange(trx as unknown as ModulaDb, actor.id, [transfer.from_account_id, transfer.to_account_id])

      const movedSummary = await this.summaryForActor(trx as unknown as ModulaDb, actor.id, pageEffects)
      await trx
        .updateTable('greenfield_identity_transfers')
        .set({state: 'accepted', moved_summary: movedSummary as never, updated_at: now, completed_at: now})
        .where('transfer_id', '=', transferId)
        .execute()
      return {actorId: actor.id}
    })
    invalidatePublicIdentity([outcome.actorId])
    const row = await this.loadTransfer(transferId)
    return this.transferDto(row as never)
  }

  // ------------------------------------------------- publishers (section 5a)

  async attachPublisherToIdentity(accountId: string, actorId: string, input: {publisherId?: unknown}) {
    const publisherId = typeof input.publisherId === 'string' ? input.publisherId : ''
    if (!publisherId) throw domainError('VALIDATION_FAILED', 'publisherId is required')
    const actor = await this.db.selectFrom('actors').selectAll().where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor || actor.account_id !== accountId) throw domainError('NOT_FOUND', 'Identity not found')
    const owner = await this.db
      .selectFrom('greenfield_publisher_owners')
      .selectAll()
      .where('publisher_id', '=', publisherId)
      .where('owner_type', '=', 'ACCOUNT')
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!owner) throw domainError('NOT_FOUND', 'Publisher not found among your account-owned publishers')
    await this.db
      .updateTable('greenfield_publisher_owners')
      .set({owner_type: 'IDENTITY', account_id: null, actor_id: actorId})
      .where('publisher_owner_id', '=', owner.publisher_owner_id)
      .execute()
    return {publisherId, ownerType: 'IDENTITY', actorId}
  }

  async detachPublisherFromIdentity(accountId: string, actorId: string, input: {publisherId?: unknown}) {
    const publisherId = typeof input.publisherId === 'string' ? input.publisherId : ''
    if (!publisherId) throw domainError('VALIDATION_FAILED', 'publisherId is required')
    const actor = await this.db.selectFrom('actors').selectAll().where('id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!actor || actor.account_id !== accountId) throw domainError('NOT_FOUND', 'Identity not found')
    const owner = await this.db
      .selectFrom('greenfield_publisher_owners')
      .selectAll()
      .where('publisher_id', '=', publisherId)
      .where('owner_type', '=', 'IDENTITY')
      .where('actor_id', '=', actorId)
      .executeTakeFirst()
    if (!owner) throw domainError('NOT_FOUND', 'Publisher is not registered to this identity')
    await this.db
      .updateTable('greenfield_publisher_owners')
      .set({owner_type: 'ACCOUNT', account_id: accountId, actor_id: null})
      .where('publisher_owner_id', '=', owner.publisher_owner_id)
      .execute()
    return {publisherId, ownerType: 'ACCOUNT', accountId}
  }
}
