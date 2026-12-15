import {sql} from 'kysely'
import type {CommunityAboutDto, CommunityRuleDto, CommunityRuleVersionDto, DeclaredIdentityLabelDto} from '@modula/api-contracts'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {CommunityService} from '../communities/service.js'
import {ProfileRepository} from '../profiles/repository.js'
import {declaredLabelsForActors} from './labels.js'
export {declaredLabelsForActors} from './labels.js'

/**
 * Finds 419 (community About + versioned rules), 422 (search relevance
 * feedback) and 423 (declared fan/parody labels). See migration 189.
 *
 * Honesty rules: no invented community rules (null until written), search
 * feedback only re-ranks the giver's own public results lightly and is
 * clearable, and a declared label is a self-declaration only — it never
 * verifies anyone, is never sold, and does not change impersonation
 * reporting or moderation in any way.
 *
 * Identity scope: declared labels honour the acting identity at the
 * manage line (the routes resolve X-Acting-Actor through
 * resolveManageActingActor, fail closed: owner or Page Admin, never an
 * Editor), so a Page/Company can declare its own label. Search feedback is deliberately
 * primary-identity only, not per acting identity: search itself runs as
 * the primary identity, so feedback stored under an acting identity would
 * never be read back, and a per-primary daily cap cannot be multiplied by
 * switching identities.
 */

export const SEARCH_FEEDBACK_DAILY_CAP = 20
export const SEARCH_FEEDBACK_POSITION_SHIFT = 2
/** Earlier rule versions returned by About (plus the current one). */
export const COMMUNITY_RULE_HISTORY_LIMIT = 20
const PUBLIC_SEARCH_ENTITY_TYPES = new Set(['post', 'profile', 'module', 'module-release'])

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/** Strip control and bidi-override characters from authored free text. */
function cleanText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim()
}

/** Same normalisation search applies (NFKC, collapsed whitespace), then lower-cased. */
export function normaliseFeedbackQuery(query: string): string {
  return query.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase().slice(0, 500)
}

export function validateRules(value: unknown): CommunityRuleDto[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw domainError('VALIDATION_FAILED', 'rules must be a list of 1 to 20 rules')
  }
  return value.map((rule, index) => {
    const title = typeof (rule as {title?: unknown})?.title === 'string' ? cleanText((rule as {title: string}).title) : ''
    const body = typeof (rule as {body?: unknown})?.body === 'string' ? cleanText((rule as {body: string}).body) : ''
    if (!title || title.length > 120 || body.length > 1000) {
      throw domainError('VALIDATION_FAILED', `Rule ${index + 1} needs a title of up to 120 characters and a body of up to 1000`)
    }
    return {title, body}
  })
}

export function validateDeclaredLabel(value: unknown, subject: unknown): {label: 'fan' | 'parody'; subject: string | null} {
  if (value !== 'fan' && value !== 'parody') throw domainError('VALIDATION_FAILED', 'label must be fan or parody')
  const text = typeof subject === 'string' ? cleanText(subject) : ''
  if (text.length > 80) throw domainError('VALIDATION_FAILED', 'subject must be up to 80 characters')
  return {label: value, subject: text || null}
}

/**
 * Light re-ranking for the giver alone, with a hard displacement bound:
 * no result — judged or not — ends more than two places from where search
 * put it, however many judgements combine. The bound is an invariant, not
 * a hope: a judged result only ever moves by single swaps, and a swap is
 * refused when it would take either side past two places from its original
 * position, when the neighbour was judged the same way, or when the
 * neighbour is not eligible. Ineligible rows (private, followers-only or
 * private entity types, as marked by the caller) are fixed anchors: they
 * never move and nothing swaps across them. Re-ranking is page-local, so
 * nothing crosses a pagination boundary and cursors cannot duplicate or
 * omit rows. Chronological sorts never call this.
 */
export function applyRelevanceFeedback<T extends {entityType: string; entityId: string}>(
  results: T[],
  feedback: Map<string, boolean>,
  isEligible: (result: T) => boolean = () => true,
): T[] {
  if (feedback.size === 0) return results
  const entries = results.map((result, original) => {
    const eligible = isEligible(result)
    return {result, original, eligible, relevant: eligible ? feedback.get(`${result.entityType}:${result.entityId}`) : undefined}
  })
  const move = (entry: (typeof entries)[number], direction: -1 | 1) => {
    for (let step = 0; step < SEARCH_FEEDBACK_POSITION_SHIFT; step++) {
      const position = entries.indexOf(entry)
      const next = position + direction
      const neighbour = entries[next]
      if (!neighbour || !neighbour.eligible) return
      // Never push a result judged the same way the other way.
      if (neighbour.relevant === entry.relevant) return
      if (Math.abs(next - entry.original) > SEARCH_FEEDBACK_POSITION_SHIFT) return
      if (Math.abs(position - neighbour.original) > SEARCH_FEEDBACK_POSITION_SHIFT) return
      entries[next] = entry
      entries[position] = neighbour
    }
  }
  for (const entry of [...entries]) if (entry.relevant === true) move(entry, -1)
  for (const entry of [...entries]) if (entry.relevant === false) move(entry, 1)
  return entries.map(entry => entry.result)
}

function ruleVersionDto(row: {version: number; rules: unknown; author_actor_id: string; created_at: Date}): CommunityRuleVersionDto {
  const rules = typeof row.rules === 'string' ? JSON.parse(row.rules) as CommunityRuleDto[] : row.rules as CommunityRuleDto[]
  return {version: row.version, rules, authorActorId: row.author_actor_id, createdAt: row.created_at.toISOString()}
}

export class TransparencyService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  async communityAbout(communityId: string, viewerActorId: string | null): Promise<CommunityAboutDto> {
    // CommunityService.get enforces visibility: private communities read
    // as missing for non-members, so About never leaks them pre-join.
    const community = await new CommunityService(this.db, this.config).get(communityId, viewerActorId)
    const [staff, versions] = await Promise.all([
      this.db.selectFrom('greenfield_community_memberships').selectAll()
        .where('community_id', '=', communityId).where('status', '=', 'active')
        .where('role', 'in', ['owner', 'admin', 'moderator']).execute(),
      // Bounded: the current version, the latest history, and one extra
      // row only to say honestly whether older versions exist. Every
      // version stays stored and citable; About is not the archive.
      this.db.selectFrom('greenfield_community_rule_versions').selectAll()
        .where('community_id', '=', communityId).orderBy('version', 'desc')
        .limit(COMMUNITY_RULE_HISTORY_LIMIT + 2).execute(),
    ])
    const identities = await new ProfileRepository(this.db).getByActorIds(staff.map(row => row.actor_id), viewerActorId)
    const rank = {owner: 0, admin: 1, moderator: 2, member: 3, restricted: 4} as const
    const moderators = staff
      .sort((a, b) => rank[a.role] - rank[b.role])
      .flatMap(row => {
        const identity = identities.get(row.actor_id)
        return identity ? [{actorId: row.actor_id, role: row.role, identity}] : []
      })
    const ruleHistoryHasMore = versions.length > COMMUNITY_RULE_HISTORY_LIMIT + 1
    const [current, ...history] = versions.slice(0, COMMUNITY_RULE_HISTORY_LIMIT + 1).map(ruleVersionDto)
    return {community, moderators, currentRules: current ?? null, ruleHistory: history, ruleHistoryHasMore}
  }

  async publishCommunityRules(communityId: string, actorId: string, value: unknown): Promise<CommunityRuleVersionDto> {
    const rules = validateRules(value)
    // One transaction under a per-community advisory lock: the deleted
    // check and the membership authorisation are read inside it and
    // held FOR SHARE to commit, so a soft-delete or self-leave cannot
    // commit between check and insert, and concurrent publishes queue
    // on the lock and
    // each compute the next version after the previous one commits,
    // instead of colliding on the primary key as an unmapped 500.
    // Immutable versions: publishing always inserts the next version,
    // never edits an earlier one (the API role has no UPDATE grant either).
    try {
      return await this.db.transaction().execute(async trx => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`community-rules:${communityId}`}, 0))`.execute(trx)
        const community = await trx.selectFrom('greenfield_communities').select('community_id')
          .where('community_id', '=', communityId).where('deleted_at', 'is', null).forShare().executeTakeFirst()
        if (!community) throw domainError('NOT_FOUND', 'Community not found')
        const membership = await trx.selectFrom('greenfield_community_memberships').selectAll()
          .where('community_id', '=', communityId).where('actor_id', '=', actorId).forShare().executeTakeFirst()
        if (!membership || membership.status !== 'active' || (membership.role !== 'owner' && membership.role !== 'admin')) {
          throw domainError('FORBIDDEN', 'Only the community owner or an admin can publish rules')
        }
        const latest = await trx.selectFrom('greenfield_community_rule_versions').select('version')
          .where('community_id', '=', communityId).orderBy('version', 'desc').executeTakeFirst()
        const row = {
          community_id: communityId,
          version: (latest?.version ?? 0) + 1,
          rules: JSON.stringify(rules) as unknown,
          author_actor_id: actorId,
          created_at: new Date(),
        }
        await trx.insertInto('greenfield_community_rule_versions').values(row).execute()
        return ruleVersionDto(row)
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') {
        throw domainError('CONFLICT', 'Rules were published at the same time; reload and publish again')
      }
      throw error
    }
  }

  async recordSearchFeedback(actorId: string, input: {query?: unknown; entityType?: unknown; entityId?: unknown; relevant?: unknown}) {
    const query = typeof input.query === 'string' ? normaliseFeedbackQuery(input.query) : ''
    const entityType = typeof input.entityType === 'string' ? input.entityType : ''
    const entityId = typeof input.entityId === 'string' ? input.entityId.trim() : ''
    if (!query || !entityId || entityId.length > 200 || typeof input.relevant !== 'boolean') {
      throw domainError('VALIDATION_FAILED', 'query, entityId and relevant are required')
    }
    if (!PUBLIC_SEARCH_ENTITY_TYPES.has(entityType)) {
      // Notes, vault folders and module records are private search; E2EE
      // content is never searched here at all. Feedback is refused, not
      // silently stored.
      throw domainError('VALIDATION_FAILED', 'Relevance feedback is only available for public search results')
    }
    // Serialised per primary identity so concurrent posts cannot race
    // past the cap, and the public-document check, the ledger and the
    // judgement commit or fail together.
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`search-feedback:${actorId}`}, 0))`.execute(trx)
      // Public-only is verified, not assumed from the type: the entity
      // must have an active public search document right now, held
      // FOR SHARE (with the owner account row) to commit so a visibility
      // flip cannot commit between check and insert. Arbitrary
      // ids, followers-only and private rows (including the giver's own)
      // and test-account rows are all refused the same way, so the answer
      // never confirms that a private entity exists.
      const document = await trx.selectFrom('search_documents').select('account_id')
        .where('entity_type', '=', entityType as 'post').where('entity_id', '=', entityId)
        .where('visibility', '=', 'public').where('status', '=', 'active').forShare().executeTakeFirst()
      const owner = document?.account_id
        ? await trx.selectFrom('greenfield_accounts').select('is_test_account').where('account_id', '=', document.account_id).forShare().executeTakeFirst()
        : undefined
      if (!document || owner?.is_test_account) {
        throw domainError('VALIDATION_FAILED', 'Relevance feedback is only available for public search results')
      }
      const existing = await trx.selectFrom('greenfield_search_relevance_feedback').select('actor_id')
        .where('actor_id', '=', actorId).where('query_normalised', '=', query)
        .where('entity_type', '=', entityType as 'post').where('entity_id', '=', entityId).executeTakeFirst()
      if (!existing) {
        // The cap counts from a daily ledger (UTC day) that clearing
        // feedback does not erase — it holds a count only, never query
        // text — so clear-and-re-add cannot reset it. Changing an
        // existing judgement is not a new judgement and is not counted.
        const usageDay = new Date().toISOString().slice(0, 10)
        const usage = await trx.selectFrom('greenfield_search_feedback_daily_usage').select('new_feedback_count')
          .where('actor_id', '=', actorId).where('usage_day', '=', usageDay).executeTakeFirst()
        if ((usage?.new_feedback_count ?? 0) >= SEARCH_FEEDBACK_DAILY_CAP) {
          throw domainError('VALIDATION_FAILED', 'Search feedback limit reached for today')
        }
        await trx.insertInto('greenfield_search_feedback_daily_usage')
          .values({actor_id: actorId, usage_day: usageDay, new_feedback_count: 1})
          .onConflict(oc => oc.columns(['actor_id', 'usage_day']).doUpdateSet({new_feedback_count: (usage?.new_feedback_count ?? 0) + 1}))
          .execute()
      }
      const now = new Date()
      await trx.insertInto('greenfield_search_relevance_feedback')
        .values({actor_id: actorId, query_normalised: query, entity_type: entityType as 'post', entity_id: entityId, relevant: input.relevant as boolean, created_at: now, updated_at: now})
        .onConflict(oc => oc.columns(['actor_id', 'query_normalised', 'entity_type', 'entity_id']).doUpdateSet({relevant: input.relevant as boolean, updated_at: now}))
        .execute()
      return {stored: true}
    })
  }

  async clearSearchFeedback(actorId: string) {
    // Judgements and their query text go; the count-only daily ledger
    // stays (the API role has no DELETE grant on it), so the cap is real.
    const result = await this.db.deleteFrom('greenfield_search_relevance_feedback').where('actor_id', '=', actorId).executeTakeFirst()
    return {cleared: Number(result.numDeletedRows)}
  }

  async feedbackForQuery(actorId: string, query: string): Promise<Map<string, boolean>> {
    const rows = await this.db.selectFrom('greenfield_search_relevance_feedback').selectAll()
      .where('actor_id', '=', actorId).where('query_normalised', '=', normaliseFeedbackQuery(query)).execute()
    return new Map(rows.map(row => [`${row.entity_type}:${row.entity_id}`, row.relevant]))
  }

  async setDeclaredLabel(actorId: string, label: unknown, subject: unknown): Promise<DeclaredIdentityLabelDto> {
    const validated = validateDeclaredLabel(label, subject)
    const now = new Date()
    await this.db.insertInto('greenfield_declared_identity_labels')
      .values({actor_id: actorId, label: validated.label, subject: validated.subject, declared_at: now, updated_at: now})
      // A changed declaration is a new declaration: declared_at resets.
      .onConflict(oc => oc.column('actor_id').doUpdateSet({label: validated.label, subject: validated.subject, declared_at: now, updated_at: now}))
      .execute()
    const labels = await declaredLabelsForActors(this.db, [actorId])
    return labels.get(actorId)!
  }

  async clearDeclaredLabel(actorId: string) {
    await this.db.deleteFrom('greenfield_declared_identity_labels').where('actor_id', '=', actorId).execute()
    return {cleared: true}
  }
}
