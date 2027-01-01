import {sql} from 'kysely'
import {resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'

/**
 * Find 500 — a locked space that truly stops, not merely hides.
 *
 * What the server really enforces:
 * - A space starts locked. While locked (including an unlock window
 *   that has run out — expiry is computed on every read, never left to
 *   a sweeper) the API returns neither the label nor the module
 *   membership, and every membership change is refused.
 * - Unlocking needs recent step-up authentication at the route
 *   ('locked_space_unlock') and opens a short server-side window;
 *   locking is immediate and needs no step-up, because stopping must
 *   never be harder than starting.
 * - The push worker suppresses (does not defer, so nothing arrives
 *   later out of context) deliveries whose data tags a member module
 *   or the space itself while it is locked.
 *
 * What this deliberately does NOT claim: OS-level invisibility.
 * Modula runs inside an operating system it does not control, so the
 * app, its storage and its existence remain visible to that system.
 * Every response carries osInvisibility: false so no client can
 * honestly render a stronger promise. Module data is not copied,
 * moved or re-encrypted here; isolated local stores, keys and backup
 * exclusion are client/platform work that does not exist yet, and the
 * contract says so rather than faking them.
 */

export const LOCKED_SPACE_UNLOCK_WINDOW_MS = 15 * 60_000
export const LOCKED_SPACE_MAX_PER_ACCOUNT = 10
export const LOCKED_SPACE_MAX_MODULES = 100

export const LOCKED_SPACE_CAPABILITIES = {
  osInvisibility: false,
  serverEnforcedLock: true,
  scope: 'session_and_module_routes',
  sessionBound: true,
  encryptedStorage: false,
  stepUpUnlock: true,
  pushSuppressionForTaggedDeliveries: true,
  isolatedLocalStores: false,
  backupExclusion: false,
} as const

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export type LockedSpaceRow = {
  space_id: string
  account_id: string
  label: string
  state: 'locked' | 'unlocked'
  unlocked_until: Date | null
  unlocked_session_id: string | null
  locked_at: Date
  created_at: Date
  updated_at: Date
}

/** Effective state: an expired unlock window is locked, sweeper or not. */
export function isSpaceLocked(row: Pick<LockedSpaceRow, 'state' | 'unlocked_until'>, now = new Date()): boolean {
  if (row.state !== 'unlocked') return true
  return !row.unlocked_until || row.unlocked_until.getTime() <= now.getTime()
}

export function cleanSpaceLabel(value: unknown): string {
  if (typeof value !== 'string') fail('VALIDATION_FAILED', 'A label is required')
  const label = value.trim()
  if (label.length < 1 || label.length > 80) fail('VALIDATION_FAILED', 'Label must be 1 to 80 characters')
  return label
}

export function cleanModuleId(value: unknown): string {
  if (typeof value !== 'string') fail('VALIDATION_FAILED', 'A module id is required')
  const moduleId = value.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(moduleId)) fail('VALIDATION_FAILED', 'Module id is not valid')
  return resolveCanonicalModuleId(moduleId)
}

// The caller authenticates the session. A space never lends its window to another device.
export async function lockedModule(db: ModulaDb, accountId: string, sessionId: string, moduleId: string) {
  const row = await db.selectFrom('greenfield_locked_space_modules as m')
    .innerJoin('greenfield_locked_spaces as s', 's.space_id', 'm.space_id')
    .select(['s.state', 's.unlocked_until', 's.unlocked_session_id'])
    .where('m.account_id', '=', accountId).where('m.module_id', '=', resolveCanonicalModuleId(moduleId))
    .executeTakeFirst()
  return Boolean(row && (row.unlocked_session_id !== sessionId || isSpaceLocked(row)))
}

export class LockedSpacesService {
  constructor(private readonly db: ModulaDb, private readonly sessionId: string) {}

  private locked(row: LockedSpaceRow, now: Date) {
    return row.unlocked_session_id !== this.sessionId || isSpaceLocked(row, now)
  }

  // Serialise membership, ownership and state checks with every update on this account.
  private change<T>(accountId: string, fn: (service: LockedSpacesService) => Promise<T>) {
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('locked-space'), hashtext(${accountId}))`.execute(trx)
      return fn(new LockedSpacesService(trx, this.sessionId))
    })
  }

  private async requireVisibleMembership(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_locked_spaces').selectAll()
      .where('account_id', '=', accountId).execute()
    if (rows.some(row => this.locked(row, new Date()))) fail('FORBIDDEN', 'Unlock your spaces before assigning modules')
  }

  private present(row: LockedSpaceRow, now: Date, modules?: string[]) {
    const locked = this.locked(row, now)
    return {
      spaceId: row.space_id,
      // The label is content too: a locked space does not say what it is.
      label: locked ? null : row.label,
      locked,
      unlockedUntil: locked ? null : row.unlocked_until?.toISOString() ?? null,
      modules: locked ? null : modules ?? null,
      createdAt: row.created_at.toISOString(),
      capabilities: LOCKED_SPACE_CAPABILITIES,
    }
  }

  private async owned(accountId: string, spaceId: string): Promise<LockedSpaceRow> {
    const row = await this.db.selectFrom('greenfield_locked_spaces').selectAll()
      .where('space_id', '=', spaceId).where('account_id', '=', accountId).executeTakeFirst()
    // Another identity's space is indistinguishable from no space.
    if (!row) fail('NOT_FOUND', 'Locked space not found')
    return row as LockedSpaceRow
  }

  private async modules(spaceId: string): Promise<string[]> {
    const rows = await this.db.selectFrom('greenfield_locked_space_modules').select('module_id')
      .where('space_id', '=', spaceId).orderBy('added_at').orderBy('module_id').execute()
    return rows.map(row => row.module_id)
  }

  async list(accountId: string, now = new Date()) {
    const rows = await this.db.selectFrom('greenfield_locked_spaces').selectAll()
      .where('account_id', '=', accountId).orderBy('created_at').orderBy('space_id').execute()
    return {
      spaces: await Promise.all(rows.map(async row =>
        this.present(row as LockedSpaceRow, now, this.locked(row as LockedSpaceRow, now) ? undefined : await this.modules(row.space_id)))),
      capabilities: LOCKED_SPACE_CAPABILITIES,
    }
  }

  async create(accountId: string, input: {label?: unknown; moduleIds?: unknown}, now = new Date()) {
    const label = cleanSpaceLabel(input.label)
    const raw = input.moduleIds ?? []
    if (!Array.isArray(raw) || raw.length > LOCKED_SPACE_MAX_MODULES) {
      fail('VALIDATION_FAILED', `A space holds at most ${LOCKED_SPACE_MAX_MODULES} modules`)
    }
    const moduleIds = [...new Set(raw.map(cleanModuleId))]
    const spaceId = uuidv7()
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('locked-space'), hashtext(${accountId}))`.execute(trx)
      if (moduleIds.length) await new LockedSpacesService(trx, this.sessionId).requireVisibleMembership(accountId)
      const existing = await trx.selectFrom('greenfield_locked_spaces').select('space_id')
        .where('account_id', '=', accountId).execute()
      if (existing.length >= LOCKED_SPACE_MAX_PER_ACCOUNT) {
        fail('CONFLICT', `At most ${LOCKED_SPACE_MAX_PER_ACCOUNT} locked spaces`)
      }
      // One module, one space: overlapping spaces would make "locked"
      // ambiguous for push suppression.
      if (moduleIds.length > 0) {
        const claimed = await trx.selectFrom('greenfield_locked_space_modules')
          .innerJoin('greenfield_locked_spaces', 'greenfield_locked_spaces.space_id', 'greenfield_locked_space_modules.space_id')
          .select('greenfield_locked_space_modules.module_id as module_id')
          .where('greenfield_locked_spaces.account_id', '=', accountId)
          .where('greenfield_locked_space_modules.module_id', 'in', moduleIds).execute()
        if (claimed.length > 0) fail('CONFLICT', 'A module can belong to only one locked space')
      }
      await trx.insertInto('greenfield_locked_spaces').values({
        space_id: spaceId, account_id: accountId, label, state: 'locked',
        unlocked_until: null, unlocked_session_id: null, locked_at: now, created_at: now, updated_at: now,
      }).execute()
      if (moduleIds.length > 0) {
        await trx.insertInto('greenfield_locked_space_modules')
          .values(moduleIds.map(moduleId => ({space_id: spaceId, account_id: accountId, module_id: moduleId, added_at: now}))).execute()
      }
    })
    // Born locked: the create response itself does not echo contents back.
    return this.present(await this.owned(accountId, spaceId), now)
  }

  /** Step-up is enforced at the route before this is called. */
  async unlock(accountId: string, spaceId: string) {
    return this.change(accountId, service => service.unlockInTransaction(accountId, spaceId))
  }

  private async unlockInTransaction(accountId: string, spaceId: string, now = new Date()) {
    await this.owned(accountId, spaceId)
    const until = new Date(now.getTime() + LOCKED_SPACE_UNLOCK_WINDOW_MS)
    await this.db.updateTable('greenfield_locked_spaces')
      .set({state: 'unlocked', unlocked_until: until, unlocked_session_id: this.sessionId, updated_at: now})
      .where('space_id', '=', spaceId).where('account_id', '=', accountId).execute()
    return this.present(await this.owned(accountId, spaceId), now, await this.modules(spaceId))
  }

  async lock(accountId: string, spaceId: string) {
    return this.change(accountId, service => service.lockInTransaction(accountId, spaceId))
  }

  private async lockInTransaction(accountId: string, spaceId: string, now = new Date()) {
    await this.owned(accountId, spaceId)
    await this.db.updateTable('greenfield_locked_spaces')
      .set({state: 'locked', unlocked_until: null, unlocked_session_id: null, locked_at: now, updated_at: now})
      .where('space_id', '=', spaceId).where('account_id', '=', accountId).execute()
    return this.present(await this.owned(accountId, spaceId), now)
  }

  async addModule(accountId: string, spaceId: string, moduleIdInput: unknown) {
    return this.change(accountId, service => service.addModuleInTransaction(accountId, spaceId, moduleIdInput))
  }

  private async addModuleInTransaction(accountId: string, spaceId: string, moduleIdInput: unknown, now = new Date()) {
    const moduleId = cleanModuleId(moduleIdInput)
    const row = await this.owned(accountId, spaceId)
    if (this.locked(row, now)) fail('FORBIDDEN', 'Unlock the space before changing what is in it')
    await this.requireVisibleMembership(accountId)
    const claimed = await this.db.selectFrom('greenfield_locked_space_modules')
      .innerJoin('greenfield_locked_spaces', 'greenfield_locked_spaces.space_id', 'greenfield_locked_space_modules.space_id')
      .select(['greenfield_locked_space_modules.space_id as space_id'])
      .where('greenfield_locked_spaces.account_id', '=', accountId)
      .where('greenfield_locked_space_modules.module_id', '=', moduleId).executeTakeFirst()
    if (claimed && claimed.space_id !== spaceId) fail('CONFLICT', 'A module can belong to only one locked space')
    const modules = await this.modules(spaceId)
    if (!modules.includes(moduleId) && modules.length >= LOCKED_SPACE_MAX_MODULES) {
      fail('CONFLICT', `A space holds at most ${LOCKED_SPACE_MAX_MODULES} modules`)
    }
    await this.db.insertInto('greenfield_locked_space_modules')
      .values({space_id: spaceId, account_id: accountId, module_id: moduleId, added_at: now})
      .onConflict(oc => oc.columns(['space_id', 'module_id']).doNothing()).execute()
    return this.present(row, now, await this.modules(spaceId))
  }

  async removeModule(accountId: string, spaceId: string, moduleIdInput: unknown) {
    return this.change(accountId, service => service.removeModuleInTransaction(accountId, spaceId, moduleIdInput))
  }

  private async removeModuleInTransaction(accountId: string, spaceId: string, moduleIdInput: unknown, now = new Date()) {
    const moduleId = cleanModuleId(moduleIdInput)
    const row = await this.owned(accountId, spaceId)
    if (this.locked(row, now)) fail('FORBIDDEN', 'Unlock the space before changing what is in it')
    await this.db.deleteFrom('greenfield_locked_space_modules')
      .where('space_id', '=', spaceId).where('module_id', '=', moduleId).execute()
    return this.present(row, now, await this.modules(spaceId))
  }

  /** Deleting needs the space open, so a borrowed session cannot erase it blind. */
  async delete(accountId: string, spaceId: string) {
    return this.change(accountId, service => service.deleteInTransaction(accountId, spaceId))
  }

  private async deleteInTransaction(accountId: string, spaceId: string, now = new Date()) {
    const row = await this.owned(accountId, spaceId)
    if (this.locked(row, now)) fail('FORBIDDEN', 'Unlock the space before deleting it')
    await this.db.deleteFrom('greenfield_locked_spaces')
      .where('space_id', '=', spaceId).where('account_id', '=', accountId).execute()
    return {deleted: true, spaceId}
  }
}
