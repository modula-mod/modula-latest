/**
 * NODUS-KAIZEN-01 — HTTP routes for the Kaizen loop.
 *
 * Registered under /v1/intelligence/nodus/kaizen, alongside the governed
 * intelligence routes. Auth is the same Bearer-session check the
 * intelligence routes use; every lookup starts with owner authorization.
 *
 * Fastify's AJV silently strips unknown body properties, so the closed
 * detail shape is enforced again in code (classify.validateFrictionEvent),
 * not by the schema alone.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {ModulaDb} from '../../database/client.js'
import type {GreenfieldSessionService} from '../../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../../transport/envelope.js'
import {evaluateEvolutionGate, parseEvolutionGateInput} from './gates.js'
import {KaizenError, NodusKaizenService} from './service.js'

type RouteConfig = Record<string, unknown>

const uuidParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const hashPattern = '^[0-9a-f]{64}$'

const frictionEventSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'occurredAt'],
  properties: {
    kind: {type: 'string', enum: ['wrong_answer', 'correction', 'repeated_question', 'abstention', 'rating', 'guidance_request']},
    occurredAt: {type: 'string'},
    interactionId: {type: 'string', minLength: 1, maxLength: 128},
    questionHash: {type: 'string', pattern: hashPattern},
    confidenceBand: {type: 'string', enum: ['low', 'medium', 'high']},
    rating: {type: 'string', enum: ['good', 'wrong', 'unsure', 'outdated', 'hallucinated']},
    missionId: uuidParam,
    detail: {
      type: 'object',
      additionalProperties: false,
      properties: {
        correctedText: {type: 'string', minLength: 1, maxLength: 200},
        candidateText: {type: 'string', minLength: 1, maxLength: 200},
        text: {type: 'string', minLength: 1, maxLength: 400},
        kind: {type: 'string', enum: ['personReference', 'project', 'preference', 'generalFact', 'instruction']},
        scope: {type: 'string', enum: ['global', 'conversation']},
        correctsMemoryId: uuidParam,
        conversationId: uuidParam,
        shareForTraining: {type: 'boolean'},
        privacyClass: {type: 'string', enum: ['public_data', 'internal_non_secret', 'personal', 'private']},
        note: {type: 'string', minLength: 1, maxLength: 500},
        originalAnswerHash: {type: 'string', pattern: hashPattern},
        verifiedAnswerHash: {type: 'string', pattern: hashPattern},
        sourceVerificationId: uuidParam,
      },
    },
  },
}

export async function registerNodusKaizenRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig},
): Promise<void> {
  const kaizen = new NodusKaizenService(db)

  app.get('/v1/intelligence/nodus/kaizen/settings', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    return reply.send(successEnvelope(await kaizen.getSettings(auth.accountId), request.id))
  })

  app.put('/v1/intelligence/nodus/kaizen/settings', {
    ...routeConfig.writeConfig,
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        properties: {
          frictionSharing: {type: 'boolean'},
          serverMemorySync: {type: 'boolean'},
          datasetSharing: {type: 'boolean'},
        },
      },
    },
  }, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await kaizen.updateSettings(auth.accountId, request.body), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })

  app.post('/v1/intelligence/nodus/kaizen/friction', {
    ...routeConfig.writeConfig,
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['events'],
        properties: {events: {type: 'array', minItems: 1, maxItems: 25, items: frictionEventSchema}},
      },
    },
  }, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const body = record(request.body)
      return reply.code(201).send(successEnvelope(await kaizen.submitFriction(auth.accountId, body.events), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })

  // Evolution promotion gate (port slice 7): a read-only evaluation of
  // an improvement candidate against the ported governor thresholds.
  // It applies nothing — promotion still happens only through the
  // owner's deliberate acts on the proposal routes below.
  app.post('/v1/intelligence/nodus/kaizen/gate/evaluate', routeConfig.writeConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(evaluateEvolutionGate(parseEvolutionGateInput(request.body)), request.id))
    } catch (error) { return sendKaizenError(reply, error, request.id) }
  })

  app.get('/v1/intelligence/nodus/kaizen/proposals', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await kaizen.listProposals(auth.accountId, query(request)), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })

  app.get('/v1/intelligence/nodus/kaizen/proposals/:proposalId', {
    ...routeConfig.profileConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['proposalId'], properties: {proposalId: uuidParam}}},
  }, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await kaizen.getProposal(auth.accountId, param(request, 'proposalId')), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })

  app.post('/v1/intelligence/nodus/kaizen/proposals/:proposalId/approve', {
    ...routeConfig.writeConfig,
    schema: {params: {type: 'object', additionalProperties: false, required: ['proposalId'], properties: {proposalId: uuidParam}}},
  }, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await kaizen.approveProposal(auth.accountId, param(request, 'proposalId')), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })

  app.post('/v1/intelligence/nodus/kaizen/proposals/:proposalId/reject', {
    ...routeConfig.writeConfig,
    // No body schema: a reject with no reason sends no body at all, and
    // Fastify rejects a missing body against an object schema. The service
    // validates `reason` when one is present.
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['proposalId'], properties: {proposalId: uuidParam}},
    },
  }, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const body = record(request.body)
      return reply.send(successEnvelope(await kaizen.rejectProposal(auth.accountId, param(request, 'proposalId'), body.reason), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })

  app.get('/v1/intelligence/nodus/kaizen/applied', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    return reply.send(successEnvelope(await kaizen.getAppliedState(auth.accountId), request.id))
  })

  app.get('/v1/intelligence/nodus/kaizen/dataset-candidates', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await kaizen.listDatasetCandidates(auth.accountId, query(request)), request.id))
    } catch (error) {
      return sendKaizenError(reply, error, request.id)
    }
  })
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const raw = request.headers.authorization
  const header = Array.isArray(raw) ? raw[0] : raw
  const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
  if (!auth) reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
  return auth
}

function sendKaizenError(reply: FastifyReply, error: unknown, requestId: string) {
  if (error instanceof KaizenError) {
    return reply.code(statusForError(error.code)).send(failureEnvelope(error.code, error.message, requestId))
  }
  return reply.code(500).send(failureEnvelope('SERVER_ERROR', 'Nodus Kaizen request failed', requestId))
}

function param(request: FastifyRequest, key: string): string {
  return String((request.params as Record<string, unknown>)[key] ?? '')
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function query(request: FastifyRequest): Record<string, unknown> {
  return record(request.query)
}
