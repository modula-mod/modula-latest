import type {ModulaProfileDto, ProfileAffiliationDto, ProfilePageDto} from './profiles.js'
import type {SocialPostDto} from './posts.js'

export type SearchType = 'all' | 'profiles' | 'posts' | 'modules'
export type SearchScope = SearchType
export type GreenfieldSearchEntityType = 'post' | 'profile' | 'module' | 'module-release' | 'note' | 'vault-folder' | 'module-record'
export type GreenfieldSearchVisibility = 'public' | 'followers' | 'private' | 'account' | 'system'
export type GreenfieldSearchDocumentStatus = 'active' | 'deleted' | 'hidden' | 'quarantined' | 'unavailable'
export type GreenfieldSearchSort = 'relevance' | 'recent' | 'oldest'

export interface GreenfieldSearchRequest {
  query: string
  entityTypes?: GreenfieldSearchEntityType[]
  tags?: string[]
  ownerId?: string
  accountId?: string
  createdAfter?: string
  createdBefore?: string
  updatedAfter?: string
  updatedBefore?: string
  sort?: GreenfieldSearchSort
  limit?: number
  cursor?: string
  /**
   * `GET /v1/search` only: run the search without recording the query in
   * the signed-in account's recent searches. Absent or false keeps the
   * ordinary behaviour; anything other than a boolean or 'true'/'false'
   * is rejected rather than guessed. The response echoes `ephemeral` so
   * a client can tell a server that honoured it from one too old to know
   * the field (which ignores it and records as usual). Scope: search
   * history only - query-free metrics, per-result policy audit and
   * ordinary request logs are unchanged.
   */
  ephemeral?: boolean
  /**
   * Find 406 advanced social filters. All are optional and combine with
   * AND. Post-only filters (mentionedHandles, hasMedia, hasLink,
   * engagement minimums, postKinds) can only match posts, and every one
   * is checked against the live rows at read time -- never a count or an
   * audience copied into the index -- so a block, an audience change or
   * a deletion takes effect on the next search, saved or not.
   */
  exactPhrase?: string
  excludeWords?: string[]
  /** Current handles, with or without a leading @. Resolved live, so a renamed identity is found by the name it has now. */
  authorHandles?: string[]
  mentionedHandles?: string[]
  hasMedia?: boolean
  hasLink?: boolean
  minLikes?: number
  minReplies?: number
  minReposts?: number
  postKinds?: Array<'text' | 'media' | 'link' | 'module' | 'long' | 'article'>
}

export interface GreenfieldSearchResult {
  entityType: string
  entityId: string
  title?: string
  excerpt?: string
  score?: number
  matchedFields: string[]
  ownerId?: string
  createdAt: string
  updatedAt: string
  metadata: Record<string, unknown>
  /** Company Pages (design sections 2.4/5): profile results carry the same derived page block as the profile DTO, present only when the identity has a page record. Additive. */
  page?: ProfilePageDto
  /** Company Pages (design sections 2.4/5): only the affiliation rows that pass the full public display rule (active, not hidden on the person's side, page owner organisation-verified) - the same rows the profile DTO carries. Present only when at least one row passes. Additive. */
  affiliations?: ProfileAffiliationDto[]
}

export interface GreenfieldSearchResponse {
  results: GreenfieldSearchResult[]
  nextCursor?: string
  requestId: string
  tookMs: number
  /** True only when the request asked for ephemeral and no recent search was recorded. */
  ephemeral: boolean
}

export interface GreenfieldSearchSuggestion {
  query: string
  entityType?: GreenfieldSearchEntityType
  entityId?: string
  label: string
  source: 'profile-handle' | 'module-name' | 'recent-search'
}

export interface GreenfieldRecentSearch {
  recentSearchId: string
  accountId: string
  query: string
  filters: Partial<Omit<GreenfieldSearchRequest, 'query' | 'cursor'>>
  searchedAt: string
}

export interface GreenfieldSavedSearch {
  savedSearchId: string
  accountId: string
  name: string
  query: string
  filters: Partial<Omit<GreenfieldSearchRequest, 'query' | 'cursor'>>
  createdAt: string
  updatedAt: string
}

export interface GreenfieldSearchDiagnostics {
  documentsByEntityType: Record<string, number>
  documentsByStatus: Record<string, number>
  projectionLag: Array<{
    projectorId: string
    entityType: GreenfieldSearchEntityType
    lastEventId?: string
    lastSuccessAt?: string
    lastFailureAt?: string
    lastFailureCode?: string
    processedCount: number
    failedCount: number
    lagSeconds: number
  }>
  oldestPendingEvent?: string
  lastSuccessfulProjection?: string
  projectionFailures: number
  staleDocumentCount: number
  deletedTombstoneCount: number
  averageSearchLatencyMs?: number
  p95SearchLatencyMs?: number
}

export interface GreenfieldSearchReindexRequest {
  mode: 'single-entity' | 'entity-type' | 'account-scope' | 'full-index'
  entityType?: GreenfieldSearchEntityType
  entityId?: string
  accountId?: string
  dryRun?: boolean
  reason: string
}

export type SearchResultDto = {
  query?: string
  profiles: ModulaProfileDto[]
  posts: SocialPostDto[]
  modules: Array<{id: string; name: string; description?: string}>
  nextCursor: string | null
  hasMore: boolean
}
