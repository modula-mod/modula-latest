/**
 * Circuit Memory service: draft, validate, activate, inspect, quarantine,
 * deprecate, delete and reuse, over the 056 tables plus migration 177
 * provenance, events and reuses.
 *
 * A Circuit revision is a retained governed objective template, not
 * executable code and not a stored permission. Reuse creates an ordinary
 * draft mission through the transaction-aware GovernedIntelligenceService
 * mission insert, in the one transaction that holds the Circuit row lock and
 * the cited claim and mission shared locks, and does not start it: GAIA
 * plans against the live catalogue, AKI verifies, the
 * Governor authorises, and approval and Command revalidation apply exactly
 * as for any mission. A Circuit carries no permission, so it can never
 * carry one its owner no longer has.
 *
 * Activation is an explicit human act by the owner, names the exact
 * revision, and re-runs validation inside the transaction. There is no code
 * path from mission completion into this service: a successful mission never
 * creates, validates or activates a Circuit. Quarantine is immediate and
 * owner-triggered in v1; automatic quarantine on claim challenge is future
 * work, but reuse re-checks cited claims and refuses a Circuit whose
 * justification is no longer validated or canonical.
 *
 * Ownership first: personal Circuits belong to their owner, workspace
 * Circuits require ACTIVE membership for every read, foreign resources
 * answer 404, and every write, reuse included, is an owner act in v1.
 * Events are content-free: ids, states, reason codes and the definition
 * hash, never the objective, name, description or note.
 */
import {createHash} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  CircuitCard,
  CircuitDefinition,
  CircuitProvenance,
  CircuitReuse,
  CircuitState,
  CircuitValidation,
  IntelligenceListPage,
  IntelligenceMission,
} from '@modula/intelligence-contracts'
import {canTransitionCircuit, parseCircuitDefinition, validateCircuitDefinition} from '@modula/intelligence-governance'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {GovernedIntelligenceService} from '../service.js'
import {
  CircuitError,
  parseActivateCircuit,
  parseAddRevision,
  parseCreateCircuit,
  parseEmptyBody,
  parseListQuery,
  parseValidateCircuit,
} from './validate.js'

type DbExecutor = ModulaDb | Transaction<Database>
type CircuitRow = Database['intelligence_circuits']
type RevisionRow = Database['intelligence_circuit_revisions']
type ClaimRow = Database['intelligence_claims']
type EventType = Database['intelligence_circuit_events']['event_type']

export interface CircuitRevisionView {
  id: string
  circuitId: string
  version: number
  definition: CircuitDefinition
  createdByAccountId: string
  createdAt: string
}

export interface CircuitDetail {
  circuit: CircuitCard
  revisions: CircuitRevisionView[]
  provenance: CircuitProvenance[]
  reuses: CircuitReuse[]
  validation?: CircuitValidation
}

export interface CircuitEvent {
  id: string
  circuitId: string
  revisionId: string | null
  eventType: EventType
  actorType: 'user' | 'aki' | 'governor' | 'system'
  actorAccountId: string | null
  fromState: string | null
  toState: string | null
  reasonCodes: string[]
  definitionHash: string
  createdAt: string
}

const notFound = () => new CircuitError('NOT_FOUND', 'CIRCUIT_NOT_FOUND', 'Circuit not found')
const conflict = (reasonCode: string, message: string) => new CircuitError('CONFLICT', reasonCode, message)

export class IntelligenceCircuitService {
  private readonly missions: GovernedIntelligenceService

  constructor(
    private readonly db: ModulaDb,
    config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>,
  ) {
    this.missions = new GovernedIntelligenceService(db, config)
  }

  async createCircuit(accountId: string, body: unknown): Promise<CircuitDetail> {
    const input = parseCreateCircuit(body)
    if (input.workspaceId && !(await this.hasWorkspaceAccess(this.db, accountId, input.workspaceId))) throw notFound()
    const now = new Date()
    const row: CircuitRow = {
      circuit_id: uuidv7(),
      owner_account_id: accountId,
      workspace_id: input.workspaceId,
      name: input.name,
      state: 'draft',
      active_revision_id: null,
      created_at: now,
      updated_at: now,
    }
    await this.db.transaction().execute(async trx => {
      await this.requireCitedMissions(trx, accountId, row.workspace_id, input.missionIds)
      await trx.insertInto('intelligence_circuits').values(row).execute()
      const revision = await this.insertRevision(trx, row, accountId, 1, input.definition, input.missionIds, input.note, now)
      await this.writeEvent(trx, row, 'circuit.created', 'user', accountId, null, 'draft', [], revision)
    })
    return this.getCircuit(accountId, row.circuit_id)
  }

  async listCircuits(accountId: string, query: Record<string, unknown>): Promise<IntelligenceListPage<CircuitCard>> {
    const input = parseListQuery(query)
    const workspaceIds = await this.activeWorkspaceIds(accountId)
    let rowsQuery = this.db.selectFrom('intelligence_circuits').selectAll()
      .where(eb => eb.or([
        eb.and([eb('owner_account_id', '=', accountId), eb('workspace_id', 'is', null)]),
        ...(workspaceIds.length ? [eb('workspace_id', 'in', workspaceIds)] : []),
      ]))
    let countQuery = this.db.selectFrom('intelligence_circuits').select(sql<number>`count(*)::int`.as('count'))
      .where(eb => eb.or([
        eb.and([eb('owner_account_id', '=', accountId), eb('workspace_id', 'is', null)]),
        ...(workspaceIds.length ? [eb('workspace_id', 'in', workspaceIds)] : []),
      ]))
    if (input.state) { rowsQuery = rowsQuery.where('state', '=', input.state); countQuery = countQuery.where('state', '=', input.state) }
    const total = await countQuery.executeTakeFirstOrThrow()
    const rows = await rowsQuery.orderBy('created_at', 'desc').orderBy('circuit_id', 'desc').limit(input.limit + 1).offset(input.offset).execute()
    return {
      items: rows.slice(0, input.limit).map(toCard),
      nextCursor: rows.length > input.limit ? String(input.offset + input.limit) : null,
      limit: input.limit,
      total: Number(total.count),
    }
  }

  async getCircuit(accountId: string, circuitId: string): Promise<CircuitDetail> {
    return this.detail(this.db, await this.visibleCircuit(this.db, accountId, circuitId))
  }

  async addRevision(accountId: string, circuitId: string, body: unknown): Promise<CircuitDetail> {
    const input = parseAddRevision(body)
    this.requireOwner(await this.visibleCircuit(this.db, accountId, circuitId), accountId)
    await this.db.transaction().execute(async trx => {
      // Everything below decides from the row locked FOR UPDATE, never the
      // unlocked read above: a validate and activate, a deprecate or a
      // delete that committed first is seen here and refused, one still in
      // flight waits for this transaction, and concurrent revision adds
      // serialise on the lock instead of colliding on circuit plus version.
      const fresh = await this.lockedOwnerCircuit(trx, accountId, circuitId)
      // Active Circuits are not edited in place: quarantine first, and
      // adding a revision to a quarantined Circuit returns it to draft with
      // no active revision, so the new definition earns validation and
      // activation again.
      if (fresh.state !== 'draft' && fresh.state !== 'quarantined') {
        throw conflict('INVALID_STATE', `A ${fresh.state} Circuit accepts no revision`)
      }
      await this.requireCitedMissions(trx, accountId, fresh.workspace_id, input.missionIds)
      const latest = await trx.selectFrom('intelligence_circuit_revisions').selectAll()
        .where('circuit_id', '=', circuitId).orderBy('version', 'desc').executeTakeFirst()
      const revision = await this.insertRevision(
        trx, fresh, accountId, (latest?.version ?? 0) + 1, input.definition, input.missionIds, input.note, new Date())
      if (fresh.state === 'quarantined') {
        await this.checkedCircuitUpdate(trx, circuitId, 'quarantined',
          {state: 'draft', active_revision_id: null, updated_at: new Date()})
      }
      await this.writeEvent(trx, fresh, 'circuit.revision_added', 'user', accountId, fresh.state, 'draft', [], revision)
    })
    return this.getCircuit(accountId, circuitId)
  }

  async validate(accountId: string, circuitId: string, body: unknown): Promise<CircuitDetail> {
    const input = parseValidateCircuit(body)
    const row = await this.visibleCircuit(this.db, accountId, circuitId)
    this.requireOwner(row, accountId)
    if (row.state !== 'draft' && row.state !== 'validating') {
      throw conflict('INVALID_STATE', `A ${row.state} Circuit cannot be validated`)
    }
    const validation = await this.db.transaction().execute(async trx => {
      const fresh = await this.lockedOwnerCircuit(trx, accountId, circuitId)
      if (fresh.state !== 'draft' && fresh.state !== 'validating') {
        throw conflict('INVALID_STATE', `A ${fresh.state} Circuit cannot be validated`)
      }
      const revision = await this.namedRevision(trx, fresh, input.revisionId)
      if (fresh.state === 'draft') await this.setState(trx, fresh, 'validating')
      await this.writeEvent(trx, fresh, 'circuit.validating', 'user', accountId, fresh.state, 'validating', [], revision)
      const outcome = await this.checkRevision(trx, fresh, revision)
      if (outcome.eligible) {
        await this.writeEvent(trx, fresh, 'circuit.validated', 'aki', null, 'validating', 'validating', [], revision)
      } else {
        // Failure is visible, not silent: back to draft, reason codes kept.
        await this.checkedCircuitUpdate(trx, circuitId, 'validating', {state: 'draft', updated_at: new Date()})
        await this.writeEvent(trx, fresh, 'circuit.validation_failed', 'aki', null, 'validating', 'draft', outcome.reasonCodes, revision)
      }
      return outcome
    })
    return {...await this.getCircuit(accountId, circuitId), validation}
  }

  async activate(accountId: string, circuitId: string, body: unknown): Promise<CircuitDetail> {
    const input = parseActivateCircuit(body)
    const row = await this.visibleCircuit(this.db, accountId, circuitId)
    this.requireOwner(row, accountId)
    if (row.state !== 'validating') {
      throw conflict('INVALID_STATE', 'Only a validated Circuit in validating can be activated')
    }
    const validation = await this.db.transaction().execute(async trx => {
      const fresh = await this.lockedOwnerCircuit(trx, accountId, circuitId)
      if (fresh.state !== 'validating') throw conflict('INVALID_STATE', 'Only a validated Circuit in validating can be activated')
      const revision = await this.namedRevision(trx, fresh, input.revisionId)
      // Re-run validation inside the transaction: a claim challenged since
      // validation blocks activation, visibly, back in draft. Validating is
      // a Circuit state, not a binding to one revision, so this re-check is
      // the validation that counts for the exact revision named here, and
      // its circuit.validated event says so before the activation event.
      const outcome = await this.checkRevision(trx, fresh, revision)
      if (!outcome.eligible) {
        await this.checkedCircuitUpdate(trx, circuitId, 'validating', {state: 'draft', updated_at: new Date()})
        await this.writeEvent(trx, fresh, 'circuit.validation_failed', 'aki', null, 'validating', 'draft', outcome.reasonCodes, revision)
        return outcome
      }
      await this.writeEvent(trx, fresh, 'circuit.validated', 'aki', null, 'validating', 'validating', [], revision)
      await this.checkedCircuitUpdate(trx, circuitId, 'validating',
        {state: 'active', active_revision_id: revision.revision_id, updated_at: new Date()})
      await this.writeEvent(trx, fresh, 'circuit.activated', 'governor', accountId, 'validating', 'active', [], revision)
      return outcome
    })
    if (!validation.eligible) {
      throw new CircuitError('CONFLICT', 'VALIDATION_FAILED', 'Circuit validation failed', {validation})
    }
    return this.getCircuit(accountId, circuitId)
  }

  async deprecate(accountId: string, circuitId: string, body: unknown): Promise<CircuitDetail> {
    return this.ownerTransition(accountId, circuitId, body, 'deprecated', 'circuit.deprecated')
  }

  async quarantine(accountId: string, circuitId: string, body: unknown): Promise<CircuitDetail> {
    return this.ownerTransition(accountId, circuitId, body, 'quarantined', 'circuit.quarantined')
  }

  async reuse(
    accountId: string, circuitId: string, body: unknown,
  ): Promise<{mission: IntelligenceMission; reuse: CircuitReuse}> {
    parseEmptyBody(body)
    this.requireOwner(await this.visibleCircuit(this.db, accountId, circuitId), accountId)
    // One transaction for the whole act. The Circuit row is locked FOR
    // UPDATE and its state and active revision re-read under that lock, the
    // cited claims and missions are locked FOR SHARE by checkRevision, and
    // those locks are still held while the mission, the reuse reference and
    // the audit event are written. So a quarantine, deprecate, delete or
    // claim withdrawal either committed first and is seen and refused here,
    // or waits until this reuse commits; and any failure after the mission
    // insert rolls the mission back with the rest, never leaving an
    // unrecorded orphan or an event claiming a state that no longer held.
    return this.db.transaction().execute(async trx => {
      const fresh = await this.lockedOwnerCircuit(trx, accountId, circuitId)
      if (fresh.state !== 'active' || !fresh.active_revision_id) {
        throw conflict('INVALID_STATE', 'Only an active Circuit can be reused')
      }
      const revision = await this.namedRevision(trx, fresh, fresh.active_revision_id)
      const validation = await this.checkRevision(trx, fresh, revision)
      if (!validation.eligible) {
        // No automatic quarantine in v1, and no silent reuse either: the
        // refusal carries the reason codes and the state is left to the owner.
        throw new CircuitError('CONFLICT', 'VALIDATION_FAILED', 'Circuit justification no longer holds', {validation})
      }
      const definition = parseCircuitDefinition(revision.definition).definition!
      // The ordinary mission path, same objective limits and workspace
      // rules, on this transaction. It is not started: starting stays the
      // ordinary, visible mission act, and GAIA, AKI, the Governor,
      // approval and Command revalidation all apply then, against the live
      // catalogue and live permissions.
      const mission = await this.missions.createMissionInTransaction(trx, accountId, {
        objective: definition.objective,
        workspaceId: fresh.workspace_id ?? undefined,
      })
      const reuseRow = {
        reuse_id: uuidv7(),
        circuit_id: circuitId,
        revision_id: revision.revision_id,
        mission_id: mission.id,
        account_id: accountId,
        created_at: new Date(),
      }
      await trx.insertInto('intelligence_circuit_reuses').values(reuseRow).execute()
      await this.writeEvent(trx, fresh, 'circuit.reused', 'user', accountId, 'active', 'active', [], revision)
      return {mission, reuse: toReuse(reuseRow)}
    })
  }

  async deleteCircuit(accountId: string, circuitId: string): Promise<{deleted: true; circuitId: string}> {
    const row = await this.visibleCircuit(this.db, accountId, circuitId)
    this.requireOwner(row, accountId)
    await this.db.transaction().execute(async trx => {
      const latest = await trx.selectFrom('intelligence_circuit_revisions').selectAll()
        .where('circuit_id', '=', circuitId).orderBy('version', 'desc').executeTakeFirst()
      await this.writeEvent(trx, row, 'circuit.deleted', 'user', accountId, row.state, null, [], latest ?? null)
      // Hard deletion: Circuit, revisions, provenance and reuse references
      // go; the content-free events remain, and missions a reuse created
      // stay ordinary missions under the mission rules alone.
      await trx.deleteFrom('intelligence_circuits').where('circuit_id', '=', circuitId).execute()
    })
    return {deleted: true, circuitId}
  }

  async events(accountId: string, circuitId: string): Promise<{items: CircuitEvent[]}> {
    // Events survive deletion, so visibility is decided from the Circuit
    // when it exists and from the content-free event scope when it does not.
    const circuit = await this.db.selectFrom('intelligence_circuits').selectAll().where('circuit_id', '=', circuitId).executeTakeFirst()
    if (circuit) {
      await this.visibleCircuit(this.db, accountId, circuitId)
    } else {
      const first = await this.db.selectFrom('intelligence_circuit_events').selectAll().where('circuit_id', '=', circuitId).executeTakeFirst()
      if (!first) throw notFound()
      const visible = first.workspace_id
        ? await this.hasWorkspaceAccess(this.db, accountId, first.workspace_id)
        : first.owner_account_id === accountId
      if (!visible) throw notFound()
    }
    const rows = await this.db.selectFrom('intelligence_circuit_events').selectAll()
      .where('circuit_id', '=', circuitId).orderBy('created_at', 'asc').orderBy('event_id', 'asc').execute()
    return {items: rows.map(row => ({
      id: row.event_id,
      circuitId: row.circuit_id,
      revisionId: row.revision_id,
      eventType: row.event_type,
      actorType: row.actor_type,
      actorAccountId: row.actor_account_id,
      fromState: row.from_state,
      toState: row.to_state,
      reasonCodes: Array.isArray(row.reason_codes) ? row.reason_codes.map(String) : [],
      definitionHash: row.definition_hash,
      createdAt: iso(row.created_at)!,
    }))}
  }

  private async ownerTransition(
    accountId: string, circuitId: string, body: unknown, next: CircuitState, event: EventType,
  ): Promise<CircuitDetail> {
    parseEmptyBody(body)
    const row = await this.visibleCircuit(this.db, accountId, circuitId)
    this.requireOwner(row, accountId)
    if (row.state === next || !canTransitionCircuit(row.state, next)) {
      throw conflict('INVALID_STATE', `A ${row.state} Circuit cannot become ${next}`)
    }
    await this.db.transaction().execute(async trx => {
      const latest = await trx.selectFrom('intelligence_circuit_revisions').selectAll()
        .where('circuit_id', '=', circuitId).orderBy('version', 'desc').executeTakeFirst()
      await this.setState(trx, row, next)
      await this.writeEvent(trx, row, event, 'user', accountId, row.state, next, [], latest ?? null)
    })
    return this.getCircuit(accountId, circuitId)
  }

  /** Pure definition rules plus the live checks only the server can make. */
  private async checkRevision(db: DbExecutor, row: CircuitRow, revision: RevisionRow): Promise<CircuitValidation> {
    const outcome = validateCircuitDefinition(revision.definition)
    const reasonCodes = [...outcome.reasonCodes]
    const add = (code: string) => { if (!reasonCodes.includes(code)) reasonCodes.push(code) }
    const definition = parseCircuitDefinition(revision.definition).definition
    // Claim-id order, shared locks, always inside the caller's transaction:
    // FOR SHARE does not conflict with another FOR SHARE, so readers do not
    // serialise, but it blocks a claim update or delete until commit, which
    // is the property that matters. The fixed order keeps two transactions
    // that go on to write from taking the same rows in opposite orders.
    for (const claimId of [...(definition?.claimIds ?? [])].sort()) {
      const claim = await db.selectFrom('intelligence_claims').selectAll().where('claim_id', '=', claimId).forShare().executeTakeFirst()
      // Foreign and other-scope claims are simply not found: no existence leak.
      if (!claim || !claimInCircuitScope(claim, row)) { add('CLAIM_NOT_FOUND'); continue }
      const expired = claim.expires_at !== null && new Date(claim.expires_at).getTime() <= Date.now()
      if (expired || (claim.state !== 'validated' && claim.state !== 'canonical')) add('CLAIM_NOT_VALIDATED')
    }
    const cited = await db.selectFrom('intelligence_circuit_provenance').selectAll()
      .where('circuit_id', '=', row.circuit_id).where('revision_id', '=', revision.revision_id)
      .where('kind', '=', 'mission').execute()
    // Mission-id order, for the same reason as the claims above.
    for (const provenance of [...cited].sort((a, b) => String(a.mission_id).localeCompare(String(b.mission_id)))) {
      if (!provenance.mission_id) { add('CITED_MISSION_UNAVAILABLE'); continue }
      const mission = await db.selectFrom('intelligence_missions').selectAll()
        .where('mission_id', '=', provenance.mission_id).forShare().executeTakeFirst()
      if (!mission || mission.owner_account_id !== row.owner_account_id) add('CITED_MISSION_NOT_OWNED')
      // Same scope too, as at intake: a workspace Circuit never exposes a
      // personal mission id in provenance, nor the reverse.
      else if (mission.workspace_id !== row.workspace_id) add('CITED_MISSION_NOT_IN_SCOPE')
    }
    return {eligible: reasonCodes.length === 0, reasonCodes}
  }

  private async insertRevision(
    db: DbExecutor, row: CircuitRow, accountId: string, version: number,
    definition: CircuitDefinition, missionIds: string[], note: string | null, now: Date,
  ): Promise<RevisionRow> {
    const revision: RevisionRow = {
      revision_id: uuidv7(),
      circuit_id: row.circuit_id,
      version,
      definition: sql`${JSON.stringify(definition)}::jsonb` as unknown,
      created_by_account_id: accountId,
      created_at: now,
    }
    await db.insertInto('intelligence_circuit_revisions').values(revision).execute()
    const provenance = (kind: 'mission' | 'claim' | 'user', patch: object) => ({
      provenance_id: uuidv7(), circuit_id: row.circuit_id, revision_id: revision.revision_id,
      kind, mission_id: null, claim_id: null, claim_hash: null, note: null, created_at: now, ...patch,
    })
    await db.insertInto('intelligence_circuit_provenance').values(provenance('user', {note})).execute()
    for (const missionId of missionIds) {
      await db.insertInto('intelligence_circuit_provenance').values(provenance('mission', {mission_id: missionId})).execute()
    }
    for (const claimId of definition.claimIds ?? []) {
      const claim = await db.selectFrom('intelligence_claims').selectAll().where('claim_id', '=', claimId).executeTakeFirst()
      // Only an in-scope claim is hashed; a foreign id stays a bare client
      // string that validation will refuse as not found.
      const hash = claim && claimInCircuitScope(claim, row) ? claimHash(claim) : null
      await db.insertInto('intelligence_circuit_provenance')
        .values(provenance('claim', {claim_id: claimId, claim_hash: hash})).execute()
    }
    return {...revision, definition}
  }

  /**
   * Cited missions must be owned and in the Circuit scope: personal for a
   * personal Circuit, the same workspace for a workspace one, so provenance
   * readable by workspace members never names a personal mission. Locked
   * FOR SHARE in mission-id order inside the caller's transaction, so a
   * cited mission cannot be deleted between the check and the provenance
   * insert. Foreign, other-scope and missing are one 404.
   */
  private async requireCitedMissions(
    db: DbExecutor, accountId: string, workspaceId: string | null, missionIds: string[],
  ): Promise<void> {
    for (const missionId of [...missionIds].sort()) {
      let query = db.selectFrom('intelligence_missions').select(['mission_id'])
        .where('mission_id', '=', missionId).where('owner_account_id', '=', accountId)
      query = workspaceId ? query.where('workspace_id', '=', workspaceId) : query.where('workspace_id', 'is', null)
      if (!(await query.forShare().executeTakeFirst())) {
        throw new CircuitError('NOT_FOUND', 'MISSION_NOT_FOUND', 'Cited mission not found')
      }
    }
  }

  private async namedRevision(db: DbExecutor, row: CircuitRow, revisionId: string | null): Promise<RevisionRow> {
    let query = db.selectFrom('intelligence_circuit_revisions').selectAll().where('circuit_id', '=', row.circuit_id)
    if (revisionId) query = query.where('revision_id', '=', revisionId)
    const revision = await query.orderBy('version', 'desc').executeTakeFirst()
    if (!revision) throw new CircuitError('NOT_FOUND', 'REVISION_NOT_FOUND', 'Circuit revision not found')
    return revision
  }

  /**
   * Re-read under the row lock inside a transaction and re-check visibility
   * and ownership from that locked row, so revision adds, validation,
   * activation and reuse all decide from state nobody else can change until
   * they commit. A Circuit deleted first is simply not found; a workspace
   * membership lost since the unlocked read is the same 404 as any foreign
   * Circuit.
   */
  private async lockedOwnerCircuit(db: DbExecutor, accountId: string, circuitId: string): Promise<CircuitRow> {
    const row = await db.selectFrom('intelligence_circuits').selectAll().where('circuit_id', '=', circuitId).forUpdate().executeTakeFirst()
    if (!row) throw notFound()
    if (row.workspace_id) {
      if (!(await this.hasWorkspaceAccess(db, accountId, row.workspace_id))) throw notFound()
    } else if (row.owner_account_id !== accountId) throw notFound()
    this.requireOwner(row, accountId)
    return row
  }

  /** A state-conditional update whose result is checked: under the row lock
   * it cannot miss, and if that ever stops being true the act fails instead
   * of writing an event for a transition that never landed. */
  private async checkedCircuitUpdate(
    db: DbExecutor, circuitId: string, from: CircuitState, set: Partial<CircuitRow>,
  ): Promise<void> {
    const updated = await db.updateTable('intelligence_circuits').set(set)
      .where('circuit_id', '=', circuitId).where('state', '=', from)
      .returning('circuit_id').executeTakeFirst()
    if (!updated) throw conflict('INVALID_STATE', 'Circuit state changed underneath this act')
  }

  private requireOwner(row: CircuitRow, accountId: string): void {
    if (row.owner_account_id !== accountId) {
      throw new CircuitError('FORBIDDEN', 'OWNER_REQUIRED', 'This Circuit act belongs to the Circuit owner')
    }
  }

  private async visibleCircuit(db: DbExecutor, accountId: string, circuitId: string): Promise<CircuitRow> {
    const row = await db.selectFrom('intelligence_circuits').selectAll().where('circuit_id', '=', circuitId).executeTakeFirst()
    if (!row) throw notFound()
    if (!row.workspace_id && row.owner_account_id === accountId) return row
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

  private async detail(db: DbExecutor, row: CircuitRow): Promise<CircuitDetail> {
    const revisions = await db.selectFrom('intelligence_circuit_revisions').selectAll()
      .where('circuit_id', '=', row.circuit_id).orderBy('version', 'asc').execute()
    const provenance = await db.selectFrom('intelligence_circuit_provenance').selectAll()
      .where('circuit_id', '=', row.circuit_id).orderBy('created_at', 'asc').orderBy('provenance_id', 'asc').execute()
    const reuses = await db.selectFrom('intelligence_circuit_reuses').selectAll()
      .where('circuit_id', '=', row.circuit_id).orderBy('created_at', 'asc').execute()
    return {
      circuit: toCard(row),
      revisions: revisions.map(revision => ({
        id: revision.revision_id,
        circuitId: revision.circuit_id,
        version: revision.version,
        definition: parseCircuitDefinition(revision.definition).definition ?? (revision.definition as CircuitDefinition),
        createdByAccountId: revision.created_by_account_id,
        createdAt: iso(revision.created_at)!,
      })),
      provenance: provenance.map(item => ({
        id: item.provenance_id, circuitId: item.circuit_id, revisionId: item.revision_id,
        kind: item.kind, missionId: item.mission_id, claimId: item.claim_id,
        claimHash: item.claim_hash, note: item.note, createdAt: iso(item.created_at)!,
      })),
      reuses: reuses.map(toReuse),
    }
  }

  private async setState(db: DbExecutor, row: CircuitRow, state: CircuitState): Promise<void> {
    const updated = await db.updateTable('intelligence_circuits').set({state, updated_at: new Date()})
      .where('circuit_id', '=', row.circuit_id).where('state', '=', row.state)
      .returning('circuit_id').executeTakeFirst()
    if (!updated) throw conflict('INVALID_STATE', 'Circuit state changed underneath this act')
  }

  private async writeEvent(
    db: DbExecutor, row: CircuitRow, eventType: EventType,
    actorType: CircuitEvent['actorType'], actorAccountId: string | null,
    fromState: string | null, toState: string | null, reasonCodes: string[],
    revision: RevisionRow | null,
  ): Promise<void> {
    await db.insertInto('intelligence_circuit_events').values({
      event_id: uuidv7(),
      circuit_id: row.circuit_id,
      owner_account_id: row.owner_account_id,
      workspace_id: row.workspace_id,
      revision_id: revision?.revision_id ?? null,
      event_type: eventType,
      actor_type: actorType,
      actor_account_id: actorAccountId,
      from_state: fromState,
      to_state: toState,
      reason_codes: sql`${JSON.stringify(reasonCodes)}::jsonb`,
      definition_hash: sha256(canonicalJson(revision?.definition ?? {circuitId: row.circuit_id})),
      // Strictly increasing per Circuit, allocated by Postgres: a JS Date
      // has millisecond precision and UUIDv7 tie-breaks are random within a
      // millisecond, so validated and activated written in one transaction
      // could read back reversed (migration-validation on #447 and #456).
      // This transaction's own inserts are visible to MAX, so multi-event
      // acts always order as written, and clock_timestamp keeps real time
      // whenever it is ahead. No migration and no sequence column needed.
      created_at: sql<Date>`(select greatest(pg_catalog.clock_timestamp(), coalesce(max(created_at) + interval '1 microsecond', pg_catalog.clock_timestamp())) from intelligence_circuit_events where circuit_id = ${row.circuit_id})`,
    }).execute()
  }
}

function claimInCircuitScope(claim: ClaimRow, row: CircuitRow): boolean {
  return row.workspace_id
    ? claim.scope === 'workspace' && claim.workspace_id === row.workspace_id
    : claim.scope === 'personal' && claim.owner_account_id === row.owner_account_id
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** The knowledge service claim hash, so citation provenance and the claim
 * audit name the same content without retaining it here. */
function claimHash(row: ClaimRow): string {
  return sha256(JSON.stringify({
    scope: row.scope, kind: row.kind, subject: row.subject, predicate: row.predicate,
    value: row.value, polarity: row.polarity, statement: row.statement,
  }))
}

/** Key-sorted JSON, so the definition hash is the same at intake and after
 * a JSONB round trip reorders the keys. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null
}

function toCard(row: CircuitRow): CircuitCard {
  return {
    id: row.circuit_id,
    userId: row.owner_account_id,
    ...(row.workspace_id ? {workspaceId: row.workspace_id} : {}),
    name: row.name,
    state: row.state,
    ...(row.active_revision_id ? {activeRevisionId: row.active_revision_id} : {}),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  }
}

function toReuse(row: Database['intelligence_circuit_reuses']): CircuitReuse {
  return {
    id: row.reuse_id, circuitId: row.circuit_id, revisionId: row.revision_id,
    missionId: row.mission_id, accountId: row.account_id, createdAt: iso(row.created_at)!,
  }
}
