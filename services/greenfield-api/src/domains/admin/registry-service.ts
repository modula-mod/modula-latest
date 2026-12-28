import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'

/**
 * Admin registry browser (Slice C, read-only by design).
 *
 * What already existed when this slice was scoped (verified at base
 * main 12d744de, exhaustive route inventory 2026-12-25):
 * - POST /v1/admin/registry/releases/:releaseId/quarantine (and publish,
 *   revoke, verify, signature) already exists in
 *   src/modules/routes/index.ts via the registry authority — quarantine
 *   is NOT re-implemented here.
 * - A full verification admin already exists at
 *   /v1/admin/qa/verification/* (applications, transitions, appeals,
 *   trusted verifiers) — no verification endpoints here either.
 * - The only admin registry GETs were /artifacts/orphans and
 *   /sync-runs. There was no admin read over the module catalogue.
 *
 * The genuine gap this service fills: an admin-only, read-only browser
 * over greenfield_extensions joined with greenfield_extension_catalogue
 * across ALL catalogue_status values (the public catalogue hides
 * non-public states), and a detail view listing ALL
 * greenfield_module_releases for an extension — including draft,
 * pendingReview, quarantined and revoked releases the public catalogue
 * never serves.
 *
 * This service performs no writes of any kind: no state flips, no audit
 * rows (reads are not audited elsewhere in the admin surface either),
 * no signature/authority/publisher tables touched.
 */

export interface Page<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}

const iso = (value: Date | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null

export function pageParams(query: {limit?: number; offset?: number}): {limit: number; offset: number} {
  const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 50)))
  const offset = Math.max(0, Math.floor(query.offset ?? 0))
  return {limit, offset}
}

export class AdminRegistryService {
  constructor(private readonly db: ModulaDb) {}

  async listModules(filters: {
    search?: string
    catalogueStatus?: string
    status?: string
    limit?: number
    offset?: number
  }): Promise<Page<Record<string, unknown>>> {
    const {limit, offset} = pageParams(filters)
    const search = filters.search?.trim()
    const base = () =>
      this.db
        .selectFrom('greenfield_extensions')
        .leftJoin(
          'greenfield_extension_catalogue',
          'greenfield_extension_catalogue.extension_id',
          'greenfield_extensions.extension_id',
        )
        .$if(Boolean(search), qb =>
          qb.where(eb =>
            eb.or([
              eb('greenfield_extensions.slug', 'ilike', `%${search}%`),
              eb('greenfield_extension_catalogue.name', 'ilike', `%${search}%`),
            ]),
          ),
        )
        .$if(Boolean(filters.catalogueStatus), qb =>
          qb.where('greenfield_extension_catalogue.catalogue_status', '=', filters.catalogueStatus!),
        )
        .$if(Boolean(filters.status), qb =>
          qb.where('greenfield_extensions.status', '=', filters.status!),
        )

    const totalRow = await base()
      .select(sql<number>`count(*)::int`.as('total'))
      .executeTakeFirst()
    const rows = await base()
      .select([
        'greenfield_extensions.extension_id as extensionId',
        'greenfield_extensions.slug as slug',
        'greenfield_extensions.status as status',
        'greenfield_extensions.publisher_account_id as publisherAccountId',
        'greenfield_extensions.created_at as createdAt',
        'greenfield_extensions.updated_at as updatedAt',
        'greenfield_extension_catalogue.name as catalogueName',
        'greenfield_extension_catalogue.kind as catalogueKind',
        'greenfield_extension_catalogue.version as catalogueVersion',
        'greenfield_extension_catalogue.publisher as cataloguePublisher',
        'greenfield_extension_catalogue.trust as catalogueTrust',
        'greenfield_extension_catalogue.catalogue_status as catalogueStatus',
        'greenfield_extension_catalogue.executable as catalogueExecutable',
      ])
      .orderBy('greenfield_extensions.updated_at', 'desc')
      .limit(limit)
      .offset(offset)
      .execute()

    return {
      total: totalRow?.total ?? 0,
      limit,
      offset,
      items: rows.map(row => ({
        extensionId: row.extensionId,
        slug: row.slug,
        status: row.status,
        publisherAccountId: row.publisherAccountId,
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
        catalogue:
          row.catalogueName === null && row.catalogueStatus === null
            ? null
            : {
                name: row.catalogueName,
                kind: row.catalogueKind,
                version: row.catalogueVersion,
                publisher: row.cataloguePublisher,
                trust: row.catalogueTrust,
                status: row.catalogueStatus,
                executable: row.catalogueExecutable,
              },
      })),
    }
  }

  async getModule(extensionId: string): Promise<Record<string, unknown>> {
    const row = await this.db
      .selectFrom('greenfield_extensions')
      .leftJoin(
        'greenfield_extension_catalogue',
        'greenfield_extension_catalogue.extension_id',
        'greenfield_extensions.extension_id',
      )
      .select([
        'greenfield_extensions.extension_id as extensionId',
        'greenfield_extensions.slug as slug',
        'greenfield_extensions.status as status',
        'greenfield_extensions.publisher_account_id as publisherAccountId',
        'greenfield_extensions.created_at as createdAt',
        'greenfield_extensions.updated_at as updatedAt',
        'greenfield_extension_catalogue.name as catalogueName',
        'greenfield_extension_catalogue.kind as catalogueKind',
        'greenfield_extension_catalogue.description as catalogueDescription',
        'greenfield_extension_catalogue.version as catalogueVersion',
        'greenfield_extension_catalogue.publisher as cataloguePublisher',
        'greenfield_extension_catalogue.trust as catalogueTrust',
        'greenfield_extension_catalogue.catalogue_status as catalogueStatus',
        'greenfield_extension_catalogue.executable as catalogueExecutable',
        'greenfield_extension_catalogue.distribution_model as catalogueDistributionModel',
      ])
      .where('greenfield_extensions.extension_id', '=', extensionId)
      .executeTakeFirst()
    if (!row) throw notFound('Module not found')

    // ALL releases, every state — unlike the public catalogue, which
    // only ever serves published (and some superseded) releases.
    const releases = await this.db
      .selectFrom('greenfield_module_releases')
      .select([
        'release_id',
        'version',
        'release_state',
        'release_channel',
        'published_at',
        'quarantined_at',
        'revoked_at',
        'superseded_at',
        'created_at',
        'updated_at',
      ])
      .where('extension_id', '=', extensionId)
      .orderBy('created_at', 'desc')
      .execute()

    return {
      extensionId: row.extensionId,
      slug: row.slug,
      status: row.status,
      publisherAccountId: row.publisherAccountId,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      catalogue:
        row.catalogueName === null && row.catalogueStatus === null
          ? null
          : {
              name: row.catalogueName,
              kind: row.catalogueKind,
              description: row.catalogueDescription,
              version: row.catalogueVersion,
              publisher: row.cataloguePublisher,
              trust: row.catalogueTrust,
              status: row.catalogueStatus,
              executable: row.catalogueExecutable,
              distributionModel: row.catalogueDistributionModel,
            },
      releases: releases.map(release => ({
        releaseId: release.release_id,
        version: release.version,
        state: release.release_state,
        channel: release.release_channel,
        publishedAt: iso(release.published_at),
        quarantinedAt: iso(release.quarantined_at),
        revokedAt: iso(release.revoked_at),
        supersededAt: iso(release.superseded_at),
        createdAt: iso(release.created_at),
        updatedAt: iso(release.updated_at),
      })),
    }
  }
}
