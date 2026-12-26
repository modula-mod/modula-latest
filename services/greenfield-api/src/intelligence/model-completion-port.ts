import type {GreenfieldAIExecutionResult, GreenfieldAIJsonSchema} from '@modula/greenfield-contracts'
import {MODEL_GAIA_PLAN_SCHEMA, type StructuredCompletionRequest} from '@modula/intelligence-governance'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {GreenfieldAIRepository} from '../ai/repository.js'
import {GreenfieldAIProviderRuntimeService} from '../ai/provider-runtime-service.js'

/**
 * The governed model-completion port: the one place a model is called on
 * behalf of GAIA planning (see intelligence-governance's ModelGaiaPlanner).
 *
 * The port is a thin adapter over the existing AI gateway provider
 * runtime — it is not a second AI system. Provider resolution, account
 * preferences (local-only unless the account opted into cloud), policy,
 * quota, credentials and failover all stay with the gateway; this file
 * only translates the planner's closed completion request into a gateway
 * execution and the gateway's result back into the raw string the
 * planner's strict parser consumes.
 *
 * Data boundary (enforced by ModelGaiaPlanner, preserved here): the
 * request carries only the static instruction, the mission objective,
 * the advertised capability descriptors and the closed response schema.
 * No record contents, no mission or account identifiers are placed in
 * the prompt; the account id is used solely as the gateway execution's
 * owner so the account's own provider resolution and quota apply.
 *
 * Failure is honest: a gateway execution that does not complete, or
 * completes with no output, throws. ModelGaiaPlanner turns any port
 * failure into its single declined `capability.unavailable` step — a
 * mission is never planned on fabricated model output.
 */

export const GAIA_PLANNER_MODULE_ID = 'module:intelligence-gaia'
export const GAIA_PLAN_PROMPT_ID = 'intelligence.gaia-plan.v1'
export const GAIA_PLAN_PROMPT_VERSION = '1.0.0'

export const GAIA_PLANNER_GRANTED_PERMISSIONS: readonly string[] = [
  'ai.request',
  'ai.structured-output',
]

const GAIA_PLAN_PROMPT_TEMPLATE = [
  '{{instruction}}',
  '',
  'Objective:',
  '{{objective}}',
  '',
  'Advertised actions (JSON):',
  '{{actions}}',
  '',
  'Response schema (JSON):',
  '{{schema}}',
  '',
  'Return only strict JSON matching the response schema: no prose, no markdown, no reasoning.',
].join('\n')

export type ModelCompletionPortDeps = {
  ensureRegistered: () => Promise<void>
  execute: (input: {
    accountId: string
    correlationId: string
    request: StructuredCompletionRequest
  }) => Promise<GreenfieldAIExecutionResult>
  /**
   * Optional trace sink (port slice 6): receives one content-free trace
   * per completion attempt — provider/model identifiers, whether a
   * fallback target served, latency and outcome. Never the prompt,
   * never the output. A throwing sink cannot break a completion.
   */
  onTrace?: (trace: ModelCompletionTrace) => void
}

export type ModelCompletionTrace = {
  providerId?: string
  modelId?: string
  /** True when the executing target differs from the resolved primary. */
  fallbackUsed: boolean
  latencyMs: number
  outcome: 'completed' | 'failed'
  failureCode?: string
}

function fallbackUsed(result: GreenfieldAIExecutionResult): boolean {
  if (!result.providerId || !result.routing) return false
  return result.providerId !== result.routing.providerId || result.modelId !== result.routing.modelId
}

/**
 * The port object the mission runtime hands to ModelGaiaPlanner. The
 * planner-facing completion is bound per mission (account + correlation
 * come from the mission being planned, never from model-visible input).
 */
export class GatewayModelCompletionPort {
  constructor(private readonly deps: ModelCompletionPortDeps) {}

  async complete(accountId: string, correlationId: string, request: StructuredCompletionRequest): Promise<string> {
    const startedAt = Date.now()
    let traced = false
    const trace = (partial: Omit<ModelCompletionTrace, 'latencyMs'>) => {
      traced = true
      try {
        this.deps.onTrace?.({latencyMs: Math.max(0, Date.now() - startedAt), ...partial})
      } catch {
        // Tracing is observability; it never breaks a completion.
      }
    }
    try {
      await this.deps.ensureRegistered()
      const result = await this.deps.execute({accountId, correlationId, request})
      if (result.status !== 'completed') {
        trace({providerId: result.providerId, modelId: result.modelId, fallbackUsed: fallbackUsed(result), outcome: 'failed', failureCode: result.failureCode ?? result.status})
        throw new Error(`GAIA model completion did not complete: ${result.failureCode ?? result.status}`)
      }
      if (result.structured) {
        trace({providerId: result.providerId, modelId: result.modelId, fallbackUsed: fallbackUsed(result), outcome: 'completed'})
        return JSON.stringify(result.structured)
      }
      if (result.output?.trim()) {
        trace({providerId: result.providerId, modelId: result.modelId, fallbackUsed: fallbackUsed(result), outcome: 'completed'})
        return result.output
      }
      trace({providerId: result.providerId, modelId: result.modelId, fallbackUsed: fallbackUsed(result), outcome: 'failed', failureCode: 'COMPLETION_NO_OUTPUT'})
      throw new Error('GAIA model completion returned no output')
    } catch (error) {
      if (!traced) trace({fallbackUsed: false, outcome: 'failed', failureCode: 'COMPLETION_ERROR'})
      throw error
    }
  }
}

/**
 * Build the production port over the account-scoped AI gateway runtime.
 * The GAIA plan prompt is registered idempotently on first use, the same
 * self-registration pattern the in-feed assistant uses for its prompts.
 */
export function createGatewayModelCompletionPort(db: ModulaDb, config: AppConfig, onTrace?: (trace: ModelCompletionTrace) => void): GatewayModelCompletionPort {
  const repository = new GreenfieldAIRepository(db)
  const runtime = new GreenfieldAIProviderRuntimeService(db, config)
  let registered = false
  return new GatewayModelCompletionPort({
    ...(onTrace ? {onTrace} : {}),
    ensureRegistered: async () => {
      if (registered) return
      await repository.registerPromptIfAbsent({
        promptId: GAIA_PLAN_PROMPT_ID,
        version: GAIA_PLAN_PROMPT_VERSION,
        owner: GAIA_PLANNER_MODULE_ID,
        moduleId: GAIA_PLANNER_MODULE_ID,
        purpose: 'Propose a governed GAIA plan (structured steps over advertised actions) for a mission objective.',
        variables: ['instruction', 'objective', 'actions', 'schema'],
        outputSchema: MODEL_GAIA_PLAN_SCHEMA as unknown as GreenfieldAIJsonSchema,
        safetyPolicy: {policyMode: 'account-consent', contextIsUntrustedData: true, providerSelection: 'greenfield-only'},
        lifecycleStatus: 'active',
        promptTemplate: GAIA_PLAN_PROMPT_TEMPLATE,
      })
      registered = true
    },
    execute: ({accountId, correlationId, request}) =>
      runtime.executeModuleRequest({
        accountId,
        requestingModuleId: GAIA_PLANNER_MODULE_ID,
        requestId: `gaia-plan-${uuidv7()}`,
        correlationId,
        prompt: {
          promptId: GAIA_PLAN_PROMPT_ID,
          version: GAIA_PLAN_PROMPT_VERSION,
          variables: {
            instruction: request.instruction,
            objective: request.objective,
            actions: JSON.stringify(request.availableActions),
            schema: JSON.stringify(request.responseSchema),
          },
        },
        requiredCapabilities: ['chat'],
        grantedPermissions: [...GAIA_PLANNER_GRANTED_PERMISSIONS],
        policyContext: {currentState: 'governed-gaia-planning', maxOutputUnits: 2_000},
        safetyRequirements: {source: 'intelligence-gaia-planner'},
        responseSchema: MODEL_GAIA_PLAN_SCHEMA as unknown as GreenfieldAIJsonSchema,
        stream: false,
      }),
  })
}
