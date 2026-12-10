/**
 * Intelligence knowledge service: claims, evidence, Claims Graph relations
 * and the governed AKI lifecycle.
 *
 * GAIA proposes, AKI verifies, the Governor authorises, MAR/Modula Runtime
 * executes through the revalidating Command Layer, the Ledger remembers.
 * Here AKI verification is the deterministic assessment in
 * @modula/intelligence-governance; promotion to canonical is the explicit
 * human Governor step by the owner, re-assessed inside the transaction.
 * Assessment alone never validates, and nothing auto-promotes.
 *
 * Ownership first: personal claims belong to their owner, workspace claims
 * require ACTIVE membership for every read, and foreign resources answer
 * 404. Workspace members may read, add evidence and challenge; validate,
 * promote, quarantine, reject, supersede and delete are owner acts in v1.
 * Knowledge never changes scope. Expiry is lazy and honest: a past
 * expires_at non-terminal claim is persisted as expired, with its event, on
 * first touch. No worker sweep runs in v1. URLs are recorded, never fetched.
 * Events are content-free: ids, states, reason codes and the claim hash.
 */
import {createHash} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  ClaimRelation,
  IntelligenceListPage,
  KnowledgeAssessment,
  KnowledgeClaim,
  KnowledgeEvidence,
  KnowledgeState,
} from '@modula/intelligence-contracts'
import {
  assessKnowledgeClaim,
  canTransitionKnowledge,
  isTerminalKnowledgeState,
  normalizeClaimKey,
} from '@modula/intelligence-governance'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {
  KnowledgeError,
  parseChallenge,
  parseCreateClaim,
  parseEmptyBody,
  parseEvidence,
  parseListQuery,
  parseSupersede,
  type EvidenceInput,
} from './validate.js'

type DbExecutor = ModulaDb | Transaction<Database>
type ClaimRow = Database['intelligence_claims']
type EvidenceRow = Database['intelligence_knowledge_evidence']
type EventType = Database['intelligence_claim_events']['event_type']

export interface ClaimDetail {
  claim: KnowledgeClaim
  evidence: KnowledgeEvidence[]
  relations: ClaimRelation[]
  assessment: KnowledgeAssessment
}

export interface ClaimEvent {
  id: string
  claimId: string
  eventType: EventType
  actorType: 'user' | 'aki' | 'governor' | 'system'
  actorAccountId: string | null
  fromState: string | null
  toState: string | null
  reasonCodes: string[]
  claimHash: string
  createdAt: string
}

const notFound = () => new KnowledgeError('NOT_FOUND', 'CLAIM_NOT_FOUND', 'Claim not found')

export class IntelligenceKnowledgeService {
  constructor(private readonly db: ModulaDb) {}

  async createClaim(accountId: string, body: unknown): Promise<ClaimDetail> {
    const input = parseCreateClaim(body)
    if (input.workspaceId && !(await this.hasWorkspaceAccess(this.db, accountId, input.workspaceId))) throw notFound()
    const now = new Date()
    const claimId = uuidv7()
    const state: KnowledgeState = input.kind === 'model_inference' ? 'hypothesised' : 'observed'
    const row: ClaimRow = {
      claim_id: claimId,
      owner_account_id: accountId,
      workspace_id: input.workspaceId,
      scope: input.scope,
      kind: input.kind,
      state,
      subject: input.subject,
      predicate: input.predicate,
      value: input.value,
      polarity: input.polarity,
      statement: input.statement,
      subject_key: normalizeClaimKey(input.subject),
      predicate_key: normalizeClaimKey(input.predicate),
      value_key: normalizeClaimKey(input.value),
      privacy_class: input.scope === 'personal' ? 'private' : 'workspace',
      confidence: null,
      calibration_method: null,
      expires_at: input.expiresAt,
      superseded_by_claim_id: null,
      canonical_at: null,
      canonical_by_account_id: null,
      created_at: now,
      updated_at: now,
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_claims').values(row).execute()
      // Intake provenance is always server-written, atomically: who stated
      // the claim, when, and the hash of the statement. Client evidence is
      // stored too, and stays just data.
      await trx.insertInto('intelligence_knowledge_evidence').values({
        evidence_id: uuidv7(),
        claim_id: claimId,
        relation: 'supports',
        source_kind: 'user_input',
        source_id: null,
        uri: null,
        content_hash: sha256(input.statement),
        captured_at: now,
        captured_by_account_id: accountId,
        capture_authority: 'owner',
        provenance: true,
        note: null,
        created_at: now,
      }).execute()
      for (const evidence of input.evidence) {
        await this.insertEvidence(trx, row, accountId, evidence, now)
      }
      await this.writeEvent(trx, row, 'claim.observed', 'user', accountId, null, state, [])
    })
    return this.getClaim(accountId, claimId)
  }

  async listClaims(accountId: string, query: Record<string, unknown>): Promise<IntelligenceListPage<KnowledgeClaim>> {
    const input = parseListQuery(query)
    const workspaceIds = await this.activeWorkspaceIds(accountId)
    let rowsQuery = this.db.selectFrom('intelligence_claims').selectAll()
      .where(eb => eb.or([
        eb.and([eb('owner_account_id', '=', accountId), eb('scope', '=', 'personal')]),
        ...(workspaceIds.length ? [eb('workspace_id', 'in', workspaceIds)] : []),
      ]))
    let countQuery = this.db.selectFrom('intelligence_claims').select(sql<number>`count(*)::int`.as('count'))
      .where(eb => eb.or([
        eb.and([eb('owner_account_id', '=', accountId), eb('scope', '=', 'personal')]),
        ...(workspaceIds.length ? [eb('workspace_id', 'in', workspaceIds)] : []),
      ]))
    if (input.scope) { rowsQuery = rowsQuery.where('scope', '=', input.scope); countQuery = countQuery.where('scope', '=', input.scope) }
    if (input.state) { rowsQuery = rowsQuery.where('state', '=', input.state); countQuery = countQuery.where('state', '=', input.state) }
    if (input.kind) { rowsQuery = rowsQuery.where('kind', '=', input.kind); countQuery = countQuery.where('kind', '=', input.kind) }
    const total = await countQuery.executeTakeFirstOrThrow()
    const rows: ClaimRow[] = await rowsQuery.orderBy('created_at', 'desc').orderBy('claim_id', 'desc').limit(input.limit + 1).offset(input.offset).execute()
    const page = rows.slice(0, input.limit)
    const items: KnowledgeClaim[] = []
    for (const row of page) items.push(toClaim(await this.expireIfDue(row)))
    return {
      items,
      nextCursor: rows.length > input.limit ? String(input.offset + input.limit) : null,
      limit: input.limit,
      total: Number(total.count),
    }
  }

  async getClaim(accountId: string, claimId: string): Promise<ClaimDetail> {
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    return this.detail(this.db, row)
  }

  async deleteClaim(accountId: string, claimId: string): Promise<{deleted: true; claimId: string}> {
    const row = await this.visibleClaim(this.db, accountId, claimId)
    this.requireOwner(row, accountId)
    await this.db.transaction().execute(async trx => {
      await this.writeEvent(trx, row, 'claim.deleted', 'user', accountId, row.state, null, [])
      // Hard deletion: claim, evidence and relations go; the content-free
      // event, carrying only the claim hash, remains.
      await trx.deleteFrom('intelligence_claims').where('claim_id', '=', claimId).execute()
    })
    return {deleted: true, claimId}
  }

  async addEvidence(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    const evidence = parseEvidence(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    if (isTerminalKnowledgeState(row.state)) throw conflict('CLAIM_TERMINAL', 'Terminal claims accept no evidence')
    await this.db.transaction().execute(async trx => {
      await this.insertEvidence(trx, row, accountId, evidence, new Date())
      await this.writeEvent(trx, row, 'claim.evidence_added', 'user', accountId, row.state, row.state, [])
    })
    return this.getClaim(accountId, claimId)
  }

  async assess(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    parseEmptyBody(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    this.requireOwner(row, accountId)
    if (isTerminalKnowledgeState(row.state)) throw conflict('CLAIM_TERMINAL', 'Terminal claims are not assessed')
    await this.db.transaction().execute(async trx => {
      const assessment = await this.assessment(trx, row)
      const next: KnowledgeState = row.state === 'observed' || row.state === 'hypothesised' ? 'incubating' : row.state
      if (next !== row.state) await this.setState(trx, row, next)
      await this.writeEvent(trx, row, 'claim.assessed', 'aki', null, row.state, next, assessment.reasonCodes)
    })
    return this.getClaim(accountId, claimId)
  }

  async validate(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    parseEmptyBody(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    this.requireOwner(row, accountId)
    if (row.state !== 'incubating') throw conflict('INVALID_STATE', 'Only an incubating claim can be validated')
    await this.db.transaction().execute(async trx => {
      const assessment = await this.assessment(trx, row)
      if (assessment.outcome !== 'eligible') {
        throw new KnowledgeError('CONFLICT', 'ASSESSMENT_NOT_ELIGIBLE', 'AKI assessment is not eligible', {assessment})
      }
      await this.setState(trx, row, 'validated')
      await this.writeEvent(trx, row, 'claim.validated', 'aki', null, row.state, 'validated', assessment.reasonCodes)
    })
    return this.getClaim(accountId, claimId)
  }

  async promote(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    parseEmptyBody(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    this.requireOwner(row, accountId)
    if (row.state !== 'validated') throw conflict('INVALID_STATE', 'Only a validated claim can become canonical')
    await this.db.transaction().execute(async trx => {
      // Governor step: an explicit human act by the owner, re-assessed
      // inside the transaction. Conflicting or insufficient is refused, so
      // a claim contradicting a live claim in scope cannot canonise until
      // one of them is superseded, quarantined or otherwise resolved.
      const assessment = await this.assessment(trx, row)
      if (assessment.outcome !== 'eligible') {
        throw new KnowledgeError('CONFLICT', 'ASSESSMENT_NOT_ELIGIBLE', 'AKI assessment is not eligible', {assessment})
      }
      const now = new Date()
      await trx.updateTable('intelligence_claims')
        .set({state: 'canonical', canonical_at: now, canonical_by_account_id: accountId, updated_at: now})
        .where('claim_id', '=', row.claim_id).execute()
      await this.writeEvent(trx, row, 'claim.canonical', 'governor', accountId, row.state, 'canonical', assessment.reasonCodes)
    })
    return this.getClaim(accountId, claimId)
  }

  async challenge(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    const {evidence} = parseChallenge(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    if (row.state !== 'canonical' && row.state !== 'validated') {
      throw conflict('INVALID_STATE', 'Only a validated or canonical claim can be challenged')
    }
    await this.db.transaction().execute(async trx => {
      if (evidence) await this.insertEvidence(trx, row, accountId, evidence, new Date())
      await this.setState(trx, row, 'incubating')
      await this.writeEvent(trx, row, 'claim.challenged', 'user', accountId, row.state, 'incubating', [])
    })
    return this.getClaim(accountId, claimId)
  }

  async quarantine(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    return this.ownerTransition(accountId, claimId, body, 'quarantined', 'claim.quarantined')
  }

  async reject(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    return this.ownerTransition(accountId, claimId, body, 'rejected', 'claim.rejected')
  }

  async supersede(accountId: string, claimId: string, body: unknown): Promise<ClaimDetail> {
    const {supersedingClaimId} = parseSupersede(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    this.requireOwner(row, accountId)
    if (!canTransitionKnowledge(row.state, 'superseded') || row.state === 'superseded') {
      throw conflict('INVALID_STATE', 'Only a validated or canonical claim can be superseded')
    }
    const next = await this.expireIfDue(await this.visibleClaim(this.db, accountId, supersedingClaimId))
    if (next.claim_id === row.claim_id) throw conflict('INVALID_SUPERSEDING_CLAIM', 'A claim cannot supersede itself')
    if (next.scope !== row.scope || next.workspace_id !== row.workspace_id
      || (row.scope === 'personal' && next.owner_account_id !== row.owner_account_id)) {
      throw conflict('SCOPE_MISMATCH', 'The superseding claim must be in the same scope')
    }
    // Incubating is accepted deliberately: a contradictory replacement
    // cannot validate while the old claim is live, so the owner supersedes
    // first and the replacement then faces assessment on its own.
    if (!['incubating', 'validated', 'canonical'].includes(next.state)) {
      throw conflict('INVALID_SUPERSEDING_CLAIM', 'The superseding claim must be incubating, validated or canonical')
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_claim_relations').values({
        relation_id: uuidv7(),
        from_claim_id: next.claim_id,
        to_claim_id: row.claim_id,
        relation: 'supersedes',
        created_by_account_id: accountId,
        created_at: new Date(),
      }).onConflict(oc => oc.doNothing()).execute()
      await trx.updateTable('intelligence_claims')
        .set({state: 'superseded', superseded_by_claim_id: next.claim_id, updated_at: new Date()})
        .where('claim_id', '=', row.claim_id).execute()
      await this.writeEvent(trx, row, 'claim.superseded', 'user', accountId, row.state, 'superseded', [])
    })
    return this.getClaim(accountId, claimId)
  }

  async events(accountId: string, claimId: string): Promise<{items: ClaimEvent[]}> {
    // Events survive deletion, so visibility is decided from the claim when
    // it exists and from the content-free event scope when it does not.
    const claim = await this.db.selectFrom('intelligence_claims').selectAll().where('claim_id', '=', claimId).executeTakeFirst()
    if (claim) {
      await this.visibleClaim(this.db, accountId, claimId)
    } else {
      const first = await this.db.selectFrom('intelligence_claim_events').selectAll().where('claim_id', '=', claimId).executeTakeFirst()
      if (!first) throw notFound()
      const visible = first.owner_account_id === accountId
        || (first.workspace_id ? await this.hasWorkspaceAccess(this.db, accountId, first.workspace_id) : false)
      if (!visible) throw notFound()
    }
    const rows = await this.db.selectFrom('intelligence_claim_events').selectAll()
      .where('claim_id', '=', claimId).orderBy('created_at', 'asc').orderBy('event_id', 'asc').execute()
    return {items: rows.map(row => ({
      id: row.event_id,
      claimId: row.claim_id,
      eventType: row.event_type,
      actorType: row.actor_type,
      actorAccountId: row.actor_account_id,
      fromState: row.from_state,
      toState: row.to_state,
      reasonCodes: Array.isArray(row.reason_codes) ? row.reason_codes.map(String) : [],
      claimHash: row.claim_hash,
      createdAt: iso(row.created_at)!,
    }))}
  }

  private async ownerTransition(
    accountId: string, claimId: string, body: unknown, next: KnowledgeState, event: EventType,
  ): Promise<ClaimDetail> {
    parseEmptyBody(body)
    const row = await this.expireIfDue(await this.visibleClaim(this.db, accountId, claimId))
    this.requireOwner(row, accountId)
    if (row.state === next || !canTransitionKnowledge(row.state, next)) {
      throw conflict('INVALID_STATE', `A ${row.state} claim cannot become ${next}`)
    }
    await this.db.transaction().execute(async trx => {
      await this.setState(trx, row, next)
      await this.writeEvent(trx, row, event, 'user', accountId, row.state, next, [])
    })
    return this.getClaim(accountId, claimId)
  }

  private requireOwner(row: ClaimRow, accountId: string): void {
    if (row.owner_account_id !== accountId) {
      throw new KnowledgeError('FORBIDDEN', 'OWNER_REQUIRED', 'This lifecycle act belongs to the claim owner')
    }
  }

  private async visibleClaim(db: DbExecutor, accountId: string, claimId: string): Promise<ClaimRow> {
    const row = await db.selectFrom('intelligence_claims').selectAll().where('claim_id', '=', claimId).executeTakeFirst()
    if (!row) throw notFound()
    if (row.owner_account_id === accountId && row.scope === 'personal') return row
    if (row.workspace_id && await this.hasWorkspaceAccess(db, accountId, row.workspace_id)) return row
    throw notFound()
  }

  /** The same ACTIVE-membership query as the action boundary, not weakened. */
  private async hasWorkspaceAccess(db: DbExecutor, accountId: string, workspaceId: string): Promise<boolean> {
    const membership = await db
      .selectFrom('greenfield_developer_organisation_memberships')
      .select('membership_id')
      .where('organisation_id', '=', workspaceId)
      .where('account_id', '=', accountId)
      .where('state', '=', 'ACTIVE')
      .executeTakeFirst()
    return Boolean(membership)
  }

  private async activeWorkspaceIds(accountId: string): Promise<string[]> {
    const rows = await this.db.selectFrom('greenfield_developer_organisation_memberships')
      .select('organisation_id').where('account_id', '=', accountId).where('state', '=', 'ACTIVE').execute()
    return rows.map(row => row.organisation_id)
  }

  private async expireIfDue(row: ClaimRow): Promise<ClaimRow> {
    if (!row.expires_at || isTerminalKnowledgeState(row.state)) return row
    if (new Date(row.expires_at).getTime() > Date.now()) return row
    await this.db.transaction().execute(async trx => {
      const updated = await trx.updateTable('intelligence_claims')
        .set({state: 'expired', updated_at: new Date()})
        .where('claim_id', '=', row.claim_id).where('state', '=', row.state)
        .returning('claim_id').executeTakeFirst()
      if (updated) await this.writeEvent(trx, row, 'claim.expired', 'system', null, row.state, 'expired', ['CLAIM_EXPIRED'])
    })
    return {...row, state: 'expired'}
  }

  private async assessment(db: DbExecutor, row: ClaimRow): Promise<KnowledgeAssessment> {
    const evidence = await db.selectFrom('intelligence_knowledge_evidence').selectAll()
      .where('claim_id', '=', row.claim_id).orderBy('created_at', 'asc').execute()
    let candidatesQuery = db.selectFrom('intelligence_claims').selectAll()
      .where('subject_key', '=', row.subject_key)
      .where('predicate_key', '=', row.predicate_key)
      .where('claim_id', '!=', row.claim_id)
      .where('scope', '=', row.scope)
    candidatesQuery = row.scope === 'personal'
      ? candidatesQuery.where('owner_account_id', '=', row.owner_account_id)
      : candidatesQuery.where('workspace_id', '=', row.workspace_id!)
    const candidates = (await candidatesQuery.execute())
      .filter(c => !c.expires_at || new Date(c.expires_at).getTime() > Date.now())
    return assessKnowledgeClaim({
      claim: {
        id: row.claim_id, state: row.state, subject: row.subject, predicate: row.predicate,
        value: row.value, polarity: row.polarity, ownerAccountId: row.owner_account_id,
        scope: row.scope, kind: row.kind, expiresAt: iso(row.expires_at),
      },
      evidence: evidence.map(toEvidence),
      candidates: candidates.map(c => ({
        id: c.claim_id, state: c.state, subject: c.subject, predicate: c.predicate, value: c.value, polarity: c.polarity,
      })),
    })
  }

  private async detail(db: DbExecutor, row: ClaimRow): Promise<ClaimDetail> {
    const evidence = await db.selectFrom('intelligence_knowledge_evidence').selectAll()
      .where('claim_id', '=', row.claim_id).orderBy('created_at', 'asc').execute()
    const relations = await db.selectFrom('intelligence_claim_relations').selectAll()
      .where(eb => eb.or([eb('from_claim_id', '=', row.claim_id), eb('to_claim_id', '=', row.claim_id)]))
      .orderBy('created_at', 'asc').execute()
    return {
      claim: toClaim(row),
      evidence: evidence.map(toEvidence),
      relations: relations.map(r => ({
        id: r.relation_id, fromClaimId: r.from_claim_id, toClaimId: r.to_claim_id,
        relation: r.relation, createdByAccountId: r.created_by_account_id, createdAt: iso(r.created_at)!,
      })),
      assessment: await this.assessment(db, row),
    }
  }

  private async insertEvidence(db: DbExecutor, row: ClaimRow, accountId: string, evidence: EvidenceInput, now: Date): Promise<void> {
    await db.insertInto('intelligence_knowledge_evidence').values({
      evidence_id: uuidv7(),
      claim_id: row.claim_id,
      relation: evidence.relation,
      source_kind: evidence.sourceKind,
      source_id: evidence.sourceId,
      uri: evidence.uri,
      content_hash: evidence.contentHash,
      captured_at: evidence.capturedAt ?? now,
      captured_by_account_id: accountId,
      capture_authority: row.owner_account_id === accountId ? 'owner' : 'workspace_member',
      provenance: false,
      note: evidence.note,
      created_at: now,
    }).execute()
  }

  private async setState(db: DbExecutor, row: ClaimRow, state: KnowledgeState): Promise<void> {
    await db.updateTable('intelligence_claims').set({state, updated_at: new Date()})
      .where('claim_id', '=', row.claim_id).execute()
  }

  private async writeEvent(
    db: DbExecutor, row: ClaimRow, eventType: EventType,
    actorType: ClaimEvent['actorType'], actorAccountId: string | null,
    fromState: string | null, toState: string | null, reasonCodes: string[],
  ): Promise<void> {
    await db.insertInto('intelligence_claim_events').values({
      event_id: uuidv7(),
      claim_id: row.claim_id,
      owner_account_id: row.owner_account_id,
      workspace_id: row.workspace_id,
      event_type: eventType,
      actor_type: actorType,
      actor_account_id: actorAccountId,
      from_state: fromState,
      to_state: toState,
      reason_codes: sql`${JSON.stringify(reasonCodes)}::jsonb`,
      claim_hash: claimHash(row),
      created_at: new Date(),
    }).execute()
  }
}

function conflict(reasonCode: string, message: string): KnowledgeError {
  return new KnowledgeError('CONFLICT', reasonCode, message)
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Hash of canonical claim content only, so a deleted claim audit proves
 * what was decided without retaining the content. */
function claimHash(row: ClaimRow): string {
  return sha256(JSON.stringify({
    scope: row.scope, kind: row.kind, subject: row.subject, predicate: row.predicate,
    value: row.value, polarity: row.polarity, statement: row.statement,
  }))
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null
}

function toClaim(row: ClaimRow): KnowledgeClaim {
  return {
    id: row.claim_id,
    ownerAccountId: row.owner_account_id,
    workspaceId: row.workspace_id,
    scope: row.scope,
    kind: row.kind,
    state: row.state,
    subject: row.subject,
    predicate: row.predicate,
    value: row.value,
    polarity: row.polarity,
    statement: row.statement,
    privacyClass: row.privacy_class,
    confidence: null,
    calibrationMethod: null,
    expiresAt: iso(row.expires_at),
    supersededByClaimId: row.superseded_by_claim_id,
    canonicalAt: iso(row.canonical_at),
    canonicalByAccountId: row.canonical_by_account_id,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  }
}

function toEvidence(row: EvidenceRow): KnowledgeEvidence {
  return {
    id: row.evidence_id,
    claimId: row.claim_id,
    relation: row.relation,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    uri: row.uri,
    contentHash: row.content_hash,
    capturedAt: iso(row.captured_at)!,
    capturedByAccountId: row.captured_by_account_id,
    captureAuthority: row.capture_authority,
    provenance: row.provenance,
    note: row.note,
    createdAt: iso(row.created_at)!,
  }
}
