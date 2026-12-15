import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'

/**
 * Profile badges (Identity Transfer + Badges design section 7).
 *
 * Badges are actor-keyed identity facts, distinct from the P19 verification
 * tiers in src/premium/badges.ts (those are account-keyed and populate the
 * profile DTO's publicIdentity block; this system populates the additive
 * `badges` array and never touches that block).
 *
 * Earned badges are recomputed from facts by evaluateBadgesForActor, which
 * is idempotent: hooks call it on fact changes (follow/unfollow writes,
 * identity create/transfer, verification state changes) and a missed hook
 * self-heals on the next evaluation. Granted badges (founder, builder)
 * exist only through grantBadge, which the routes gate on the grantor.
 */

export const INFLUENCER_AWARD_FOLLOWERS = 10_000
export const INFLUENCER_REVOKE_BELOW_FOLLOWERS = 9_000

/**
 * Find 196 claim display: the real migration 168 record, and only that.
 * description is the definition's current criteria (there is no award-time
 * snapshot), awardedAt is the award row's time, and expiresAt is null
 * because no expiry column exists -- never an invented date or a promise
 * that the badge cannot end. status is the stored record state; earned
 * evaluation runs on fact-change hooks, so this read does not re-check or
 * write anything. Internal grantor, evidence and basis columns are not
 * published. This is a Modula badge record, not identity verification.
 */
export type ProfileBadgeDto = {
  id: string
  label: string
  icon: string
  kind: 'granted' | 'earned'
  description: string
  awardedAt: string
  issuerLabel: 'Modula'
  status: 'active'
  expiresAt: null
}

type Db = ModulaDb

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/** Active badge DTOs for one actor, in definition order. */
export async function identityBadgesForActor(db: Db, actorId: string): Promise<ProfileBadgeDto[]> {
  const map = await identityBadgesForActors(db, [actorId])
  return map.get(actorId) ?? []
}

/** Batched active badge DTOs keyed by actor id (profile DTO population). */
export async function identityBadgesForActors(db: Db, actorIds: string[]): Promise<Map<string, ProfileBadgeDto[]>> {
  const ids = [...new Set(actorIds.filter(Boolean))]
  const result = new Map<string, ProfileBadgeDto[]>()
  if (ids.length === 0) return result
  const rows = await db
    .selectFrom('greenfield_identity_badges')
    .innerJoin('greenfield_badge_definitions', 'greenfield_badge_definitions.badge_id', 'greenfield_identity_badges.badge_id')
    .select([
      'greenfield_identity_badges.subject_actor_id as actor_id',
      'greenfield_badge_definitions.badge_id',
      'greenfield_badge_definitions.label',
      'greenfield_badge_definitions.icon',
      'greenfield_badge_definitions.kind',
      'greenfield_badge_definitions.description',
      'greenfield_identity_badges.awarded_at',
    ])
    .where('greenfield_identity_badges.subject_actor_id', 'in', ids)
    .where('greenfield_identity_badges.state', '=', 'active')
    .where('greenfield_badge_definitions.active', '=', true)
    .orderBy('greenfield_badge_definitions.badge_id', 'asc')
    .execute()
  for (const row of rows) {
    const list = result.get(row.actor_id) ?? []
    list.push({
      id: row.badge_id,
      label: row.label,
      icon: row.icon,
      kind: row.kind as 'granted' | 'earned',
      description: row.description,
      awardedAt: new Date(row.awarded_at).toISOString(),
      // True for every row that can exist today: definitions are seeded by
      // the platform migration (the API role has only SELECT on them) and
      // grants are gated to platform grantors. There is no issuer registry
      // and no third-party issuer to name.
      issuerLabel: 'Modula',
      status: 'active',
      expiresAt: null,
    })
    result.set(row.actor_id, list)
  }
  return result
}

async function activeBadgeRow(db: Db, subjectActorId: string, badgeId: string) {
  return db
    .selectFrom('greenfield_identity_badges')
    .selectAll()
    .where('subject_actor_id', '=', subjectActorId)
    .where('badge_id', '=', badgeId)
    .where('state', '=', 'active')
    .executeTakeFirst()
}

async function awardBadge(
  db: Db,
  input: {subjectActorId: string; badgeId: string; source: 'grant' | 'earned'; basisActorId?: string | null; grantedByAccountId?: string | null; evidence: Record<string, unknown>},
): Promise<void> {
  const existing = await activeBadgeRow(db, input.subjectActorId, input.badgeId)
  if (existing) {
    // Earned re-evaluation refreshes the evidence snapshot in place.
    if (input.source === 'earned') {
      await db
        .updateTable('greenfield_identity_badges')
        .set({evidence: input.evidence as never, basis_actor_id: input.basisActorId ?? existing.basis_actor_id, updated_at: new Date()})
        .where('badge_row_id', '=', existing.badge_row_id)
        .execute()
    }
    return
  }
  const now = new Date()
  await db
    .insertInto('greenfield_identity_badges')
    .values({
      badge_row_id: `badge-${randomUUID()}`,
      subject_actor_id: input.subjectActorId,
      badge_id: input.badgeId,
      state: 'active',
      source: input.source,
      basis_actor_id: input.basisActorId ?? null,
      granted_by_account_id: input.grantedByAccountId ?? null,
      evidence: input.evidence as never,
      awarded_at: now,
      revoked_at: null,
      revoke_reason: null,
      revision: 1,
      created_at: now,
      updated_at: now,
    })
    .execute()
}

async function revokeBadgeRow(db: Db, row: {badge_row_id: string; revision: number}, reason: string): Promise<void> {
  const now = new Date()
  await db
    .updateTable('greenfield_identity_badges')
    .set({state: 'revoked', revoked_at: now, revoke_reason: reason, updated_at: now, revision: row.revision + 1})
    .where('badge_row_id', '=', row.badge_row_id)
    .where('state', '=', 'active')
    .execute()
}

/** Grant a granted-kind badge. Grantor authorisation is the caller's job. */
export async function grantBadge(
  db: Db,
  input: {subjectActorId: string; badgeId: string; grantedByAccountId: string; evidence?: Record<string, unknown>},
): Promise<ProfileBadgeDto[]> {
  const definition = await db
    .selectFrom('greenfield_badge_definitions')
    .selectAll()
    .where('badge_id', '=', input.badgeId)
    .where('active', '=', true)
    .executeTakeFirst()
  if (!definition) throw domainError('NOT_FOUND', 'Badge not found')
  if (definition.kind !== 'granted') throw domainError('VALIDATION_FAILED', 'This badge is earned, not granted')
  const subject = await db.selectFrom('actors').select('id').where('id', '=', input.subjectActorId).where('deleted_at', 'is', null).executeTakeFirst()
  if (!subject) throw domainError('NOT_FOUND', 'Identity not found')
  await awardBadge(db, {
    subjectActorId: input.subjectActorId,
    badgeId: input.badgeId,
    source: 'grant',
    grantedByAccountId: input.grantedByAccountId,
    evidence: input.evidence ?? {},
  })
  return identityBadgesForActor(db, input.subjectActorId)
}

/** Revoke an active badge (grant or earned) with a recorded reason. */
export async function revokeBadge(
  db: Db,
  input: {subjectActorId: string; badgeId: string; reason: string},
): Promise<ProfileBadgeDto[]> {
  const row = await activeBadgeRow(db, input.subjectActorId, input.badgeId)
  if (!row) throw domainError('NOT_FOUND', 'No active badge to revoke')
  await revokeBadgeRow(db, row, input.reason)
  return identityBadgesForActor(db, input.subjectActorId)
}

/**
 * Whether an account currently holds an active P19 organisation
 * verification: a verified greenfield_verification_statuses row of type
 * organization (not past its reverification due date), where a
 * trusted-verifier-sourced row additionally needs a live grant — the same
 * rule the public projection in src/premium/badges.ts applies.
 */
export async function accountHasOrganisationVerification(db: Db, accountId: string): Promise<boolean> {
  const now = new Date()
  const row = await db
    .selectFrom('greenfield_verification_statuses')
    .selectAll()
    .where('account_id', '=', accountId)
    .where('state', '=', 'verified')
    .where('verification_type', '=', 'organization')
    .executeTakeFirst()
  if (!row) return false
  if (row.reverification_due_at && row.reverification_due_at.getTime() <= now.getTime()) return false
  if (row.verified_via === 'trusted_verifier') {
    const grant = await db
      .selectFrom('greenfield_trusted_verifications')
      .select('verification_id')
      .where('account_id', '=', accountId)
      .where('verification_type', '=', 'organization')
      .where('state', '=', 'active')
      .where(({or, eb}) => or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
      .executeTakeFirst()
    if (!grant) return false
  }
  return true
}

async function followerCount(db: Db, actorId: string): Promise<number> {
  const row = await db
    .selectFrom('follows')
    .select(sql<number>`count(*)::int`.as('count'))
    .where('followed_actor_id', '=', actorId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row?.count ?? 0
}

/**
 * Recompute the earned badges for one actor from current facts.
 * Idempotent; safe to call from any hook or transaction (pass a trx as db).
 *
 * - influencer: subject = basis = the actor itself; awarded at >= 10,000
 *   followers, revoked below 9,000 (hysteresis, design section 7).
 * - ceo: when the actor is an account's primary personal actor, the
 *   subject earns CEO for each verified organisation identity the account
 *   owns; the badge's basis is that organisation identity. Losing the
 *   basis (transfer, or verification no longer held) revokes it.
 */
export async function evaluateBadgesForActor(db: Db, actorId: string): Promise<void> {
  const actor = await db
    .selectFrom('actors')
    .selectAll()
    .where('id', '=', actorId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!actor) return

  // Influencer (earned by the identity itself).
  const followers = await followerCount(db, actorId)
  const influencer = await activeBadgeRow(db, actorId, 'influencer')
  if (followers >= INFLUENCER_AWARD_FOLLOWERS) {
    await awardBadge(db, {subjectActorId: actorId, badgeId: 'influencer', source: 'earned', basisActorId: actorId, evidence: {followers}})
  } else if (influencer && followers < INFLUENCER_REVOKE_BELOW_FOLLOWERS) {
    await revokeBadgeRow(db, influencer, 'follower_count_below_threshold')
  }

  // CEO (earned by the primary personal actor of an account that owns a
  // verified organisation identity).
  if (actor.account_id && actorId === `actor-${actor.account_id}`) {
    const accountId = actor.account_id
    const verified = await accountHasOrganisationVerification(db, accountId)
    const organisations = await db
      .selectFrom('actors')
      .select('id')
      .where('account_id', '=', accountId)
      .where('kind', '=', 'organisation')
      .where('deleted_at', 'is', null)
      .execute()
    const basisIds = new Set(verified ? organisations.map(row => row.id) : [])
    const activeCeo = await db
      .selectFrom('greenfield_identity_badges')
      .selectAll()
      .where('subject_actor_id', '=', actorId)
      .where('badge_id', '=', 'ceo')
      .where('state', '=', 'active')
      .execute()
    for (const row of activeCeo) {
      if (!row.basis_actor_id || !basisIds.has(row.basis_actor_id)) {
        await revokeBadgeRow(db, row, 'organisation_basis_gone')
      }
    }
    for (const basisId of basisIds) {
      if (!activeCeo.some(row => row.basis_actor_id === basisId)) {
        await awardBadge(db, {subjectActorId: actorId, badgeId: 'ceo', source: 'earned', basisActorId: basisId, evidence: {organisationActorId: basisId}})
      }
    }
  }
}

/**
 * Re-evaluate every badge whose facts an ownership change may have moved:
 * the transferred identity itself, plus the primary personal actors of both
 * accounts (CEO basis changes hands with the identity).
 */
export async function evaluateBadgesAfterOwnershipChange(db: Db, actorId: string, accountIds: Array<string | null | undefined>): Promise<void> {
  await evaluateBadgesForActor(db, actorId)
  for (const accountId of new Set(accountIds.filter(Boolean) as string[])) {
    await evaluateBadgesForActor(db, `actor-${accountId}`)
  }
}
