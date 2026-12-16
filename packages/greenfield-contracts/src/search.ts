export const GREENFIELD_SEARCH_DOCUMENT_SCHEMA_VERSION = '1.0.0' as const

export type GreenfieldSearchEntityType = 'post' | 'profile' | 'module' | 'module-release' | 'note' | 'vault-folder' | 'module-record'

export type ModuleRecordSearchProjectionIdentity = {
  kind: 'module-record'
  moduleId: string
  recordType: string
  recordId: string
}

export type GreenfieldSearchVisibility = 'public' | 'followers' | 'private' | 'account' | 'system'

export type GreenfieldSearchDocumentStatus = 'active' | 'deleted' | 'hidden' | 'quarantined' | 'unavailable'

export type GreenfieldSearchSort = 'relevance' | 'recent' | 'oldest'

export interface GreenfieldSearchDocument {
  documentId: string
  schemaVersion: typeof GREENFIELD_SEARCH_DOCUMENT_SCHEMA_VERSION
  entityType: GreenfieldSearchEntityType
  entityId: string
  sourceVersion: number
  accountId?: string
  ownerId?: string
  title?: string
  body?: string
  summary?: string
  keywords: string[]
  tags: string[]
  visibility: GreenfieldSearchVisibility
  status: GreenfieldSearchDocumentStatus
  language?: string
  createdAt: string
  updatedAt: string
  indexedAt: string
  metadata: Record<string, unknown>
}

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
  /** GET /v1/search only: do not record the query in recent searches. See @modula/api-contracts search for the full contract. */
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
}

export interface GreenfieldSearchResponse {
  results: GreenfieldSearchResult[]
  /**
   * Per-type result totals across all entity types (0 where none match).
   * Totals ignore the request's entityType filter. They are pre-policy-filter
   * counts: the SQL visibility predicate is the same as the page query, but
   * the service's per-row policy check can still drop individual rows.
   */
  totals: Record<GreenfieldSearchEntityType, number>
  nextCursor?: string
  requestId: string
  tookMs: number
  /** True only when ephemeral was asked for and no recent search was recorded. */
  ephemeral: boolean
}

export interface GreenfieldSearchProjectionState {
  projectorId: string
  entityType: GreenfieldSearchEntityType
  lastEventId?: string
  lastProcessedAt?: string
  lastSuccessAt?: string
  lastFailureAt?: string
  lastFailureCode?: string
  processedCount: number
  failedCount: number
  lagSeconds: number
}

export type GreenfieldSearchOperationalEventType =
  | 'search.document-indexed'
  | 'search.document-deleted'
  | 'search.projection-failed'
  | 'search.reindex-requested'
  | 'search.reindex-completed'
  | 'search.reindex-failed'
