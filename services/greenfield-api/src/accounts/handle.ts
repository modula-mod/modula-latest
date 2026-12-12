import {sql} from 'kysely'
import type {ModulaDb} from '../database/client.js'

/**
 * The one handle namespace (Handle Marketplace v1 design, 2026-12-11,
 * Part 2.2). Before this module grew a resolver, availability saw only
 * greenfield_handles + the reserved tables: a company-page handle showed
 * "available" and then 500'd mid-transaction, a bot handle could be
 * claimed by a person, a bot could be called `admin`, and every released
 * handle advertised itself as free while its primary key made it
 * permanently unclaimable.
 *
 * `resolveHandle` is now the single answer every claim path and every
 * checker uses — registration, handle change, secondary identity, bot
 * creation, the signed-in check, the watchlist and public availability.
 * Claiming additionally takes a per-handle advisory transaction lock and
 * re-resolves inside it, which closes the cross-table race without a
 * schema upheaval; the unique indexes stay as backstops and their
 * violations map to CONFLICT, never 500.
 *
 * Precedence: invalid > claimed > blocked > reserved > available.
 * Claimed beats blocked/reserved because it is the fact on the ground —
 * a pre-existing holder is never told their name is "blocked", and
 * seeding a new reserved word never silently steals a claimed handle.
 * The resolution carries NO owner identity: not account id, not kind
 * (person/page/bot), not since-when. The only exception is `isCurrent`
 * for the caller's own primary handle.
 */

/** 3–30 chars, lowercase, letters/numbers/single separators, no leading/trailing/consecutive separators. */
const HANDLE = /^[a-z0-9](?:[a-z0-9]|[._-](?![._-])){1,28}[a-z0-9]$|^[a-z0-9]{3}$/

/**
 * DEFAULTS FLAGGED FOR ANDREI (design 2.9.1): 90-day hold on a released
 * handle (matching the relocation alias proposal; only the previous
 * holder may reclaim inside it) and a 30-day cooldown between handle
 * changes, first change after signup exempt. Both are the design's
 * recommended numbers, not yet his confirmed ones.
 */
export const HANDLE_RELEASE_HOLD_DAYS = 90
export const HANDLE_CHANGE_COOLDOWN_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export type HandleStatus = 'invalid' | 'claimed' | 'blocked' | 'reserved' | 'available'
export type HandleReasonCode =
  | 'too_short'
  | 'too_long'
  | 'bad_characters'
  | 'bad_separators'
  | 'not_allowed'
  | 'system'
  | 'recently_released'

export type HandleResolution = {
  handle: string
  status: HandleStatus
  reasonCode?: HandleReasonCode
  isCurrent?: boolean
}

export function canonicalHandle(value: string): string {
  return value.trim().toLowerCase()
}

/** Why a string is not a handle, or null when it is one. Same rule validateHandle always enforced, split into stable codes. */
export function handleInvalidReason(value: string): 'too_short' | 'too_long' | 'bad_characters' | 'bad_separators' | null {
  const handle = canonicalHandle(value)
  if (handle.length < 3) return 'too_short'
  if (handle.length > 30) return 'too_long'
  if (!/^[a-z0-9._-]+$/.test(handle)) return 'bad_characters'
  if (!HANDLE.test(handle)) return 'bad_separators'
  return null
}

export function validateHandle(value: string): string {
  const handle = canonicalHandle(value)
  if (handleInvalidReason(handle) !== null) {
    throw Object.assign(
      new Error('Handle must be 3–30 lowercase characters with letters, numbers, and single separators'),
      {code: 'VALIDATION_FAILED'},
    )
  }
  return handle
}

/**
 * Blocked policy matching only (design 2.3): separators removed, simple
 * leet map. Never used for identity — `m0dula` and `modula` are different
 * strings that collide here on purpose, for the impersonation rules.
 */
const LEET: Record<string, string> = {'0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't'}
export function policyNormaliseHandle(handle: string): string {
  return handle.replace(/[._-]/g, '').split('').map(ch => LEET[ch] ?? ch).join('')
}

const BRAND_TERMS = ['modula', 'moliboo', 'greenfield'] as const
const OFFICIAL_TERMS = ['official', 'support', 'staff', 'security', 'admin', 'team', 'help', 'verified', 'payments', 'billing'] as const

/**
 * Code-versioned blocked patterns. Deliberately narrow: a brand compound
 * needs an official-sounding term too (`modulafan` stays available), and
 * a leet/separator variant must normalise to exactly a reserved word
 * without being that word (the word itself resolves `reserved`, not
 * blocked). Distance-1/2 similarity is NOT blocked — it stays with the
 * post-hoc impersonation alerts, and blocking it would turn the checker
 * into an oracle for who is verified.
 */
export function blockedByPattern(handle: string, reservedWords: ReadonlySet<string>): boolean {
  const normalised = policyNormaliseHandle(handle)
  if (BRAND_TERMS.some(brand => normalised.includes(brand)) && OFFICIAL_TERMS.some(term => normalised.includes(term))) {
    return true
  }
  if (!reservedWords.has(handle)) {
    for (const word of reservedWords) {
      if (policyNormaliseHandle(word) === normalised) return true
    }
  }
  return false
}

async function reservedWords(db: ModulaDb): Promise<Set<string>> {
  const [registry, legacy] = await Promise.all([
    db
      .selectFrom('greenfield_reserved_identifiers')
      .select('identifier')
      .where(sql<boolean>`'handle' = ANY(applies_to)`)
      .execute(),
    db.selectFrom('greenfield_reserved_handles').select('handle').execute(),
  ])
  return new Set([...registry.map(row => row.identifier), ...legacy.map(row => row.handle)])
}

export type ResolveHandleOptions = {
  /** The caller, when signed in: enables `isCurrent` and excludes their own verified handle from the variant rule. */
  forAccountId?: string | null
  /**
   * True only where the caller could actually reclaim their own released
   * handle (handle change, and the checker that feeds it). Registration,
   * secondary identities and bots never reclaim a held primary handle.
   */
  allowOwnReclaim?: boolean
  now?: Date
}

export async function resolveHandle(db: ModulaDb, raw: string, options: ResolveHandleOptions = {}): Promise<HandleResolution> {
  const handle = canonicalHandle(raw)
  const invalid = handleInvalidReason(handle)
  if (invalid) return {handle, status: 'invalid', reasonCode: invalid}
  const now = options.now ?? new Date()
  const forAccountId = options.forAccountId ?? null

  const [primaryRow, profile, bot, blockedRow, reserved, caller] = await Promise.all([
    db.selectFrom('greenfield_handles').selectAll().where('handle', '=', handle).executeTakeFirst(),
    db
      .selectFrom('profiles')
      .select('id')
      .where(sql`lower(handle)`, '=', handle)
      .where('deleted_at', 'is', null)
      .executeTakeFirst(),
    // Any bot status: a suspended bot's name is not free.
    db.selectFrom('greenfield_bots').select('bot_id').where(sql`lower(handle)`, '=', handle).executeTakeFirst(),
    db.selectFrom('greenfield_blocked_handles').select('handle').where('handle', '=', handle).executeTakeFirst(),
    reservedWords(db),
    forAccountId
      ? db.selectFrom('greenfield_accounts').select('primary_handle').where('account_id', '=', forAccountId).executeTakeFirst()
      : Promise.resolve(undefined),
  ])

  if (primaryRow?.status === 'active' || profile || bot) {
    return {handle, status: 'claimed', ...(caller?.primary_handle === handle ? {isCurrent: true} : {})}
  }

  if (blockedRow || blockedByPattern(handle, reserved)) {
    return {handle, status: 'blocked', reasonCode: 'not_allowed'}
  }
  // Separator-normalised equality with a VERIFIED account's claimed
  // primary handle (`nova.modula` vs a verified `novamodula`). Exact
  // equality already resolved claimed above; the caller's own verified
  // handle never blocks the caller.
  const separatorNormalised = handle.replace(/[._-]/g, '')
  let verifiedVariant = db
    .selectFrom('greenfield_verification_statuses')
    .innerJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'greenfield_verification_statuses.account_id')
    .select('greenfield_accounts.account_id as account_id')
    .where('greenfield_verification_statuses.state', '=', 'verified')
    .where(sql<boolean>`regexp_replace(lower(greenfield_accounts.primary_handle), '[._-]', '', 'g') = ${separatorNormalised}`)
    .where('greenfield_accounts.primary_handle', '<>', handle)
  if (forAccountId) verifiedVariant = verifiedVariant.where('greenfield_accounts.account_id', '<>', forAccountId)
  if (await verifiedVariant.executeTakeFirst()) {
    return {handle, status: 'blocked', reasonCode: 'not_allowed'}
  }

  if (reserved.has(handle) || primaryRow?.status === 'reserved') {
    return {handle, status: 'reserved', reasonCode: 'system'}
  }
  if (primaryRow?.status === 'released' && primaryRow.hold_until && primaryRow.hold_until > now) {
    const ownReclaim = options.allowOwnReclaim === true && forAccountId !== null && primaryRow.account_id === forAccountId
    // No date is ever disclosed for somebody else's hold.
    if (!ownReclaim) return {handle, status: 'reserved', reasonCode: 'recently_released'}
  }
  return {handle, status: 'available'}
}

/**
 * Claim-path gate on the resolver. The error is deliberately generic:
 * a claim refusal never reveals which list, rule or owner said no.
 */
export async function assertHandleAvailable(db: ModulaDb, value: string, options: ResolveHandleOptions = {}): Promise<string> {
  const handle = validateHandle(value)
  const resolution = await resolveHandle(db, handle, options)
  if (resolution.status !== 'available') {
    throw Object.assign(new Error('Handle is unavailable'), {code: 'CONFLICT'})
  }
  return handle
}

/**
 * The one lock across all claim paths (design 2.2). Must run inside the
 * same transaction as the write; re-resolve after taking it.
 */
export async function lockHandleForClaim(db: ModulaDb, handle: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'handle:' + handle}, 0))`.execute(db)
}

export function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as {code?: string}).code === '23505')
}

/** A unique-index backstop firing is a clean conflict, never a 500. */
export function handleConflict(): Error {
  return Object.assign(new Error('Handle is unavailable'), {code: 'CONFLICT'})
}

/**
 * Write the primary-handle row for a claim already locked and resolved
 * available: a released row (hold expired, or the previous holder
 * reclaiming) is updated to the new account — the history table
 * preserves the past — anything else is a fresh insert.
 */
export async function claimPrimaryHandleRow(db: ModulaDb, handle: string, accountId: string, now: Date): Promise<void> {
  const existing = await db.selectFrom('greenfield_handles').select(['handle', 'status']).where('handle', '=', handle).executeTakeFirst()
  if (existing?.status === 'released') {
    await db
      .updateTable('greenfield_handles')
      .set({account_id: accountId, status: 'active', created_at: now, released_at: null, hold_until: null})
      .where('handle', '=', handle)
      .execute()
    return
  }
  await db
    .insertInto('greenfield_handles')
    .values({handle, account_id: accountId, status: 'active', created_at: now, released_at: null, hold_until: null})
    .execute()
}

export function releaseHoldUntil(now: Date): Date {
  return new Date(now.getTime() + HANDLE_RELEASE_HOLD_DAYS * DAY_MS)
}

/**
 * When this account may next change its handle, or null when it may
 * change now. The first change after signup is exempt (people fix
 * typos): with no `changed` history row there is no cooldown at all.
 */
export async function handleChangeNextAllowedAt(db: ModulaDb, accountId: string, now = new Date()): Promise<Date | null> {
  const latest = await db
    .selectFrom('greenfield_handle_history')
    .select('created_at')
    .where('account_id', '=', accountId)
    .where('action', '=', 'changed')
    .orderBy('created_at', 'desc')
    .executeTakeFirst()
  if (!latest) return null
  const next = new Date(latest.created_at.getTime() + HANDLE_CHANGE_COOLDOWN_DAYS * DAY_MS)
  return next > now ? next : null
}
