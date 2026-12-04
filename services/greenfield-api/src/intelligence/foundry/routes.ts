/**
 * Foundry Stage 0 — HTTP routes for the provenance registry.
 *
 * All routes are admin-gated (allowlisted handle via MODULA_ADMIN_HANDLES,
 * the same per-route pattern as the Nodus release admin routes). The
 * registry is platform governance data, not per-user data: there is no
 * owner-scoped read. The Mac training tooling authenticates as an admin
 * session when it files runs, evaluations, and packs.
 *
 * Fastify's AJV silently strips unknown body properties, so the closed
 * shapes below are enforced again in code (FoundryService), not by the
 * schema alone.
 */
import type {ApiErrorCode} from '@modula/api-contracts'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {GreenfieldModulePublisherService} from '../../modules/publisher-service.js'
import {FoundryError, FoundryService} from './service.js'

type RouteConfig = Record<string, unknown>

const hashPattern = '^[0-9a-f]{64}$'
const baseRevisionPattern = '^[0-9a-f]{40}$'

const runIdParam = {type: 'string', pattern: '^[A-Z0-9][A-Z0-9._-]{2,127}$'}
const datasetRevisionParam = {type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{2,127}$'}

function sendFoundryError(reply: FastifyReply, error: unknown, requestId: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as {code: unknown}).code) : 'SERVER_ERROR'
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED'].includes(code)) {
    const apiCode = code as ApiErrorCode
    return reply.code(statusForError(apiCode)).send(failureEnvelope(apiCode, error instanceof Error ? error.message : 'Foundry registry action failed', requestId))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Foundry registry action failed', requestId))
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) {
    reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    return null
  }
  return auth
}

/**
 * Admin = allowlisted handle (MODULA_ADMIN_HANDLES), not a role column —
 * the same per-route pattern as the Nodus release admin routes. There is
 * no global admin middleware in this repo.
 */
function adminAction(
  sessions: GreenfieldSessionService,
  publishers: GreenfieldModulePublisherService,
  action: (request: FastifyRequest) => Promise<unknown>,
  statusCode = 200,
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      await publishers.requireAdminAccount(auth.accountId)
      ;(request as unknown as {auth: unknown}).auth = auth
      return reply.code(statusCode).send(successEnvelope(await action(request), request.id))
    } catch (error) {
      return sendFoundryError(reply, error, request.id)
    }
  }
}

function param(request: FastifyRequest, name: string): string {
  return String((request.params as Record<string, unknown>)[name] ?? '')
}

function query(request: FastifyRequest): Record<string, unknown> {
  return (request.query ?? {}) as Record<string, unknown>
}

function actorOf(request: FastifyRequest): string | null {
  const auth = (request as unknown as {auth?: {accountId?: string}}).auth
  return typeof auth?.accountId === 'string' ? auth.accountId : null
}

const objectSchema = {
  type: 'object',
  additionalProperties: true,
}

const datasetSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['datasetRevision'],
  properties: {
    datasetRevision: datasetRevisionParam,
    parentRevision: datasetRevisionParam,
    approvalState: {type: 'string', enum: ['draft', 'under_review', 'approved', 'rejected', 'deprecated', 'legacy']},
    totalExamples: {type: 'integer', minimum: 1},
    splitTrain: {type: 'integer', minimum: 0},
    splitValidation: {type: 'integer', minimum: 0},
    splitTest: {type: 'integer', minimum: 0},
    categoryCounts: objectSchema,
    trainingMix: objectSchema,
    licences: objectSchema,
    manifestSha256: {type: 'string', pattern: hashPattern},
    provenanceNote: {type: 'string', minLength: 1, maxLength: 2000},
  },
}

const runSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['runId', 'baseModelId', 'baseRevision', 'datasetRevision'],
  properties: {
    runId: runIdParam,
    parentRunId: {type: 'string'},
    baseModelId: {type: 'string', minLength: 1, maxLength: 128},
    baseRevision: {type: 'string', pattern: baseRevisionPattern},
    datasetRevision: datasetRevisionParam,
    loraConfig: objectSchema,
    codeVersions: objectSchema,
    hardware: objectSchema,
    status: {type: 'string', enum: ['running', 'completed', 'failed', 'discarded']},
    startedAt: {type: 'string'},
    endedAt: {type: 'string'},
    supersedesRunId: runIdParam,
  },
}

const sealSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: {
    status: {type: 'string', enum: ['completed', 'failed', 'discarded']},
    adapterSha256: {type: 'string', pattern: hashPattern},
    fusedSha256: {type: 'string', pattern: hashPattern},
    fusedBytes: {type: 'integer', minimum: 1},
    quantizedSha256: {type: 'string', pattern: hashPattern},
    quantizedBytes: {type: 'integer', minimum: 1},
  },
}

const manifestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['manifestId', 'method'],
  properties: {
    manifestId: {type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{2,127}$'},
    method: {type: 'string', minLength: 1, maxLength: 128},
    quantization: {type: 'string', minLength: 1, maxLength: 128},
    fileHashes: objectSchema,
    artifactDigests: objectSchema,
    lifecycleStage: {type: 'string', enum: ['experimental', 'candidate', 'accepted', 'deprecated', 'quarantined']},
    shippingAllowed: {type: 'boolean'},
    knownFailedGates: {type: 'array', items: {type: 'string'}},
    knownQualityResults: objectSchema,
    licence: {type: 'string', minLength: 1, maxLength: 128},
  },
}

const evaluationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['evalDataRevision', 'scores'],
  properties: {
    evalDataRevision: {type: 'string', minLength: 1, maxLength: 128},
    evalDataManifestSha256: {type: 'string', pattern: hashPattern},
    evaluator: {type: 'string', minLength: 1, maxLength: 256},
    evaluatorSha256: {type: 'string', pattern: hashPattern},
    manifestId: {type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{2,127}$'},
    hardware: objectSchema,
    baseScores: objectSchema,
    thresholds: objectSchema,
    scores: objectSchema,
    diagnostics: objectSchema,
    evaluatedAt: {type: 'string'},
  },
}

const signOffSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['reviewer', 'decision'],
  properties: {
    reviewer: {type: 'string', minLength: 1, maxLength: 200},
    decision: {type: 'string', enum: ['approve_for_promotion', 'approve_as_experimental_only', 'reject']},
    conditions: {type: 'string', minLength: 1, maxLength: 2000},
  },
}

export async function registerFoundryRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
): Promise<void> {
  const foundry = new FoundryService(db)
  const publishers = new GreenfieldModulePublisherService(db, config)
  const admin = (
    action: (request: FastifyRequest) => Promise<unknown>,
    statusCode = 200,
  ) => adminAction(sessions, publishers, action, statusCode)

  app.post('/v1/admin/intelligence/nodus/foundry/datasets', {
    ...routeConfig.writeConfig,
    schema: {body: datasetSchema},
  }, admin(async request => foundry.createDataset(request.body, actorOf(request)), 201))

  app.get('/v1/admin/intelligence/nodus/foundry/datasets/:revision', routeConfig.profileConfig, admin(async request => {
    return foundry.getDataset(param(request, 'revision'))
  }))

  app.get('/v1/admin/intelligence/nodus/foundry/runs', routeConfig.profileConfig, admin(async request => {
    return foundry.listRuns(query(request))
  }))

  app.post('/v1/admin/intelligence/nodus/foundry/runs', {
    ...routeConfig.writeConfig,
    schema: {body: runSchema},
  }, admin(async request => foundry.createRun(request.body, actorOf(request)), 201))

  app.get('/v1/admin/intelligence/nodus/foundry/runs/:runId', routeConfig.profileConfig, admin(async request => {
    return foundry.getRunDetail(param(request, 'runId'))
  }))

  app.post('/v1/admin/intelligence/nodus/foundry/runs/:runId/seal', {
    ...routeConfig.writeConfig,
    schema: {body: sealSchema},
  }, admin(async request => foundry.sealRun(param(request, 'runId'), request.body, actorOf(request))))

  app.post('/v1/admin/intelligence/nodus/foundry/runs/:runId/manifests', {
    ...routeConfig.writeConfig,
    schema: {body: manifestSchema},
  }, admin(async request => foundry.recordManifest(param(request, 'runId'), request.body, actorOf(request)), 201))

  app.post('/v1/admin/intelligence/nodus/foundry/runs/:runId/evaluations', {
    ...routeConfig.writeConfig,
    schema: {body: evaluationSchema},
  }, admin(async request => foundry.recordEvaluation(param(request, 'runId'), request.body, actorOf(request)), 201))

  app.post('/v1/admin/intelligence/nodus/foundry/runs/:runId/review-pack', {
    ...routeConfig.writeConfig,
    schema: {body: {type: 'object', additionalProperties: false, properties: {evaluationId: {type: 'string'}}}},
  }, admin(async request => foundry.generateReviewPack(param(request, 'runId'), request.body ?? {}, actorOf(request)), 201))

  app.get('/v1/admin/intelligence/nodus/foundry/runs/:runId/review-pack', routeConfig.profileConfig, admin(async request => {
    return foundry.getReviewPack(param(request, 'runId'))
  }))

  app.get('/v1/admin/intelligence/nodus/foundry/runs/:runId/review-pack/:version', routeConfig.profileConfig, admin(async request => {
    const version = Number(param(request, 'version'))
    if (!Number.isInteger(version) || version < 1) throw new FoundryError('VALIDATION_FAILED', 'pack version must be a positive integer')
    return foundry.getReviewPack(param(request, 'runId'), version)
  }))

  app.post('/v1/admin/intelligence/nodus/foundry/runs/:runId/review-pack/:version/sign-off', {
    ...routeConfig.writeConfig,
    schema: {body: signOffSchema},
  }, admin(async request => {
    const version = Number(param(request, 'version'))
    if (!Number.isInteger(version) || version < 1) throw new FoundryError('VALIDATION_FAILED', 'pack version must be a positive integer')
    return foundry.signOffPack(param(request, 'runId'), version, request.body, actorOf(request))
  }))
}
