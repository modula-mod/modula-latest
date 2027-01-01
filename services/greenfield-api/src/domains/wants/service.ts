import {sql, type Kysely, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {cleanText, sha256Hex} from '../imports/parsers.js'

/**
 * SWITCHING-02 (Modula idea 7): the Want Board. Demand before supply.
 *
 * A want is a person saying what they wish existed in Forge, other people
 * joining it, and a builder claiming it. That is the whole slice.
 *
 * * No money. No pledge, bounty, price, tip or "would pay" field exists in
 *   the schema, so no client can invent one. Payments are a separate gate.
 * * Real counts only. A join is a row, one per account; the count is a
 *   COUNT, never a stored number someone can inflate. The creator is joined
 *   automatically and that is stated, not hidden.
 * * Deduplicated, not duplicated. Creating a want whose normalised title and
 *   contribution type already have an open or claimed want returns that want
 *   (created: false) so the person joins it instead of splitting the demand.
 *   Normalisation is deliberately simple and explainable — case, accents,
 *   punctuation and spacing — not a similarity model nobody can appeal.
 * * A claim is a statement of intent with an expiry, not ownership of an
 *   idea. It lapses after 30 days, the claimant can release it, and anyone
 *   may still build the thing: Forge review is the gate, not this board. A
 *   claim may link the claimant's own Forge draft, checked for ownership.
 * * Authenticated only. Handles are shown for the creator and claimant
 *   because a public board needs people; joiners are a count, never a list.
 */

type Exec = Kysely<Database> | Transaction<Database>

export const WANT_TYPES = ['module', 'game', 'plugin', 'extension', 'panel', 'other'] as const
export const WANT_CLAIM_DAYS = 30
export const MAX_OPEN_WANTS_PER_ACCOUNT = 10

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

/** Case, accents, punctuation and spacing stop mattering; words still do. */
export function normaliseWantTitle(title: string): string {
  return cleanText(title)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}

export function wantDedupeKey(contributionType: string, title: string): string {
  return sha256Hex(`${contributionType}\n${normaliseWantTitle(title)}`)
}

type WantRow = {
  id: string
  creator_account_id: string
  creator_handle: string | null
  title: string
  description: string
  contribution_type: string
  status: string
  claimed_by_account_id: string | null
  claimant_handle: string | null
  claimed_at: Date | null
  claim_expires_at: Date | null
  forge_draft_id: string | null
  join_count: string | number
  viewer_joined: boolean
  created_at: Date
  updated_at: Date
}

function toWant(row: WantRow, viewerAccountId: string) {
  const claimLapsed = row.status === 'claimed' && row.claim_expires_at !== null
    && new Date(row.claim_expires_at).valueOf() <= Date.now()
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    contributionType: row.contribution_type,
    status: claimLapsed ? 'open' : row.status,
    creatorHandle: row.creator_handle,
    mine: row.creator_account_id === viewerAccountId,
    joinCount: Number(row.join_count),
    joined: row.viewer_joined,
    claim: row.status === 'claimed' && !claimLapsed
      ? {
          claimantHandle: row.claimant_handle,
          mine: row.claimed_by_account_id === viewerAccountId,
          claimedAt: row.claimed_at,
          expiresAt: row.claim_expires_at,
          forgeDraftId: row.forge_draft_id,
        }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function wantSelect(viewerAccountId: string) {
  return sql`
    SELECT w.id, w.creator_account_id, c.primary_handle AS creator_handle, w.title,
           w.description, w.contribution_type, w.status, w.claimed_by_account_id,
           b.primary_handle AS claimant_handle, w.claimed_at, w.claim_expires_at,
           CASE WHEN w.claimed_by_account_id = ${viewerAccountId} THEN w.forge_draft_id END AS forge_draft_id, w.created_at, w.updated_at,
           (SELECT COUNT(*) FROM greenfield_want_joins j WHERE j.want_id = w.id) AS join_count,
           EXISTS (SELECT 1 FROM greenfield_want_joins j
                   WHERE j.want_id = w.id AND j.account_id = ${viewerAccountId}) AS viewer_joined
    FROM greenfield_wants w
    LEFT JOIN greenfield_accounts c ON c.account_id = w.creator_account_id
    LEFT JOIN greenfield_accounts b ON b.account_id = w.claimed_by_account_id`
}

export class WantsService {
  constructor(private readonly db: ModulaDb) {}

  async isAdult(accountId: string) {
    const result = await sql`SELECT 1 FROM greenfield_accounts WHERE account_id = ${accountId}
      AND status = 'active' AND date_of_birth <= CURRENT_DATE - INTERVAL '18 years'`.execute(this.db)
    return result.rows.length === 1
  }

  private async load(db: Exec, viewerAccountId: string, id: string): Promise<WantRow | null> {
    const rows = await sql<WantRow>`${wantSelect(viewerAccountId)} WHERE w.id = ${id}`.execute(db)
    return rows.rows[0] ?? null
  }

  async create(accountId: string, input: {title: unknown; description: unknown; contributionType: unknown}) {
    const title = typeof input.title === 'string' ? cleanText(input.title) : ''
    const description = typeof input.description === 'string' ? cleanText(input.description) : ''
    const type = String(input.contributionType ?? '')
    if (title.length < 4 || title.length > 120) fail('VALIDATION_FAILED', 'A want title is 4 to 120 characters')
    if (!normaliseWantTitle(title)) fail('VALIDATION_FAILED', 'A want title needs words')
    if (description.length < 10 || description.length > 2000) {
      fail('VALIDATION_FAILED', 'Describe the want in 10 to 2000 characters')
    }
    if (!(WANT_TYPES as readonly string[]).includes(type)) {
      fail('VALIDATION_FAILED', `Contribution type must be one of ${WANT_TYPES.join(', ')}`)
    }
    const dedupeKey = wantDedupeKey(type, title)
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'want:' + dedupeKey}))`.execute(trx)
      const duplicate = await sql<{id: string}>`
        SELECT id FROM greenfield_wants
        WHERE dedupe_key = ${dedupeKey} AND status IN ('open', 'claimed')`.execute(trx)
      if (duplicate.rows[0]) {
        const row = await this.load(trx, accountId, duplicate.rows[0].id)
        return {want: toWant(row!, accountId), created: false}
      }
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'want-limit:' + accountId}))`.execute(trx)
      const open = await sql<{count: string}>`
        SELECT COUNT(*) AS count FROM greenfield_wants
        WHERE creator_account_id = ${accountId} AND status IN ('open', 'claimed')`.execute(trx)
      if (Number(open.rows[0]!.count) >= MAX_OPEN_WANTS_PER_ACCOUNT) {
        fail('CONFLICT', `You already have ${MAX_OPEN_WANTS_PER_ACCOUNT} open wants`)
      }
      const id = uuidv7()
      await sql`
        INSERT INTO greenfield_wants
          (id, creator_account_id, title, description, contribution_type, dedupe_key)
        VALUES (${id}, ${accountId}, ${title}, ${description}, ${type}, ${dedupeKey})`.execute(trx)
      await sql`
        INSERT INTO greenfield_want_joins (want_id, account_id) VALUES (${id}, ${accountId})`.execute(trx)
      const row = await this.load(trx, accountId, id)
      return {want: toWant(row!, accountId), created: true}
    })
  }

  async list(accountId: string, options: {status: string | null; contributionType: string | null; limit: number}) {
    if (options.status !== null && !['open', 'claimed', 'closed'].includes(options.status)) {
      fail('VALIDATION_FAILED', 'Status must be open, claimed or closed')
    }
    if (options.contributionType !== null && !(WANT_TYPES as readonly string[]).includes(options.contributionType)) {
      fail('VALIDATION_FAILED', 'Unknown contribution type')
    }
    const rows = await sql<WantRow>`
      ${wantSelect(accountId)}
      WHERE (${options.contributionType}::text IS NULL OR w.contribution_type = ${options.contributionType})
        AND (${options.status}::text IS NULL OR
             (CASE WHEN w.status = 'claimed' AND w.claim_expires_at <= NOW()
                   THEN 'open' ELSE w.status END) = ${options.status})
      ORDER BY join_count DESC, w.created_at DESC, w.id DESC
      LIMIT ${options.limit}`.execute(this.db)
    return {items: rows.rows.map(r => toWant(r, accountId))}
  }

  async get(accountId: string, id: string) {
    const row = await this.load(this.db, accountId, id)
    if (!row) fail('NOT_FOUND', 'Want not found')
    return toWant(row, accountId)
  }

  async join(accountId: string, id: string) {
    const row = await this.load(this.db, accountId, id)
    if (!row) fail('NOT_FOUND', 'Want not found')
    if (row.status === 'closed') fail('CONFLICT', 'This want is closed')
    await sql`
      INSERT INTO greenfield_want_joins (want_id, account_id) VALUES (${id}, ${accountId})
      ON CONFLICT (want_id, account_id) DO NOTHING`.execute(this.db)
    return this.get(accountId, id)
  }

  async leave(accountId: string, id: string) {
    const row = await this.load(this.db, accountId, id)
    if (!row) fail('NOT_FOUND', 'Want not found')
    await sql`
      DELETE FROM greenfield_want_joins WHERE want_id = ${id} AND account_id = ${accountId}`.execute(this.db)
    return this.get(accountId, id)
  }

  async claim(accountId: string, id: string, forgeDraftId: unknown) {
    const draftId = typeof forgeDraftId === 'string' && forgeDraftId ? forgeDraftId : null
    return this.db.transaction().execute(async trx => {
      const locked = await sql<{status: string; claimed_by_account_id: string | null; claim_expires_at: Date | null}>`
        SELECT status, claimed_by_account_id, claim_expires_at
        FROM greenfield_wants WHERE id = ${id} FOR UPDATE`.execute(trx)
      const want = locked.rows[0]
      if (!want) fail('NOT_FOUND', 'Want not found')
      if (want.status === 'closed') fail('CONFLICT', 'This want is closed')
      const lapsed = want.claim_expires_at !== null && new Date(want.claim_expires_at).valueOf() <= Date.now()
      if (want.status === 'claimed' && !lapsed) {
        fail('CONFLICT', 'Someone is already building this; their claim has an expiry, and you may still build it')
      }
      if (draftId) {
        const draft = await sql<{draft_id: string}>`
          SELECT draft_id FROM forge_drafts
          WHERE draft_id = ${draftId} AND owner_account_id = ${accountId}`.execute(trx)
        if (!draft.rows[0]) fail('VALIDATION_FAILED', 'That Forge draft is not yours')
      }
      await sql`
        UPDATE greenfield_wants
        SET status = 'claimed', claimed_by_account_id = ${accountId}, claimed_at = NOW(),
            claim_expires_at = NOW() + (${WANT_CLAIM_DAYS} || ' days')::interval,
            forge_draft_id = ${draftId}, updated_at = NOW()
        WHERE id = ${id}`.execute(trx)
      const row = await this.load(trx, accountId, id)
      return toWant(row!, accountId)
    })
  }

  async release(accountId: string, id: string) {
    const updated = await sql`
      UPDATE greenfield_wants
      SET status = 'open', claimed_by_account_id = NULL, claimed_at = NULL,
          claim_expires_at = NULL, forge_draft_id = NULL, updated_at = NOW()
      WHERE id = ${id} AND status = 'claimed' AND claimed_by_account_id = ${accountId}`.execute(this.db)
    if (Number(updated.numAffectedRows ?? 0) === 0) {
      const row = await this.load(this.db, accountId, id)
      if (!row) fail('NOT_FOUND', 'Want not found')
      fail('CONFLICT', 'Only the claimant can release this claim')
    }
    return this.get(accountId, id)
  }

  async close(accountId: string, id: string) {
    const row = await this.load(this.db, accountId, id)
    if (!row) fail('NOT_FOUND', 'Want not found')
    if (row.creator_account_id !== accountId) fail('FORBIDDEN', 'Only the person who asked can close this want')
    const closed = await sql`
      UPDATE greenfield_wants
      SET status = 'closed', claimed_by_account_id = NULL, claimed_at = NULL,
          claim_expires_at = NULL, forge_draft_id = NULL, updated_at = NOW()
      WHERE id = ${id} AND creator_account_id = ${accountId}
        AND (status = 'open' OR (status = 'claimed' AND claim_expires_at <= NOW()))
      RETURNING id`.execute(this.db)
    if (!closed.rows.length) fail('CONFLICT', 'The request has already closed or has an active claim')
    return this.get(accountId, id)
  }
}
