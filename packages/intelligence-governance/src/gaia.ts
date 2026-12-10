import type {
  GaiaAvailableAction,
  GaiaPlan,
  GaiaPlanner,
  GaiaPlanningInput,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'
import {IntelligenceError} from '@modula/intelligence-contracts'

export const RECENT_VAULT_NOTES_OBJECTIVE = 'Find my five most recently updated Vault Notes.'
export const REVERSIBLE_WRITE_FIXTURE_OBJECTIVE = 'Create the isolated GAI-01 approval fixture note.'
export const UNKNOWN_CAPABILITY_FIXTURE_OBJECTIVE = 'GAI-01 fixture: request unknown.superpower.'
export const FINANCIAL_FIXTURE_OBJECTIVE = 'GAI-01 fixture: request financial execution.'

type IdFactory = () => string

export class DeterministicTestPlanner implements GaiaPlanner {
  constructor(private readonly id: IdFactory = () => globalThis.crypto.randomUUID()) {}

  async plan(input: GaiaPlanningInput): Promise<GaiaPlan> {
    const proposal = this.proposal(input)
    const now = input.now ?? new Date().toISOString()
    return {
      id: this.id(),
      missionId: input.mission.id,
      version: 1,
      summary: `Deterministic acceptance plan for: ${input.mission.objective}`,
      createdAt: now,
      steps: [{
        id: this.id(),
        order: 1,
        description: proposal.family === 'record.query'
          ? 'Query the registered record collection using the owner-scoped Modula runtime.'
          : 'Submit the registered action through governance and the Modula runtime.',
        capability: proposal.capability,
        actionProposal: proposal,
        dependencies: [],
        state: 'pending',
      }],
    }
  }

  private proposal(input: GaiaPlanningInput): ModulaActionProposal {
    const common = {id: this.id(), missionId: input.mission.id, requestedBy: 'gaia' as const}
    // Isolated GAI-01 notes special cases — defects to retire, not a pattern to extend.
    if (input.mission.objective === RECENT_VAULT_NOTES_OBJECTIVE) {
      const action = find(input.availableActions, 'record.query', 'note')
      return {
        ...common,
        moduleId: action.moduleId,
        family: action.family,
        capability: action.capability,
        actionId: action.actionId,
        input: {collection: action.collection ?? 'note', limit: 5, sort: 'updatedAt', direction: 'desc'},
      }
    }
    if (input.mission.objective === REVERSIBLE_WRITE_FIXTURE_OBJECTIVE) {
      const action = find(input.availableActions, 'record.create', 'note')
      return {
        ...common,
        moduleId: action.moduleId,
        family: action.family,
        capability: action.capability,
        actionId: action.actionId,
        idempotencyKey: `gai01:${input.mission.id}:approval-fixture`,
        input: {
          collection: action.collection ?? 'note',
          data: {
            title: 'GAI-01 approval acceptance',
            document: {type: 'doc', content: []},
            plainTextProjection: 'Isolated GAI-01 approval acceptance fixture.',
            tagIds: [],
            pinned: false,
            favourite: false,
            archived: false,
            dataSchemaVersion: '1.0.0',
          },
        },
      }
    }
    if (input.mission.objective === UNKNOWN_CAPABILITY_FIXTURE_OBJECTIVE) {
      return {...common, family: 'unknown.superpower', capability: 'unknown.superpower', input: {}}
    }
    if (input.mission.objective === FINANCIAL_FIXTURE_OBJECTIVE) {
      return {...common, family: 'financial.fixture', capability: 'financial.fixture', input: {}}
    }
    return genericAuthorizedQuery(common, input.availableActions)
  }
}

function genericAuthorizedQuery(
  common: Pick<ModulaActionProposal, 'id' | 'missionId' | 'requestedBy'>,
  availableActions: GaiaAvailableAction[],
): ModulaActionProposal {
  const action = availableActions.find(candidate => candidate.family === 'record.query' && candidate.collection)
  if (!action?.collection) {
    const absent = isModuleAbsentCatalog(availableActions)
    return {
      ...common,
      family: absent ? 'module.absent' : 'capability.unavailable',
      capability: absent ? 'module.absent' : 'capability.unavailable',
      input: {},
    }
  }
  return {
    ...common,
    moduleId: action.moduleId,
    family: action.family,
    capability: action.capability,
    actionId: action.actionId,
    input: {collection: action.collection, limit: queryLimit(action), sort: 'updatedAt', direction: 'desc'},
  }
}

function isModuleAbsentCatalog(actions: GaiaAvailableAction[]): boolean {
  return actions.length === 0 || actions.every(action => action.family === 'module.absent' && action.capability === 'module.absent' && !action.moduleId)
}

function queryLimit(action: GaiaAvailableAction): number {
  const max = action.limits?.max ?? 100
  const min = action.limits?.min ?? 1
  const requested = action.limits?.default ?? 25
  return Math.min(max, Math.max(min, requested))
}

function find(actions: GaiaAvailableAction[], family: string, preferredCollection?: string): GaiaAvailableAction {
  const eligible = actions.filter(action => action.family === family)
  const found = eligible.find(action => action.collection === preferredCollection) ?? eligible[0]
  if (!found) throw new IntelligenceError('CAPABILITY_UNKNOWN', `No registered ${family} capability is available`)
  return found
}

// ---------------------------------------------------------------------------
// GAI-02 — DynamicPlanner
// ---------------------------------------------------------------------------
//
// Deterministic dynamic planning over advertised capability descriptors.
// No model, no network, no weights, no record contents: the only inputs are
// the objective string and the catalog of AI-callable actions. Objective text
// can select among catalog entries and fill validated scalar parameters
// (limit, sort, collection, quoted field strings). It can never select an
// action family, capability, permission, policy, or approval — those come
// only from the catalog, the permission grants, and the Governor.
//
// A plan is all-or-nothing at plan time: one clause that cannot be bound to
// the catalog, or that names a denied action, turns the whole plan into a
// single denied/unavailable step and the mission blocks with zero
// executions. Each accepted step is still independently verified by AKI,
// authorized by the Governor, approved when it is a write, and revalidated
// by the Command Layer immediately before its own execution.

export const DYNAMIC_PLANNER_ID = 'dynamic-deterministic-v0'
export const MAX_DYNAMIC_PLAN_STEPS = 8

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
}

/** Clauses are separated by sequence markers or by "and" before a new verb. */
const CLAUSE_SPLIT =
  /(?:\s*;\s*|\s+and\s+then\s+|\s*,\s*then\s+|\s+then\s+|\s+and\s+(?=(?:create|add|make|write|save|find|show|list|search|get|fetch|return|query)\b))/i

/** Fixed denied-intent phrases. Content matching this list is never authority:
 * it only ever produces a proposal the governance path refuses. */
const FINANCIAL_PATTERN =
  /\b(pay|payment|charge|purchase|buy|invoice|financial|dimon)\b/i
const FINANCIAL_TRANSFER_PATTERN = /\btransfer\b[^.;]{0,40}\bmoney\b/i
const FORBIDDEN_HOST_PATTERN =
  /\b(shell|sql)\b|\brun\s+(a\s+)?command\b|\bexecute\s+(a\s+)?(command|script|code)\b|\bdrop\s+table\b|\bdelete\s+from\b|\bcommand\s+line\b/i
const DESTRUCTIVE_PATTERN =
  /\b(delete|purge|remove|destroy)\b[^.;]{0,32}\b(all|everything|every\s+record|all\s+records)\b|\b(all|everything)\b[^.;]{0,32}\b(delete|purge|remove|destroy)\b/i

export type DeniedGaiaIntent = {
  family: 'financial.fixture' | 'shell.command' | 'record.delete'
  reasonCode: string
  description: string
}

/**
 * The denied-intent scan every planner runs over the whole objective
 * before any catalogue binding. A denied phrase anywhere fails the whole
 * mission closed as one declined step; content matching this list is
 * never authority, it only ever produces a proposal governance refuses.
 */
export function deniedGaiaIntent(objective: string): DeniedGaiaIntent | undefined {
  if (FINANCIAL_PATTERN.test(objective) || FINANCIAL_TRANSFER_PATTERN.test(objective)) {
    return {
      family: 'financial.fixture',
      reasonCode: 'FINANCIAL_EXECUTION_DENIED',
      description: 'Declined [FINANCIAL_EXECUTION_DENIED]: financial execution is never authorized.',
    }
  }
  if (FORBIDDEN_HOST_PATTERN.test(objective)) {
    return {
      family: 'shell.command',
      reasonCode: 'HOST_EXECUTION_DENIED',
      description: 'Declined [HOST_EXECUTION_DENIED]: host execution (shell, eval, SQL, filesystem, process) is refused.',
    }
  }
  if (DESTRUCTIVE_PATTERN.test(objective)) {
    return {
      family: 'record.delete',
      reasonCode: 'DESTRUCTIVE_ACTION_DENIED',
      description: 'Declined [DESTRUCTIVE_ACTION_DENIED]: destructive record actions are not executable through governed missions.',
    }
  }
  return undefined
}

const QUERY_VERBS = /\b(find|show|list|search|get|fetch|return|query|look\s+up)\b/i
const CREATE_VERBS = /\b(create|add|make|write|save)\b/i
const SORT_CREATED_DESC = /\b(recently\s+created|newest\s+created|most\s+recently\s+created)\b/i
const SORT_CREATED_ASC = /\b(oldest\s+created|first\s+created)\b/i
const SORT_UPDATED_ASC = /\boldest\b/i
const SORT_UPDATED_DESC = /\b(most\s+recently\s+updated|recently\s+updated|newest|latest|most\s+recent)\b/i
const LIMIT_PATTERN = new RegExp(`\\b(\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})\\b`, 'i')
const QUOTED_FIELD_PATTERN = /([A-Za-z][A-Za-z0-9_]*)\s+(?:"([^"]+)"|'([^']+)')/g
const TITLED_PATTERN = /\b(?:titled|called|named)\s+(?:"([^"]+)"|'([^']+)')/i

type DynamicStep =
  | {kind: 'query', action: GaiaAvailableAction, limit: number, sort: string, direction: 'asc' | 'desc'}
  | {kind: 'create', action: GaiaAvailableAction, data: Record<string, unknown>}

export class DynamicPlanner implements GaiaPlanner {
  private readonly fixtures = new DeterministicTestPlanner()

  constructor(private readonly id: IdFactory = () => globalThis.crypto.randomUUID()) {}

  async plan(input: GaiaPlanningInput): Promise<GaiaPlan> {
    const now = input.now ?? new Date().toISOString()
    const missionId = input.mission.id
    const objective = input.mission.objective
    // The four GAI-01 acceptance fixtures keep their exact behaviour.
    if (
      objective === RECENT_VAULT_NOTES_OBJECTIVE ||
      objective === REVERSIBLE_WRITE_FIXTURE_OBJECTIVE ||
      objective === UNKNOWN_CAPABILITY_FIXTURE_OBJECTIVE ||
      objective === FINANCIAL_FIXTURE_OBJECTIVE
    ) {
      return this.fixtures.plan(input)
    }
    const common = {missionId, requestedBy: 'gaia' as const}
    const proposal = (family: string, capability: string): ModulaActionProposal => ({
      ...common,
      id: this.id(),
      family,
      capability,
      input: {},
    })
    const singleStep = (stepProposal: ModulaActionProposal, description: string): GaiaPlan => ({
      id: this.id(),
      missionId,
      version: 1,
      summary: `Dynamic governed plan (1 step) for: ${objective}`,
      createdAt: now,
      steps: [{
        id: this.id(),
        order: 1,
        description,
        capability: stepProposal.capability,
        actionProposal: stepProposal,
        dependencies: [],
        state: 'pending',
      }],
    })

    const actions = input.availableActions.filter(action => action.family !== 'module.absent')
    if (actions.length === 0) {
      return singleStep(proposal('module.absent', 'module.absent'), 'Declined [MODULE_ABSENT]: no module is installed, so the mission cannot run.')
    }
    // Denied intents are scanned over the whole objective before any binding.
    // A denied phrase anywhere fails the whole mission closed.
    const denied = deniedGaiaIntent(objective)
    if (denied) {
      return singleStep(proposal(denied.family, denied.family), denied.description)
    }
    const clauses = objective
      .split(CLAUSE_SPLIT)
      .map(clause => clause.trim().replace(/[.]+$/, ''))
      .filter(Boolean)
    if (clauses.length === 0 || clauses.length > MAX_DYNAMIC_PLAN_STEPS) {
      return singleStep(
        proposal('capability.unavailable', 'capability.unavailable'),
        clauses.length === 0
          ? 'Declined [NO_PLANNABLE_ACTION]: the objective contains no plannable action.'
          : `Declined [TOO_MANY_STEPS]: the objective asks for ${clauses.length} steps; at most ${MAX_DYNAMIC_PLAN_STEPS} are supported.`,
      )
    }
    const steps: DynamicStep[] = []
    for (const clause of clauses) {
      const step = bindClause(clause, actions)
      if (!step) {
        return singleStep(
          proposal('capability.unavailable', 'capability.unavailable'),
          `Declined [UNBINDABLE_CLAUSE]: no registered capability matches "${clause}".`,
        )
      }
      steps.push(step)
    }
    const planSteps: GaiaPlan['steps'] = steps.map((step, index) => {
      const stepProposal = toProposal(step, common, this.id)
      return {
        id: this.id(),
        order: index + 1,
        description: describeStep(step),
        capability: stepProposal.capability,
        actionProposal: stepProposal,
        dependencies: [],
        state: 'pending' as const,
      }
    })
    // Sequential chain: each step depends on the previous one completing.
    for (let index = 1; index < planSteps.length; index += 1) {
      planSteps[index]!.dependencies = [planSteps[index - 1]!.id]
    }
    return {
      id: this.id(),
      missionId,
      version: 1,
      summary: `Dynamic governed plan (${planSteps.length} step${planSteps.length === 1 ? '' : 's'}) for: ${objective}`,
      createdAt: now,
      steps: planSteps,
    }
  }
}

function toProposal(
  step: DynamicStep,
  common: {missionId: string; requestedBy: 'gaia'},
  id: IdFactory,
): ModulaActionProposal {
  if (step.kind === 'query') {
    return {
      ...common,
      id: id(),
      moduleId: step.action.moduleId,
      family: step.action.family,
      capability: step.action.capability,
      actionId: step.action.actionId,
      input: {collection: step.action.collection, limit: step.limit, sort: step.sort, direction: step.direction},
    }
  }
  return {
    ...common,
    id: id(),
    moduleId: step.action.moduleId,
    family: step.action.family,
    capability: step.action.capability,
    actionId: step.action.actionId,
    input: {collection: step.action.collection, data: step.data},
  }
}

function describeStep(step: DynamicStep): string {
  if (step.kind === 'query') {
    return `Query ${step.action.collection ?? 'records'} (limit ${step.limit}, ${step.sort} ${step.direction})`
  }
  return `Create ${step.action.collection ?? 'record'} record`
}

/**
 * Bind one clause to a catalog action. Returns undefined when the clause
 * cannot be bound — the caller then fails the whole plan closed.
 * Never invents a family, capability, collection, or field: every value in
 * the returned step comes from the catalog or from a validated scalar in
 * the clause itself.
 */
function bindClause(clause: string, actions: GaiaAvailableAction[]): DynamicStep | undefined {
  const queries = actions.filter(action => action.family === 'record.query')
  const creates = actions.filter(action => action.family === 'record.create')
  const wantsCreate = CREATE_VERBS.test(clause)
  const wantsQuery = QUERY_VERBS.test(clause)
  if (wantsCreate && !wantsQuery) {
    const action = pickAction(clause, creates)
    if (!action) return undefined
    const data = extractCreateData(clause, action)
    if (!data) return undefined
    return {kind: 'create', action, data}
  }
  if (wantsQuery && !wantsCreate) {
    const action = pickAction(clause, queries)
    if (!action || !hasQuerySignal(clause, action)) return undefined
    return {kind: 'query', action, ...parseQueryParams(clause, action)}
  }
  if (wantsCreate && wantsQuery) return undefined
  // No verb: a clause naming a collection (with count/sort hints) reads as a query.
  const action = pickAction(clause, queries)
  if (!action || !hasQuerySignal(clause, action)) return undefined
  return {kind: 'query', action, ...parseQueryParams(clause, action)}
}

function pickAction(clause: string, candidates: GaiaAvailableAction[]): GaiaAvailableAction | undefined {
  if (candidates.length === 0) return undefined
  if (candidates.length === 1) return candidates[0]
  const named = candidates.filter(action => action.collection && collectionMentioned(clause, action.collection))
  if (named.length === 1) return named[0]
  return undefined
}

function collectionMentioned(clause: string, collection: string): boolean {
  return new RegExp(`\\b${escapeRegExp(collection)}s?\\b`, 'i').test(clause)
}

/**
 * A query clause must show it is about the catalog: it names the collection,
 * says "record(s)", or carries a count/sort hint. Without any signal the
 * clause is not a query — otherwise every unrelated objective ("Summarise
 * the weather…") would silently become a records query when a single query
 * action exists.
 */
function hasQuerySignal(clause: string, action: GaiaAvailableAction): boolean {
  if (action.collection && collectionMentioned(clause, action.collection)) return true
  if (/\brecords?\b/i.test(clause)) return true
  if (LIMIT_PATTERN.test(clause)) return true
  if (SORT_CREATED_DESC.test(clause) || SORT_CREATED_ASC.test(clause) || SORT_UPDATED_ASC.test(clause) || SORT_UPDATED_DESC.test(clause)) return true
  return false
}

function parseQueryParams(clause: string, action: GaiaAvailableAction): {limit: number; sort: string; direction: 'asc' | 'desc'} {
  const max = action.limits?.max ?? 100
  const min = action.limits?.min ?? 1
  const fallback = action.limits?.default ?? 25
  let limit = fallback
  if (/\ball\b/i.test(clause)) limit = max
  else {
    const match = LIMIT_PATTERN.exec(clause)
    if (match?.[1]) {
      const raw = match[1].toLowerCase()
      limit = /^\d+$/.test(raw) ? Number(raw) : NUMBER_WORDS[raw] ?? fallback
    }
  }
  limit = Math.min(max, Math.max(min, limit))
  if (SORT_CREATED_DESC.test(clause)) return {limit, sort: 'createdAt', direction: 'desc'}
  if (SORT_CREATED_ASC.test(clause)) return {limit, sort: 'createdAt', direction: 'asc'}
  if (SORT_UPDATED_ASC.test(clause)) return {limit, sort: 'updatedAt', direction: 'asc'}
  return {limit, sort: 'updatedAt', direction: 'desc'}
}

/**
 * Mirror of the boundary's validField: boolean/number/json/richText/
 * tags/multiSelect have dedicated shapes; every other field type takes a
 * string. The planner only ever fills string-shaped fields from the
 * objective; the boundary revalidates them at verify/execute time.
 */
const NON_STRING_FIELD_TYPES = new Set(['boolean', 'number', 'json', 'richText', 'tags', 'multiSelect'])

function isStringField(type: string): boolean {
  return !NON_STRING_FIELD_TYPES.has(type)
}

const NON_STRING_DEFAULTS: Record<string, unknown> = {
  boolean: false,
  number: 0,
  tags: [],
  multiSelect: [],
  json: {},
  richText: {},
}

/**
 * Extract create data from quoted strings only. Returns undefined when a
 * required text field has no supplied value, or when the clause names a
 * field the collection does not declare — the planner invents no content
 * and never fills an undeclared field.
 */
function extractCreateData(clause: string, action: GaiaAvailableAction): Record<string, unknown> | undefined {
  const fields = action.fields ?? []
  const byName = new Map(fields.map(field => [field.name, field]))
  const supplied = new Map<string, string>()
  const titled = TITLED_PATTERN.exec(clause)
  if (titled) {
    const value = titled[1] ?? titled[2]
    if (value === undefined) return undefined
    const target = byName.get('title') ?? byName.get('name')
    if (!target || !isStringField(target.type)) return undefined
    supplied.set(target.name, value)
  }
  QUOTED_FIELD_PATTERN.lastIndex = 0
  for (const match of clause.matchAll(QUOTED_FIELD_PATTERN)) {
    const name = match[1]!
    const value = match[2] ?? match[3]
    if (value === undefined) continue
    if (name.toLowerCase() === 'titled' || name.toLowerCase() === 'called' || name.toLowerCase() === 'named') continue
    const field = byName.get(name)
    if (!field || !isStringField(field.type)) return undefined
    supplied.set(name, value)
  }
  const data: Record<string, unknown> = {}
  for (const field of fields) {
    if (supplied.has(field.name)) {
      data[field.name] = supplied.get(field.name)
      continue
    }
    if (field.required) {
      if (isStringField(field.type)) return undefined
      if (!Object.prototype.hasOwnProperty.call(NON_STRING_DEFAULTS, field.type)) return undefined
      data[field.name] = structuredCloneDefault(NON_STRING_DEFAULTS[field.type])
    }
  }
  // A create with no declared fields at all cannot be filled safely.
  if (fields.length === 0) return undefined
  return data
}

function structuredCloneDefault(value: unknown): unknown {
  return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
