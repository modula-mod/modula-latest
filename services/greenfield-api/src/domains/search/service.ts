import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {GreenfieldPolicyEngine} from '../policy/index.js'
import type {GreenfieldSearchEntityType, ParsedSearchRequest, SearchActorContext, SearchDocumentRow, SearchLimits, SearchReindexInput} from './contracts.js'
import type {GreenfieldSearchRecovery, GreenfieldSearchRecoveryOption} from '@modula/api-contracts'
import {filtersForPersistence, normalizeSearchQuery, parseSearchRequest, searchLimitsFromConfig, searchValidation} from './query-parser.js'
import {excerptFor, explanationFor, matchedFieldsFor} from './ranking.js'
import {SearchRepository} from './repository.js'
import {resourceTypeForSearch, toSearchResult} from './visibility.js'
import {ModuleRecordSearchAccessEvaluator} from './module-record-access.js'
import {publicIdentitiesForActors, type PublicIdentitySummary} from '../../premium/badges.js'
import {displayableAffiliationsForPeople, pageBlocksForActors} from '../company-pages/service.js'
import {TransparencyService, applyRelevanceFeedback, declaredLabelsForActors} from '../transparency/service.js'

/** Find 489: candidates examined per recovery option before the count becomes a floor. */
const RECOVERY_CANDIDATE_CAP = 100
const ALL_SEARCH_TYPES: GreenfieldSearchEntityType[] = ['post', 'profile', 'module', 'module-release', 'note', 'vault-folder', 'module-record']

export class GreenfieldSearchService {
  private readonly repository: SearchRepository
  private readonly policy: GreenfieldPolicyEngine
  private readonly audit: AuditRepository
  private readonly moduleRecordAccess: ModuleRecordSearchAccessEvaluator

  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {
    this.repository = new SearchRepository(db)
    this.policy = new GreenfieldPolicyEngine(db)
    this.audit = new AuditRepository(db)
    this.moduleRecordAccess = new ModuleRecordSearchAccessEvaluator(db, config)
  }

  async search(raw: Record<string, unknown>, actor: SearchActorContext) {
    const limits = searchLimitsFromConfig(this.config)
    const parsed = parseSearchRequest(raw, limits)
    this.assertAccountScope(parsed.accountId, actor.accountId)

    const started = Date.now()
    const page = await this.repository.search(parsed, actor, limits)
    const identities = await publicIdentitiesForActors(this.db, page.rows.map(row => row.ownerId ?? '').filter(Boolean))
    let results: ReturnType<typeof toSearchResult>[] = []
    const profileHits: {result: ReturnType<typeof toSearchResult>; actorId: string}[] = []
    // Find 422: only active public rows of public entity types may ever be
    // re-ranked; private/followers-only rows in the mixed page are anchors.
    const publicResults = new Set<ReturnType<typeof toSearchResult>>()
    for (const row of page.rows) {
      if (row.entityType === 'module-record') {
        if (!(await this.moduleRecordAccess.canRead(row.metadata, row.accountId, actor.accountId))) continue
        await this.audit.append(
          'search.module-record.result-authorized',
          {moduleId: row.metadata.moduleId, recordType: row.metadata.recordType},
          {type: 'moduleRecord', id: String(row.metadata.recordId ?? row.entityId), actorId: actor.actorId},
          {accountId: actor.accountId, requestId: actor.requestId, correlationId: actor.correlationId},
        )
        const matchedFields = matchedFieldsFor(row, parsed.normalizedQuery, parsed.tags)
        results.push(withPublicIdentity(toSearchResult(row, matchedFields, excerptFor(row, parsed.normalizedQuery), explanationFor(row, parsed, matchedFields)), row.ownerId ? identities.get(row.ownerId) : undefined))
        continue
      }
      const decision = await this.policy.evaluateAndAudit(this.resultPolicyInput(row, actor))
      if (!decision.allowed) continue
      const matchedFields = matchedFieldsFor(row, parsed.normalizedQuery, parsed.tags)
      const result = withPublicIdentity(toSearchResult(row, matchedFields, excerptFor(row, parsed.normalizedQuery), explanationFor(row, parsed, matchedFields)), row.ownerId ? identities.get(row.ownerId) : undefined)
      results.push(result)
      if (row.visibility === 'public' && ['post', 'profile', 'module', 'module-release'].includes(row.entityType)) publicResults.add(result)
      if (row.entityType === 'profile' && row.ownerId) profileHits.push({result, actorId: row.ownerId})
    }
    // Company Pages (design sections 2.4/5): profile results carry the
    // same derived page block and displayable affiliations as the profile
    // DTO - batched over the surviving rows only, so rows the display
    // rule suppresses never reach a search result.
    if (profileHits.length > 0) {
      const actorIds = profileHits.map(hit => hit.actorId)
      const [pageBlocks, affiliationsByPerson, declaredLabels] = await Promise.all([
        pageBlocksForActors(this.db, actorIds),
        displayableAffiliationsForPeople(this.db, actorIds),
        declaredLabelsForActors(this.db, actorIds),
      ])
      for (const hit of profileHits) {
        const pageBlock = pageBlocks.get(hit.actorId)
        if (pageBlock) hit.result.page = pageBlock
        const affiliations = affiliationsByPerson.get(hit.actorId)
        if (affiliations?.length) hit.result.affiliations = affiliations
        const declaredLabel = declaredLabels.get(hit.actorId)
        if (declaredLabel) hit.result.declaredLabel = declaredLabel
      }
    }
    // Find 422: the giver's own (primary-identity) relevance feedback
    // lightly re-ranks relevance-sorted public results, with a hard bound
    // of two places for every row however judgements combine. Private and
    // followers-only rows are fixed anchors, chronological sorts are never
    // re-ranked, and re-ranking is page-local (nothing crosses a cursor).
    if (actor.actorId && parsed.sort === 'relevance') {
      results = applyRelevanceFeedback(results, await new TransparencyService(this.db, this.config).feedbackForQuery(actor.actorId, parsed.normalizedQuery), result => publicResults.has(result))
    }
    const tookMs = Date.now() - started
    await this.repository.recordMetric({
      requestId: actor.requestId,
      actorId: actor.actorId,
      accountId: actor.accountId,
      entityTypes: parsed.entityTypes,
      tookMs,
      resultCount: results.length,
    })
    // Ephemeral searches (the chat composer's Moliboo sheet, above all
    // in an end-to-end encrypted chat) must not leave the typed words
    // in the account's search history. Recents only ever existed for a
    // signed-in account, so anonymous ephemeral is a no-op, not an error.
    // The metric above carries no query text either way.
    if (actor.accountId && !parsed.ephemeral) await this.repository.recordRecent(actor.accountId, parsed, limits)
    // Find 489: a true zero only -- first page, nothing the caller may
    // read, and no further page that could still hold a readable row.
    // A page emptied by the policy check with more pages behind it is
    // not a zero and gets no recovery claim.
    const recovery = results.length === 0 && !parsed.cursor && !page.nextCursor
      ? await this.recovery(parsed, actor, limits)
      : undefined
    // A recovery response must not leak through totals what its options
    // were careful not to say: the SQL totals count public blocked posts
    // and unentitled module records, so on a true zero they are replaced
    // with counts taken only after the same per-row checks.
    const totals = recovery ? await this.authorisedTotals(parsed, actor, limits) : page.totals
    return {
      results,
      ...(recovery ? {recovery} : {}),
      // Totals share the page query's predicates, which since find 406
      // include the live block, audience, community and deletion checks,
      // so a row the viewer may not see is not announced as a number
      // either. The per-row policy check above stays as the backstop for
      // documents with no live social row (modules, records), and a
      // recovery response goes further: its totals are counted only after
      // that per-row check, so an unentitled record moves nothing.
      totals,
      nextCursor: page.nextCursor,
      requestId: actor.requestId,
      tookMs,
      // Acknowledgement, not decoration: a server too old to know the
      // field ignores it and records as usual, and the absence of this
      // echo is how a client can honestly tell the person that happened.
      ephemeral: parsed.ephemeral,
    }
  }

  private resultPolicyInput(row: SearchDocumentRow, actor: SearchActorContext) {
    return {
      actorId: actor.actorId,
      accountId: actor.accountId ?? undefined,
      action: 'search.result.read',
      resource: {
        type: resourceTypeForSearch(row.entityType),
        id: row.entityId,
        ownerActorId: row.ownerId ?? undefined,
        ownerAccountId: row.accountId ?? undefined,
        visibility: row.visibility,
      },
      requestContext: {requestId: actor.requestId, correlationId: actor.correlationId},
    }
  }

  /**
   * Find 489: may this caller read this candidate? The same checks a
   * returned result passes -- module-record runtime, share and grant
   * re-evaluation, or the policy engine (audience and blocks) -- minus
   * the per-result audit row, because a count discloses no record.
   */
  private async canReadForCount(row: SearchDocumentRow, actor: SearchActorContext): Promise<boolean> {
    if (row.entityType === 'module-record') {
      return this.moduleRecordAccess.canRead(row.metadata, row.accountId, actor.accountId)
    }
    return (await this.policy.evaluate(this.resultPolicyInput(row, actor))).allowed
  }

  /**
   * Find 489: each filter removed in turn, plus all of them, counted
   * only after authorisation. The pre-policy SQL totals are never
   * used here: a private, blocked or unentitled record must not move
   * a recovery count, and an option that would still show nothing is
   * omitted, so the panel cannot hint that hidden records exist.
   * Candidates are capped; a capped count is a floor and says so.
   * No spelling correction is invented -- the query stays the
   * person's own words, and exact handles already rank first in the
   * page query.
   */
  /**
   * Per-type totals for a recovery response, counted only after
   * authorisation over the same predicates the SQL totals use (all entity
   * types, the request's other filters). Candidates share the recovery
   * cap, so a capped total is a floor; a hidden record never moves it.
   */
  private async authorisedTotals(parsed: ParsedSearchRequest, actor: SearchActorContext, limits: SearchLimits) {
    const totals = Object.fromEntries(ALL_SEARCH_TYPES.map(type => [type, 0])) as Record<GreenfieldSearchEntityType, number>
    const {rows} = await this.repository.candidateRows(
      {...parsed, entityTypes: ALL_SEARCH_TYPES}, actor, limits, RECOVERY_CANDIDATE_CAP)
    for (const row of rows) {
      if (await this.canReadForCount(row, actor)) totals[row.entityType] += 1
    }
    return totals
  }

  private async recovery(parsed: ParsedSearchRequest, actor: SearchActorContext, limits: SearchLimits): Promise<GreenfieldSearchRecovery> {
    const allTypes = ALL_SEARCH_TYPES
    const variants: Array<{remove: GreenfieldSearchRecoveryOption['remove']; value?: string; input: ParsedSearchRequest}> = []
    if (parsed.entityTypes.length < allTypes.length) {
      variants.push({remove: 'entityTypes', input: {...parsed, entityTypes: allTypes}})
    }
    for (const tag of parsed.tags) {
      variants.push({remove: 'tag', value: tag, input: {...parsed, tags: parsed.tags.filter(t => t !== tag)}})
    }
    const scalar = ['ownerId', 'accountId', 'createdAfter', 'createdBefore', 'updatedAfter', 'updatedBefore'] as const
    for (const field of scalar) {
      if (parsed[field]) variants.push({remove: field, input: {...parsed, [field]: undefined}})
    }
    if (variants.length > 1) {
      variants.push({
        remove: 'allFilters',
        input: {...parsed, entityTypes: allTypes, tags: [], ownerId: undefined, accountId: undefined,
          createdAfter: undefined, createdBefore: undefined, updatedAfter: undefined, updatedBefore: undefined},
      })
    }
    const options: GreenfieldSearchRecoveryOption[] = []
    for (const variant of variants) {
      const {rows, capped} = await this.repository.candidateRows(variant.input, actor, limits, RECOVERY_CANDIDATE_CAP)
      let count = 0
      for (const row of rows) {
        if (await this.canReadForCount(row, actor)) count += 1
      }
      if (count > 0) {
        options.push({remove: variant.remove, ...(variant.value ? {value: variant.value} : {}), count, countIsExact: !capped})
      }
    }
    return {query: parsed.query, options}
  }

  async suggestions(raw: Record<string, unknown>, actor: SearchActorContext) {
    const limits = searchLimitsFromConfig(this.config)
    const query = normalizeSearchQuery(String(raw.query ?? raw.q ?? ''), limits)
    const limit = Math.min(Number(raw.limit ?? 10) || 10, 20)
    return {
      suggestions: await this.repository.suggestions({query, accountId: actor.accountId, actorId: actor.actorId, limit}),
      requestId: actor.requestId,
    }
  }

  async listRecent(actor: SearchActorContext, raw: Record<string, unknown>) {
    const accountId = requireAccount(actor)
    const limits = searchLimitsFromConfig(this.config)
    const limit = Math.min(Number(raw.limit ?? limits.recentLimit) || limits.recentLimit, limits.recentLimit)
    return {items: await this.repository.listRecent(accountId, limit)}
  }

  async recordRecent(actor: SearchActorContext, body: Record<string, unknown>) {
    const accountId = requireAccount(actor)
    const limits = searchLimitsFromConfig(this.config)
    const parsed = parseSearchRequest(body, limits)
    if (parsed.ephemeral) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'ephemeral cannot be recorded as a recent search')
    await this.repository.recordRecent(accountId, parsed, limits)
    return {stored: true}
  }

  async deleteRecent(actor: SearchActorContext, raw: Record<string, unknown>) {
    const accountId = requireAccount(actor)
    const query = typeof raw.query === 'string' ? raw.query : undefined
    const recentSearchId = typeof raw.recentSearchId === 'string' ? raw.recentSearchId : undefined
    const deleted = await this.repository.deleteRecent(accountId, {
      recentSearchId,
      query: query ? normalizeSearchQuery(query, searchLimitsFromConfig(this.config)) : undefined,
    })
    return {deleted}
  }

  async listSaved(actor: SearchActorContext) {
    return {items: await this.repository.listSaved(requireAccount(actor))}
  }

  async createSaved(actor: SearchActorContext, body: Record<string, unknown>) {
    const accountId = requireAccount(actor)
    const limits = searchLimitsFromConfig(this.config)
    const name = textField(body.name, 120)
    if (!name) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'Saved search name is required')
    const parsed = parseSearchRequest(body, limits)
    if (parsed.ephemeral) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'ephemeral cannot be saved')
    // The same account scope rule as running a search: without it a
    // saved search could carry somebody else's account id and then fail
    // every time it was opened.
    this.assertAccountScope(parsed.accountId, actor.accountId)
    return this.repository.createSaved(accountId, {name, query: parsed.query, filters: filtersForPersistence(parsed)})
  }

  async patchSaved(actor: SearchActorContext, savedSearchId: string, body: Record<string, unknown>) {
    const accountId = requireAccount(actor)
    const patch: {name?: string; query?: string; filters?: Record<string, unknown>} = {}
    const name = textField(body.name, 120)
    if (name) patch.name = name
    if (body.query || body.q) {
      const parsed = parseSearchRequest(body, searchLimitsFromConfig(this.config))
      if (parsed.ephemeral) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'ephemeral cannot be saved')
      this.assertAccountScope(parsed.accountId, actor.accountId)
      patch.query = parsed.query
      patch.filters = filtersForPersistence(parsed)
    }
    if (Object.keys(patch).length === 0) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'Saved search patch is empty')
    return this.repository.patchSaved(accountId, savedSearchId, patch)
  }

  async deleteSaved(actor: SearchActorContext, savedSearchId: string) {
    const deleted = await this.repository.deleteSaved(requireAccount(actor), savedSearchId)
    if (!deleted) throw Object.assign(new Error('Saved search not found'), {code: 'NOT_FOUND'})
    return {deleted: true}
  }

  async health() {
    const diagnostics = await this.repository.diagnostics()
    const unhealthy = diagnostics.projectionFailures > 0 || diagnostics.projectionLag.some(item => item.lastFailureCode)
    return {
      status: unhealthy ? 'degraded' : 'healthy',
      diagnostics,
    }
  }

  diagnostics() {
    return this.repository.diagnostics()
  }

  projectionStates() {
    return this.repository.listProjectionStates()
  }

  projectionFailures() {
    return this.repository.listProjectionFailures()
  }

  async requestReindex(actor: SearchActorContext, body: Record<string, unknown>) {
    if (!actor.capabilities.includes('admin:ops')) {
      throw Object.assign(new Error('Operator access required'), {code: 'FORBIDDEN'})
    }
    const input = parseReindex(body)
    const result = await this.repository.requestReindex(input, actor)
    await this.audit.append(
      'search.reindex.requested',
      {reindexId: result.reindexId, ...input},
      {type: 'searchReindex', id: result.reindexId, actorId: actor.actorId},
      {accountId: actor.accountId, requestId: actor.requestId, correlationId: actor.correlationId},
    )
    await new GreenfieldEventBus(this.db).publish({
      eventType: 'search.reindex-requested',
      aggregateType: 'searchReindex',
      aggregateId: result.reindexId,
      actorId: actor.actorId,
      accountId: actor.accountId,
      requestId: actor.requestId,
      correlationId: actor.correlationId,
      idempotencyKey: `search.reindex-requested:${result.reindexId}`,
      visibility: 'internal',
      classification: 'internal',
      payload: {reindexId: result.reindexId, mode: input.mode, entityType: input.entityType, dryRun: input.dryRun},
      metadata: {reason: input.reason},
    })
    return result
  }

  async retryFailure(actor: SearchActorContext, failureId: string) {
    if (!actor.capabilities.includes('admin:ops')) {
      throw Object.assign(new Error('Operator access required'), {code: 'FORBIDDEN'})
    }
    const retried = await this.repository.retryFailure(failureId)
    if (!retried) throw Object.assign(new Error('Projection failure not found'), {code: 'NOT_FOUND'})
    await this.audit.append(
      'search.projection.failure.retry_requested',
      {failureId},
      {type: 'searchProjectionFailure', id: failureId, actorId: actor.actorId},
      {accountId: actor.accountId, requestId: actor.requestId, correlationId: actor.correlationId},
    )
    return {retried: true}
  }

  private assertAccountScope(requestedAccountId: string | undefined, actorAccountId: string | null): void {
    if (!requestedAccountId) return
    if (!actorAccountId) throw Object.assign(new Error('Account scope requires authentication'), {code: 'FORBIDDEN', searchCode: 'ACCOUNT_SCOPE_REQUIRED'})
    if (requestedAccountId !== actorAccountId) throw Object.assign(new Error('Account scope is not visible'), {code: 'FORBIDDEN', searchCode: 'RESOURCE_NOT_VISIBLE'})
  }

}

function withPublicIdentity<T extends {metadata: Record<string, unknown>}>(result: T, identity?: PublicIdentitySummary): T {
  if (!identity) return result
  return {
    ...result,
    metadata: {
      ...result.metadata,
      publicIdentity: identity.publicIdentity,
      premiumTier: identity.premiumTier,
      premiumBadgeVisible: identity.premiumBadgeVisible,
      verificationStatus: identity.verificationStatus,
      verifiedType: identity.verifiedType,
      isVerified: identity.isVerified,
    },
  }
}

function requireAccount(actor: SearchActorContext): string {
  if (!actor.accountId) throw Object.assign(new Error('Account authentication required'), {code: 'UNAUTHENTICATED'})
  return actor.accountId
}

function parseReindex(body: Record<string, unknown>): SearchReindexInput {
  const mode = textField(body.mode, 40)
  if (!mode || !['single-entity', 'entity-type', 'account-scope', 'full-index'].includes(mode)) {
    throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'Invalid reindex mode')
  }
  const reason = textField(body.reason, 500)
  if (!reason || reason.length < 5) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'Reindex reason is required')
  const entityType = textField(body.entityType, 40) as SearchReindexInput['entityType']
  const entityId = textField(body.entityId, 200)
  const accountId = textField(body.accountId, 200)
  if (mode === 'single-entity' && (!entityType || !entityId)) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'Single-entity reindex requires entityType and entityId')
  if (mode === 'entity-type' && !entityType) throw searchValidation('SEARCH_FILTER_NOT_ALLOWED', 'Entity-type reindex requires entityType')
  if (mode === 'account-scope' && !accountId) throw searchValidation('ACCOUNT_SCOPE_REQUIRED', 'Account-scope reindex requires accountId')
  return {mode: mode as SearchReindexInput['mode'], entityType, entityId, accountId, dryRun: Boolean(body.dryRun), reason}
}

function textField(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > max) return undefined
  return text
}
