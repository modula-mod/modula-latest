import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

/**
 * Reusable call links with a silent approval lobby (find 476).
 *
 * A link owns a `call_room` conversation, which no chat list or messaging
 * route admits, so a room is never a permanent group chat. Approved people
 * are active room members and start/answer calls through the existing
 * group-call lifecycle (signalling tickets, TURN credentials, state
 * machine). Pending, denied, removed and blocked people have no member row
 * and no participant row, so the existing ticket and media-credential
 * gates refuse them: a waiting person gets and sends no media, by
 * construction. Only the token hash is stored; the token is shown once.
 * End-to-end encryption is never claimed here: `e2eeProven` is false until
 * a real proof exists.
 */

export const CALL_LINK_UNUSED_TTL_MS = 90 * 24 * 60 * 60 * 1000
export const CALL_LINK_MAX_PER_OWNER = 20
/** Owner plus approved people; the group-call mesh ceiling is 8. */
export const CALL_LINK_MAX_APPROVED = 8
/** A room never admits more people than a configured group call can hold. */
export function callLinkRoomCap(groupMaxParticipants: number): number {
  return Math.max(2, Math.min(CALL_LINK_MAX_APPROVED, Math.floor(groupMaxParticipants) || CALL_LINK_MAX_APPROVED))
}
export const CALL_LINK_MAX_PENDING = 50

export type CallLinkAccessState = 'pending' | 'approved' | 'denied' | 'removed' | 'blocked'

export function hashCallLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
export function isCallLinkToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}
export function isCallLinkExpired(lastUsedAt: Date, now = new Date()): boolean {
  return lastUsedAt.getTime() + CALL_LINK_UNUSED_TTL_MS <= now.getTime()
}
export function callLinkName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
    throw Object.assign(new Error('name must be 1-80 characters'), {code: 'VALIDATION_FAILED'})
  }
  return value.trim()
}

type Db = ModulaDb | Transaction<Database>
type LinkRow = {
  link_id: string; conversation_id: string; owner_actor_id: string; name: string
  approval_required: boolean; last_used_at: Date; revoked_at: Date | null
  created_at: Date; updated_at: Date
}
function fail(code: string, message: string): never { throw Object.assign(new Error(message), {code}) }
const notFound = (): never => fail('NOT_FOUND', 'Call link not found')

export class CallLinksService {
  constructor(private readonly db: ModulaDb, private readonly groupMaxParticipants: number = CALL_LINK_MAX_APPROVED) {}

  private dto(row: LinkRow) {
    return {
      id: row.link_id, name: row.name, ownerActorId: row.owner_actor_id,
      approvalRequired: row.approval_required, e2eeProven: false as const,
      expiresIfUnusedAt: new Date(new Date(row.last_used_at).getTime() + CALL_LINK_UNUSED_TTL_MS).toISOString(),
      expired: isCallLinkExpired(new Date(row.last_used_at)),
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
    }
  }

  private async profile(db: Db, actorId: string) {
    const {rows} = await sql<{handle: string; display_name: string; avatar_url: string | null}>`
      SELECT handle, display_name, avatar_url FROM profiles WHERE actor_id = ${actorId}`.execute(db)
    const p = rows[0]
    return {id: actorId, handle: p?.handle ?? '', displayName: p?.display_name ?? 'Member', avatarUrl: p?.avatar_url ?? null}
  }

  private async blockedBetween(db: Db, a: string, b: string): Promise<boolean> {
    const {rows} = await sql<{id: string}>`SELECT id FROM blocks WHERE deleted_at IS NULL
      AND ((blocker_actor_id = ${a} AND blocked_actor_id = ${b})
        OR (blocker_actor_id = ${b} AND blocked_actor_id = ${a})) LIMIT 1`.execute(db)
    return rows.length > 0
  }

  async create(owner: string, body: Record<string, unknown>) {
    const name = callLinkName(body.name)
    const approval = body.approvalRequired === undefined ? true
      : typeof body.approvalRequired === 'boolean' ? body.approvalRequired : fail('VALIDATION_FAILED', 'approvalRequired must be a boolean')
    const token = randomBytes(32).toString('base64url')
    return this.db.transaction().execute(async trx => {
      const {rows: count} = await sql<{n: number}>`SELECT count(*)::int AS n FROM greenfield_call_links
        WHERE owner_actor_id = ${owner} AND revoked_at IS NULL`.execute(trx)
      if ((count[0]?.n ?? 0) >= CALL_LINK_MAX_PER_OWNER) fail('CONFLICT', 'Too many call links; revoke one first')
      const conversationId = randomUUID()
      const linkId = randomUUID()
      await sql`INSERT INTO greenfield_conversations
        (conversation_id, kind, subject, title, direct_key, created_by_actor_id)
        VALUES (${conversationId}, 'call_room', NULL, ${name}, NULL, ${owner})`.execute(trx)
      await sql`INSERT INTO greenfield_conversation_members (conversation_id, actor_id, state, role)
        VALUES (${conversationId}, ${owner}, 'active', 'owner')`.execute(trx)
      const {rows} = await sql<LinkRow>`INSERT INTO greenfield_call_links
        (link_id, conversation_id, owner_actor_id, name, token_hash, approval_required)
        VALUES (${linkId}, ${conversationId}, ${owner}, ${name}, ${hashCallLinkToken(token)}, ${approval})
        RETURNING *`.execute(trx)
      // The raw token leaves the server exactly once, in this response.
      return {...this.dto(rows[0]!), conversationId, token}
    })
  }

  async list(owner: string) {
    const {rows} = await sql<LinkRow>`SELECT * FROM greenfield_call_links
      WHERE owner_actor_id = ${owner} AND revoked_at IS NULL ORDER BY created_at DESC`.execute(this.db)
    return {items: rows.map(r => ({...this.dto(r), conversationId: r.conversation_id}))}
  }

  private async owned(db: Db, owner: string, linkId: string, lock = false): Promise<LinkRow> {
    const {rows} = lock
      ? await sql<LinkRow>`SELECT * FROM greenfield_call_links WHERE link_id = ${linkId}
          AND owner_actor_id = ${owner} AND revoked_at IS NULL FOR UPDATE`.execute(db)
      : await sql<LinkRow>`SELECT * FROM greenfield_call_links WHERE link_id = ${linkId}
          AND owner_actor_id = ${owner} AND revoked_at IS NULL`.execute(db)
    return rows[0] ?? notFound()
  }

  async update(owner: string, linkId: string, body: Record<string, unknown>) {
    return this.db.transaction().execute(async trx => {
      const row = await this.owned(trx, owner, linkId, true)
      const name = body.name === undefined ? row.name : callLinkName(body.name)
      const approval = body.approvalRequired === undefined ? row.approval_required
        : typeof body.approvalRequired === 'boolean' ? body.approvalRequired : fail('VALIDATION_FAILED', 'approvalRequired must be a boolean')
      const {rows} = await sql<LinkRow>`UPDATE greenfield_call_links
        SET name = ${name}, approval_required = ${approval}, updated_at = NOW()
        WHERE link_id = ${linkId} RETURNING *`.execute(trx)
      await sql`UPDATE greenfield_conversations SET title = ${name}, updated_at = NOW()
        WHERE conversation_id = ${row.conversation_id}`.execute(trx)
      return {...this.dto(rows[0]!), conversationId: row.conversation_id}
    })
  }

  /** New token, old token dead immediately. Also the owner route back from unused expiry. */
  async rotate(owner: string, linkId: string) {
    const token = randomBytes(32).toString('base64url')
    return this.db.transaction().execute(async trx => {
      const row = await this.owned(trx, owner, linkId, true)
      const {rows} = await sql<LinkRow>`UPDATE greenfield_call_links
        SET token_hash = ${hashCallLinkToken(token)}, last_used_at = NOW(), updated_at = NOW()
        WHERE link_id = ${linkId} RETURNING *`.execute(trx)
      return {...this.dto(rows[0]!), conversationId: row.conversation_id, token}
    })
  }

  async revoke(owner: string, linkId: string) {
    return this.db.transaction().execute(async trx => {
      const row = await this.owned(trx, owner, linkId, true)
      await sql`UPDATE greenfield_call_links SET revoked_at = NOW(), updated_at = NOW()
        WHERE link_id = ${linkId}`.execute(trx)
      // Nobody stays a room member of a revoked link; call history rows remain.
      await sql`UPDATE greenfield_conversation_members SET state = 'removed', updated_at = NOW()
        WHERE conversation_id = ${row.conversation_id}`.execute(trx)
      return {id: linkId, revoked: true}
    })
  }

  private async byToken(db: Db, token: unknown, lock = false): Promise<LinkRow> {
    if (!isCallLinkToken(token)) notFound()
    const hash = hashCallLinkToken(token as string)
    const {rows} = lock
      ? await sql<LinkRow>`SELECT * FROM greenfield_call_links WHERE token_hash = ${hash} AND revoked_at IS NULL FOR UPDATE`.execute(db)
      : await sql<LinkRow>`SELECT * FROM greenfield_call_links WHERE token_hash = ${hash} AND revoked_at IS NULL`.execute(db)
    const row = rows[0]
    if (!row || isCallLinkExpired(new Date(row.last_used_at))) notFound()
    return row!
  }

  private async access(db: Db, linkId: string, actorId: string) {
    const {rows} = await sql<{state: CallLinkAccessState}>`SELECT state FROM greenfield_call_link_access
      WHERE link_id = ${linkId} AND actor_id = ${actorId}`.execute(db)
    return rows[0]?.state ?? null
  }

  /** Join screen facts: who you are acting as, what the owner will see, approval, no roster. */
  async resolve(viewer: string, token: unknown) {
    const row = await this.byToken(this.db, token)
    if (viewer !== row.owner_actor_id && await this.blockedBetween(this.db, viewer, row.owner_actor_id)) notFound()
    const state = viewer === row.owner_actor_id ? 'owner' : await this.access(this.db, row.link_id, viewer)
    return {
      ...this.dto(row), owner: await this.profile(this.db, row.owner_actor_id),
      actingAs: await this.profile(this.db, viewer),
      visibleToOwner: ['handle', 'displayName', 'avatarUrl'],
      yourState: state, lobbyMedia: 'none' as const,
      // Only an approved person (or the owner) learns the room to call in.
      conversationId: state === 'owner' || state === 'approved' ? row.conversation_id : null,
    }
  }

  private async admit(trx: Transaction<Database>, row: LinkRow, actorId: string) {
    const {rows} = await sql<{n: number}>`SELECT count(*)::int AS n FROM greenfield_call_link_access
      WHERE link_id = ${row.link_id} AND state = 'approved' AND actor_id <> ${actorId}`.execute(trx)
    if ((rows[0]?.n ?? 0) + 2 > callLinkRoomCap(this.groupMaxParticipants)) fail('CONFLICT', 'This call room is full')
    await sql`INSERT INTO greenfield_call_link_access (link_id, actor_id, state, decided_at)
      VALUES (${row.link_id}, ${actorId}, 'approved', NOW())
      ON CONFLICT (link_id, actor_id) DO UPDATE SET state = 'approved', decided_at = NOW(), updated_at = NOW()`.execute(trx)
    await sql`INSERT INTO greenfield_conversation_members (conversation_id, actor_id, state, role)
      VALUES (${row.conversation_id}, ${actorId}, 'active', 'member')
      ON CONFLICT (conversation_id, actor_id) DO UPDATE SET state = 'active', updated_at = NOW()`.execute(trx)
  }

  private async expel(trx: Transaction<Database>, row: LinkRow, actorId: string) {
    await sql`UPDATE greenfield_conversation_members SET state = 'removed', updated_at = NOW()
      WHERE conversation_id = ${row.conversation_id} AND actor_id = ${actorId}`.execute(trx)
  }

  async join(viewer: string, token: unknown) {
    return this.db.transaction().execute(async trx => {
      const row = await this.byToken(trx, token, true)
      if (viewer !== row.owner_actor_id && await this.blockedBetween(trx, viewer, row.owner_actor_id)) notFound()
      const touch = () => sql`UPDATE greenfield_call_links SET last_used_at = NOW(), updated_at = NOW()
        WHERE link_id = ${row.link_id}`.execute(trx)
      if (viewer === row.owner_actor_id) {
        await touch()
        return {state: 'owner' as const, conversationId: row.conversation_id, lobbyMedia: 'none' as const}
      }
      const state = await this.access(trx, row.link_id, viewer)
      if (state === 'blocked' || state === 'denied') fail('FORBIDDEN', 'This call link is not available to you')
      if (state === 'approved') { // remembered approval
        await touch()
        return {state, conversationId: row.conversation_id, lobbyMedia: 'none' as const}
      }
      if (!row.approval_required) {
        await this.admit(trx, row, viewer)
        await touch()
        return {state: 'approved' as const, conversationId: row.conversation_id, lobbyMedia: 'none' as const}
      }
      if (state !== 'pending') {
        const {rows} = await sql<{n: number}>`SELECT count(*)::int AS n FROM greenfield_call_link_access
          WHERE link_id = ${row.link_id} AND state = 'pending'`.execute(trx)
        if ((rows[0]?.n ?? 0) >= CALL_LINK_MAX_PENDING) fail('CONFLICT', 'This lobby is full')
        // Silent lobby: an access row only. No member, no participant, no media.
        // A pending request does not extend the unused-expiry clock.
        await sql`INSERT INTO greenfield_call_link_access (link_id, actor_id, state)
          VALUES (${row.link_id}, ${viewer}, 'pending')
          ON CONFLICT (link_id, actor_id) DO UPDATE
            SET state = 'pending', requested_at = NOW(), decided_at = NULL, updated_at = NOW()`.execute(trx)
      }
      return {state: 'pending' as const, conversationId: null, lobbyMedia: 'none' as const}
    })
  }

  async lobby(owner: string, linkId: string) {
    const row = await this.owned(this.db, owner, linkId)
    const {rows} = await sql<{actor_id: string; state: CallLinkAccessState; requested_at: Date; decided_at: Date | null}>`
      SELECT actor_id, state, requested_at, decided_at FROM greenfield_call_link_access
      WHERE link_id = ${linkId} ORDER BY requested_at`.execute(this.db)
    return {
      link: {...this.dto(row), conversationId: row.conversation_id},
      people: await Promise.all(rows.map(async r => ({
        person: await this.profile(this.db, r.actor_id), state: r.state,
        requestedAt: new Date(r.requested_at).toISOString(),
        decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
      }))),
    }
  }

  /** approve / deny / remove (may ask again) / block (may not) / unblock (back to removed). */
  async decide(owner: string, linkId: string, actorId: string, action: unknown) {
    if (!['approve', 'deny', 'remove', 'block', 'unblock'].includes(action as string)) {
      fail('VALIDATION_FAILED', 'action must be approve, deny, remove, block or unblock')
    }
    if (actorId === owner) fail('VALIDATION_FAILED', 'The owner has no lobby access row')
    return this.db.transaction().execute(async trx => {
      const row = await this.owned(trx, owner, linkId, true)
      const current = await this.access(trx, linkId, actorId)
      if (!current) notFound()
      if (action === 'approve') {
        if (current === 'blocked') fail('CONFLICT', 'Unblock this person first')
        await this.admit(trx, row, actorId)
        return {actorId, state: 'approved' as const}
      }
      const state: CallLinkAccessState = action === 'deny' ? 'denied' : action === 'block' ? 'blocked' : 'removed'
      await sql`UPDATE greenfield_call_link_access SET state = ${state}, decided_at = NOW(), updated_at = NOW()
        WHERE link_id = ${linkId} AND actor_id = ${actorId}`.execute(trx)
      await this.expel(trx, row, actorId)
      return {actorId, state}
    })
  }
}
