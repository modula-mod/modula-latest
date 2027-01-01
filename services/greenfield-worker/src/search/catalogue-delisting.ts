import type {ModulaWorkerDb} from '../database.js'

/**
 * Catalogue delisting (migration 187 provisional), worker side. The API
 * search read already excludes delisted discovery documents in SQL, so
 * this is the projection half: a reindex tombstones the document instead
 * of republishing it, and relisting plus a reindex restores it.
 */
export async function isDelistedCatalogueSlug(db: ModulaWorkerDb, slug: string): Promise<boolean> {
  if (!slug) return false
  const row = await db
    .selectFrom('greenfield_catalogue_delistings')
    .innerJoin(
      'greenfield_extension_catalogue',
      'greenfield_extension_catalogue.extension_id',
      'greenfield_catalogue_delistings.extension_id',
    )
    .select('greenfield_catalogue_delistings.delisting_id')
    .where('greenfield_catalogue_delistings.relisted_at', 'is', null)
    .where(eb => eb.or([
      eb('greenfield_extension_catalogue.slug', '=', slug),
      eb('greenfield_extension_catalogue.extension_id', '=', slug),
    ]))
    .executeTakeFirst()
  return Boolean(row)
}
