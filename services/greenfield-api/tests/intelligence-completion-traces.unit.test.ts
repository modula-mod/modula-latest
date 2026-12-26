import {describe, expect, it} from 'vitest'
import type {GreenfieldAIExecutionResult} from '@modula/greenfield-contracts'
import type {IntelligenceMission} from '@modula/intelligence-contracts'
import {GatewayModelCompletionPort, type ModelCompletionTrace} from '../src/intelligence/model-completion-port.js'
import {modelCompletionLedgerEvent} from '../src/intelligence/mission-runtime-binding.js'

const request = {
  instruction: 'Plan.',
  objective: 'Find my items.',
  availableActions: [],
  responseSchema: {type: 'object'},
} as never

function result(overrides: Partial<GreenfieldAIExecutionResult>): GreenfieldAIExecutionResult {
  return {
    executionId: 'exec-1',
    requestId: 'req-1',
    status: 'completed',
    providerId: 'provider:primary',
    modelId: 'model:primary',
    structuredOutput: true,
    streaming: false,
    structured: {steps: []},
    usage: {},
    routing: {providerId: 'provider:primary', modelId: 'model:primary', reason: 'test', fallbackTargets: [{providerId: 'provider:backup', modelId: 'model:backup'}]},
    ...overrides,
  } as GreenfieldAIExecutionResult
}

function tracedPort(execute: () => Promise<GreenfieldAIExecutionResult>, onTrace?: (trace: ModelCompletionTrace) => void) {
  const traces: ModelCompletionTrace[] = []
  const port = new GatewayModelCompletionPort({
    ensureRegistered: async () => {},
    execute: async () => execute(),
    onTrace: onTrace ?? (trace => { traces.push(trace) }),
  })
  return {port, traces}
}

describe('GatewayModelCompletionPort traces (port slice 6)', () => {
  it('emits a completed trace with the serving provider and model, no fallback', async () => {
    const {port, traces} = tracedPort(async () => result({}))
    await port.complete('account-1', 'corr-1', request)
    expect(traces).toHaveLength(1)
    expect(traces[0]).toMatchObject({providerId: 'provider:primary', modelId: 'model:primary', fallbackUsed: false, outcome: 'completed'})
    expect(typeof traces[0]?.latencyMs).toBe('number')
  })

  it('flags fallback when a different target served than the resolved primary', async () => {
    const {port, traces} = tracedPort(async () => result({providerId: 'provider:backup', modelId: 'model:backup'}))
    await port.complete('account-1', 'corr-1', request)
    expect(traces[0]).toMatchObject({providerId: 'provider:backup', fallbackUsed: true, outcome: 'completed'})
  })

  it('emits a failed trace for a non-completed execution and still throws', async () => {
    const {port, traces} = tracedPort(async () => result({status: 'failed', failureCode: 'PROVIDER_DOWN'} as Partial<GreenfieldAIExecutionResult>))
    await expect(port.complete('account-1', 'corr-1', request)).rejects.toThrow('PROVIDER_DOWN')
    expect(traces).toHaveLength(1)
    expect(traces[0]).toMatchObject({outcome: 'failed', failureCode: 'PROVIDER_DOWN'})
  })

  it('emits a failed trace when the gateway call itself throws', async () => {
    const {port, traces} = tracedPort(async () => { throw new Error('socket reset') })
    await expect(port.complete('account-1', 'corr-1', request)).rejects.toThrow('socket reset')
    expect(traces[0]).toMatchObject({outcome: 'failed', failureCode: 'COMPLETION_ERROR', fallbackUsed: false})
  })

  it('emits a failed trace for a completed execution with no output', async () => {
    const {port, traces} = tracedPort(async () => result({structured: undefined, output: undefined}))
    await expect(port.complete('account-1', 'corr-1', request)).rejects.toThrow('no output')
    expect(traces[0]).toMatchObject({outcome: 'failed', failureCode: 'COMPLETION_NO_OUTPUT'})
  })

  it('a throwing trace sink never breaks a completion', async () => {
    const {port} = tracedPort(async () => result({}), () => { throw new Error('sink down') })
    await expect(port.complete('account-1', 'corr-1', request)).resolves.toContain('steps')
  })
})

describe('modelCompletionLedgerEvent', () => {
  const mission: IntelligenceMission = {
    id: 'mission-1', userId: 'account-1', objective: 'Find my items.', status: 'planning',
    correlationId: 'corr-1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }

  it('builds a content-free planning.model_completion event', () => {
    const event = modelCompletionLedgerEvent(mission, {
      providerId: 'provider:primary', modelId: 'model:primary', fallbackUsed: true, latencyMs: 42, outcome: 'completed',
    })
    expect(event.type).toBe('planning.model_completion')
    expect(event.actor).toEqual({type: 'gaia'})
    expect(event.missionId).toBe('mission-1')
    expect(event.payload).toEqual({
      planner: 'model-structured-v0',
      providerId: 'provider:primary',
      modelId: 'model:primary',
      fallbackUsed: true,
      latencyMs: 42,
      outcome: 'completed',
    })
    // The payload key set is closed and content-free by construction.
    expect(Object.keys(event.payload).sort()).toEqual(['fallbackUsed', 'latencyMs', 'modelId', 'outcome', 'planner', 'providerId'])
  })

  it('omits absent provider/model and carries the failure code', () => {
    const event = modelCompletionLedgerEvent(mission, {fallbackUsed: false, latencyMs: 3, outcome: 'failed', failureCode: 'PROVIDER_DOWN'})
    expect(event.payload).toEqual({
      planner: 'model-structured-v0',
      fallbackUsed: false,
      latencyMs: 3,
      outcome: 'failed',
      failureCode: 'PROVIDER_DOWN',
    })
  })
})
