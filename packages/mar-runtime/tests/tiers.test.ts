import {describe, expect, it} from 'vitest'
import type {AutonomyGrant, GaiaAvailableAction, ModulaActionProposal} from '@modula/intelligence-contracts'
import {DeterministicAkiDecisionFabric, GovernorV0} from '@modula/intelligence-governance'
import {
  InMemoryMissionRuntimeStore,
  MissionRuntime,
  RegisteredCapabilityPlanner,
  type MissionToolGateway,
  type VerifiedPrincipal,
} from '../src/index.js'

const NOW = '2026-11-07T00:00:00.000Z'
const principal: VerifiedPrincipal = {
  accountId: 'account-verified',
  assurance: {kind: 'verified', method: 'test-harness', verifiedAt: NOW},
}
const READ = 'records:module.test.module.widgets.widget:read'
const WRITE = 'records:module.test.module.widgets.widget:write'

function harness(options: {
  sensitivity?: boolean
  family?: string
  limits?: GaiaAvailableAction['limits']
  grants?: Map<string, AutonomyGrant>
  withoutGrantPort?: boolean
} = {}) {
  const actions: GaiaAvailableAction[] = [
    {
      family: 'record.query', capability: READ, moduleId: 'test.module.widgets', collection: 'widget',
      ...(options.limits ? {limits: options.limits} : {}),
      ...(options.sensitivity ? {sensitivity: 'sensitive' as const} : {}),
    },
    {
      family: 'record.create', capability: WRITE, moduleId: 'test.module.widgets', collection: 'widget',
      fields: [{name: 'name', type: 'text', required: false}],
    },
  ]
  const executions: ModulaActionProposal[] = []
  // The live catalogue between phases: a descriptor can gain sensitivity or
  // vanish after authorisation, and a revalidation can die mid-dispatch.
  const live = {
    calls: 0,
    sensitive: options.sensitivity ?? false,
    sensitiveFromCall: 0,
    unregisteredFromCall: 0,
    failOnCall: 0,
  }
  const tools: MissionToolGateway = {
    revalidate: async (_accountId, _workspaceId, proposal) => {
      live.calls += 1
      if (live.calls === live.failOnCall) throw new Error('simulated crash')
      const registered = !(live.unregisteredFromCall && live.calls >= live.unregisteredFromCall)
      const base = actions.find(action => action.capability === proposal.capability)
      const sensitive = live.sensitive || Boolean(live.sensitiveFromCall && live.calls >= live.sensitiveFromCall)
      const descriptor = base && registered ? {...base} : undefined
      if (descriptor) {
        if (sensitive && descriptor.capability === READ) descriptor.sensitivity = 'sensitive'
        else delete descriptor.sensitivity
      }
      return {
        registered, schemaValid: true, permissionGranted: true, workspaceAccess: true,
        descriptor,
        descriptorHash: 'a'.repeat(64),
      }
    },
    execute: async input => {
      executions.push(input.proposal)
      return {ok: true}
    },
  }
  const store = new InMemoryMissionRuntimeStore()
  let sequence = 0
  const ids = () => `id-${++sequence}`
  const grants = options.grants ?? new Map<string, AutonomyGrant>()
  const runtime = new MissionRuntime({
    store,
    planner: new RegisteredCapabilityPlanner(ids, options.family ?? 'record.query'),
    decisions: new DeterministicAkiDecisionFabric(),
    governor: new GovernorV0(),
    capabilities: {list: async () => actions},
    tools,
    ids,
    clock: {nowIso: () => NOW, nowMs: () => Date.parse(NOW)},
    ...(options.withoutGrantPort ? {} : {autonomyGrants: {read: async (_a, grantId) => grants.get(grantId)}}),
  })
  return {runtime, store, executions, grants, live}
}

const grant = (patch: Partial<AutonomyGrant> = {}): AutonomyGrant => ({
  id: 'grant-1', userId: 'account-verified', capabilities: [READ], maxTier: 'T0',
  maxSteps: 8, expiresAt: '2026-12-07T00:00:00.000Z', createdAt: NOW, ...patch,
})

async function startMission(h: ReturnType<typeof harness>, patch: object = {}) {
  const mission = await h.runtime.createMission(principal, {
    objective: 'List widgets from the registered test module',
    correlationId: `corr-${Math.random().toString(36).slice(2)}`,
    ...patch,
  })
  return mission
}

async function authorization(h: ReturnType<typeof harness>, missionId: string) {
  const proposals = await h.store.listProposals(missionId)
  return h.store.readAuthorization(proposals[0]!.id)
}

describe('governance tiers in the mission path', () => {
  it('an ordinary read is still autonomous at T0', async () => {
    const h = harness()
    const mission = await startMission(h)
    expect((await h.runtime.start(principal, mission.id)).status).toBe('completed')
    expect(h.executions).toHaveLength(1)
    expect(await authorization(h, mission.id)).toMatchObject({authorization: 'autonomous', tier: 'T0', policyVersion: 'tiers-v1'})
  })

  it('a sensitive read requires approval and executes nothing before it', async () => {
    const h = harness({sensitivity: true})
    const mission = await startMission(h)
    expect((await h.runtime.start(principal, mission.id)).status).toBe('awaiting_approval')
    expect(h.executions).toHaveLength(0)
    const decision = await authorization(h, mission.id)
    expect(decision).toMatchObject({authorization: 'human_required', tier: 'T2'})
    expect(decision?.constraints).toContain('SENSITIVE_READ')
    const proposals = await h.store.listProposals(mission.id)
    const approval = await h.store.readApprovalForProposal(proposals[0]!.id)
    expect((await h.runtime.decideApproval(principal, mission.id, approval!.id, 'approved')).status).toBe('completed')
    expect(h.executions).toHaveLength(1)
  })

  it('a wide query of 100 rows is T2 and requires approval', async () => {
    const h = harness({limits: {min: 100, max: 100, default: 100}})
    const mission = await startMission(h)
    expect((await h.runtime.start(principal, mission.id)).status).toBe('awaiting_approval')
    const decision = await authorization(h, mission.id)
    expect(decision).toMatchObject({authorization: 'human_required', tier: 'T2'})
    expect(decision?.constraints).toContain('WIDE_SCOPE_READ')
    expect(h.executions).toHaveLength(0)
  })

  it('an in-budget cited grant changes nothing; a violated grant blocks', async () => {
    const ok = harness({grants: new Map([['grant-1', grant()]])})
    const mission = await startMission(ok, {grantId: 'grant-1'})
    expect((await ok.runtime.start(principal, mission.id)).status).toBe('completed')

    const h = harness({grants: new Map([['grant-1', grant({capabilities: [WRITE]})]])})
    const blocked = await startMission(h, {grantId: 'grant-1'})
    await expect(h.runtime.start(principal, blocked.id)).rejects.toMatchObject({code: 'GOVERNOR_BLOCKED'})
    expect((await h.store.readMission(blocked.id))?.status).toBe('blocked')
    expect(h.executions).toHaveLength(0)
    expect((await authorization(h, blocked.id))?.constraints).toContain('GRANT_CAPABILITY_NOT_LISTED')
  })

  it('a cited grant with no port fails closed, never silently ignored', async () => {
    const h = harness({withoutGrantPort: true})
    const mission = await startMission(h, {grantId: 'grant-1'})
    await expect(h.runtime.start(principal, mission.id)).rejects.toMatchObject({code: 'GOVERNOR_BLOCKED'})
    expect((await authorization(h, mission.id))?.constraints).toContain('GRANT_NOT_FOUND')
    expect(h.executions).toHaveLength(0)
  })

  it('revocation after authorisation stops dispatch even after approval', async () => {
    const grants = new Map([['grant-1', grant({capabilities: [WRITE], maxTier: 'T1'})]])
    const h = harness({family: 'record.create', grants})
    const mission = await startMission(h, {grantId: 'grant-1'})
    expect((await h.runtime.start(principal, mission.id)).status).toBe('awaiting_approval')
    expect(await authorization(h, mission.id)).toMatchObject({authorization: 'human_required', tier: 'T1'})
    grants.set('grant-1', {...grants.get('grant-1')!, revokedAt: NOW})
    const proposals = await h.store.listProposals(mission.id)
    const approval = await h.store.readApprovalForProposal(proposals[0]!.id)
    await expect(h.runtime.decideApproval(principal, mission.id, approval!.id, 'approved'))
      .rejects.toMatchObject({code: 'GOVERNOR_BLOCKED', details: {reasonCodes: ['GRANT_REVOKED']}})
    expect((await h.store.readMission(mission.id))?.status).toBe('blocked')
    expect(h.executions).toHaveLength(0)
  })

  it('an expired grant blocks at authorisation with the reason named', async () => {
    const h = harness({grants: new Map([['grant-1', grant({expiresAt: '2026-11-01T00:00:00.000Z'})]])})
    const mission = await startMission(h, {grantId: 'grant-1'})
    await expect(h.runtime.start(principal, mission.id)).rejects.toMatchObject({code: 'GOVERNOR_BLOCKED'})
    expect((await authorization(h, mission.id))?.constraints).toContain('GRANT_EXPIRED')
  })

  it('sensitivity appearing only at Command revalidation parks a non-grant mission for approval', async () => {
    // The review probe exactly: ordinary at verification and authorisation,
    // sensitive on the third (Command) revalidation, no grant cited.
    const h = harness()
    h.live.sensitiveFromCall = 3
    const mission = await startMission(h)
    expect((await h.runtime.start(principal, mission.id)).status).toBe('awaiting_approval')
    expect(h.live.calls).toBe(3)
    expect(h.executions).toHaveLength(0)
    // The Governor row stays the decision that was made; the fresh
    // classification is on the approval and in the Ledger.
    const decision = await authorization(h, mission.id)
    expect(decision).toMatchObject({authorization: 'autonomous', tier: 'T0'})
    expect(decision?.constraints).toContain('ORDINARY_READ')
    const proposals = await h.store.listProposals(mission.id)
    const approval = await h.store.readApprovalForProposal(proposals[0]!.id)
    expect(approval).toMatchObject({status: 'pending', reason: 'fresh_tier:T2:SENSITIVE_READ'})
    const requested = (await h.store.listEvents(mission.id)).find(event => event.type === 'approval.requested')
    expect(requested?.payload).toMatchObject({
      tier: 'T2', tierReasonCodes: ['SENSITIVE_READ'], policyVersion: 'tiers-v1',
      reasonCodes: ['FRESH_TIER_APPROVAL_REQUIRED', 'SENSITIVE_READ'],
      storedDecision: 'autonomous', authorizedTier: 'T0',
    })
    // Executing while the approval is pending dispatches nothing and
    // duplicates nothing.
    expect((await h.runtime.execute(principal, mission.id, proposals[0]!.id)).status).toBe('awaiting_approval')
    expect(h.executions).toHaveLength(0)
    expect((await h.store.readApprovalForProposal(proposals[0]!.id))?.id).toBe(approval!.id)
    // A current approval, with the descriptor still sensitive, may run.
    expect((await h.runtime.decideApproval(principal, mission.id, approval!.id, 'approved')).status).toBe('completed')
    expect(h.executions).toHaveLength(1)
  })

  it('the same fresh T2 blocks a grant-citing mission instead of asking for approval', async () => {
    const h = harness({grants: new Map([['grant-1', grant()]])})
    h.live.sensitiveFromCall = 3
    const mission = await startMission(h, {grantId: 'grant-1'})
    await expect(h.runtime.start(principal, mission.id))
      .rejects.toMatchObject({code: 'GOVERNOR_BLOCKED', details: {reasonCodes: ['GRANT_TIER_EXCEEDED']}})
    expect((await h.store.readMission(mission.id))?.status).toBe('blocked')
    expect(h.executions).toHaveLength(0)
    const proposals = await h.store.listProposals(mission.id)
    expect(await h.store.readApprovalForProposal(proposals[0]!.id)).toBeUndefined()
  })

  it('a fresh T3 that the Command boundary refuses blocks, never becomes an approval', async () => {
    const h = harness()
    h.live.unregisteredFromCall = 3
    const mission = await startMission(h)
    await expect(h.runtime.start(principal, mission.id)).rejects.toMatchObject({code: 'INVALID_ACTION_SCHEMA'})
    expect((await h.store.readMission(mission.id))?.status).toBe('blocked')
    expect(h.executions).toHaveLength(0)
    const proposals = await h.store.listProposals(mission.id)
    expect(await h.store.readApprovalForProposal(proposals[0]!.id)).toBeUndefined()
  })

  it('a crash after authorisation and an execute resume honour the fresh tier', async () => {
    const h = harness()
    h.live.failOnCall = 3
    const mission = await startMission(h)
    await expect(h.runtime.start(principal, mission.id)).rejects.toThrow('simulated crash')
    expect((await h.store.readMission(mission.id))?.status).toBe('awaiting_authorization')
    expect(await authorization(h, mission.id)).toMatchObject({authorization: 'autonomous', tier: 'T0'})
    // The manifest gains sensitivity while the mission is down.
    h.live.failOnCall = 0
    h.live.sensitive = true
    const proposals = await h.store.listProposals(mission.id)
    expect((await h.runtime.execute(principal, mission.id, proposals[0]!.id)).status).toBe('awaiting_approval')
    expect(h.executions).toHaveLength(0)
    const approval = await h.store.readApprovalForProposal(proposals[0]!.id)
    expect(approval).toMatchObject({status: 'pending', reason: 'fresh_tier:T2:SENSITIVE_READ'})
    expect((await h.runtime.decideApproval(principal, mission.id, approval!.id, 'approved')).status).toBe('completed')
    expect(h.executions).toHaveLength(1)
  })

  it('recovery from the same crash re-authorises at the fresh tier', async () => {
    const h = harness()
    h.live.failOnCall = 3
    const mission = await startMission(h)
    await expect(h.runtime.start(principal, mission.id)).rejects.toThrow('simulated crash')
    h.live.failOnCall = 0
    h.live.sensitive = true
    expect((await h.runtime.recover(principal, mission.id)).status).toBe('awaiting_approval')
    expect(h.executions).toHaveLength(0)
  })

  it('an approval past its expiry cannot carry a fresh T2, and the mission blocks visibly', async () => {
    const h = harness()
    h.live.failOnCall = 3
    const mission = await startMission(h)
    await expect(h.runtime.start(principal, mission.id)).rejects.toThrow('simulated crash')
    const proposals = await h.store.listProposals(mission.id)
    await h.store.writeApproval({
      id: 'stale-approval', missionId: mission.id, proposalId: proposals[0]!.id,
      requestedUserId: principal.accountId, reason: 'fresh_tier:T2:SENSITIVE_READ',
      status: 'approved', requestedAt: '2026-11-05T00:00:00.000Z',
      resolvedAt: '2026-11-05T01:00:00.000Z', expiresAt: '2026-11-06T00:00:00.000Z',
    })
    h.live.failOnCall = 0
    h.live.sensitive = true
    await expect(h.runtime.execute(principal, mission.id, proposals[0]!.id))
      .rejects.toMatchObject({
        code: 'GOVERNOR_BLOCKED',
        details: {tier: 'T2', reasonCodes: ['FRESH_TIER_APPROVAL_REQUIRED', 'SENSITIVE_READ', 'APPROVAL_NOT_CURRENT']},
      })
    expect((await h.store.readMission(mission.id))?.status).toBe('blocked')
    expect(h.executions).toHaveLength(0)
  })
})
