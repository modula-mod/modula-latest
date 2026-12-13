import type {ModulaDb} from '../database/client.js'
import {delistedCatalogueIds, isCatalogueDelisted} from '../modules/catalogue-delisting.js'

export class ExtensionRegistry {
  constructor(private readonly db: ModulaDb) {}

  /**
   * Published legacy extension versions. This one read backs
   * GET /v1/extensions, GET /v1/extensions/:extensionId and the browser
   * extension catalogue, so filtering delisting here covers all three.
   */
  async listPublished() {
    const [rows, delisted] = await Promise.all([
      this.db.selectFrom('greenfield_extension_versions').innerJoin('greenfield_extensions', 'greenfield_extensions.extension_id', 'greenfield_extension_versions.extension_id').select(['greenfield_extensions.slug', 'greenfield_extension_versions.version', 'greenfield_extension_versions.manifest']).where('greenfield_extension_versions.status', '=', 'published').execute(),
      delistedCatalogueIds(this.db),
    ])
    return rows.filter(row => !isCatalogueDelisted(delisted, row.slug))
  }
}
