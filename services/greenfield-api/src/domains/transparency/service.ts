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
 */

export const SEARCH_FEEDBACK_DAILY_CAP = 20
export const SEARCH_FEEDBACK_POSITION_SHIFT = 2
const PUBLIC_SEARCH_ENTITY_TYPES = new Set(['post', 'profile', 'module', 'module-release'])

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

export function normaliseFeedbackQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200)
}

export function validateRules(value: unknown): CommunityRuleDto[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw domainError('VALIDATION_FAILED', 'rules must be a list of 1 to 20 rules')
  }
  return value.map((rule, index) => {
    const title = typeof (rule as {title?: unknown})?.title === 'string' ? (rule as {title: string}).title.trim() : ''
    const body = typeof (rule as {body?: unknown})?.body === 'string' ? (rule as {body: string}).body.trim() : ''
    if (!title || title.length > 120 || body.length > 1000) {
      throw domainError('VALIDATION_FAILED', `Rule ${index + 1} needs a title of up to 120 characters and a body of up to 1000`)
    }
    return {title, body}
  })
}

export function validateDeclaredLabel(value: unknown, subject: unknown): {label: 'fan' | 'parody'; subject: string | null} {
  if (value !== 'fan' && value !== 'parody') throw domainError('VALIDATION_FAILED', 'label must be fan or parody')
  const text = typeof subject === 'string' ? subject.trim() : ''
  if (text.length > 80) throw domainError('VALIDATION_FAILED', 'subject must be up to 80 characters')
  return {label: value, subject: text || null}
}

/**
 * Light, per-identity re-ranking: a result the identity marked relevant
 * for this query moves up at most two places, not-relevant down at most
 * two. Nobody else's results change, and chronological sorts never call
 * this. Stable for equal adjusted positions.
 */
export function applyRelevanceFeedback<T extends {entityType: string; entityId: string}>(
  results: T[],
  feedback: Map<string, boolean>,
): T[] {
  if (feedback.size === 0) return results
  return results
    .map((result, index) => {
      const relevant = feedback.get(`${result.entityType}:${result.entityId}`)
      const shift = relevant === true ? -SEARCH_FEEDBACK_POSITION_SHIFT : relevant === false ? SEARCH_FEEDBACK_POSITION_SHIFT : 0
      // On a tie a relevant result sits before unjudged ones and a
      // not-relevant one after them, so the shift is the full two places.
      return {result, index, adjusted: index + shift, tie: shift < 0 ? 0 : shift > 0 ? 2 : 1}
    })
    .sort((a, b) => a.adjusted - b.adjusted || a.tie - b.tie || a.index - b.index)
    .map(entry => entry.result)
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
      this.db.selectFrom('greenfield_community_rule_versions').selectAll()
        .where('community_id', '=', communityId).orderBy('version', 'desc').execute(),
    ])
    const profiles = await new ProfileRepository(this.db).getByActorIds(staff.map(row => row.actor_id), viewerActorId)
    const rank = {owner: 0, admin: 1, moderator: 2, member: 3, restricted: 4} as const
    const moderators = staff
      .sort((a, b) => rank[a.role] - rank[b.role])
      .flatMap(row => {
        const profile = profiles.get(row.actor_id)
        return profile ? [{actorId: row.actor_id, role: row.role, profile}] : []
      })
    const [current, ...history] = versions.map(ruleVersionDto)
    return {community, moderators, currentRules: current ?? null, ruleHistory: history}
  }

  async publishCommunityRules(communityId: string, actorId: string, value: unknown): Promise<CommunityRuleVersionDto> {
    const rules = validateRules(value)
    const membership = await this.db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', communityId).where('actor_id', '=', actorId).executeTakeFirst()
    if (!membership || membership.status !== 'active' || (membership.role !== 'owner' && membership.role !== 'admin')) {
      throw domainError('FORBIDDEN', 'Only the community owner or an admin can publish rules')
    }
    // Immutable versions: publishing always inserts the next version,
    // never edits an earlier one (the API role has no UPDATE grant either).
    return this.db.transaction().execute(async trx => {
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
    const existing = await this.db.selectFrom('greenfield_search_relevance_feedback').select('actor_id')
      .where('actor_id', '=', actorId).where('query_normalised', '=', query)
      .where('entity_type', '=', entityType as 'post').where('entity_id', '=', entityId).executeTakeFirst()
    if (!existing) {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const recent = await this.db.selectFrom('greenfield_search_relevance_feedback').select('actor_id')
        .where('actor_id', '=', actorId).where('created_at', '>=', since).execute()
      if (recent.length >= SEARCH_FEEDBACK_DAILY_CAP) {
        throw domainError('VALIDATION_FAILED', 'Search feedback limit reached for today')
      }
    }
    const now = new Date()
    await this.db.insertInto('greenfield_search_relevance_feedback')
      .values({actor_id: actorId, query_normalised: query, entity_type: entityType as 'post', entity_id: entityId, relevant: input.relevant, created_at: now, updated_at: now})
      .onConflict(oc => oc.columns(['actor_id', 'query_normalised', 'entity_type', 'entity_id']).doUpdateSet({relevant: input.relevant as boolean, updated_at: now}))
      .execute()
    return {stored: true}
  }

  async clearSearchFeedback(actorId: string) {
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
      .onConflict(oc => oc.column('actor_id').doUpdateSet({label: validated.label, subject: validated.subject, updated_at: now}))
      .execute()
    const labels = await declaredLabelsForActors(this.db, [actorId])
    return labels.get(actorId)!
  }

  async clearDeclaredLabel(actorId: string) {
    await this.db.deleteFrom('greenfield_declared_identity_labels').where('actor_id', '=', actorId).execute()
    return {cleared: true}
  }
}
