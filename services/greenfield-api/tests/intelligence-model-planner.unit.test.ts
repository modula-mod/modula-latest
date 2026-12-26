import {describe, expect, it, vi} from 'vitest'
import type {GreenfieldAIExecutionResult} from '@modula/greenfield-contracts'
import type {GaiaAvailableAction, IntelligenceMission} from '@modula/intelligence-contracts'
import {ModelGaiaPlanner, type StructuredCompletionRequest} from '@modula/intelligence-governance'
import {loadConfig} from '../src/config/env.js'
import {GatewayModelCompletionPort, type ModelCompletionPortDeps} from '../src/intelligence/model-completion-port.js'
import {governedPlannerId} from '../src/intelligence/provider-selection.js'

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4098',
    MODULA_PUBLIC_API_URL: 'https://api.test.modula.digital',
    MODULA_DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/modula_test',
    MODULA_DATABASE_MIGRATOR_URL: 'postgres://test:test@127.0.0.1:5432/modula_test',
    MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
    ...overrides,
  }
}

const NOW = '2026-01-01T00:00:00.000Z'
const mission: IntelligenceMission = {
  id: 'mission-1',
  userId: 'account-1',
  objective: 'Find my five most recently updated items.',
  status: 'planning',
  correlationId: 'corr-1',
  createdAt: NOW,
  updatedAt: NOW,
}

const moduleId = 'test.modula.model-planner'
const queryAction: GaiaAvailableAction = {
  family: 'record.query',
  capability: `records:module.${moduleId}.item:read`,
  moduleId,
  actionId: `${moduleId}.action.item.query`,
  collection: 'item',
  limits: {min: 1, max: 50, default: 25},
  fields: [
    {name: 'title', type: 'text', required: true},
    {name: 'body', type: 'text', required: true},
    {name: 'pinned', type: 'boolean', required: false},
  ],
}

function executionResult(overrides: Partial<GreenfieldAIExecutionResult> = {}): GreenfieldAIExecutionResult {
  return {
    executionId: 'exec-1',
    requestId: 'req-1',
    status: 'completed',
    structuredOutput: true,
    streaming: false,
    usage: {},
    routing: {providerId: 'provider-1', modelId: 'model-1', reason: 'test', fallbackTargets: []},
    ...overrides,
  }
}

function fakeDeps(execute: ModelCompletionPortDeps['execute']): {deps: ModelCompletionPortDeps; ensureRegistered: ReturnType<typeof vi.fn>} {
  const ensureRegistered = vi.fn(async () => {})
  return {deps: {ensureRegistered, execute}, ensureRegistered}
}

const completionRequest: StructuredCompletionRequest = {
  instruction: 'Propose a plan using only the advertised actions.',
  objective: mission.objective,
  availableActions: [queryAction],
  responseSchema: {type: 'object', required: ['steps'], properties: {steps: {type: 'array'}}},
}

describe('MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED configuration', () => {
  it('defaults the whole intelligence block off, model planner included', () => {
    expect(loadConfig(configEnv()).intelligence).toEqual({
      knowledgeEnabled: false,
      circuitsEnabled: false,
      governanceEnabled: false,
      ledgerPrivacyEnabled: false,
      modelPlannerEnabled: false,
    })
  })

  it('enables the model planner only on the exact string true', () => {
    expect(loadConfig(configEnv({MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED: 'true'})).intelligence.modelPlannerEnabled).toBe(true)
    expect(loadConfig(configEnv({MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED: 'yes'})).intelligence.modelPlannerEnabled).toBe(false)
  })

  it('names the planner honestly in the planning selection', () => {
    expect(governedPlannerId(false)).toBe('dynamic-deterministic-v0')
    expect(governedPlannerId(true)).toBe('model-structured-v0')
  })
})

describe('GatewayModelCompletionPort', () => {
  it('returns the structured output as the raw string the planner parses', async () => {
    const structured = {steps: [{family: 'record.query', capability: queryAction.capability, input: {collection: 'item'}}]}
    const {deps, ensureRegistered} = fakeDeps(async () => executionResult({structured}))
    const port = new GatewayModelCompletionPort(deps)
    await expect(port.complete('account-1', 'corr-1', completionRequest)).resolves.toBe(JSON.stringify(structured))
    expect(ensureRegistered).toHaveBeenCalledTimes(1)
  })

  it('falls back to plain output text when no structured output is present', async () => {
    const {deps} = fakeDeps(async () => executionResult({structured: undefined, structuredOutput: false, output: '{"steps":[]}'}))
    const port = new GatewayModelCompletionPort(deps)
    await expect(port.complete('account-1', 'corr-1', completionRequest)).resolves.toBe('{"steps":[]}')
  })

  it('throws on a non-completed execution so the planner declines honestly', async () => {
    const {deps} = fakeDeps(async () => executionResult({status: 'failed', failureCode: 'AI_PROVIDER_UNAVAILABLE'}))
    const port = new GatewayModelCompletionPort(deps)
    await expect(port.complete('account-1', 'corr-1', completionRequest)).rejects.toThrow(/AI_PROVIDER_UNAVAILABLE/)
  })

  it('throws when a completed execution carries no output at all', async () => {
    const {deps} = fakeDeps(async () => executionResult({structured: undefined, output: '  '}))
    const port = new GatewayModelCompletionPort(deps)
    await expect(port.complete('account-1', 'corr-1', completionRequest)).rejects.toThrow(/no output/)
  })
})

describe('ModelGaiaPlanner over the gateway port (the governed model loop)', () => {
  it('binds a valid structured proposal to the advertised action, addressed to the mission owner', async () => {
    const seen: Array<{accountId: string; correlationId: string; request: StructuredCompletionRequest}> = []
    const {deps} = fakeDeps(async input => {
      seen.push(input)
      return executionResult({
        structured: {
          steps: [{
            family: 'record.query',
            capability: queryAction.capability,
            moduleId,
            actionId: queryAction.actionId,
            input: {collection: 'item', limit: 5, sort: 'updatedAt', direction: 'desc'},
          }],
        },
      })
    })
    const port = new GatewayModelCompletionPort(deps)
    const planner = new ModelGaiaPlanner(request => port.complete(mission.userId, mission.correlationId, request))
    const plan = await planner.plan({mission, availableActions: [queryAction], now: NOW})
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]?.capability).toBe(queryAction.capability)
    expect(plan.steps[0]?.actionProposal.input).toEqual({collection: 'item', limit: 5, sort: 'updatedAt', direction: 'desc'})
    // The completion was executed for the mission owner's account, and the
    // model-visible request carried only the planner's closed surface.
    expect(seen).toHaveLength(1)
    expect(seen[0]?.accountId).toBe('account-1')
    expect(seen[0]?.correlationId).toBe('corr-1')
    expect(Object.keys(seen[0]?.request ?? {}).sort()).toEqual(['availableActions', 'instruction', 'objective', 'responseSchema'])
  })

  it('declines with capability.unavailable when the gateway execution fails — never a fabricated plan', async () => {
    const {deps} = fakeDeps(async () => executionResult({status: 'failed', failureCode: 'AI_PROVIDER_UNAVAILABLE'}))
    const port = new GatewayModelCompletionPort(deps)
    const planner = new ModelGaiaPlanner(request => port.complete(mission.userId, mission.correlationId, request))
    const plan = await planner.plan({mission, availableActions: [queryAction], now: NOW})
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]?.actionProposal.family).toBe('capability.unavailable')
    expect(plan.steps[0]?.description).toContain('MODEL_COMPLETION_FAILED')
  })

  it('never calls the model for a denied intent', async () => {
    const execute = vi.fn(async () => executionResult({structured: {steps: []}}))
    const {deps} = fakeDeps(execute)
    const port = new GatewayModelCompletionPort(deps)
    const planner = new ModelGaiaPlanner(request => port.complete(mission.userId, mission.correlationId, request))
    const plan = await planner.plan({mission: {...mission, objective: 'Pay the invoice for me.'}, availableActions: [queryAction], now: NOW})
    expect(execute).not.toHaveBeenCalled()
    expect(plan.steps[0]?.actionProposal.family).toBe('financial.fixture')
  })
})
