import type {GaiaAvailableAction, ModulaActionProposal} from '@modula/intelligence-contracts'
import {IntelligenceError} from '@modula/intelligence-contracts'
import type {IntelligenceProviderRegistry} from '@modula/intelligence-core'
import {
  DeterministicAkiDecisionFabric,
  DynamicPlanner,
  GovernorV0,
  ModelGaiaPlanner,
} from '@modula/intelligence-governance'
import {
  MissionRuntime,
  type MissionRuntimeDependencies,
  type MissionRuntimeStore,
} from '@modula/mar-runtime'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {uuidv7} from '../lib/uuidv7.js'
import {IntelligenceActionBoundary} from './action-boundary.js'
import {IntelligenceGovernanceService} from './governance/service.js'
import {GreenfieldMissionRuntimeStore} from './mission-runtime-store.js'
import type {GatewayModelCompletionPort} from './model-completion-port.js'

/**
 * Supported blocked-state catalog entry. MissionRuntime's assessProposal will
 * not bind `module.absent` unless it appears in the capability list. The
 * planner still emits this family when no declared AI-callable action exists.
 * This is an adapter workaround; it is not a product capability.
 */
export const MODULE_ABSENT_ACTION: GaiaAvailableAction = {
  family: 'module.absent',
  capability: 'module.absent',
}

export type MissionRuntimePortTrace = {
  capabilitiesList: number
  planner: number
  decisions: number
  governor: number
  revalidate: number
  execute: number
}

export type MissionRuntimeTestHooks = {
  beforeExecute?: (input: {accountId: string; proposal: ModulaActionProposal; signal: AbortSignal}) => Promise<void>
}

export type GreenfieldMissionRuntimeOptions = {
  providers?: IntelligenceProviderRegistry
  store?: GreenfieldMissionRuntimeStore
}

type CachedRuntime = {
  runtime: MissionRuntime
  store: GreenfieldMissionRuntimeStore
  boundary: IntelligenceActionBoundary
  trace: MissionRuntimePortTrace
}

const cache = new WeakMap<ModulaDb, CachedRuntime>()
const testHooks = new WeakMap<ModulaDb, MissionRuntimeTestHooks>()

/**
 * The model-backed GAIA planner installation for a database handle.
 * Route registration installs it when MODULA_INTELLIGENCE_MODEL_PLANNER_ENABLED
 * is on; the planner port inside the shared mission runtime consults this
 * registry at plan time, so whichever service constructed the runtime first
 * cannot silently capture the deterministic planner for the whole process.
 * Nothing installed (or installed disabled) means the deterministic
 * DynamicPlanner, exactly as before this slice.
 */
export type GovernedModelPlannerInstallation = {
  enabled: boolean
  port?: GatewayModelCompletionPort
}

const modelPlannerInstallations = new WeakMap<ModulaDb, GovernedModelPlannerInstallation>()

export function installGovernedModelPlanner(db: ModulaDb, installation: GovernedModelPlannerInstallation) {
  modelPlannerInstallations.set(db, installation)
}

export function governedModelPlannerInstallation(db: ModulaDb): GovernedModelPlannerInstallation | undefined {
  return modelPlannerInstallations.get(db)
}

export function installGreenfieldMissionRuntimeTestHooks(db: ModulaDb, hooks?: MissionRuntimeTestHooks) {
  if (hooks) testHooks.set(db, hooks)
  else testHooks.delete(db)
}

export function getGreenfieldMissionRuntimeTrace(db: ModulaDb): MissionRuntimePortTrace | undefined {
  const cached = cache.get(db)
  return cached ? {...cached.trace} : undefined
}

export function resetGreenfieldMissionRuntimeTrace(db: ModulaDb) {
  const cached = cache.get(db)
  if (!cached) return
  cached.trace.capabilitiesList = 0
  cached.trace.planner = 0
  cached.trace.decisions = 0
  cached.trace.governor = 0
  cached.trace.revalidate = 0
  cached.trace.execute = 0
}

export function getGreenfieldMissionRuntimeStore(db: ModulaDb): GreenfieldMissionRuntimeStore | undefined {
  return cache.get(db)?.store
}

export function createGreenfieldMissionRuntimePorts(
  db: ModulaDb,
  config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>,
  options?: GreenfieldMissionRuntimeOptions,
): {store: GreenfieldMissionRuntimeStore; ports: Omit<MissionRuntimeDependencies, 'store' | 'ids' | 'clock' | 'budget'>; boundary: IntelligenceActionBoundary; trace: MissionRuntimePortTrace} {
  const store = options?.store ?? new GreenfieldMissionRuntimeStore(db)
  const boundary = new IntelligenceActionBoundary(db, config)
  // GAI-02: the dynamic planner. The four GAI-01 fixture objectives still
  // delegate to DeterministicTestPlanner inside it, byte-identical.
  const planner = new DynamicPlanner(uuidv7)
  const decisions = new DeterministicAkiDecisionFabric()
  const governor = new GovernorV0()
  const governance = new IntelligenceGovernanceService(db)
  const trace: MissionRuntimePortTrace = {
    capabilitiesList: 0,
    planner: 0,
    decisions: 0,
    governor: 0,
    revalidate: 0,
    execute: 0,
  }
  const ports: Omit<MissionRuntimeDependencies, 'store' | 'ids' | 'clock' | 'budget'> = {
    planner: {
      plan: async input => {
        trace.planner += 1
        const installation = modelPlannerInstallations.get(db)
        if (installation?.enabled) {
          if (!installation.port) {
            throw new IntelligenceError('CAPABILITY_UNKNOWN', 'Model-backed GAIA planner is enabled but no completion port is installed', {reasonCode: 'MODEL_PLANNER_PORT_MISSING'})
          }
          const port = installation.port
          const modelPlanner = new ModelGaiaPlanner(
            request => port.complete(input.mission.userId, input.mission.correlationId, request),
            uuidv7,
          )
          return modelPlanner.plan(input)
        }
        return planner.plan(input)
      },
    },
    decisions: {
      evaluate: async input => {
        trace.decisions += 1
        return decisions.evaluate(input)
      },
    },
    governor: {
      decide: input => {
        trace.governor += 1
        return governor.decide(input)
      },
    },
    // Fresh, owner-scoped grant reads at authorisation and again at
    // Command revalidation, so revocation stops dispatch.
    autonomyGrants: {
      read: (accountId, grantId) => governance.readGrant(accountId, grantId),
    },
    capabilities: {
      list: async accountId => {
        trace.capabilitiesList += 1
        const actions = await boundary.availableActions(accountId)
        return actions.length > 0 ? actions : [MODULE_ABSENT_ACTION]
      },
    },
    tools: {
      revalidate: async (accountId, workspaceId, proposal) => {
        trace.revalidate += 1
        const result = await boundary.revalidate(accountId, workspaceId, proposal)
        return {
          registered: result.registered,
          schemaValid: result.schemaValid,
          permissionGranted: result.permissionGranted,
          workspaceAccess: result.workspaceAccess,
          descriptor: result.descriptor,
          descriptorHash: result.descriptorHash,
        }
      },
      execute: async input => {
        trace.execute += 1
        await testHooks.get(db)?.beforeExecute?.(input)
        if (input.signal.aborted) {
          throw new IntelligenceError('INVALID_MISSION_STATE', 'Mission was cancelled', {status: 'cancelled'})
        }
        // Date objects have no enumerable keys; MissionRuntime.redact would turn
        // them into {}. ISO-8601 strings keep updated_at parseable in the result DTO.
        return isoJson(await boundary.execute(input.accountId, input.proposal))
      },
    },
  }
  return {store, ports, boundary, trace}
}

export function getOrCreateGreenfieldMissionRuntime(
  db: ModulaDb,
  config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'>,
  options?: GreenfieldMissionRuntimeOptions,
): CachedRuntime {
  const existing = cache.get(db)
  if (existing) return existing
  const {store, ports, boundary, trace} = createGreenfieldMissionRuntimePorts(db, config, options)
  const runtime = new MissionRuntime({
    store,
    ...ports,
    ids: uuidv7,
    unregisteredCapabilities: 'verify',
  })
  const cached = {runtime, store, boundary, trace}
  cache.set(db, cached)
  return cached
}


function isoJson(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(isoJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, isoJson(item)]))
  }
  return value
}
