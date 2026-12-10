import type {
  GaiaAvailableAction,
  GaiaPlan,
  GaiaPlanner,
  GaiaPlanningInput,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'
import {deniedGaiaIntent} from './gaia.js'
import {DECLINED_GAIA_SENTINEL_FAMILIES, MAX_GAIA_PLAN_STEPS, validateGaiaPlan} from './plan-validation.js'

/**
 * A strict structured-proposal parser for a future model-backed GAIA
 * planner. It is not wired into the server: no provider, no credentials
 * and no network exist in this package, and the governed planner remains
 * the deterministic one. Wiring needs a founder decision on provider,
 * credentials, consent and quota for the governed path, privacy-policy
 * travel (`local-only` must never escalate), and continuity evaluation.
 *
 * The boundary it proves: the completion port sees only the objective,
 * the advertised descriptors and a static closed schema — never record
 * contents, mission or account identifiers. Model text is data, not
 * authority. Chain-of-thought is neither requested nor stored; a response
 * carrying a reasoning field is an unknown field and declines. Ids,
 * orders, dependencies, descriptions and the summary are written by this
 * code, never by the model. The model may only select advertised actions
 * and, for a create, place strings the objective itself quotes; every
 * other value must be the declared type's empty default. Any failure —
 * port error, malformed JSON, unknown field, unadvertised capability,
 * invented content, or a plan the validation boundary rejects — returns
 * the single `capability.unavailable` declined step.
 */

export const MODEL_GAIA_PLANNER_ID = 'model-structured-unwired-v0'
export const MAX_MODEL_PLAN_RESPONSE_CHARS = 32_768

/** The closed schema a completion must answer in. Static: it carries no user data. */
export const MODEL_GAIA_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['steps'],
  properties: {
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_GAIA_PLAN_STEPS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['family', 'capability', 'input'],
        properties: {
          family: {type: 'string'},
          capability: {type: 'string'},
          moduleId: {type: 'string'},
          actionId: {type: 'string'},
          input: {type: 'object'},
        },
      },
    },
  },
} as const

export type StructuredCompletionRequest = {
  /** Static instruction. No reasoning is requested, ever. */
  instruction: string
  objective: string
  /** Advertised descriptors only — never record contents. */
  availableActions: GaiaAvailableAction[]
  responseSchema: typeof MODEL_GAIA_PLAN_SCHEMA
}

/**
 * The injected completion port: a function type, nothing more. This
 * package holds no provider, credentials or network code.
 */
export type StructuredCompletionPort = (request: StructuredCompletionRequest) => Promise<string>

const INSTRUCTION =
  'Propose a plan using only the advertised actions. Return only strict JSON matching the schema: no prose, no markdown, no reasoning. ' +
  'Copy family, capability, moduleId and actionId exactly from an advertised action. ' +
  'For record.create, field strings must be copied exactly from quoted strings in the objective.'

const STEP_KEYS = new Set(['family', 'capability', 'moduleId', 'actionId', 'input'])
const NON_STRING_DEFAULTS: Record<string, unknown> = {
  boolean: false,
  number: 0,
  tags: [],
  multiSelect: [],
  json: {},
  richText: {},
}

type IdFactory = () => string

export class ModelGaiaPlanner implements GaiaPlanner {
  constructor(
    private readonly complete: StructuredCompletionPort,
    private readonly id: IdFactory = () => globalThis.crypto.randomUUID(),
  ) {}

  async plan(input: GaiaPlanningInput): Promise<GaiaPlan> {
    const now = input.now ?? new Date().toISOString()
    const objective = input.mission.objective
    const declined = (family: string, description: string): GaiaPlan => {
      const proposal: ModulaActionProposal = {
        id: this.id(),
        missionId: input.mission.id,
        family,
        capability: family,
        input: {},
        requestedBy: 'gaia',
      }
      return {
        id: this.id(),
        missionId: input.mission.id,
        version: 1,
        summary: `Model structured plan (1 step) for: ${objective}`,
        createdAt: now,
        steps: [{
          id: this.id(),
          order: 1,
          description,
          capability: family,
          actionProposal: proposal,
          dependencies: [],
          state: 'pending',
        }],
      }
    }
    const unavailable = (reasonCode: string) =>
      declined('capability.unavailable', `Declined [${reasonCode}]: no valid structured proposal could be bound to the advertised catalogue.`)

    // The denied-intent scan runs first, before the port is ever called:
    // a denied objective is not sent anywhere and cannot be talked into
    // a different shape by model text.
    const denied = deniedGaiaIntent(objective)
    if (denied) return declined(denied.family, denied.description)

    const actions = input.availableActions
      .filter(action => !(DECLINED_GAIA_SENTINEL_FAMILIES as readonly string[]).includes(action.family))
      .map(descriptorOnly)
    if (actions.length === 0) {
      return declined('module.absent', 'Declined [MODULE_ABSENT]: no module is installed, so the mission cannot run.')
    }

    let response: string
    try {
      response = await this.complete({
        instruction: INSTRUCTION,
        objective,
        availableActions: actions,
        responseSchema: MODEL_GAIA_PLAN_SCHEMA,
      })
    } catch {
      return unavailable('MODEL_COMPLETION_FAILED')
    }
    if (typeof response !== 'string' || response.length === 0 || response.length > MAX_MODEL_PLAN_RESPONSE_CHARS) {
      return unavailable('MODEL_RESPONSE_INVALID')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(response)
    } catch {
      return unavailable('MODEL_RESPONSE_NOT_JSON')
    }
    const steps = parseSteps(parsed)
    if (!steps) return unavailable('MODEL_RESPONSE_SCHEMA_INVALID')

    const proposals: ModulaActionProposal[] = []
    for (const step of steps) {
      const action = actions.find(candidate =>
        candidate.family === step.family &&
        candidate.capability === step.capability &&
        candidate.moduleId === step.moduleId &&
        candidate.actionId === step.actionId &&
        candidate.collection === step.input.collection)
      if (!action) return unavailable('MODEL_ACTION_UNADVERTISED')
      if (action.family === 'record.create' && !createContentIsSupplied(step.input, action, objective)) {
        return unavailable('MODEL_CONTENT_INVENTED')
      }
      proposals.push({
        id: this.id(),
        missionId: input.mission.id,
        moduleId: action.moduleId,
        family: action.family,
        capability: action.capability,
        actionId: action.actionId,
        input: step.input,
        requestedBy: 'gaia',
      })
    }

    const planSteps: GaiaPlan['steps'] = proposals.map((proposal, index) => ({
      id: this.id(),
      order: index + 1,
      description: `Proposed ${proposal.family} on ${(proposal.input as {collection?: string}).collection ?? 'the advertised action'}`,
      capability: proposal.capability,
      actionProposal: proposal,
      dependencies: [],
      state: 'pending' as const,
    }))
    // Sequential chain, written by code: the model never names a dependency.
    for (let index = 1; index < planSteps.length; index += 1) {
      planSteps[index]!.dependencies = [planSteps[index - 1]!.id]
    }
    const plan: GaiaPlan = {
      id: this.id(),
      missionId: input.mission.id,
      version: 1,
      summary: `Model structured plan (${planSteps.length} step${planSteps.length === 1 ? '' : 's'}) for: ${objective}`,
      createdAt: now,
      steps: planSteps,
    }
    // The same boundary MAR enforces. A parser that could emit a plan the
    // runtime would block has proved nothing, so it declines here instead.
    if (!validateGaiaPlan(plan, input.availableActions, input.mission).valid) {
      return unavailable('MODEL_PLAN_INVALID')
    }
    return plan
  }
}

type ParsedStep = {
  family: string
  capability: string
  moduleId?: string
  actionId?: string
  input: Record<string, unknown>
}

/** Closed shape, re-enforced in code: unknown fields decline the whole plan. */
function parseSteps(parsed: unknown): ParsedStep[] | undefined {
  if (!isPlainObject(parsed)) return undefined
  if (Object.keys(parsed).some(key => key !== 'steps')) return undefined
  if (!Array.isArray(parsed.steps) || parsed.steps.length < 1 || parsed.steps.length > MAX_GAIA_PLAN_STEPS) {
    return undefined
  }
  const steps: ParsedStep[] = []
  for (const raw of parsed.steps) {
    if (!isPlainObject(raw)) return undefined
    if (Object.keys(raw).some(key => !STEP_KEYS.has(key))) return undefined
    if (typeof raw.family !== 'string' || typeof raw.capability !== 'string') return undefined
    if (raw.moduleId !== undefined && typeof raw.moduleId !== 'string') return undefined
    if (raw.actionId !== undefined && typeof raw.actionId !== 'string') return undefined
    if (!isPlainObject(raw.input)) return undefined
    steps.push({
      family: raw.family,
      capability: raw.capability,
      moduleId: raw.moduleId as string | undefined,
      actionId: raw.actionId as string | undefined,
      input: raw.input,
    })
  }
  return steps
}

/**
 * No invented content: a create string must be a string the objective
 * itself quotes, and every non-string value must be the declared type's
 * empty default. This is deliberately narrower than what a model could
 * write — widening it is a consent and honesty decision for the wiring
 * slice, not a parser convenience.
 */
function createContentIsSupplied(
  input: Record<string, unknown>,
  action: GaiaAvailableAction,
  objective: string,
): boolean {
  if (!isPlainObject(input.data)) return false
  const quoted = quotedStrings(objective)
  const fields = new Map((action.fields ?? []).map(field => [field.name, field]))
  for (const [name, value] of Object.entries(input.data)) {
    const field = fields.get(name)
    if (!field) return false
    if (value === null) {
      if (field.required) return false
      continue
    }
    if (Object.prototype.hasOwnProperty.call(NON_STRING_DEFAULTS, field.type)) {
      if (JSON.stringify(value) !== JSON.stringify(NON_STRING_DEFAULTS[field.type])) return false
      continue
    }
    if (typeof value !== 'string' || !quoted.has(value)) return false
  }
  return true
}

function quotedStrings(objective: string): Set<string> {
  const quoted = new Set<string>()
  for (const match of objective.matchAll(/"([^"]+)"|'([^']+)'/g)) {
    const value = match[1] ?? match[2]
    if (value !== undefined) quoted.add(value)
  }
  return quoted
}

/** Descriptors only: a closed copy, so nothing else can ride along to the port. */
function descriptorOnly(action: GaiaAvailableAction): GaiaAvailableAction {
  return {
    family: action.family,
    capability: action.capability,
    ...(action.moduleId !== undefined ? {moduleId: action.moduleId} : {}),
    ...(action.actionId !== undefined ? {actionId: action.actionId} : {}),
    ...(action.collection !== undefined ? {collection: action.collection} : {}),
    ...(action.limits !== undefined ? {limits: {...action.limits}} : {}),
    ...(action.fields !== undefined ? {fields: action.fields.map(field => ({...field}))} : {}),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
