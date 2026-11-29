import {compareSemver} from '@modula/greenfield-module-manifest'
import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../../database/client.js'
import {NOT_INSTALLED_STATUSES} from '../../modules/installation-status.js'
import {notesList} from '../../modules/marketplace-service.js'
import {moduleError} from '../../modules/module-errors.js'
import {decodeCursor, parseLimit, toCursorPage} from '../../transport/pagination.js'

export type ModuleUpdateFeedSort = 'unread' | 'newest'

export type ModuleUpdateFeedEntry = {
  releaseId: string
  moduleId: string
  moduleName: string | null
  version: string
  previousVersion: string
  releaseChannel: 'stable' | 'beta' | 'rc' | 'dev'
  releaseNotes: string[]
  publishedAt: string | null
  read: boolean
  readAt: string | null
}

export type ModuleUpdateFeedPage = {
  items: ModuleUpdateFeedEntry[]
  nextCursor: string | null
  hasMore: boolean
  unreadCount: number
}

export type ModuleUpdateFeedReadResult = {
  releaseId: string
  read: boolean
  readAt: string
}

export type ModuleUpdateFeedReadAllResult = {
  markedCount: number
  unreadCount: number
}

type InstalledVersion = {
  moduleId: string
  version: string
  publishedAt: Date | null
}

type FeedCursor = {
  v: 1
  sort: ModuleUpdateFeedSort
  read: 0 | 1
  publishedAt: string
  releaseId: string
}

const CURSOR_EPOCH = '1970-01-01T00:00:00.000Z'

function isoOrNull(value: Date | null | undefined): string | null {
  if (!value || Number.isNaN(value.getTime())) return null
  return value.toISOString()
}

function cursorTime(entry: ModuleUpdateFeedEntry): string {
  return entry.publishedAt ?? CURSOR_EPOCH
}

function encodeCursor(entry: ModuleUpdateFeedEntry, sort: ModuleUpdateFeedSort): string {
  const cursor: FeedCursor = {
    v: 1,
    sort,
    read: entry.read ? 1 : 0,
    publishedAt: cursorTime(entry),
    releaseId: entry.releaseId,
  }
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeFeedCursor(raw: string | null, sort: ModuleUpdateFeedSort): FeedCursor | null {
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw moduleError('VALIDATION_FAILED', 'Invalid cursor')
  }
  const cursor = parsed as Partial<FeedCursor>
  if (
    cursor?.v !== 1
    || cursor.sort !== sort
    || (cursor.read !== 0 && cursor.read !== 1)
    || typeof cursor.publishedAt !== 'string'
    || !cursor.publishedAt
    || typeof cursor.releaseId !== 'string'
    || !cursor.releaseId
  ) {
    throw moduleError('VALIDATION_FAILED', 'Invalid cursor')
  }
  return cursor as FeedCursor
}

function compareEntries(left: ModuleUpdateFeedEntry, right: ModuleUpdateFeedEntry, sort: ModuleUpdateFeedSort): number {
  if (sort === 'unread') {
    const readOrder = Number(left.read) - Number(right.read)
    if (readOrder !== 0) return readOrder
  }
  const timeOrder = cursorTime(right).localeCompare(cursorTime(left))
  if (timeOrder !== 0) return timeOrder
  return right.releaseId.localeCompare(left.releaseId)
}

function isAfterCursor(entry: ModuleUpdateFeedEntry, cursor: FeedCursor, sort: ModuleUpdateFeedSort): boolean {
  const cursorEntry: ModuleUpdateFeedEntry = {
    releaseId: cursor.releaseId,
    moduleId: '',
    moduleName: null,
    version: '',
    previousVersion: '',
    releaseChannel: 'stable',
    releaseNotes: [],
    publishedAt: cursor.publishedAt === CURSOR_EPOCH ? null : cursor.publishedAt,
    read: cursor.read === 1,
    readAt: null,
  }
  return compareEntries(entry, cursorEntry, sort) > 0
}

/** A candidate release is "new" when its version is newer than the installed one (semver); unparseable versions fall back to publish time. */
function isNewerRelease(candidate: {version: string; publishedAt: Date | null}, installed: InstalledVersion): boolean {
  try {
    return compareSemver(candidate.version, installed.version) > 0
  } catch {
    const candidateTime = candidate.publishedAt?.getTime() ?? 0
    const installedTime = installed.publishedAt?.getTime() ?? 0
    return candidateTime > installedTime
  }
}

function parseSort(value: unknown): ModuleUpdateFeedSort {
  if (value === undefined || value === null || value === '') return 'unread'
  if (value === 'unread' || value === 'newest') return value
  throw moduleError('VALIDATION_FAILED', 'sort must be unread or newest')
}

function moduleNameFromManifest(manifest: unknown): string | null {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null
  const name = (manifest as Record<string, unknown>).name
  return typeof name === 'string' && name.trim() ? name.trim() : null
}

function releaseNotesFromIngestion(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return []
  const release = (manifest as Record<string, unknown>).release
  if (!release || typeof release !== 'object' || Array.isArray(release)) return []
  return notesList((release as Record<string, unknown>).notes)
}

/**
 * MODULE-UPDATE-FEED-01. Per-account "what's new" for installed modules.
 *
 * Entries are DERIVED from release rows, never written at publish time: for
 * each module the account has installed, every published release newer than
 * the installed version is a feed entry (module, version, release notes,
 * published date). Read state is the only stored part — one row per
 * (account, release) in greenfield_module_update_feed_reads — so the feed
 * always reflects the current registry and the publish flow is untouched.
 * Account scoping is structural: installations are fetched for the signed-in
 * account only, and every read/write is keyed by that account id.
 */
export class ModuleUpdateFeedService {
  constructor(private readonly db: ModulaDb) {}

  async listFeed(accountId: string, input: {limit?: unknown; cursor?: unknown; sort?: unknown}): Promise<ModuleUpdateFeedPage> {
    const limit = parseLimit(input.limit)
    const sort = parseSort(input.sort)
    const cursor = decodeFeedCursor(decodeCursor(input.cursor), sort)
    const entries = await this.loadEntries(accountId)
    const unreadCount = entries.filter(entry => !entry.read).length
    const sorted = [...entries].sort((left, right) => compareEntries(left, right, sort))
    const afterCursor = cursor ? sorted.filter(entry => isAfterCursor(entry, cursor, sort)) : sorted
    const page = toCursorPage(afterCursor, limit, entry => encodeCursor(entry, sort))
    return {...page, unreadCount}
  }

  async markRead(accountId: string, releaseIdInput: unknown): Promise<ModuleUpdateFeedReadResult> {
    const releaseId = typeof releaseIdInput === 'string' && releaseIdInput.trim() ? releaseIdInput.trim() : null
    if (!releaseId) throw moduleError('VALIDATION_FAILED', 'releaseId is required')
    const entries = await this.loadEntries(accountId)
    const entry = entries.find(candidate => candidate.releaseId === releaseId)
    if (!entry) throw moduleError('NOT_FOUND', `Update feed entry ${releaseId} not found`)
    const now = new Date()
    await this.db.insertInto('greenfield_module_update_feed_reads')
      .values({account_id: accountId, release_id: releaseId, read_at: now})
      .onConflict(oc => oc.columns(['account_id', 'release_id']).doNothing())
      .execute()
    const row = await this.db.selectFrom('greenfield_module_update_feed_reads')
      .select(['read_at'])
      .where('account_id', '=', accountId)
      .where('release_id', '=', releaseId)
      .executeTakeFirstOrThrow()
    return {releaseId, read: true, readAt: (row.read_at as Date).toISOString()}
  }

  async markAllRead(accountId: string): Promise<ModuleUpdateFeedReadAllResult> {
    const entries = await this.loadEntries(accountId)
    const unread = entries.filter(entry => !entry.read)
    if (unread.length > 0) {
      const now = new Date()
      const inserted = await this.db.insertInto('greenfield_module_update_feed_reads')
        .values(unread.map(entry => ({account_id: accountId, release_id: entry.releaseId, read_at: now})))
        .onConflict(oc => oc.columns(['account_id', 'release_id']).doNothing())
        .execute()
      const marked = inserted.reduce((sum, result) => sum + Number(result.numInsertedOrUpdatedRows ?? 0n), 0)
      return {markedCount: marked, unreadCount: 0}
    }
    return {markedCount: 0, unreadCount: 0}
  }

  private async loadEntries(accountId: string): Promise<ModuleUpdateFeedEntry[]> {
    const installations = await this.db.selectFrom('greenfield_extension_installations as installation')
      .innerJoin('greenfield_module_releases as installed', 'installed.extension_version_id', 'installation.extension_version_id')
      .select([
        'installation.installation_id',
        'installed.module_id',
        'installed.version',
        'installed.published_at',
      ])
      .where('installation.account_id', '=', accountId)
      .where('installation.status', 'not in', [...NOT_INSTALLED_STATUSES])
      .execute()
    if (installations.length === 0) return []
    const installedByModule = new Map<string, InstalledVersion>()
    for (const row of installations) {
      const canonicalId = resolveCanonicalModuleId(String(row.module_id))
      const candidate: InstalledVersion = {
        moduleId: canonicalId,
        version: String(row.version),
        publishedAt: row.published_at ? new Date(row.published_at as unknown as string) : null,
      }
      const current = installedByModule.get(canonicalId)
      if (!current || isNewerRelease(candidate, current)) installedByModule.set(canonicalId, candidate)
    }
    const moduleIds = [...new Set([...installedByModule.keys()].flatMap(moduleId => moduleIdFamily(moduleId)))]
    const releaseRows = await this.db.selectFrom('greenfield_module_releases as release')
      .innerJoin('greenfield_module_versions as version', 'version.module_version_id', 'release.module_version_id')
      .leftJoin('greenfield_mps_ingestions as ingestion', 'ingestion.release_id', 'release.release_id')
      .select([
        'release.release_id',
        'release.module_id',
        'release.version',
        'release.release_channel',
        'release.published_at',
        'version.manifest',
        'ingestion.manifest as ingestion_manifest',
      ])
      .where('release.module_id', 'in', moduleIds)
      .where('release.release_state', '=', 'published')
      .execute()
    const candidates = releaseRows
      .map(row => {
        const canonicalId = resolveCanonicalModuleId(String(row.module_id))
        const installed = installedByModule.get(canonicalId)
        if (!installed) return null
        const candidate = {
          version: String(row.version),
          publishedAt: row.published_at ? new Date(row.published_at as unknown as string) : null,
        }
        if (!isNewerRelease(candidate, installed)) return null
        return {
          releaseId: String(row.release_id),
          moduleId: canonicalId,
          moduleName: moduleNameFromManifest(row.manifest),
          version: String(row.version),
          previousVersion: installed.version,
          releaseChannel: row.release_channel as ModuleUpdateFeedEntry['releaseChannel'],
          releaseNotes: releaseNotesFromIngestion(row.ingestion_manifest),
          publishedAt: isoOrNull(candidate.publishedAt),
        }
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    if (candidates.length === 0) return []
    const readRows = await this.db.selectFrom('greenfield_module_update_feed_reads')
      .select(['release_id', 'read_at'])
      .where('account_id', '=', accountId)
      .where('release_id', 'in', candidates.map(entry => entry.releaseId))
      .execute()
    const readByRelease = new Map(readRows.map(row => [String(row.release_id), row.read_at as Date]))
    return candidates.map(entry => {
      const readAt = readByRelease.get(entry.releaseId)
      return {...entry, read: readAt !== undefined, readAt: readAt ? readAt.toISOString() : null}
    })
  }
}
