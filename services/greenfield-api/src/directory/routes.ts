import type {FastifyInstance} from 'fastify'
import {
  answerChallengeHttp,
  certifyHttp,
  getDocumentHttp,
  getRecordByShortNameHttp,
  getRecordHttp,
  getTrustRootsHttp,
  liftQuarantineHttp,
  listTransitionsHttp,
  publishDocumentHttp,
  quarantineHttp,
  reinstateHttp,
  retireHttp,
  revokeHttp,
  submitRegistrationHttp,
  submitRolloverHttp,
  submitRotationHttp,
  suspendHttp,
  type HttpResult,
} from '@modula/greenfield-directory'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, successEnvelope} from '../transport/envelope.js'
import type {ApiErrorCode} from '@modula/api-contracts'
import {createDirectoryService} from './store.js'

/**
 * Directory routes (GF-D06-01, Child A).
 *
 *   POST /v1/directory/registrations              submit a signed manifest -> PoP challenge
 *   POST /v1/directory/registrations/proof        answer the challenge -> pending record
 *   GET  /v1/directory/records/:nodeId            direct record fetch (quarantined -> 404, same as missing)
 *   GET  /v1/directory/records?short_name=        record fetch by short name
 *   GET  /v1/directory/document                  latest published Master-signed record-set document
 *   GET  /v1/directory/trust-roots               latest published trust-root document
 *   POST /v1/directory/rotations                 a node publishes its NODE_IDENTITY rotation
 *   POST /v1/directory/nodes/:nodeId/certify     Master operator only
 *   POST /v1/directory/nodes/:nodeId/suspend     Master operator only
 *   POST /v1/directory/nodes/:nodeId/reinstate   Master operator only
 *   POST /v1/directory/nodes/:nodeId/revoke      Master operator only
 *   POST /v1/directory/nodes/:nodeId/retire      Master operator only
 *   POST /v1/directory/nodes/:nodeId/quarantine  Master operator only
 *   POST /v1/directory/nodes/:nodeId/quarantine/lift  Master operator only
 *   GET  /v1/directory/nodes/:nodeId/transitions Master operator only
 *   POST /v1/directory/document                  Master operator only (accept a pre-signed document)
 *   POST /v1/directory/trust-roots/rollover      Master operator only (rollover + new trust-root document)
 *
 * Master-operator routes use the allowlisted-handle admin pattern
 * (config.adminHandles), copied from register-admin-push-routes.ts:
 * 401 unauthenticated, 403 non-admin. The directory holds no Master
 * private key: publication endpoints accept pre-signed documents the
 * operator ceremony signs off-API, and the service verifies them against
 * the stored trust roots before storing.
 *
 * NOT WIRED: this file is new, but register-routes.ts does not call it
 * yet (that edit belongs to the wiring step) and the API package.json
 * does not yet list @modula/greenfield-directory. See the PR report.
 */

const reasonBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reason'],
  properties: {reason: {type: 'string', minLength: 1, maxLength: 1000}},
}

const reinstateBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reason'],
  properties: {
    reason: {type: 'string', minLength: 1, maxLength: 1000},
    requireRecertification: {type: 'boolean'},
  },
}

const proofBody = {
  type: 'object',
  additionalProperties: false,
  required: ['nodeId', 'nonce', 'signature'],
  properties: {
    nodeId: {type: 'string', minLength: 1},
    nonce: {type: 'string', minLength: 1},
    signature: {type: 'string', minLength: 1},
  },
}

const certifyBody = {
  type: 'object',
  additionalProperties: false,
  required: ['checklist'],
  properties: {
    checklist: {
      type: 'object',
      additionalProperties: false,
      properties: {
        operatorIdentity: {type: 'boolean'},
        certifiedRelease: {type: 'boolean'},
        tls: {type: 'boolean'},
        keysOnNode: {type: 'boolean'},
        backupsRestoreDrill: {type: 'boolean'},
        abuseContact: {type: 'boolean'},
        notes: {type: 'string', maxLength: 2000},
      },
    },
  },
}

const retireBody = {
  type: 'object',
  additionalProperties: false,
  required: ['reason', 'attestation', 'operatorConfirmationNote'],
  properties: {
    reason: {type: 'string', minLength: 1, maxLength: 1000},
    attestation: {type: 'object'},
    emergencyPlanId: {type: 'string', minLength: 1},
    operatorConfirmationNote: {type: 'string', minLength: 1, maxLength: 2000},
  },
}

/** Map a package HTTP status to the frozen ApiErrorCode set (no GONE code exists: a 410 keeps its status, the code is the closest available). */
function errorCodeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'VALIDATION_FAILED'
    case 404:
      return 'NOT_FOUND'
    case 409:
      return 'CONFLICT'
    case 410:
      return 'CONFLICT'
    case 429:
      return 'RATE_LIMITED'
    case 503:
      return 'CAPABILITY_UNAVAILABLE'
    default:
      return 'SERVER_ERROR'
  }
}

export async function registerDirectoryRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
): Promise<void> {
  const service = createDirectoryService(db)

  const requireAdmin = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) {
      reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
      return null
    }
    const account = await db
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', auth.accountId)
      .executeTakeFirst()
    if (!account || !config.adminHandles.includes(account.primary_handle.toLowerCase())) {
      reply.code(403).send(failureEnvelope('FORBIDDEN', 'Admin access required', request.id))
      return null
    }
    return {accountId: auth.accountId, handle: account.primary_handle}
  }

  const send = (reply: any, result: HttpResult, requestId: string) => {
    if (result.status < 400) {
      return reply.code(result.status).send(successEnvelope(result.body, requestId))
    }
    const body = result.body as {reason?: unknown; detail?: unknown}
    return reply
      .code(result.status)
      .send(
        failureEnvelope(
          errorCodeForStatus(result.status),
          typeof body.detail === 'string'
            ? body.detail
            : typeof body.reason === 'string'
              ? body.reason
              : 'Directory request failed',
          requestId,
          // The package contract is {reason, detail} on every rejection
          // (http.ts; errors.ts AC2 names the failing step). Keep the
          // machine-readable reason in the envelope instead of forcing
          // callers to string-match the prose detail. This exposes
          // nothing new: the detail was already sent, and the package
          // already gives missing/quarantined records (and missing/used
          // challenges) the identical reason.
          typeof body.reason === 'string' && body.reason.length > 0
            ? {details: {reason: body.reason}}
            : undefined,
        ),
      )
  }

  const operator = async (request: any, reply: any, run: (actor: string) => Promise<HttpResult>) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return send(reply, await run(`admin:${admin.handle}`), request.id)
    } catch (error) {
      request.log?.error?.({err: error}, 'directory operation failed')
      return reply
        .code(500)
        .send(failureEnvelope('SERVER_ERROR', 'Directory request failed', request.id))
    }
  }

  const open = async (request: any, reply: any, run: () => Promise<HttpResult>) => {
    try {
      return send(reply, await run(), request.id)
    } catch (error) {
      request.log?.error?.({err: error}, 'directory operation failed')
      return reply
        .code(500)
        .send(failureEnvelope('SERVER_ERROR', 'Directory request failed', request.id))
    }
  }

  app.post('/v1/directory/registrations', async (request, reply) => {
    return open(request, reply, () => submitRegistrationHttp(service, request.body ?? {}))
  })

  app.post('/v1/directory/registrations/proof', {schema: {body: proofBody}}, async (request, reply) => {
    return open(request, reply, () => answerChallengeHttp(service, request.body ?? {}))
  })

  app.get('/v1/directory/records/:nodeId', async (request, reply) => {
    return open(request, reply, () => getRecordHttp(service, (request.params as {nodeId: string}).nodeId))
  })

  app.get('/v1/directory/records', async (request, reply) => {
    const shortName = (request.query as {short_name?: string}).short_name
    if (typeof shortName !== 'string' || shortName.length === 0) {
      return reply
        .code(400)
        .send(failureEnvelope('VALIDATION_FAILED', 'short_name query parameter is required', request.id))
    }
    return open(request, reply, () => getRecordByShortNameHttp(service, shortName))
  })

  app.get('/v1/directory/document', async (request, reply) => {
    return open(request, reply, () => getDocumentHttp(service))
  })

  app.get('/v1/directory/trust-roots', async (request, reply) => {
    return open(request, reply, () => getTrustRootsHttp(service))
  })

  app.post('/v1/directory/rotations', async (request, reply) => {
    return open(request, reply, () => submitRotationHttp(service, request.body ?? {}))
  })

  app.post(
    '/v1/directory/nodes/:nodeId/certify',
    {schema: {body: certifyBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        certifyHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.post(
    '/v1/directory/nodes/:nodeId/suspend',
    {schema: {body: reasonBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        suspendHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.post(
    '/v1/directory/nodes/:nodeId/reinstate',
    {schema: {body: reinstateBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        reinstateHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.post(
    '/v1/directory/nodes/:nodeId/revoke',
    {schema: {body: reasonBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        revokeHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.post(
    '/v1/directory/nodes/:nodeId/retire',
    {schema: {body: retireBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        retireHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.post(
    '/v1/directory/nodes/:nodeId/quarantine',
    {schema: {body: reasonBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        quarantineHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.post(
    '/v1/directory/nodes/:nodeId/quarantine/lift',
    {schema: {body: reasonBody}},
    async (request, reply) => {
      return operator(request, reply, actor =>
        liftQuarantineHttp(service, (request.params as {nodeId: string}).nodeId, request.body ?? {}, actor),
      )
    },
  )

  app.get('/v1/directory/nodes/:nodeId/transitions', async (request, reply) => {
    return operator(request, reply, () =>
      listTransitionsHttp(service, (request.params as {nodeId: string}).nodeId),
    )
  })

  app.post('/v1/directory/document', async (request, reply) => {
    return operator(request, reply, () => publishDocumentHttp(service, request.body ?? {}))
  })

  app.post('/v1/directory/trust-roots/rollover', async (request, reply) => {
    return operator(request, reply, () => submitRolloverHttp(service, request.body ?? {}))
  })
}
