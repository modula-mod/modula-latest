/**
 * Doors, the Trust Ladder and Repair (migration 187, Matei's ideas
 * Moliboo 1-3). Policy the runtime enforces, never prompt text.
 *
 * Doors: what a Moliboo may bring up, per structured source that exists
 * today (goals, care, personal_memory). `evaluateDoors` is the one
 * authority every consumer asks: proactive purposes (the greeting) may
 * use only an open door; conversational retrieval may use open freely,
 * ask_first only for what the person actually asked about
 * (`prompted_only` -- no pinned/unprompted injection), and never not at
 * all. Management reads (the memory centre, sync, export) are not
 * doors: a closed door hides a subject from the companion, never from
 * its owner. No topic doors in v1 -- nothing tags a memory with a topic.
 *
 * Trust: per installed module, no XP and no score. observe = queries
 * only, writes are not even advertised; suggest = a write may be
 * proposed but the boundary will not execute it; draft = an approved
 * write lands as a draft the owner applies or discards; approve = the
 * status quo, the existing Governor approval executes. There is no
 * unattended named routine: the constitution says a grant never makes
 * a write autonomous, and that decision is Andrei's, not this code's.
 *
 * Repair: the owner marks a real governed execution wrong. Undo is the
 * reversal that exists (delete a created record still at the revision
 * the run made; an edited record is never destroyed to look tidy), and
 * prevention is a deterministic rule the action boundary enforces.
 * Audit events are content-free.
 */
import {sql, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {GreenfieldModuleRecordService} from '../../modules/record-service.js'

export const DOOR_DOMAINS = ['goals', 'care', 'personal_memory'] as const
export type DoorDomain = (typeof DOOR_DOMAINS)[number]
export type DoorState = 'open' | 'ask_first' | 'never'
export const TRUST_LEVELS = ['observe', 'suggest', 'draft', 'approve'] as const
export type TrustLevel = (typeof TRUST_LEVELS)[number]
export type DoorPurpose = 'greeting' | 'proactive' | 'retrieval'

export class MolibooCoreError extends Error {
  constructor(readonly code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT', message: string) {
    super(message)
    this.name = 'MolibooCoreError'
  }
}

type DbExecutor = ModulaDb | Transaction<Database>
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

export class MolibooCoreService {
  private readonly records: GreenfieldModuleRecordService
  constructor(private readonly db: ModulaDb,
    private readonly config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>) {
    this.records = new GreenfieldModuleRecordService(db, config)
  }

  // ---- Doors -------------------------------------------------------------
  async getDoors(accountId: string) {
    const rows = await this.db.selectFrom('moliboo_doors').selectAll()
      .where('account_id', '=', accountId).execute()
    const byDomain = new Map(rows.map(r => [r.domain, r]))
    return {
      doors: DOOR_DOMAINS.map(domain => ({
        domain,
        state: (byDomain.get(domain)?.state ?? 'open') as DoorState,
        explicit: byDomain.has(domain),
        updatedAt: byDomain.get(domain)?.updated_at.toISOString() ?? null,
      })),
      note: 'Doors cover goals, care and personal memory. Topic doors need tagged memories first; nothing here guesses a topic from words.',
    }
  }

  async putDoor(accountId: string, domain: unknown, state: unknown) {
    if (!DOOR_DOMAINS.includes(domain as DoorDomain)) throw new MolibooCoreError('NOT_FOUND', 'Door not found')
    if (!['open', 'ask_first', 'never'].includes(String(state))) {
      throw new MolibooCoreError('VALIDATION_FAILED', 'state must be open, ask_first or never')
    }
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const before = await trx.selectFrom('moliboo_doors').selectAll()
        .where('account_id', '=', accountId).where('domain', '=', domain as DoorDomain)
        .forUpdate().executeTakeFirst()
      await trx.insertInto('moliboo_doors')
        .values({account_id: accountId, domain: domain as DoorDomain, state: state as DoorState, updated_at: now})
        .onConflict(oc => oc.columns(['account_id', 'domain']).doUpdateSet({state: state as DoorState, updated_at: now}))
        .execute()
      await this.event(trx, accountId, 'door.changed', String(domain), before?.state ?? 'open', String(state), {})
    })
    return this.getDoors(accountId)
  }

  /** The single policy answer, audited content-free on every ask. */
  async evaluateDoors(accountId: string, body: unknown) {
    const input = record(body)
    const purpose = input.purpose
    if (!['greeting', 'proactive', 'retrieval'].includes(String(purpose))) {
      throw new MolibooCoreError('VALIDATION_FAILED', 'purpose must be greeting, proactive or retrieval')
    }
    const asked = Array.isArray(input.domains) && input.domains.length > 0 ? input.domains : [...DOOR_DOMAINS]
    const domains = [...new Set(asked.map(String))]
    if (domains.some(d => !DOOR_DOMAINS.includes(d as DoorDomain))) {
      throw new MolibooCoreError('VALIDATION_FAILED', 'unknown door domain')
    }
    const {doors} = await this.getDoors(accountId)
    const stateOf = new Map(doors.map(d => [d.domain, d.state]))
    const decisions = domains.map(domain => {
      const state = stateOf.get(domain as DoorDomain) ?? 'open'
      const access = purpose === 'retrieval'
        ? state === 'open' ? 'allowed' : state === 'ask_first' ? 'prompted_only' : 'denied'
        : state === 'open' ? 'allowed' : 'denied'
      return {domain, state, access}
    })
    await this.event(this.db, accountId, 'door.evaluated', String(purpose), null, null,
      {decisions: decisions.map(d => `${d.domain}:${d.access}`)})
    return {purpose, decisions}
  }

  async listAudit(accountId: string, limitRaw: unknown) {
    const limit = limitRaw === undefined ? 50 : Number(limitRaw)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new MolibooCoreError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200')
    }
    const rows = await this.db.selectFrom('moliboo_core_events').selectAll()
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'desc').orderBy('event_id', 'desc').limit(limit).execute()
    return {events: rows.map(r => ({
      id: r.event_id, type: r.event_type, subject: r.subject,
      from: r.from_state, to: r.to_state, detail: r.detail,
      createdAt: r.created_at.toISOString(),
    }))}
  }

  // ---- Trust Ladder --------------------------------------------------------
  async listTrust(accountId: string) {
    const [grants, rules] = await Promise.all([
      this.db.selectFrom('moliboo_trust_grants').selectAll().where('account_id', '=', accountId)
        .orderBy('module_id').execute(),
      this.db.selectFrom('moliboo_prevention_rules').selectAll().where('account_id', '=', accountId)
        .where('revoked_at', 'is', null).orderBy('created_at', 'desc').execute(),
    ])
    return {
      defaultLevel: 'approve' as TrustLevel,
      grants: grants.map(g => ({moduleId: g.module_id, level: g.level, updatedAt: g.updated_at.toISOString()})),
      preventionRules: rules.map(r => ({id: r.rule_id, moduleId: r.module_id, capability: r.capability,
        repairId: r.repair_id, createdAt: r.created_at.toISOString()})),
      note: 'No XP and nothing to buy. A named routine that writes unattended is not offered: a grant never makes a write autonomous.',
    }
  }

  async putTrust(accountId: string, moduleId: string, level: unknown) {
    if (level === 'named_routine') {
      throw new MolibooCoreError('VALIDATION_FAILED',
        'A named routine that writes unattended does not exist yet: a grant never makes a write autonomous')
    }
    if (!TRUST_LEVELS.includes(level as TrustLevel)) {
      throw new MolibooCoreError('VALIDATION_FAILED', `level must be one of ${TRUST_LEVELS.join(', ')}`)
    }
    if (!(await this.installedModule(accountId, moduleId))) throw new MolibooCoreError('NOT_FOUND', 'Installed module not found')
    await this.setTrust(accountId, moduleId, level as TrustLevel)
    return this.listTrust(accountId)
  }

  async clearTrust(accountId: string, moduleId: string) {
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}), hashtext(${moduleId}))`.execute(trx)
      const before = await trx.selectFrom('moliboo_trust_grants').selectAll()
        .where('account_id', '=', accountId).where('module_id', '=', moduleId).forUpdate().executeTakeFirst()
      if (!before) return
      await trx.deleteFrom('moliboo_trust_grants')
        .where('account_id', '=', accountId).where('module_id', '=', moduleId).execute()
      await this.event(trx, accountId, 'trust.cleared', moduleId, before.level, 'approve', {})
    })
    return this.listTrust(accountId)
  }

  async revokePrevention(accountId: string, ruleId: string) {
    const now = new Date()
    const updated = await this.db.updateTable('moliboo_prevention_rules').set({revoked_at: now})
      .where('rule_id', '=', ruleId).where('account_id', '=', accountId).where('revoked_at', 'is', null)
      .returningAll().executeTakeFirst()
    if (!updated) throw new MolibooCoreError('NOT_FOUND', 'Prevention rule not found')
    await this.event(this.db, accountId, 'prevention.revoked', updated.capability, 'active', 'revoked', {moduleId: updated.module_id})
    return this.listTrust(accountId)
  }

  /** Boundary policy: level plus exact blocked capabilities. */
  async policyFor(accountId: string, moduleId: string): Promise<{level: TrustLevel; blocked: Set<string>}> {
    const [grant, rules] = await Promise.all([
      this.db.selectFrom('moliboo_trust_grants').selectAll()
        .where('account_id', '=', accountId).where('module_id', '=', moduleId).executeTakeFirst(),
      this.db.selectFrom('moliboo_prevention_rules').select('capability')
        .where('account_id', '=', accountId).where('module_id', '=', moduleId)
        .where('revoked_at', 'is', null).execute(),
    ])
    return {level: (grant?.level ?? 'approve') as TrustLevel, blocked: new Set(rules.map(r => r.capability))}
  }

  // ---- Drafts (draft-level writes) -----------------------------------------
  async createDraft(accountId: string, input: {proposalId: string; moduleId: string; collection: string;
    capability: string; input: Record<string, unknown>}) {
    const existing = await this.db.selectFrom('moliboo_action_drafts').selectAll()
      .where('proposal_id', '=', input.proposalId).executeTakeFirst()
    if (existing) {
      if (existing.account_id !== accountId) throw new MolibooCoreError('CONFLICT', 'Draft belongs to another account')
      return draftView(existing)
    }
    const row: Database['moliboo_action_drafts'] = {
      draft_id: uuidv7(), account_id: accountId, proposal_id: input.proposalId,
      module_id: input.moduleId, collection: input.collection, capability: input.capability,
      input: jsonb(input.input) as never, status: 'draft', applied_record_id: null,
      created_at: new Date(), resolved_at: null,
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('moliboo_action_drafts').values(row).execute()
      await this.event(trx, accountId, 'draft.created', input.capability, null, 'draft', {moduleId: input.moduleId})
    })
    return draftView({...row, input: input.input})
  }

  async listDrafts(accountId: string) {
    const rows = await this.db.selectFrom('moliboo_action_drafts').selectAll()
      .where('account_id', '=', accountId).orderBy('created_at', 'desc').limit(100).execute()
    return {drafts: rows.map(draftView)}
  }

  async resolveDraft(accountId: string, draftId: string, action: 'apply' | 'discard') {
    const updated = await this.db.transaction().execute(async trx => {
      const draft = await trx.selectFrom('moliboo_action_drafts').selectAll()
        .where('draft_id', '=', draftId).where('account_id', '=', accountId).forUpdate().executeTakeFirst()
      if (!draft) throw new MolibooCoreError('NOT_FOUND', 'Draft not found')
      if (draft.status !== 'draft') throw new MolibooCoreError('CONFLICT', `Draft is already ${draft.status}`)
      let appliedRecordId: string | null = null
      if (action === 'apply') {
        const input = record(draft.input)
        const created = record(await new GreenfieldModuleRecordService(trx, this.config).create(accountId, draft.module_id, draft.collection, {
          data: input.data,
          visibility: typeof input.visibility === 'string' ? input.visibility : undefined,
          recordId: typeof input.recordId === 'string' ? input.recordId : undefined,
          mutationId: `moliboo-draft:${draft.draft_id}`,
        }))
        appliedRecordId = String(created.record_id ?? created.recordId ?? '') || null
      }
      const now = new Date()
      const row = await trx.updateTable('moliboo_action_drafts')
        .set({status: action === 'apply' ? 'applied' : 'discarded', applied_record_id: appliedRecordId, resolved_at: now})
        .where('draft_id', '=', draftId).where('status', '=', 'draft')
        .returningAll().executeTakeFirst()
      if (!row) throw new MolibooCoreError('CONFLICT', 'Draft was resolved at the same time')
      await this.event(trx, accountId, action === 'apply' ? 'draft.applied' : 'draft.discarded',
        draft.capability, 'draft', row.status, {moduleId: draft.module_id})
      return row
    })
    return draftView(updated)
  }

  // ---- Repair ---------------------------------------------------------------
  async createRepair(accountId: string, body: unknown) {
    const input = record(body)
    const executionId = typeof input.executionId === 'string' ? input.executionId : ''
    if (!executionId) throw new MolibooCoreError('VALIDATION_FAILED', 'executionId is required')
    const note = input.note === undefined || input.note === null ? null : String(input.note).trim()
    if (note !== null && (note.length < 1 || note.length > 500)) {
      throw new MolibooCoreError('VALIDATION_FAILED', 'note must be 1 to 500 characters')
    }
    const existing = await this.db.selectFrom('moliboo_repairs').selectAll()
      .where('account_id', '=', accountId).where('execution_id', '=', executionId).executeTakeFirst()
    if (existing) return repairView(existing)
    const run = await this.db.selectFrom('intelligence_runs').selectAll()
      .where('execution_id', '=', executionId).executeTakeFirst()
    const mission = run && await this.db.selectFrom('intelligence_missions').selectAll()
      .where('mission_id', '=', run.mission_id).executeTakeFirst()
    if (!run || !mission || mission.owner_account_id !== accountId) {
      throw new MolibooCoreError('NOT_FOUND', 'Execution not found')
    }
    const proposal = await this.db.selectFrom('intelligence_proposals').selectAll()
      .where('proposal_id', '=', run.proposal_id).executeTakeFirstOrThrow()
    const undoState = run.status === 'completed' && proposal.family === 'record.create'
      && !record(run.result).draftId ? 'available' : 'not_applicable'
    const now = new Date()
    const row: Database['moliboo_repairs'] = {
      repair_id: uuidv7(), account_id: accountId, mission_id: run.mission_id,
      execution_id: executionId, proposal_id: run.proposal_id, module_id: proposal.module_id,
      family: proposal.family, capability: proposal.capability, note,
      undo_state: undoState, prevention: null, created_at: now, updated_at: now,
    }
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('moliboo_repairs').values(row).execute()
      await this.event(trx, accountId, 'repair.created', proposal.capability, null, undoState,
        {family: proposal.family, executionStatus: run.status})
    })
    return repairView(row)
  }

  async listRepairs(accountId: string) {
    const rows = await this.db.selectFrom('moliboo_repairs').selectAll()
      .where('account_id', '=', accountId).orderBy('created_at', 'desc').limit(100).execute()
    return {repairs: rows.map(repairView)}
  }

  async undoRepair(accountId: string, repairId: string) {
    const repair = await this.ownedRepair(accountId, repairId)
    if (repair.undo_state === 'done' || repair.undo_state === 'already_gone') return repairView(repair)
    if (repair.undo_state !== 'available') {
      throw new MolibooCoreError('CONFLICT', `This run cannot be undone (${repair.undo_state})`)
    }
    const run = await this.db.selectFrom('intelligence_runs').selectAll()
      .where('execution_id', '=', repair.execution_id).executeTakeFirstOrThrow()
    const proposal = await this.db.selectFrom('intelligence_proposals').selectAll()
      .where('proposal_id', '=', repair.proposal_id).executeTakeFirstOrThrow()
    const result = record(run.result)
    const recordId = String(result.record_id ?? result.recordId ?? '')
    const createdRevision = Number(result.revision)
    const collection = String(record(proposal.input).collection ?? '')
    if (!recordId || !Number.isInteger(createdRevision) || !collection || !repair.module_id) {
      return this.setUndo(accountId, repair, 'not_applicable')
    }
    const current = await this.db.selectFrom('greenfield_module_records').selectAll()
      .where('account_id', '=', accountId).where('module_id', '=', repair.module_id)
      .where('collection', '=', collection).where('record_id', '=', recordId).executeTakeFirst()
    if (!current || current.deleted_at) return this.setUndo(accountId, repair, 'already_gone')
    if (current.revision !== createdRevision) {
      // Someone changed it after the run. Destroying their edit to make
      // the repair look complete would be a second mistake.
      await this.event(this.db, accountId, 'repair.undo_blocked', repair.capability, 'available', 'blocked_changed', {})
      return this.setUndo(accountId, repair, 'blocked_changed', false)
    }
    try {
      await this.records.delete(accountId, repair.module_id, collection, recordId,
        {expectedRevision: createdRevision, mutationId: `moliboo-repair:${repair.repair_id}`})
    } catch (error) {
      // A stale revision must be rechecked. Leave transient failures retryable.
      if ((error as {code?: string})?.code !== 'FORBIDDEN') throw error
      return this.setUndo(accountId, repair, 'blocked_permission')
    }
    return this.setUndo(accountId, repair, 'done')
  }

  async preventRepair(accountId: string, repairId: string, kind: unknown) {
    const repair = await this.ownedRepair(accountId, repairId)
    if (!['block_capability', 'demote_to_observe', 'demote_to_draft', 'none'].includes(String(kind))) {
      throw new MolibooCoreError('VALIDATION_FAILED',
        'prevention must be block_capability, demote_to_observe, demote_to_draft or none')
    }
    if (kind !== 'none' && !repair.module_id) {
      throw new MolibooCoreError('CONFLICT', 'This run had no module to constrain')
    }
    if (kind === 'none' && repair.prevention && repair.prevention !== 'none') {
      throw new MolibooCoreError('CONFLICT', 'Revoke the existing prevention explicitly')
    }
    if (kind === 'block_capability') {
      await this.db.insertInto('moliboo_prevention_rules').values({
        rule_id: uuidv7(), account_id: accountId, module_id: repair.module_id!,
        capability: repair.capability, repair_id: repairId, revoked_at: null, created_at: new Date(),
      }).onConflict(oc => oc.doNothing()).execute()
      await this.event(this.db, accountId, 'prevention.created', repair.capability, null, 'block_capability',
        {moduleId: repair.module_id})
    } else if (kind === 'demote_to_observe' || kind === 'demote_to_draft') {
      await this.setTrust(accountId, repair.module_id!, kind === 'demote_to_observe' ? 'observe' : 'draft', true)
    }
    const updated = await this.db.updateTable('moliboo_repairs')
      .set({prevention: kind as Database['moliboo_repairs']['prevention'], updated_at: new Date()})
      .where('repair_id', '=', repairId).returningAll().executeTakeFirstOrThrow()
    return repairView(updated)
  }

  // ---- internals -------------------------------------------------------------
  private async ownedRepair(accountId: string, repairId: string) {
    const row = await this.db.selectFrom('moliboo_repairs').selectAll()
      .where('repair_id', '=', repairId).where('account_id', '=', accountId).executeTakeFirst()
    if (!row) throw new MolibooCoreError('NOT_FOUND', 'Repair not found')
    return row
  }

  private async setUndo(accountId: string, repair: Database['moliboo_repairs'],
    state: Database['moliboo_repairs']['undo_state'], audit = true) {
    const updated = await this.db.updateTable('moliboo_repairs')
      .set({undo_state: state, updated_at: new Date()}).where('repair_id', '=', repair.repair_id)
      .returningAll().executeTakeFirstOrThrow()
    if (audit) {
      await this.event(this.db, accountId, state === 'done' ? 'repair.undone' : 'repair.undo_blocked',
        repair.capability, repair.undo_state, state, {})
    }
    return repairView(updated)
  }

  private async setTrust(accountId: string, moduleId: string, level: TrustLevel, demotionOnly = false) {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}), hashtext(${moduleId}))`.execute(trx)
      const before = await trx.selectFrom('moliboo_trust_grants').selectAll()
        .where('account_id', '=', accountId).where('module_id', '=', moduleId).forUpdate().executeTakeFirst()
      if (demotionOnly && TRUST_LEVELS.indexOf(level) > TRUST_LEVELS.indexOf(before?.level ?? 'approve')) {
        throw new MolibooCoreError('CONFLICT', 'Prevention cannot grant additional access')
      }
      await trx.insertInto('moliboo_trust_grants')
        .values({account_id: accountId, module_id: moduleId, level, updated_at: now})
        .onConflict(oc => oc.columns(['account_id', 'module_id']).doUpdateSet({level, updated_at: now}))
        .execute()
      await this.event(trx, accountId, 'trust.changed', moduleId, before?.level ?? 'approve', level, {})
    })
  }

  private async installedModule(accountId: string, moduleId: string): Promise<boolean> {
    const row = await this.db.selectFrom('greenfield_extension_installations as installation')
      .innerJoin('greenfield_module_releases as release',
        'release.extension_version_id', 'installation.extension_version_id')
      .select('release.module_id')
      .where('installation.account_id', '=', accountId)
      .where('installation.status', '=', 'enabled')
      .where('release.module_id', '=', moduleId).executeTakeFirst()
    return Boolean(row)
  }

  private async event(db: DbExecutor, accountId: string,
    type: Database['moliboo_core_events']['event_type'], subject: string,
    from: string | null, to: string | null, detail: Record<string, unknown>) {
    await db.insertInto('moliboo_core_events').values({
      event_id: uuidv7(), account_id: accountId, event_type: type, subject,
      from_state: from, to_state: to, detail: jsonb(detail) as never, created_at: new Date(),
    }).execute()
  }
}

function draftView(r: Database['moliboo_action_drafts']) {
  return {draftId: r.draft_id, proposalId: r.proposal_id, moduleId: r.module_id,
    collection: r.collection, capability: r.capability, input: r.input, status: r.status,
    appliedRecordId: r.applied_record_id, createdAt: r.created_at.toISOString(),
    resolvedAt: r.resolved_at?.toISOString() ?? null}
}

function repairView(r: Database['moliboo_repairs']) {
  return {id: r.repair_id, missionId: r.mission_id, executionId: r.execution_id,
    proposalId: r.proposal_id, moduleId: r.module_id, family: r.family,
    capability: r.capability, note: r.note, undoState: r.undo_state,
    prevention: r.prevention, createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    statement: 'I got that wrong. This is the run, what could be undone, and the rule that stops it happening the same way.'}
}
