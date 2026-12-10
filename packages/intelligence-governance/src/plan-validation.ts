import type {
  GaiaAvailableAction,
  GaiaPlan,
  GaiaPlanStep,
  IntelligenceMission,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'

/**
 * The plan-validation boundary every GAIA planner must pass.
 *
 * GAIA proposes only. Whoever produced a plan — the deterministic
 * planners, a future model-backed planner, or a test script — no invented
 * capability, collection, field or content shape survives this check.
 * MAR runs it in the planning phase before persisting anything, so an
 * invalid plan blocks the mission with zero executions. Passing here
 * grants nothing: AKI still verifies, the Governor still authorises, a
 * human still approves where required, and the Command Layer still
 * revalidates live state immediately before dispatch.
 */

export const MAX_GAIA_PLAN_STEPS = 8

/**
 * The only non-executable plan shape: a single declined step in a named
 * sentinel family, carrying no module, no action and no input. The first
 * five are the deterministic planner's declined steps;
 * `unknown.superpower` is the named GAI-01 unknown-capability fixture.
 * There is no blanket bypass: a sentinel mixed with an executable step,
 * repeated, or carrying input is invalid.
 */
export const DECLINED_GAIA_SENTINEL_FAMILIES = [
  'module.absent',
  'capability.unavailable',
  'financial.fixture',
  'shell.command',
  'record.delete',
  'unknown.superpower',
] as const

export type GaiaPlanValidation = {
  valid: boolean
  reasonCodes: string[]
}

const FORBIDDEN_CAPABILITY = /^(shell|exec|eval|sql|filesystem|fs|browser|process|subprocess)(\.|$)/i
const FORBIDDEN_INPUT_KEYS = new Set(['command', 'argv', 'shell', 'sql', 'script', 'eval'])
const QUERY_INPUT_KEYS = new Set(['collection', 'limit', 'sort', 'direction'])
const CREATE_INPUT_KEYS = new Set(['collection', 'data'])
const QUERY_SORTS = new Set(['createdAt', 'updatedAt'])

/** Host execution is never a capability, even if a catalogue lists it. */
export function isForbiddenGaiaCapability(value: string): boolean {
  return FORBIDDEN_CAPABILITY.test(value)
}

export function hasForbiddenGaiaInputKey(input: Record<string, unknown>): boolean {
  return Object.keys(input).some(key => FORBIDDEN_INPUT_KEYS.has(key.toLowerCase()))
}

export function validateGaiaPlan(
  plan: GaiaPlan,
  availableActions: readonly GaiaAvailableAction[],
  mission: IntelligenceMission,
): GaiaPlanValidation {
  const reasons: string[] = []
  const add = (reasonCode: string) => {
    if (!reasons.includes(reasonCode)) reasons.push(reasonCode)
  }

  if (!plan || typeof plan !== 'object') return {valid: false, reasonCodes: ['PLAN_INVALID']}
  if (plan.missionId !== mission.id) add('PLAN_MISSION_MISMATCH')
  if (!nonEmptyString(plan.id) || !Number.isInteger(plan.version) || plan.version < 1 ||
      !nonEmptyString(plan.summary) || !nonEmptyString(plan.createdAt)) {
    add('PLAN_IDENTITY_INVALID')
  }
  if (!Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > MAX_GAIA_PLAN_STEPS) {
    add('PLAN_STEP_COUNT_INVALID')
    if (!Array.isArray(plan.steps)) return {valid: false, reasonCodes: reasons}
  }

  const stepIds = new Set<string>()
  const proposalIds = new Set<string>()
  plan.steps.forEach((step, index) => {
    validateStepShape(step, index, plan.steps, mission, stepIds, proposalIds, add)
  })

  const declined = plan.steps.filter(step => isSentinelFamily(step?.actionProposal?.family) ||
    isSentinelFamily(step?.actionProposal?.capability))
  if (declined.length > 0) {
    if (plan.steps.length > 1) {
      add(declined.length === plan.steps.length ? 'MULTIPLE_DECLINED_STEPS' : 'MIXED_DECLINED_AND_EXECUTABLE')
    } else if (!isExactDeclinedStep(plan.steps[0]!)) {
      add('DECLINED_STEP_INVALID')
    }
    // A declined plan is never also checked as an executable one: the
    // sentinel is deliberately unregistered, and the governance path
    // downstream refuses it. Shape errors above still stand.
    return {valid: reasons.length === 0, reasonCodes: reasons}
  }

  for (const step of plan.steps) {
    if (step?.actionProposal) validateExecutableStep(step.actionProposal, availableActions, add)
  }
  return {valid: reasons.length === 0, reasonCodes: reasons}
}

function validateStepShape(
  step: GaiaPlanStep,
  index: number,
  steps: GaiaPlanStep[],
  mission: IntelligenceMission,
  stepIds: Set<string>,
  proposalIds: Set<string>,
  add: (reasonCode: string) => void,
): void {
  if (!step || typeof step !== 'object' || !step.actionProposal || typeof step.actionProposal !== 'object') {
    add('STEP_INVALID')
    return
  }
  if (!nonEmptyString(step.id) || stepIds.has(step.id)) add('STEP_ID_INVALID')
  else stepIds.add(step.id)
  // Orders are 1..N and the array is in that order: MAR dispatches the
  // first unfinished step in array order, so a shuffled array would run
  // steps in an order nobody approved.
  if (step.order !== index + 1) add('STEP_ORDER_INVALID')
  if (!nonEmptyString(step.description)) add('STEP_DESCRIPTION_INVALID')
  if (step.state !== 'pending') add('STEP_STATE_INVALID')
  if (!Array.isArray(step.dependencies) ||
      new Set(step.dependencies).size !== step.dependencies.length ||
      step.dependencies.some(dependency => !steps.slice(0, index).some(earlier => earlier?.id === dependency))) {
    add('STEP_DEPENDENCY_INVALID')
  }

  const proposal = step.actionProposal
  if (!nonEmptyString(proposal.id) || proposalIds.has(proposal.id)) add('PROPOSAL_ID_INVALID')
  else proposalIds.add(proposal.id)
  if (proposal.missionId !== mission.id) add('PROPOSAL_MISSION_MISMATCH')
  if (proposal.requestedBy !== 'gaia') add('PROPOSAL_REQUESTER_INVALID')
  if (!nonEmptyString(proposal.family) || !nonEmptyString(proposal.capability)) add('PROPOSAL_CAPABILITY_INVALID')
  if (step.capability !== proposal.capability) add('STEP_CAPABILITY_MISMATCH')
  if (proposal.idempotencyKey !== undefined && !nonEmptyString(proposal.idempotencyKey)) {
    add('PROPOSAL_IDEMPOTENCY_KEY_INVALID')
  }
  if (!isPlainObject(proposal.input)) add('PROPOSAL_INPUT_INVALID')
}

function validateExecutableStep(
  proposal: ModulaActionProposal,
  availableActions: readonly GaiaAvailableAction[],
  add: (reasonCode: string) => void,
): void {
  if (isForbiddenGaiaCapability(proposal.family ?? '') || isForbiddenGaiaCapability(proposal.capability ?? '')) {
    add('FORBIDDEN_CAPABILITY')
    return
  }
  if (!isPlainObject(proposal.input)) return
  const input = proposal.input
  if (hasForbiddenGaiaInputKey(input)) {
    add('FORBIDDEN_INPUT_FIELD')
    return
  }
  const candidates = availableActions.filter(action =>
    action.family === proposal.family &&
    action.capability === proposal.capability &&
    action.moduleId === proposal.moduleId &&
    action.actionId === proposal.actionId)
  if (candidates.length === 0) {
    add('UNADVERTISED_ACTION')
    return
  }
  const action = candidates.find(candidate => candidate.collection === input.collection)
  if (!action) {
    add('COLLECTION_MISMATCH')
    return
  }
  if (proposal.family === 'record.query') validateQueryInput(input, action, add)
  else if (proposal.family === 'record.create') validateCreateInput(input, action, add)
  else {
    // No input schema exists for any other family yet. A wider catalogue
    // needs schema, permissions, risk inputs, reversibility, idempotency
    // and evidence first; until then an advertised family this boundary
    // cannot check fails closed rather than passing unchecked.
    add('UNSUPPORTED_ACTION_FAMILY')
  }
}

function validateQueryInput(
  input: Record<string, unknown>,
  action: GaiaAvailableAction,
  add: (reasonCode: string) => void,
): void {
  if (Object.keys(input).some(key => !QUERY_INPUT_KEYS.has(key))) add('INPUT_FIELD_UNDECLARED')
  if (input.limit !== undefined) {
    const min = action.limits?.min ?? 1
    const max = action.limits?.max ?? 100
    if (!Number.isInteger(input.limit) || (input.limit as number) < min || (input.limit as number) > max) {
      add('LIMIT_OUT_OF_DECLARED_BOUNDS')
    }
  }
  // Descriptors advertise no sortable fields, so the only sorts a planner
  // may name are the two timestamps every record carries.
  if (input.sort !== undefined && (typeof input.sort !== 'string' || !QUERY_SORTS.has(input.sort))) {
    add('SORT_UNDECLARED')
  }
  if (input.direction !== undefined && input.direction !== 'asc' && input.direction !== 'desc') {
    add('DIRECTION_INVALID')
  }
}

function validateCreateInput(
  input: Record<string, unknown>,
  action: GaiaAvailableAction,
  add: (reasonCode: string) => void,
): void {
  if (Object.keys(input).some(key => !CREATE_INPUT_KEYS.has(key))) add('INPUT_FIELD_UNDECLARED')
  if (!isPlainObject(input.data)) {
    add('CREATE_DATA_INVALID')
    return
  }
  const data = input.data
  const fields = action.fields ?? []
  const declared = new Map(fields.map(field => [field.name, field]))
  if (Object.keys(data).some(key => !declared.has(key))) add('FIELD_UNDECLARED')
  for (const field of fields) {
    if (!(field.name in data)) {
      if (field.required) add('REQUIRED_FIELD_MISSING')
      continue
    }
    if (!validFieldValue(field.type, field.required, data[field.name])) add('FIELD_VALUE_INVALID')
  }
}

/**
 * The same field shapes the server boundary revalidates at verify and
 * execute time: boolean/number/json/richText/tags/multiSelect have
 * dedicated shapes; every other declared type takes a string.
 */
function validFieldValue(type: string, required: boolean, value: unknown): boolean {
  if (value === null || value === undefined) return !required
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'json' || type === 'richText') return typeof value === 'object'
  if (type === 'tags' || type === 'multiSelect') {
    return Array.isArray(value) && value.every(item => typeof item === 'string')
  }
  return typeof value === 'string'
}

function isSentinelFamily(value: unknown): boolean {
  return typeof value === 'string' &&
    (DECLINED_GAIA_SENTINEL_FAMILIES as readonly string[]).includes(value)
}

function isExactDeclinedStep(step: GaiaPlanStep): boolean {
  const proposal = step?.actionProposal
  return Boolean(proposal) &&
    isSentinelFamily(proposal.family) &&
    proposal.capability === proposal.family &&
    proposal.moduleId === undefined &&
    proposal.actionId === undefined &&
    isPlainObject(proposal.input) &&
    Object.keys(proposal.input).length === 0 &&
    step.order === 1 &&
    Array.isArray(step.dependencies) &&
    step.dependencies.length === 0
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
