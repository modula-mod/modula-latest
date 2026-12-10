import type {GaiaPlan, GaiaPlanner, GaiaPlanningInput, ModulaActionProposal} from '@modula/intelligence-contracts'

type IdFactory = () => string

/**
 * Deterministic planner for tests and local dry-runs.
 * It binds the requested family to whatever capability the catalog registered.
 * It does not name or require any installable product module.
 */
export class RegisteredCapabilityPlanner implements GaiaPlanner {
  calls = 0

  constructor(
    private readonly ids: IdFactory,
    private readonly family = 'record.query',
  ) {}

  async plan(input: GaiaPlanningInput): Promise<GaiaPlan> {
    this.calls += 1
    const now = input.now ?? new Date().toISOString()
    const action = input.availableActions.find(candidate => candidate.family === this.family)
    if (!action) {
      return {
        id: this.ids(),
        missionId: input.mission.id,
        version: 1,
        summary: 'No registered capability is available',
        steps: [],
        createdAt: now,
      }
    }
    const proposalId = this.ids()
    const proposal: ModulaActionProposal = {
      id: proposalId,
      missionId: input.mission.id,
      moduleId: action.moduleId,
      family: action.family,
      capability: action.capability,
      actionId: action.actionId,
      input: action.family === 'record.create'
        ? {collection: action.collection, data: declaredFixtureData(action.fields ?? [])}
        : {collection: action.collection, limit: Math.min(action.limits?.max ?? 100, Math.max(action.limits?.min ?? 1, 5))},
      requestedBy: 'gaia',
      idempotencyKey: `mission:${input.mission.id}:proposal:${proposalId}`,
    }
    return {
      id: this.ids(),
      missionId: input.mission.id,
      version: 1,
      summary: `Use registered ${action.family} on ${action.moduleId ?? 'the authorized module'}`,
      createdAt: now,
      steps: [{
        id: this.ids(),
        order: 1,
        description: `Dispatch registered ${action.family}`,
        capability: action.capability,
        actionProposal: proposal,
        dependencies: [],
        state: 'pending',
      }],
    }
  }
}

/**
 * Test data for declared fields only: this planner must pass the same
 * plan-validation boundary as every other planner, so it never invents
 * a field the catalogue did not advertise.
 */
function declaredFixtureData(fields: {name: string; type: string; required: boolean}[]): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.type === 'boolean') data[field.name] = false
    else if (field.type === 'number') data[field.name] = 0
    else if (field.type === 'tags' || field.type === 'multiSelect') data[field.name] = []
    else if (field.type === 'json' || field.type === 'richText') data[field.name] = {}
    else data[field.name] = 'synthetic-fixture'
  }
  return data
}
