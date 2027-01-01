import type {DeclaredIdentityLabelDto, ModulaProfileDto, ProfileAffiliationDto, ProfilePageDto} from './profiles.js'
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

/**
 * Find 987: why this result, from the ranking query itself. Every
 * factor below is one nonzero component of the SQL score that ordered
 * a relevance search, with its points; a factor the query did not use
 * is absent, and a recent/oldest search carries no ranking factors at
 * all because the score did not order it. There is no followed,
 * language or location factor because the ranking has none.
 */
export type SearchRankingFactorKind =
  | 'text-match'
  | 'exact-handle'
  | 'handle-prefix'
  | 'exact-title'
  | 'title-prefix'
  | 'requested-tags'
  | 'result-type'
  | 'recency'
  | 'publisher-trust'

export interface SearchResultExplanation {
  sort: GreenfieldSearchSort
  ordering: 'score-then-updated' | 'updated-desc' | 'updated-asc'
  /** Present only for relevance, the one sort the score orders. */
  score?: number
  rankingFactors: Array<{kind: SearchRankingFactorKind; points: number}>
  /** Literal fields containing the query, the same list as matchedFields. */
  matchedFields: string[]
  /** Requested tags this result actually carries. */
  matchedTags: string[]
  /** Concrete next searches the API already supports, built from this request and result. */
  refinements: Array<
    | {kind: 'exact-phrase'; exactPhrase: string}
    | {kind: 'only-type'; entityTypes: GreenfieldSearchEntityType[]}
    | {kind: 'sort-recent'; sort: 'recent'}
  >
}

export interface GreenfieldSearchResult {
  entityType: string
  entityId: string
  title?: string
  excerpt?: string
  score?: number
  matchedFields: string[]
  /** Find 987, additive: the factors the real ranking path used. */
  explanation?: SearchResultExplanation
  ownerId?: string
  createdAt: string
  updatedAt: string
  metadata: Record<string, unknown>
  /** Company Pages (design sections 2.4/5): profile results carry the same derived page block as the profile DTO, present only when the identity has a page record. Additive. */
  page?: ProfilePageDto
  /** Company Pages (design sections 2.4/5): only the affiliation rows that pass the full public display rule (active, not hidden on the person's side, page owner organisation-verified) - the same rows the profile DTO carries. Present only when at least one row passes. Additive. */
  affiliations?: ProfileAffiliationDto[]
  /** Find 423 declared fan/parody label on identity results. Additive. */
  declaredLabel?: DeclaredIdentityLabelDto
}

export interface GreenfieldSearchResponse {
  results: GreenfieldSearchResult[]
  nextCursor?: string
  requestId: string
  tookMs: number
  /** True only when the request asked for ephemeral and no recent search was recorded. */
  ephemeral: boolean
  /** Find 489: present only on a true zero (first page, nothing the
   *  caller may read, no further page). */
  recovery?: GreenfieldSearchRecovery
}

/**
 * Find 489: one way back from a zero-results search -- the same query
 * with one filter removed (or all of them). `count` is counted only
 * after the same audience, block and entitlement checks a returned
 * result passes, never from the pre-policy SQL totals, so a private,
 * blocked or unentitled record can never move it. Options that would
 * still show nothing are omitted rather than shown as zero. When the
 * candidate cap was reached `countIsExact` is false and `count` is a
 * floor, not a total.
 */
export interface GreenfieldSearchRecoveryOption {
  remove: 'entityTypes' | 'tag' | 'ownerId' | 'accountId' | 'createdAfter' | 'createdBefore' | 'updatedAfter' | 'updatedBefore' | 'allFilters'
  /** The removed tag, for `remove: 'tag'` only. */
  value?: string
  count: number
  countIsExact: boolean
}

export interface GreenfieldSearchRecovery {
  query: string
  options: GreenfieldSearchRecoveryOption[]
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
