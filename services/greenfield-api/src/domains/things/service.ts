import {sql, type Kysely, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {cleanText} from '../imports/parsers.js'

/**
 * SWITCHING-03 (Modula idea 9): identities for things — design in
 * docs/switching/IDENTITIES-FOR-THINGS.md, this is the safe first slice.
 *
 * A thing (car, caravan, bike) has an owner, a history, and a transfer that
 * both people agree to. The history survives the sale; the private notes do
 * not travel.
 *
 * What this slice deliberately does NOT do, because each one is how a thing
 * registry becomes a fraud or a leak:
 *
 * * No public page, no QR code, no unauthenticated read. A code on a caravan
 *   that resolves to a person is a tracking device with better branding.
 *   QR distribution needs its own design and its own leak tests.
 * * No VIN, plate or serial number field. Modula cannot verify one today, so
 *   storing it would create a stolen-goods register that proves nothing and
 *   leaks plenty.
 * * No verified history. Every entry is self-reported, says so in the API,
 *   carries who wrote it and when they wrote it separately from when they
 *   claim it happened. There is no mileage column to present as fact.
 * * Chain entries are append-only: a seller cannot quietly delete the
 *   gearbox entry the week before selling. A correction is a new entry.
 *   Private entries belong to their author and only the author can delete
 *   or even see them — before or after a transfer.
 * * The only server-asserted entry is the ownership change itself, written
 *   by the transfer transaction, because that one Modula actually witnessed.
 * * No money, no price, no sale listing. Transfer is custody of the record.
 */

type Exec = Kysely<Database> | Transaction<Database>

export const THING_KINDS = ['vehicle', 'caravan', 'bike', 'boat', 'equipment', 'other'] as const
export const THING_TRANSFER_DAYS = 7
export const MAX_THINGS_PER_ACCOUNT = 50

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

type ThingRow = {
  id: string
  owner_account_id: string
  kind: string
  label: string
  description: string
  created_at: Date
  updated_at: Date
}

function toThing(row: ThingRow) {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// Require both parties to be eligible at offer, inbox and acceptance time.
function eligiblePair(sender: ReturnType<typeof sql.ref>, receiver: string) {
  return sql<boolean>`(
    (SELECT count(*) FROM greenfield_accounts g
      WHERE g.account_id IN (${sender}, ${receiver}) AND g.status = 'active'
        AND g.date_of_birth <= CURRENT_DATE - INTERVAL '18 years') = 2
    AND NOT EXISTS (
      SELECT 1 FROM blocks b JOIN actors a ON a.id = b.blocker_actor_id
      JOIN actors z ON z.id = b.blocked_actor_id WHERE b.deleted_at IS NULL
      AND ((a.account_id = ${sender} AND z.account_id = ${receiver})
        OR (a.account_id = ${receiver} AND z.account_id = ${sender})))
  )`
}

export class ThingsService {
  constructor(private readonly db: ModulaDb) {}

  private async owned(db: Exec, accountId: string, id: string): Promise<ThingRow> {
    const rows = await sql<ThingRow>`
      SELECT id, owner_account_id, kind, label, description, created_at, updated_at
      FROM greenfield_things WHERE id = ${id} AND owner_account_id = ${accountId}`.execute(db)
    // Not yours and not existing answer the same way: a thing id must not be
    // an oracle for whether someone owns something.
    if (!rows.rows[0]) fail('NOT_FOUND', 'Thing not found')
    return rows.rows[0]
  }

  async create(accountId: string, input: {kind: unknown; label: unknown; description: unknown}) {
    const kind = String(input.kind ?? '')
    const label = typeof input.label === 'string' ? cleanText(input.label) : ''
    const description = typeof input.description === 'string' ? cleanText(input.description) : ''
    if (!(THING_KINDS as readonly string[]).includes(kind)) {
      fail('VALIDATION_FAILED', `Kind must be one of ${THING_KINDS.join(', ')}`)
    }
    if (label.length < 2 || label.length > 120) fail('VALIDATION_FAILED', 'A label is 2 to 120 characters')
    if (description.length > 2000) fail('VALIDATION_FAILED', 'Description is too long')
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'thing-count:' + accountId}))`.execute(trx)
      const count = await sql<{count: string}>`
        SELECT COUNT(*) AS count FROM greenfield_things WHERE owner_account_id = ${accountId}`.execute(trx)
      if (Number(count.rows[0]!.count) >= MAX_THINGS_PER_ACCOUNT) {
        fail('CONFLICT', `You already keep ${MAX_THINGS_PER_ACCOUNT} things`)
      }
      const id = uuidv7()
      const rows = await sql<ThingRow>`
        INSERT INTO greenfield_things (id, owner_account_id, kind, label, description)
        VALUES (${id}, ${accountId}, ${kind}, ${label}, ${description})
        RETURNING id, owner_account_id, kind, label, description, created_at, updated_at`.execute(trx)
      await sql`
        INSERT INTO greenfield_thing_history
          (id, thing_id, author_account_id, entry_type, visibility, body)
        VALUES (${uuidv7()}, ${id}, ${accountId}, 'ownership', 'chain',
                'Record created by its first owner in Modula.')`.execute(trx)
      return toThing(rows.rows[0]!)
    })
  }

  async list(accountId: string, limit: number) {
    const rows = await sql<ThingRow>`
      SELECT id, owner_account_id, kind, label, description, created_at, updated_at
      FROM greenfield_things WHERE owner_account_id = ${accountId}
      ORDER BY created_at DESC, id DESC LIMIT ${limit}`.execute(this.db)
    return {items: rows.rows.map(toThing)}
  }

  async get(accountId: string, id: string, after?: string) {
    const thing = await this.owned(this.db, accountId, id)
    const history = await sql<{
      id: string; author_account_id: string | null; author_handle: string | null
      entry_type: string; visibility: string; body: string
      occurred_on: string | null; created_at: Date
    }>`
      SELECT h.id, h.author_account_id, a.primary_handle AS author_handle, h.entry_type,
             h.visibility, h.body, h.occurred_on::text AS occurred_on, h.created_at
      FROM greenfield_thing_history h
      LEFT JOIN greenfield_accounts a ON a.account_id = h.author_account_id
      WHERE h.thing_id = ${id}
        AND (h.visibility = 'chain' OR h.author_account_id = ${accountId})
        ${after ? sql`AND (h.created_at, h.id) > (
          SELECT cursor_entry.created_at, cursor_entry.id FROM greenfield_thing_history cursor_entry
          WHERE cursor_entry.thing_id = h.thing_id AND cursor_entry.id = ${after}
            AND (cursor_entry.visibility = 'chain' OR cursor_entry.author_account_id = ${accountId})
        )` : sql``}
      ORDER BY h.created_at ASC, h.id ASC LIMIT 501`.execute(this.db)
    return {
      ...toThing(thing),
      nextHistoryCursor: history.rows.length > 500 ? history.rows[499]!.id : null,
      history: history.rows.slice(0, 500).map(h => ({
        id: h.id,
        entryType: h.entry_type,
        visibility: h.visibility,
        body: h.body,
        // The API says it plainly so no client can render a claim as a fact.
        selfReported: h.entry_type !== 'ownership',
        authorHandle: h.author_handle,
        mine: h.author_account_id === accountId,
        occurredOn: h.occurred_on,
        writtenAt: h.created_at,
      })),
    }
  }

  async addHistory(
    accountId: string,
    id: string,
    input: {entryType: unknown; visibility: unknown; body: unknown; occurredOn: unknown},
  ) {
    await this.owned(this.db, accountId, id)
    const entryType = String(input.entryType ?? 'note')
    const visibility = String(input.visibility ?? 'private')
    const body = typeof input.body === 'string' ? cleanText(input.body) : ''
    const occurredOn = typeof input.occurredOn === 'string' && input.occurredOn ? input.occurredOn : null
    // 'ownership' is the server's word. A person cannot write one.
    if (!['note', 'service', 'correction'].includes(entryType)) {
      fail('VALIDATION_FAILED', 'Entry type must be note, service or correction')
    }
    if (!['private', 'chain'].includes(visibility)) fail('VALIDATION_FAILED', 'Visibility must be private or chain')
    if (body.length < 2 || body.length > 2000) fail('VALIDATION_FAILED', 'An entry is 2 to 2000 characters')
    if (occurredOn !== null) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn) || Number.isNaN(new Date(`${occurredOn}T00:00:00Z`).valueOf())) {
        fail('VALIDATION_FAILED', 'occurredOn must be a date')
      }
      if (occurredOn > new Date().toISOString().slice(0, 10)) {
        fail('VALIDATION_FAILED', 'History cannot happen in the future')
      }
    }
    const entryId = uuidv7()
    const added = await sql`
      INSERT INTO greenfield_thing_history
        (id, thing_id, author_account_id, entry_type, visibility, body, occurred_on)
      SELECT ${entryId}, t.id, ${accountId}, ${entryType}, ${visibility}, ${body}, ${occurredOn}::date
        FROM greenfield_things t WHERE t.id = ${id} AND t.owner_account_id = ${accountId}
        FOR UPDATE RETURNING id`.execute(this.db)
    if (!added.rows.length) fail('NOT_FOUND', 'Thing not found')
    return {id: entryId, entryType, visibility, selfReported: true}
  }

  async deletePrivateHistory(accountId: string, id: string, entryId: string) {
    // The author retains erasure rights after a transfer.
    const deleted = await sql`
      DELETE FROM greenfield_thing_history
      WHERE id = ${entryId} AND thing_id = ${id}
        AND author_account_id = ${accountId} AND visibility = 'private'`.execute(this.db)
    if (Number(deleted.numAffectedRows ?? 0) === 0) {
      fail('CONFLICT', 'Only your own private entries can be deleted; chain history is corrected, not erased')
    }
    return {deleted: true}
  }

  async offerTransfer(accountId: string, id: string, toHandle: unknown) {
    await this.owned(this.db, accountId, id)
    const handle = typeof toHandle === 'string' ? cleanText(toHandle).replace(/^@/, '').toLowerCase() : ''
    if (!handle) fail('VALIDATION_FAILED', 'Name the person by their handle')
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'thing:' + id}))`.execute(trx)
      const recipient = await sql<{account_id: string; status: string}>`
        SELECT account_id, status FROM greenfield_accounts
        WHERE lower(primary_handle) = ${handle}`.execute(trx)
      if (!recipient.rows[0] || recipient.rows[0].status !== 'active') {
        fail('NOT_FOUND', 'No active identity with that handle')
      }
      const toAccountId = recipient.rows[0].account_id
      if (toAccountId === accountId) fail('VALIDATION_FAILED', 'You already own this')
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'thing-inbox:' + toAccountId}))`.execute(trx)
      const eligible = await sql`SELECT 1 FROM greenfield_things t
        WHERE t.id = ${id} AND t.owner_account_id = ${accountId}
          AND ${eligiblePair(sql.ref('t.owner_account_id'), toAccountId)}
          AND NOT EXISTS (SELECT 1 FROM greenfield_thing_transfer_offers
              WHERE to_account_id = ${toAccountId} AND from_account_id = ${accountId}
                AND status = 'declined' AND decided_at > NOW() - INTERVAL '30 days')
          AND (SELECT count(*) FROM greenfield_thing_transfer_offers WHERE to_account_id = ${toAccountId}
             AND status = 'pending' AND expires_at > NOW()) < 50
        FOR UPDATE`.execute(trx)
      if (!eligible.rows.length) fail('NOT_FOUND', 'Transfer unavailable')
      // A lapsed offer is not a pending offer.
      await sql`
        UPDATE greenfield_thing_transfer_offers SET status = 'expired', decided_at = NOW()
        WHERE thing_id = ${id} AND status = 'pending' AND expires_at <= NOW()`.execute(trx)
      const pending = await sql<{id: string}>`
        SELECT id FROM greenfield_thing_transfer_offers
        WHERE thing_id = ${id} AND status = 'pending'`.execute(trx)
      if (pending.rows[0]) fail('CONFLICT', 'A transfer offer is already waiting for an answer')
      const offerId = uuidv7()
      const rows = await sql<{id: string; expires_at: Date}>`
        INSERT INTO greenfield_thing_transfer_offers
          (id, thing_id, from_account_id, to_account_id, expires_at)
        VALUES (${offerId}, ${id}, ${accountId}, ${toAccountId},
                NOW() + (${THING_TRANSFER_DAYS} || ' days')::interval)
        RETURNING id, expires_at`.execute(trx)
      return {id: rows.rows[0]!.id, thingId: id, toHandle: handle, expiresAt: rows.rows[0]!.expires_at}
    })
  }

  async listOffers(accountId: string) {
    const rows = await sql<{
      id: string; thing_id: string; kind: string; label: string
      from_handle: string | null; expires_at: Date; created_at: Date
    }>`
      SELECT o.id, o.thing_id, t.kind, t.label, a.primary_handle AS from_handle,
             o.expires_at, o.created_at
      FROM greenfield_thing_transfer_offers o
      JOIN greenfield_things t ON t.id = o.thing_id
      LEFT JOIN greenfield_accounts a ON a.account_id = o.from_account_id
      WHERE o.to_account_id = ${accountId} AND o.status = 'pending' AND o.expires_at > NOW()
        AND t.owner_account_id = o.from_account_id
        AND ${eligiblePair(sql.ref('o.from_account_id'), accountId)}
      ORDER BY o.created_at DESC LIMIT 50`.execute(this.db)
    // The label and kind only, until they accept: an offer must not be a way
    // to read someone's history by being offered it.
    return {
      items: rows.rows.map(r => ({
        id: r.id, thingId: r.thing_id, kind: r.kind, label: r.label,
        fromHandle: r.from_handle, expiresAt: r.expires_at, createdAt: r.created_at,
      })),
    }
  }

  async decideOffer(accountId: string, offerId: string, accept: boolean) {
    return this.db.transaction().execute(async trx => {
      const locked = await sql<{
        id: string; thing_id: string; from_account_id: string; status: string; expires_at: Date
      }>`
        SELECT id, thing_id, from_account_id, status, expires_at
        FROM greenfield_thing_transfer_offers
        WHERE id = ${offerId} AND to_account_id = ${accountId} FOR UPDATE`.execute(trx)
      const offer = locked.rows[0]
      if (!offer) fail('NOT_FOUND', 'Offer not found')
      if (offer.status !== 'pending') fail('CONFLICT', 'This offer has already been answered')
      if (new Date(offer.expires_at).valueOf() <= Date.now()) fail('CONFLICT', 'This offer has expired')
      if (!accept) {
        await sql`
          UPDATE greenfield_thing_transfer_offers
          SET status = 'declined', decided_at = NOW() WHERE id = ${offerId}`.execute(trx)
        return {id: offerId, status: 'declined'}
      }
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'thing-count:' + accountId}))`.execute(trx)
      const eligible = await sql`SELECT 1 FROM greenfield_thing_transfer_offers o
        WHERE o.id = ${offerId} AND ${eligiblePair(sql.ref('o.from_account_id'), accountId)}
        AND (SELECT count(*) FROM greenfield_things WHERE owner_account_id = ${accountId}) < ${MAX_THINGS_PER_ACCOUNT}`.execute(trx)
      if (!eligible.rows.length) fail('CONFLICT', 'Transfer unavailable')
      // Custody flips only if the offerer still owns it at this instant.
      const moved = await sql`
        UPDATE greenfield_things SET owner_account_id = ${accountId}, updated_at = NOW()
        WHERE id = ${offer.thing_id} AND owner_account_id = ${offer.from_account_id}`.execute(trx)
      if (Number(moved.numAffectedRows ?? 0) === 0) fail('CONFLICT', 'The offerer no longer owns this thing')
      await sql`
        UPDATE greenfield_thing_transfer_offers
        SET status = 'accepted', decided_at = NOW() WHERE id = ${offerId}`.execute(trx)
      await sql`
        INSERT INTO greenfield_thing_history
          (id, thing_id, author_account_id, entry_type, visibility, body)
        VALUES (${uuidv7()}, ${offer.thing_id}, ${accountId}, 'ownership', 'chain',
                'Ownership of this record transferred in Modula with both people agreeing.')`.execute(trx)
      return {id: offerId, status: 'accepted', thingId: offer.thing_id}
    })
  }
}
