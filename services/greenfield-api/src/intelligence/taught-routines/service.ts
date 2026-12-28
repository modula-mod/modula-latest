/**
 * Teach Moliboo once (X find 499), server slice.
 *
 * Real today: closed-shape capture of declared module verbs only, exact
 * installed-release declaration + granted-capability verification (the
 * same runtime access the governed function.invoke endpoint uses), a
 * plain-language editable routine card, immutable revisions, and
 * fresh-input / exception VALIDATION trials whose expectation is recorded
 * before they run. A revision can be marked ready only after both trial
 * kinds pass on that exact revision; editing creates a new revision and
 * the trials must be re-run.
 *
 * Honestly not real today: there is no sandbox/test identity and no
 * routine executor in this codebase (verified 2026-12-15), so trials
 * never invoke a function -- executed is always false, mutating steps are
 * flagged as requiring approval on every future run, and unattended
 * running is not enabled. A validation trial proves the verbs still exist
 * exactly as declared, the account still holds the capabilities, and the
 * assembled inputs satisfy the declarations' schemas. It does not prove
 * the real-world result, and the API says so.
 */
import {governedFunctionInvokeCapability, type GreenfieldJsonSchema} from '@modula/greenfield-contracts'
import {sql} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {assertGovernedSchemaValue} from '../../modules/governed-json-schema.js'
import {GreenfieldModuleRuntimeAccessService} from '../../modules/runtime-access.js'
import {assembleStepInput, fail, parseRoutineCard, parseTrial, type RoutineCard, type TaughtStep} from './validate.js'

export interface DeclaredVerb {mutating: boolean; executionMode: string; inputSchema: GreenfieldJsonSchema}
export type VerbVerifier = (accountId: string, step: TaughtStep) => Promise<DeclaredVerb>

const jsonb = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`

/** Exact installed release, enabled, capability-granted -- no nearest match. */
export function realVerbVerifier(db: ModulaDb, config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>): VerbVerifier {
  const access = new GreenfieldModuleRuntimeAccessService(db, config)
  return async (accountId, step) => {
    const context = await access.resolve(accountId, step.moduleId, {requireEnabled: true})
    const rows = await db.selectFrom('greenfield_module_contributions').select(['manifest'])
      .where('release_id', '=', context.releaseId).where('module_id', '=', context.moduleId)
      .where('contribution_type', '=', 'function').where('registration_status', 'in', ['declared', 'registered']).execute()
    const matches = rows.map(r => r.manifest as Record<string, unknown>)
      .filter(m => m.functionId === step.functionId && m.version === step.functionVersion)
    if (matches.length !== 1) {
      fail('VALIDATION_FAILED', `${step.functionId}@${step.functionVersion} is not declared exactly once by the installed release of ${step.moduleId}`)
    }
    const manifest = matches[0]!
    access.enforceCapability(context, governedFunctionInvokeCapability(context.moduleId, step.functionId))
    for (const cap of Array.isArray(manifest.requiredCapabilities) ? manifest.requiredCapabilities : []) {
      if (typeof cap === 'string') access.enforceCapability(context, cap)
    }
    if (!manifest.inputSchema || typeof manifest.inputSchema !== 'object') fail('VALIDATION_FAILED', 'Declaration has no input schema')
    // Exactly an invocable declaration, as governed resolveDeclaration
    // requires: known execution mode and an output schema, never unknown.
    if (!manifest.outputSchema || typeof manifest.outputSchema !== 'object') fail('VALIDATION_FAILED', 'Declaration has no output schema')
    if (!['host', 'server', 'remote', 'community'].includes(manifest.executionMode as string)) {
      fail('VALIDATION_FAILED', 'Declaration has no known execution mode')
    }
    return {
      mutating: manifest.mutating === true,
      executionMode: manifest.executionMode as string,
      inputSchema: manifest.inputSchema as GreenfieldJsonSchema,
    }
  }
}

export class TaughtRoutineService {
  constructor(private readonly db: ModulaDb, private readonly verifyVerb: VerbVerifier) {}

  private async verifiedSteps(accountId: string, card: RoutineCard) {
    const out = []
    for (const step of card.steps) {
      const verb = await this.verifyVerb(accountId, step)
      out.push({...step, mutating: verb.mutating, executionMode: verb.executionMode,
        // Consequential gates stand: a mutating verb can never become
        // silent because it was taught once.
        requiresApprovalEachRun: verb.mutating})
    }
    return out
  }

  async create(accountId: string, value: unknown) {
    const card = parseRoutineCard(value)
    const steps = await this.verifiedSteps(accountId, card)
    const now = new Date(); const routineId = uuidv7(); const revisionId = uuidv7()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('intelligence_taught_routines').values({
        routine_id: routineId, owner_account_id: accountId, title: card.title, status: 'draft',
        latest_revision_id: revisionId, created_at: now, updated_at: now,
      }).execute()
      await trx.insertInto('intelligence_taught_revisions').values({
        revision_id: revisionId, routine_id: routineId, version: 1,
        card: jsonb({...card, steps}), created_by_account_id: accountId, created_at: now,
      }).execute()
    })
    return this.get(accountId, routineId)
  }

  async addRevision(accountId: string, routineId: string, value: unknown) {
    const card = parseRoutineCard(value)
    const steps = await this.verifiedSteps(accountId, card)
    const now = new Date(); const revisionId = uuidv7()
    await this.db.transaction().execute(async trx => {
      const routine = await trx.selectFrom('intelligence_taught_routines').selectAll()
        .where('routine_id', '=', routineId).where('owner_account_id', '=', accountId).forUpdate().executeTakeFirst()
      if (!routine) fail('NOT_FOUND', 'Routine not found')
      const last = await trx.selectFrom('intelligence_taught_revisions').select('version')
        .where('routine_id', '=', routineId).orderBy('version', 'desc').executeTakeFirst()
      await trx.insertInto('intelligence_taught_revisions').values({
        revision_id: revisionId, routine_id: routineId, version: (last?.version ?? 0) + 1,
        card: jsonb({...card, steps}), created_by_account_id: accountId, created_at: now,
      }).execute()
      // Any edit returns to draft: old trials prove nothing about this card.
      await trx.updateTable('intelligence_taught_routines')
        .set({title: card.title, status: 'draft', latest_revision_id: revisionId, updated_at: now})
        .where('routine_id', '=', routineId).execute()
    })
    return this.get(accountId, routineId)
  }

  private async owned(accountId: string, routineId: string) {
    const routine = await this.db.selectFrom('intelligence_taught_routines').selectAll()
      .where('routine_id', '=', routineId).where('owner_account_id', '=', accountId).executeTakeFirst()
    if (!routine) fail('NOT_FOUND', 'Routine not found')
    return routine
  }

  async get(accountId: string, routineId: string) {
    const routine = await this.owned(accountId, routineId)
    const revision = await this.db.selectFrom('intelligence_taught_revisions').selectAll()
      .where('revision_id', '=', routine.latest_revision_id).executeTakeFirstOrThrow()
    const trials = await this.db.selectFrom('intelligence_taught_trials').selectAll()
      .where('revision_id', '=', revision.revision_id).orderBy('created_at', 'desc').limit(20).execute()
    return {
      routineId, title: routine.title, status: routine.status,
      revision: {revisionId: revision.revision_id, version: revision.version, card: revision.card},
      trials: trials.map(t => ({trialId: t.trial_id, kind: t.kind, expectedOutcome: t.expected_outcome,
        expectedResult: t.expected_result, passed: t.passed, detail: t.detail, executed: false,
        createdAt: t.created_at.toISOString()})),
      execution: 'not_enabled' as const,
      executionNote: 'No sandbox identity or routine executor exists yet. Trials validate verbs, capabilities and inputs; nothing was run. Secret-pattern checks refuse recognisable tokens and keys but cannot detect a plain password, so never type one. Bindings are scalars with name-shaped targets, and localDate is the UTC date.',
    }
  }

  async list(accountId: string) {
    const rows = await this.db.selectFrom('intelligence_taught_routines').selectAll()
      .where('owner_account_id', '=', accountId).orderBy('updated_at', 'desc').limit(100).execute()
    return {routines: rows.map(r => ({routineId: r.routine_id, title: r.title, status: r.status,
      updatedAt: r.updated_at.toISOString(), execution: 'not_enabled' as const}))}
  }

  async trial(accountId: string, routineId: string, value: unknown) {
    const trial = parseTrial(value)
    const routine = await this.owned(accountId, routineId)
    const revision = await this.db.selectFrom('intelligence_taught_revisions').selectAll()
      .where('revision_id', '=', routine.latest_revision_id).executeTakeFirstOrThrow()
    const card = revision.card as RoutineCard
    for (const key of Object.keys(trial.inputs)) {
      if (!card.inputs.includes(key)) fail('VALIDATION_FAILED', `Trial input ${key} is not declared by this routine`)
    }
    const localDate = new Date().toISOString().slice(0, 10)
    const detail: Array<Record<string, unknown>> = []
    let valid = true
    for (const step of card.steps) {
      try {
        // Re-verify at trial time: an uninstalled, updated or
        // capability-revoked verb must fail the trial, not pass on memory.
        const verb = await this.verifyVerb(accountId, step)
        assertGovernedSchemaValue(verb.inputSchema, assembleStepInput(step, trial.inputs, localDate), 'input')
        detail.push({functionId: step.functionId, functionVersion: step.functionVersion, valid: true,
          mutating: verb.mutating, requiresApprovalEachRun: verb.mutating, executed: false})
      } catch (error) {
        valid = false
        detail.push({functionId: step.functionId, functionVersion: step.functionVersion, valid: false,
          reason: error instanceof Error ? error.message.slice(0, 300) : 'invalid', executed: false})
      }
    }
    const passed = valid === (trial.expectedOutcome === 'valid')
    const trialId = uuidv7(); const now = new Date()
    await this.db.insertInto('intelligence_taught_trials').values({
      trial_id: trialId, routine_id: routineId, revision_id: revision.revision_id,
      kind: trial.kind, expected_outcome: trial.expectedOutcome, expected_result: trial.expectedResult,
      // Trial input VALUES are not retained: they can be private, and the
      // record only needs what was expected and what validation found.
      passed, detail: jsonb(detail), created_at: now,
    }).execute()
    return {trialId, kind: trial.kind, passed, valid, detail, executed: false,
      note: 'Validation only: verbs, capabilities and input schemas. Nothing was invoked.'}
  }

  async markReady(accountId: string, routineId: string) {
    const routine = await this.owned(accountId, routineId)
    const trials = await this.db.selectFrom('intelligence_taught_trials').select(['kind', 'passed', 'expected_outcome'])
      .where('revision_id', '=', routine.latest_revision_id).execute()
    // Checked again here, not only at parse time, so a row stored before the
    // trial-kind rule (or written any other way) cannot count: fresh must be
    // a passing VALID trial, exception a passing INVALID one.
    const fresh = trials.some(t => t.kind === 'fresh' && t.passed && t.expected_outcome === 'valid')
    const exception = trials.some(t => t.kind === 'exception' && t.passed && t.expected_outcome === 'invalid')
    // Re-verify now: a verb uninstalled after the fresh trial must not
    // let an exception trial (invalid for the wrong reason) mark it ready.
    const revision = await this.db.selectFrom('intelligence_taught_revisions').selectAll()
      .where('revision_id', '=', routine.latest_revision_id).executeTakeFirstOrThrow()
    await this.verifiedSteps(accountId, revision.card as RoutineCard)
    if (!fresh || !exception) {
      fail('CONFLICT', `This revision still needs a passing ${!fresh ? 'fresh-input' : 'exception'} trial`)
    }
    // Conditional on the revision just verified: a concurrent edit installs
    // a new draft revision, and this update must not mark that untested
    // revision ready.
    const updated = await this.db.updateTable('intelligence_taught_routines')
      .set({status: 'ready', updated_at: new Date()})
      .where('routine_id', '=', routineId).where('owner_account_id', '=', accountId)
      .where('latest_revision_id', '=', routine.latest_revision_id)
      .returning('routine_id').executeTakeFirst()
    if (!updated) fail('CONFLICT', 'This routine changed while it was being checked; run the trials on the new revision')
    return this.get(accountId, routineId)
  }

  async remove(accountId: string, routineId: string) {
    const deleted = await this.db.deleteFrom('intelligence_taught_routines')
      .where('routine_id', '=', routineId).where('owner_account_id', '=', accountId)
      .returning('routine_id').executeTakeFirst()
    if (!deleted) fail('NOT_FOUND', 'Routine not found')
    return {deleted: true}
  }
}
