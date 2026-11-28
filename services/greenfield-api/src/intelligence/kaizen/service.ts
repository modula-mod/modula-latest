/**
 * NODUS-KAIZEN-01 — the Kaizen capture/classify/propose/approve/apply service.
 *
 * Capture friction (opt-in only) → deterministic classification → stored
 * pending proposals → user approve/reject → transactional apply. The apply
 * step is the only place server state changes, and it runs inside the same
 * transaction as the approval, so a failed apply leaves the proposal
 * pending and nothing half-applied.
 *
 * Approval is per-item consent. The server_memory_sync switch governs
 * whether approved memory/persona text is mirrored on the server at all:
 * with sync off, an approval still works but applies on-device only — the
 * server keeps the proposal, a hash, and the audit trail, never the text.
 * Retrieval tuning values carry no user text and are always stored.
 * Dataset candidates are hash-only by construction.
 */
import {sql, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {
  KAIZEN_ABSTENTION_WINDOW_DAYS,
  KAIZEN_DEFAULT_MEMORY_TOP_K,
  KAIZEN_MAX_MEMORY_TOP_K,
  KAIZEN_MEMORY_KINDS,
  KAIZEN_PERSONA_TEXT_MAX,
  KaizenValidationError,
  classifyFriction,
  normalizeMemoryText,
  sanitizeKaizenJson,
  sha256Hex,
  signalKeyForEvent,
  validateFrictionEvent,
  type KaizenFrictionInput,
  type KaizenMemoryKind,
  type KaizenMemoryScope,
  type KaizenProposalDraft,
  type KaizenProposalKind,
} from './classify.js'

export type KaizenErrorCode = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN'

export class KaizenError extends Error {
  readonly code: KaizenErrorCode
  constructor(code: KaizenErrorCode, message: string) {
    super(message)
    this.name = 'KaizenError'
    this.code = code
  }
}

type DbExecutor = ModulaDb | Transaction<Database>

const PROPOSAL_STATUSES = ['pending', 'approved', 'applied', 'rejected', 'expired', 'superseded'] as const
type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

export interface KaizenSettings {
  frictionSharing: boolean
  serverMemorySync: boolean
  datasetSharing: boolean
}

export interface KaizenProposal {
  id: string
  accountId: string
  kind: KaizenProposalKind
  status: ProposalStatus
  signalKey: string
  supersedeScope: string
  title: string
  summary: string
  payload: Record<string, unknown>
  evidence: Record<string, unknown>
  occurrenceCount: number
  firstSeenAt: string
  lastSeenAt: string
  createdAt: string
  updatedAt: string
  resolvedAt?: string
  resolvedReason?: string
  appliedEffect?: Record<string, unknown>
}

export interface KaizenAppliedState {
  personaGuidance: {text: string; version: number; proposalId: string} | null
  memories: Array<{id: string; kind: KaizenMemoryKind; scope: KaizenMemoryScope; text: string; conversationId: string | null; proposalId: string}>
  tuning: {memoryTopK: number; preferGlobalMemory: boolean; freshnessWeight: number | null}
  counts: {pendingProposals: number; activeMemories: number}
}

const MAX_FRICTION_BATCH = 25
const MAX_EVIDENCE_EVENT_IDS = 25

export class NodusKaizenService {
  constructor(private readonly db: ModulaDb) {}

  async getSettings(accountId: string): Promise<KaizenSettings> {
    const row = await this.db.selectFrom('nodus_kaizen_settings').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    return {
      frictionSharing: row?.friction_sharing ?? false,
      serverMemorySync: row?.server_memory_sync ?? false,
      datasetSharing: row?.dataset_sharing ?? false,
    }
  }

  async updateSettings(accountId: string, input: unknown): Promise<KaizenSettings> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new KaizenError('VALIDATION_FAILED', 'Settings must be an object')
    const record = input as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!['frictionSharing', 'serverMemorySync', 'datasetSharing'].includes(key)) throw new KaizenError('VALIDATION_FAILED', `Unknown settings field: ${key}`)
      if (typeof record[key] !== 'boolean') throw new KaizenError('VALIDATION_FAILED', `${key} must be a boolean`)
    }
    if (Object.keys(record).length === 0) throw new KaizenError('VALIDATION_FAILED', 'At least one setting is required')
    const current = await this.getSettings(accountId)
    const next: KaizenSettings = {
      frictionSharing: typeof record.frictionSharing === 'boolean' ? record.frictionSharing : current.frictionSharing,
      serverMemorySync: typeof record.serverMemorySync === 'boolean' ? record.serverMemorySync : current.serverMemorySync,
      datasetSharing: typeof record.datasetSharing === 'boolean' ? record.datasetSharing : current.datasetSharing,
    }
    const now = new Date()
    await this.db
      .insertInto('nodus_kaizen_settings')
      .values({account_id: accountId, friction_sharing: next.frictionSharing, server_memory_sync: next.serverMemorySync, dataset_sharing: next.datasetSharing, created_at: now, updated_at: now})
      .onConflict(oc => oc.column('account_id').doUpdateSet({friction_sharing: next.frictionSharing, server_memory_sync: next.serverMemorySync, dataset_sharing: next.datasetSharing, updated_at: now}))
      .execute()
    return next
  }

  async submitFriction(accountId: string, rawEvents: unknown): Promise<{events: Array<{id: string; kind: string}>; proposals: KaizenProposal[]}> {
    if (!Array.isArray(rawEvents) || rawEvents.length === 0) throw new KaizenError('VALIDATION_FAILED', 'events must be a non-empty array')
    if (rawEvents.length > MAX_FRICTION_BATCH) throw new KaizenError('VALIDATION_FAILED', `At most ${MAX_FRICTION_BATCH} friction events per request`)
    const settings = await this.getSettings(accountId)
    if (!settings.frictionSharing) {
      throw new KaizenError('CONFLICT', 'Kaizen friction sharing is off for this account — turn it on in Kaizen settings before sending friction')
    }
    let events: KaizenFrictionInput[]
    try {
      events = rawEvents.map(validateFrictionEvent)
    } catch (error) {
      if (error instanceof KaizenValidationError) throw new KaizenError('VALIDATION_FAILED', error.message)
      throw error
    }
    return this.db.transaction().execute(async trx => {
      // Mission links must be real and owned — never a fabricated correlation.
      const missionIds = [...new Set(events.map(event => event.missionId).filter((id): id is string => Boolean(id)))]
      if (missionIds.length > 0) {
        const rows = await trx.selectFrom('intelligence_missions').select(['mission_id', 'owner_account_id']).where('mission_id', 'in', missionIds).execute()
        const owned = new Set(rows.filter(row => row.owner_account_id === accountId).map(row => row.mission_id))
        for (const id of missionIds) {
          if (!owned.has(id)) throw new KaizenError('VALIDATION_FAILED', 'missionId must reference a mission owned by this account')
        }
      }
      // correctsMemoryId must name an active memory of this account.
      const correctIds = [...new Set(events.map(event => event.detail?.correctsMemoryId).filter((id): id is string => Boolean(id)))]
      const activeMemoryRows = await trx.selectFrom('nodus_kaizen_memories').select(['memory_id']).where('account_id', '=', accountId).where('active', '=', true).execute()
      const activeMemoryIds = new Set(activeMemoryRows.map(row => row.memory_id))
      for (const id of correctIds) {
        if (!activeMemoryIds.has(id)) throw new KaizenError('VALIDATION_FAILED', 'correctsMemoryId must reference an active memory of this account')
      }

      const now = new Date()
      const stored: Array<{id: string; kind: string; event: KaizenFrictionInput}> = []
      for (const event of events) {
        const id = uuidv7()
        await trx.insertInto('nodus_kaizen_friction_events').values({
          event_id: id,
          account_id: accountId,
          kind: event.kind,
          signal_key: signalKeyForEvent(event),
          interaction_id: event.interactionId ?? null,
          question_hash: event.questionHash ?? null,
          confidence_band: event.confidenceBand ?? null,
          rating: event.rating ?? null,
          detail: jsonb(sanitizeKaizenJson(event.detail ?? {})),
          mission_id: event.missionId ?? null,
          occurred_at: new Date(event.occurredAt),
          created_at: now,
        }).execute()
        stored.push({id, kind: event.kind, event})
      }

      // Classification state, read after the insert so the new events count.
      const windowStart = new Date(now.getTime() - KAIZEN_ABSTENTION_WINDOW_DAYS * 24 * 60 * 60_000)
      const abstentions = await trx.selectFrom('nodus_kaizen_friction_events').select(({fn}) => fn.countAll().as('count')).where('account_id', '=', accountId).where('kind', '=', 'abstention').where('created_at', '>=', windowStart).executeTakeFirst()
      const abstentionCount7d = Number(abstentions?.count ?? 0)
      const tuningRows = await trx.selectFrom('nodus_kaizen_tuning').select(['hint_key', 'hint_value']).where('account_id', '=', accountId).where('active', '=', true).execute()
      const memoryTopK = tuningValue(tuningRows, 'memory_top_k', 'number') as number | null
      const preferGlobalMemory = tuningValue(tuningRows, 'prefer_global_memory', 'boolean') as boolean | null
      let tuningOpen = Boolean(
        await trx.selectFrom('nodus_kaizen_proposals').select('proposal_id').where('account_id', '=', accountId).where('kind', '=', 'retrieval_tuning').where('status', '=', 'pending').executeTakeFirst(),
      )

      const proposals: KaizenProposal[] = []
      for (const {id: eventId, event} of stored) {
        const drafts = classifyFriction(event, {
          activeMemoryIds,
          memoryTopK,
          preferGlobalMemory,
          hasOpenTuningProposal: tuningOpen,
          abstentionCount7d,
          datasetSharing: settings.datasetSharing,
        }, now)
        for (const draft of drafts) {
          const proposal = await this.createOrAbsorb(trx, accountId, eventId, draft, now)
          if (draft.kind === 'retrieval_tuning') tuningOpen = true
          if (!proposals.some(item => item.id === proposal.id)) proposals.push(proposal)
        }
      }
      return {events: stored.map(({id, kind}) => ({id, kind})), proposals}
    })
  }

  async listProposals(accountId: string, input: {status?: unknown; limit?: unknown; offset?: unknown}): Promise<{proposals: KaizenProposal[]; total: number}> {
    const status = input.status === undefined ? undefined : String(input.status)
    if (status !== undefined && !(PROPOSAL_STATUSES as readonly string[]).includes(status)) {
      throw new KaizenError('VALIDATION_FAILED', 'status is not a supported proposal status')
    }
    const limit = input.limit === undefined ? 20 : Number(input.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new KaizenError('VALIDATION_FAILED', 'limit must be an integer between 1 and 100')
    const offset = input.offset === undefined ? 0 : Number(input.offset)
    if (!Number.isInteger(offset) || offset < 0) throw new KaizenError('VALIDATION_FAILED', 'offset must be a non-negative integer')
    let query = this.db.selectFrom('nodus_kaizen_proposals').selectAll().where('account_id', '=', accountId)
    if (status) query = query.where('status', '=', status as ProposalStatus)
    let countQuery = this.db.selectFrom('nodus_kaizen_proposals').select(({fn}) => fn.countAll().as('count')).where('account_id', '=', accountId)
    if (status) countQuery = countQuery.where('status', '=', status as ProposalStatus)
    const [rows, counted] = await Promise.all([
      query.orderBy('created_at', 'desc').limit(limit).offset(offset).execute(),
      countQuery.executeTakeFirst(),
    ])
    return {proposals: rows.map(toProposal), total: Number(counted?.count ?? 0)}
  }

  async getProposal(accountId: string, proposalId: string): Promise<KaizenProposal> {
    const row = await this.db.selectFrom('nodus_kaizen_proposals').selectAll().where('proposal_id', '=', proposalId).executeTakeFirst()
    if (!row || row.account_id !== accountId) throw new KaizenError('NOT_FOUND', 'Proposal not found')
    return toProposal(row)
  }

  async approveProposal(accountId: string, proposalId: string): Promise<{proposal: KaizenProposal; appliedEffect: Record<string, unknown>}> {
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('nodus_kaizen_proposals').selectAll().where('proposal_id', '=', proposalId).forUpdate().executeTakeFirst()
      if (!row || row.account_id !== accountId) throw new KaizenError('NOT_FOUND', 'Proposal not found')
      if (row.status !== 'pending') throw new KaizenError('CONFLICT', `Only a pending proposal can be approved (current status: ${row.status})`)
      const now = new Date()
      const settings = await this.settingsIn(trx, accountId)
      const payload = record(row.payload)
      const proposal = toProposal(row)

      await trx.updateTable('nodus_kaizen_proposals').set({status: 'approved', resolved_at: now, updated_at: now}).where('proposal_id', '=', proposalId).where('status', '=', 'pending').executeTakeFirstOrThrow()
      await this.appendEvent(trx, proposalId, 'approved', {type: 'user', id: accountId}, {kind: row.kind})

      // Apply — inside the same transaction as the approval. A failed apply
      // rolls everything back and the proposal stays pending.
      const appliedEffect = await this.applyProposal(trx, accountId, proposal, payload, settings, now)

      await trx.updateTable('nodus_kaizen_proposals').set({status: 'applied', applied_effect: jsonb(appliedEffect), updated_at: now}).where('proposal_id', '=', proposalId).where('status', '=', 'approved').executeTakeFirstOrThrow()
      await this.appendEvent(trx, proposalId, 'applied', {type: 'user', id: accountId}, {appliedEffect: sanitizeKaizenJson(appliedEffect)})

      // Supersede other pending proposals in the same scope.
      const siblings = await trx.selectFrom('nodus_kaizen_proposals').select(['proposal_id']).where('account_id', '=', accountId).where('status', '=', 'pending').where('supersede_scope', '=', row.supersede_scope).where('proposal_id', '!=', proposalId).forUpdate().execute()
      for (const sibling of siblings) {
        await trx.updateTable('nodus_kaizen_proposals').set({status: 'superseded', supersedes_proposal_id: proposalId, resolved_at: now, updated_at: now}).where('proposal_id', '=', sibling.proposal_id).where('status', '=', 'pending').execute()
        await this.appendEvent(trx, sibling.proposal_id, 'superseded', {type: 'system'}, {supersededBy: proposalId})
      }

      const updated = await trx.selectFrom('nodus_kaizen_proposals').selectAll().where('proposal_id', '=', proposalId).executeTakeFirstOrThrow()
      return {proposal: toProposal(updated), appliedEffect}
    })
  }

  async rejectProposal(accountId: string, proposalId: string, reason?: unknown): Promise<KaizenProposal> {
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) throw new KaizenError('VALIDATION_FAILED', 'reason must be a string of at most 500 characters')
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('nodus_kaizen_proposals').selectAll().where('proposal_id', '=', proposalId).forUpdate().executeTakeFirst()
      if (!row || row.account_id !== accountId) throw new KaizenError('NOT_FOUND', 'Proposal not found')
      if (row.status !== 'pending') throw new KaizenError('CONFLICT', `Only a pending proposal can be rejected (current status: ${row.status})`)
      const now = new Date()
      const cleanReason = typeof reason === 'string' ? reason.trim() : null
      await trx.updateTable('nodus_kaizen_proposals').set({status: 'rejected', resolved_at: now, resolved_reason: cleanReason || null, updated_at: now}).where('proposal_id', '=', proposalId).where('status', '=', 'pending').executeTakeFirstOrThrow()
      await this.appendEvent(trx, proposalId, 'rejected', {type: 'user', id: accountId}, {reason: cleanReason})
      const updated = await trx.selectFrom('nodus_kaizen_proposals').selectAll().where('proposal_id', '=', proposalId).executeTakeFirstOrThrow()
      return toProposal(updated)
    })
  }

  async getAppliedState(accountId: string): Promise<KaizenAppliedState> {
    const [personaRows, memoryRows, tuningRows, pending] = await Promise.all([
      this.db.selectFrom('nodus_kaizen_persona_guidance').selectAll().where('account_id', '=', accountId).where('active', '=', true).orderBy('version', 'desc').executeTakeFirst(),
      this.db.selectFrom('nodus_kaizen_memories').selectAll().where('account_id', '=', accountId).where('active', '=', true).orderBy('updated_at', 'desc').execute(),
      this.db.selectFrom('nodus_kaizen_tuning').selectAll().where('account_id', '=', accountId).where('active', '=', true).execute(),
      this.db.selectFrom('nodus_kaizen_proposals').select(({fn}) => fn.countAll().as('count')).where('account_id', '=', accountId).where('status', '=', 'pending').executeTakeFirst(),
    ])
    const memoryTopK = tuningValue(tuningRows, 'memory_top_k', 'number') as number | null
    const preferGlobalMemory = tuningValue(tuningRows, 'prefer_global_memory', 'boolean') as boolean | null
    const freshnessWeight = tuningValue(tuningRows, 'freshness_weight', 'number') as number | null
    return {
      personaGuidance: personaRows ? {text: personaRows.text, version: personaRows.version, proposalId: personaRows.proposal_id} : null,
      memories: memoryRows.map(row => ({
        id: row.memory_id,
        kind: row.kind as KaizenMemoryKind,
        scope: row.scope as KaizenMemoryScope,
        text: row.text,
        conversationId: row.conversation_id,
        proposalId: row.proposal_id,
      })),
      tuning: {
        memoryTopK: memoryTopK ?? KAIZEN_DEFAULT_MEMORY_TOP_K,
        preferGlobalMemory: preferGlobalMemory ?? false,
        freshnessWeight,
      },
      counts: {pendingProposals: Number(pending?.count ?? 0), activeMemories: memoryRows.length},
    }
  }

  async listDatasetCandidates(accountId: string, input: {limit?: unknown; offset?: unknown}): Promise<{candidates: Array<Record<string, unknown>>; total: number}> {
    const limit = input.limit === undefined ? 20 : Number(input.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new KaizenError('VALIDATION_FAILED', 'limit must be an integer between 1 and 100')
    const offset = input.offset === undefined ? 0 : Number(input.offset)
    if (!Number.isInteger(offset) || offset < 0) throw new KaizenError('VALIDATION_FAILED', 'offset must be a non-negative integer')
    const [rows, counted] = await Promise.all([
      this.db.selectFrom('nodus_kaizen_dataset_candidates').selectAll().where('account_id', '=', accountId).orderBy('created_at', 'desc').limit(limit).offset(offset).execute(),
      this.db.selectFrom('nodus_kaizen_dataset_candidates').select(({fn}) => fn.countAll().as('count')).where('account_id', '=', accountId).executeTakeFirst(),
    ])
    return {
      candidates: rows.map(row => ({
        id: row.candidate_id,
        proposalId: row.proposal_id,
        questionHash: row.question_hash,
        originalAnswerHash: row.original_answer_hash,
        verifiedAnswerHash: row.verified_answer_hash,
        sourceVerificationId: row.source_verification_id,
        privacyClass: row.privacy_class,
        status: row.status,
        createdAt: row.created_at.toISOString(),
      })),
      total: Number(counted?.count ?? 0),
    }
  }

  private async settingsIn(trx: Transaction<Database>, accountId: string): Promise<KaizenSettings> {
    const row = await trx.selectFrom('nodus_kaizen_settings').selectAll().where('account_id', '=', accountId).executeTakeFirst()
    return {
      frictionSharing: row?.friction_sharing ?? false,
      serverMemorySync: row?.server_memory_sync ?? false,
      datasetSharing: row?.dataset_sharing ?? false,
    }
  }

  private async createOrAbsorb(
    trx: Transaction<Database>,
    accountId: string,
    eventId: string,
    draft: KaizenProposalDraft,
    now: Date,
  ): Promise<KaizenProposal> {
    const open = await trx.selectFrom('nodus_kaizen_proposals').selectAll().where('account_id', '=', accountId).where('signal_key', '=', draft.signalKey).where('status', '=', 'pending').forUpdate().executeTakeFirst()
    if (open) {
      const evidence = record(open.evidence)
      const eventIds = Array.isArray(evidence.frictionEventIds) ? (evidence.frictionEventIds as unknown[]).filter((id): id is string => typeof id === 'string') : []
      eventIds.push(eventId)
      const updated = await trx.updateTable('nodus_kaizen_proposals').set({
        occurrence_count: open.occurrence_count + 1,
        last_seen_at: now,
        updated_at: now,
        evidence: jsonb({...evidence, frictionEventIds: eventIds.slice(-MAX_EVIDENCE_EVENT_IDS)}),
      }).where('proposal_id', '=', open.proposal_id).where('status', '=', 'pending').returningAll().executeTakeFirstOrThrow()
      await this.appendEvent(trx, open.proposal_id, 'occurrence', {type: 'system'}, {eventId, occurrenceCount: updated.occurrence_count})
      return toProposal(updated)
    }
    const proposalId = uuidv7()
    const evidence = sanitizeKaizenJson({...draft.evidence, frictionEventIds: [eventId]})
    await trx.insertInto('nodus_kaizen_proposals').values({
      proposal_id: proposalId,
      account_id: accountId,
      kind: draft.kind,
      status: 'pending',
      signal_key: draft.signalKey,
      supersede_scope: draft.supersedeScope,
      title: draft.title,
      summary: draft.summary,
      payload: jsonb(sanitizeKaizenJson(draft.payload)),
      evidence: jsonb(evidence),
      occurrence_count: 1,
      first_seen_at: now,
      last_seen_at: now,
      created_at: now,
      updated_at: now,
      resolved_at: null,
      resolved_reason: null,
      supersedes_proposal_id: null,
      applied_effect: null,
    }).execute()
    await this.appendEvent(trx, proposalId, 'proposed', {type: 'system'}, {kind: draft.kind, signalKey: draft.signalKey})
    const created = await trx.selectFrom('nodus_kaizen_proposals').selectAll().where('proposal_id', '=', proposalId).executeTakeFirstOrThrow()
    return toProposal(created)
  }

  private async applyProposal(
    trx: Transaction<Database>,
    accountId: string,
    proposal: KaizenProposal,
    payload: Record<string, unknown>,
    settings: KaizenSettings,
    now: Date,
  ): Promise<Record<string, unknown>> {
    switch (proposal.kind) {
      case 'memory_add':
      case 'memory_correct': {
        const text = typeof payload.text === 'string' ? normalizeMemoryText(payload.text) : ''
        const kind = typeof payload.kind === 'string' && (KAIZEN_MEMORY_KINDS as readonly string[]).includes(payload.kind) ? payload.kind : 'generalFact'
        const scope = payload.scope === 'conversation' ? 'conversation' : 'global'
        const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : null
        if (!text || text.length < 8 || text.length > 200) throw new KaizenError('VALIDATION_FAILED', 'Approved memory text is invalid')
        if (scope === 'conversation' && !conversationId) throw new KaizenError('VALIDATION_FAILED', 'Conversation-scoped memory requires a conversation id')
        // Sync off: the approval applies on-device only. The server keeps
        // the proposal, a hash and the audit trail — never the text.
        if (!settings.serverMemorySync) {
          return {appliedOn: 'device', storedOnServer: false, textSha256: sha256Hex(text.toLowerCase()), kind, scope}
        }
        const memoryId = uuidv7()
        // Validate the old memory first, then insert the replacement BEFORE
        // pointing the old row at it: superseded_by is a foreign key, so
        // the new row must exist before the old row references it.
        let oldId: string | null = null
        if (proposal.kind === 'memory_correct') {
          oldId = typeof payload.memoryId === 'string' ? payload.memoryId : ''
          const old = await trx.selectFrom('nodus_kaizen_memories').selectAll().where('memory_id', '=', oldId).where('account_id', '=', accountId).forUpdate().executeTakeFirst()
          if (!old || !old.active) throw new KaizenError('CONFLICT', 'The memory this proposal corrects is no longer active')
        }
        await trx.insertInto('nodus_kaizen_memories').values({
          memory_id: memoryId,
          account_id: accountId,
          proposal_id: proposal.id,
          kind: kind as KaizenMemoryKind,
          scope: scope as KaizenMemoryScope,
          text,
          conversation_id: conversationId,
          source: 'kaizen_proposal',
          active: true,
          superseded_by: null,
          created_at: now,
          updated_at: now,
        }).execute()
        if (oldId) {
          await trx.updateTable('nodus_kaizen_memories').set({active: false, superseded_by: memoryId, updated_at: now}).where('memory_id', '=', oldId).execute()
        }
        return {appliedOn: 'server', storedOnServer: true, memoryId, kind, scope}
      }
      case 'persona_guidance': {
        const text = typeof payload.text === 'string' ? normalizeMemoryText(payload.text) : ''
        if (!text || text.length > KAIZEN_PERSONA_TEXT_MAX) throw new KaizenError('VALIDATION_FAILED', 'Approved persona guidance is invalid')
        if (!settings.serverMemorySync) {
          return {appliedOn: 'device', storedOnServer: false, textSha256: sha256Hex(text.toLowerCase())}
        }
        await trx.updateTable('nodus_kaizen_persona_guidance').set({active: false}).where('account_id', '=', accountId).where('active', '=', true).execute()
        const latest = await trx.selectFrom('nodus_kaizen_persona_guidance').select(({fn}) => fn.max('version').as('max')).where('account_id', '=', accountId).executeTakeFirst()
        const version = Number(latest?.max ?? 0) + 1
        const guidanceId = uuidv7()
        await trx.insertInto('nodus_kaizen_persona_guidance').values({
          guidance_id: guidanceId,
          account_id: accountId,
          proposal_id: proposal.id,
          text,
          version,
          active: true,
          created_at: now,
        }).execute()
        return {appliedOn: 'server', storedOnServer: true, guidanceId, version}
      }
      case 'retrieval_tuning': {
        const hintKey = payload.hintKey
        const hintValue = payload.hintValue
        if (hintKey === 'memory_top_k') {
          if (typeof hintValue !== 'number' || !Number.isInteger(hintValue) || hintValue < KAIZEN_DEFAULT_MEMORY_TOP_K + 1 || hintValue > KAIZEN_MAX_MEMORY_TOP_K) {
            throw new KaizenError('VALIDATION_FAILED', 'Approved memory_top_k is out of range')
          }
        } else if (hintKey === 'prefer_global_memory') {
          if (hintValue !== true) throw new KaizenError('VALIDATION_FAILED', 'Approved prefer_global_memory is invalid')
        } else if (hintKey === 'freshness_weight') {
          if (typeof hintValue !== 'number' || hintValue < 0 || hintValue > 1) throw new KaizenError('VALIDATION_FAILED', 'Approved freshness_weight is out of range')
        } else {
          throw new KaizenError('VALIDATION_FAILED', 'Approved tuning key is not supported')
        }
        await trx.updateTable('nodus_kaizen_tuning').set({active: false}).where('account_id', '=', accountId).where('hint_key', '=', hintKey as 'memory_top_k' | 'prefer_global_memory' | 'freshness_weight').where('active', '=', true).execute()
        const tuningId = uuidv7()
        await trx.insertInto('nodus_kaizen_tuning').values({
          tuning_id: tuningId,
          account_id: accountId,
          proposal_id: proposal.id,
          hint_key: hintKey as 'memory_top_k' | 'prefer_global_memory' | 'freshness_weight',
          hint_value: jsonb(hintValue),
          active: true,
          created_at: now,
        }).execute()
        return {appliedOn: 'server', storedOnServer: true, tuningId, hintKey, hintValue}
      }
      case 'dataset_candidate': {
        const privacyClass = payload.privacyClass
        if (privacyClass !== 'public_data' && privacyClass !== 'internal_non_secret') {
          throw new KaizenError('VALIDATION_FAILED', 'Dataset candidate privacy class is not eligible')
        }
        const hash = (value: unknown): string | null => (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null)
        const candidateId = uuidv7()
        await trx.insertInto('nodus_kaizen_dataset_candidates').values({
          candidate_id: candidateId,
          account_id: accountId,
          proposal_id: proposal.id,
          question_hash: hash(payload.questionHash),
          original_answer_hash: hash(payload.originalAnswerHash),
          verified_answer_hash: hash(payload.verifiedAnswerHash),
          source_verification_id: typeof payload.sourceVerificationId === 'string' ? payload.sourceVerificationId : null,
          privacy_class: privacyClass,
          status: 'pending_review',
          created_at: now,
        }).execute()
        return {appliedOn: 'server', storedOnServer: true, candidateId, status: 'pending_review'}
      }
      default:
        throw new KaizenError('VALIDATION_FAILED', 'Proposal kind cannot be applied')
    }
  }

  private async appendEvent(
    db: DbExecutor,
    proposalId: string,
    eventType: 'proposed' | 'occurrence' | 'approved' | 'applied' | 'rejected' | 'expired' | 'superseded',
    actor: {type: 'user' | 'system' | 'nodus'; id?: string},
    payload: Record<string, unknown>,
  ): Promise<void> {
    await db.insertInto('nodus_kaizen_proposal_events').values({
      event_id: uuidv7(),
      proposal_id: proposalId,
      event_type: eventType,
      actor_type: actor.type,
      actor_id: actor.id ?? null,
      payload: jsonb(sanitizeKaizenJson(payload)),
      created_at: new Date(),
    }).execute()
  }
}

function tuningValue(rows: Array<{hint_key: string; hint_value: unknown}>, key: string, type: 'number' | 'boolean'): number | boolean | null {
  const row = rows.find(item => item.hint_key === key)
  if (!row) return null
  return typeof row.hint_value === type ? (row.hint_value as number | boolean) : null
}

function toProposal(row: Database['nodus_kaizen_proposals']): KaizenProposal {
  return {
    id: row.proposal_id,
    accountId: row.account_id,
    kind: row.kind as KaizenProposalKind,
    status: row.status as ProposalStatus,
    signalKey: row.signal_key,
    supersedeScope: row.supersede_scope,
    title: row.title,
    summary: row.summary,
    payload: record(row.payload),
    evidence: record(row.evidence),
    occurrenceCount: row.occurrence_count,
    firstSeenAt: row.first_seen_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString(),
    resolvedReason: row.resolved_reason ?? undefined,
    appliedEffect: row.applied_effect ? record(row.applied_effect) : undefined,
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}
