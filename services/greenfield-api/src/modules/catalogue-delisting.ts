import {randomUUID} from 'node:crypto'
import type {Transaction} from 'kysely'
import {resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../database/client.js'
import type {Database} from '../database/types.js'
import {moduleError} from './module-errors.js'

/**
 * Reversible, audited catalogue delisting (migration 187 provisional).
 *
 * One row per episode in greenfield_catalogue_delistings, active while
 * relisted_at IS NULL, at most one active episode per catalogue row by
 * partial unique index. The catalogue row and its publication state are
 * never modified: delisting is discovery visibility, orthogonal to
 * catalogue_status, and it is not revocation or quarantine. Existing
 * installations, their data, artifacts, updates and private publisher
 * reads keep working; public catalogue reads, search and new installs
 * stop. Relisting closes the episode and restores exactly what the
 * untouched catalogue row said before.
 *
 * Every reader goes through the helpers here (or the SQL predicate in
 * the search repository, which cannot load a set without breaking its
 * pagination and totals) so no surface invents its own rule.
 */

type Db = ModulaDb | Transaction<Database>

export type CatalogueDelistingEpisode = {
  delistingId: string
  extensionId: string
  slug: string
  reason: string
  delistedByAccountId: string
  delistedAt: string
  relistReason: string | null
  relistedByAccountId: string | null
  relistedAt: string | null
}

/**
 * Identifiers of every actively delisted catalogue row: slug,
 * extension_id and the canonical slug, so a release row carrying a
 * legacy alias of a delisted product is still recognised.
 */
export async function delistedCatalogueIds(db: Db): Promise<Set<string>> {
  const rows = await db
    .selectFrom('greenfield_catalogue_delistings')
    .innerJoin(
      'greenfield_extension_catalogue',
      'greenfield_extension_catalogue.extension_id',
      'greenfield_catalogue_delistings.extension_id',
    )
    .select(['greenfield_extension_catalogue.slug', 'greenfield_extension_catalogue.extension_id'])
    .where('greenfield_catalogue_delistings.relisted_at', 'is', null)
    .execute()
  const ids = new Set<string>()
  for (const row of rows) {
    ids.add(row.slug)
    ids.add(row.extension_id)
    ids.add(resolveCanonicalModuleId(row.slug))
  }
  return ids
}

export function isCatalogueDelisted(delisted: Set<string>, id: string): boolean {
  return delisted.has(id) || delisted.has(resolveCanonicalModuleId(id))
}

/** True when this slug / extension id / alias is actively delisted. */
export async function isDelistedCatalogueId(db: Db, id: string): Promise<boolean> {
  if (!id) return false
  return isCatalogueDelisted(await delistedCatalogueIds(db), id)
}

function requireReason(reason: unknown): string {
  const trimmed = typeof reason === 'string' ? reason.trim() : ''
  if (!trimmed || trimmed.length > 500) {
    throw moduleError('VALIDATION_FAILED', 'A reason of 1 to 500 characters is required')
  }
  return trimmed
}

function episode(row: {
  delisting_id: string
  extension_id: string
  slug: string
  reason: string
  delisted_by_account_id: string
  delisted_at: Date
  relist_reason: string | null
  relisted_by_account_id: string | null
  relisted_at: Date | null
}): CatalogueDelistingEpisode {
  return {
    delistingId: row.delisting_id,
    extensionId: row.extension_id,
    slug: row.slug,
    reason: row.reason,
    delistedByAccountId: row.delisted_by_account_id,
    delistedAt: new Date(row.delisted_at).toISOString(),
    relistReason: row.relist_reason,
    relistedByAccountId: row.relisted_by_account_id,
    relistedAt: row.relisted_at ? new Date(row.relisted_at).toISOString() : null,
  }
}

export class GreenfieldCatalogueDelistingService {
  constructor(private readonly db: ModulaDb) {}

  /** The catalogue row a slug or extension id names, or NOT_FOUND. */
  private async requireCatalogueRow(db: Db, catalogueId: string) {
    const id = catalogueId?.trim()
    if (!id) throw moduleError('VALIDATION_FAILED', 'Catalogue id is required')
    const row = await db
      .selectFrom('greenfield_extension_catalogue')
      .select(['extension_id', 'slug'])
      .where(eb => eb.or([eb('extension_id', '=', id), eb('slug', '=', id)]))
      .executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', `Catalogue row ${id} not found`)
    return row
  }

  async delist(accountId: string, catalogueId: string, reason: unknown): Promise<CatalogueDelistingEpisode> {
    const checkedReason = requireReason(reason)
    return this.db.transaction().execute(async trx => {
      const catalogue = await this.requireCatalogueRow(trx, catalogueId)
      const active = await trx
        .selectFrom('greenfield_catalogue_delistings')
        .select('delisting_id')
        .where('extension_id', '=', catalogue.extension_id)
        .where('relisted_at', 'is', null)
        .executeTakeFirst()
      if (active) throw moduleError('CONFLICT', `${catalogue.slug} is already delisted`)
      const now = new Date()
      const values = {
        delisting_id: randomUUID(),
        extension_id: catalogue.extension_id,
        reason: checkedReason,
        delisted_by_account_id: accountId,
        delisted_at: now,
        relist_reason: null,
        relisted_by_account_id: null,
        relisted_at: null,
      }
      try {
        await trx.insertInto('greenfield_catalogue_delistings').values(values).execute()
      } catch (error) {
        // The partial unique index is the real guard; two concurrent
        // delists must read as one success and one conflict, not a 500.
        if ((error as {code?: string})?.code === '23505') {
          throw moduleError('CONFLICT', `${catalogue.slug} is already delisted`)
        }
        throw error
      }
      return episode({...values, slug: catalogue.slug})
    })
  }

  async relist(accountId: string, catalogueId: string, reason: unknown): Promise<CatalogueDelistingEpisode> {
    const checkedReason = requireReason(reason)
    return this.db.transaction().execute(async trx => {
      const catalogue = await this.requireCatalogueRow(trx, catalogueId)
      const now = new Date()
      // Close the active episode in one statement: a concurrent relist
      // updates zero rows and conflicts instead of overwriting the audit.
      const updated = await trx
        .updateTable('greenfield_catalogue_delistings')
        .set({relist_reason: checkedReason, relisted_by_account_id: accountId, relisted_at: now})
        .where('extension_id', '=', catalogue.extension_id)
        .where('relisted_at', 'is', null)
        .returningAll()
        .execute()
      if (updated.length === 0) throw moduleError('CONFLICT', `${catalogue.slug} is not delisted`)
      return episode({...updated[0]!, slug: catalogue.slug})
    })
  }

  /** Every episode for one catalogue row, newest first. Admin read. */
  async history(catalogueId: string): Promise<{slug: string; delisted: boolean; episodes: CatalogueDelistingEpisode[]}> {
    const catalogue = await this.requireCatalogueRow(this.db, catalogueId)
    const rows = await this.db
      .selectFrom('greenfield_catalogue_delistings')
      .selectAll()
      .where('extension_id', '=', catalogue.extension_id)
      .orderBy('delisted_at', 'desc')
      .execute()
    const episodes = rows.map(row => episode({...row, slug: catalogue.slug}))
    return {slug: catalogue.slug, delisted: episodes.some(item => item.relistedAt === null), episodes}
  }
}
