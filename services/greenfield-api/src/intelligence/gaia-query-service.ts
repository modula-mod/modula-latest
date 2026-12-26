import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {IntelligenceActionBoundary} from './action-boundary.js'
import {GaiaMemoryService} from './gaia-memory.js'
import {buildGaiaContext, projectGaiaQueryOutput, type GaiaQueryOutput} from './gaia-query.js'
import {IntelligenceRepository} from './repository.js'
import {GovernedIntelligenceService} from './service.js'

/**
 * The GAIA query loop: one user message in, one governed mission out.
 *
 * The query creates a mission from the message and starts it through the
 * existing GovernedIntelligenceService — planning (deterministic or, when
 * enabled, model-backed), AKI verification, Governor authorisation and
 * any autonomous executions all happen inside the mission machinery this
 * service already owns. The response is the projection of that mission's
 * record (see gaia-query.ts). Confirmation and execution of proposed
 * actions deliberately stay on the existing approvals/execute endpoints:
 * this service adds no parallel execution path and no action handlers of
 * its own, so nothing can be executed through the query that could not
 * already be executed through a mission.
 */
export class GaiaQueryService {
  private readonly missions: GovernedIntelligenceService
  private readonly boundary: IntelligenceActionBoundary
  private readonly repository: IntelligenceRepository
  private readonly memory: GaiaMemoryService

  constructor(private readonly db: ModulaDb, config?: Pick<AppConfig, 'environment' | 'moduleAllowUntrustedDevelopmentReleases'> & {intelligence?: AppConfig['intelligence']}) {
    this.missions = new GovernedIntelligenceService(db, config)
    this.boundary = new IntelligenceActionBoundary(db, config)
    this.repository = new IntelligenceRepository(db)
    this.memory = new GaiaMemoryService(db)
  }

  async query(accountId: string, input: {message: string; contextSource?: string}): Promise<GaiaQueryOutput> {
    const context = await buildGaiaContext(this.db, this.boundary, this.repository, this.memory, accountId, input.contextSource)
    const mission = await this.missions.createMission(accountId, {objective: input.message})
    const detail = await this.missions.start(accountId, mission.id)
    return projectGaiaQueryOutput({message: input.message, context, detail})
  }
}
