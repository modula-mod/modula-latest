import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {ImportsService} from '../domains/imports/service.js'
import {ThingsService} from '../domains/things/service.js'
import {WantsService} from '../domains/wants/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {parseLimit} from '../transport/pagination.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const UUID = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const idParams = {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID}}
const emptyBody = {type: 'object', additionalProperties: false}
const importBody = {
  type: 'object', additionalProperties: false, required: ['format', 'filename', 'content'],
  properties: {
    format: {type: 'string', enum: ['vcard', 'icalendar', 'csv-notes']},
    filename: {type: 'string', minLength: 1, maxLength: 400},
    // Characters here, bytes in the parser: the parser's 256 KiB byte cap is
    // the real gate, this only keeps the schema honest.
    content: {type: 'string', minLength: 1, maxLength: 262144},
  },
}

/**
 * SWITCHING (Matei's ideas 2026-12-12): importers (8), Want Board (7),
 * identities for things (9). Switching cost is the competitor, demand comes
 * before supply, and a thing's history should survive its sale.
 *
 * Everything here is authenticated. There is no public read, no QR resolver,
 * no money field and no file upload to disk: an import arrives as bounded
 * text in JSON and is parsed in memory under hard caps.
 *
 * Each handler calls requireCapability inline so the Atlas static analysis
 * records the real capability (the saved-items lesson).
 */
export async function registerSwitchingRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const imports = new ImportsService(db)
  const wants = new WantsService(db)
  const things = new ThingsService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({
    ...options.writeConfig, ...extra,
    preHandler: async (request: any, reply: any) => {
      if (!config.mutationsEnabled && request.routeOptions.url !== '/v1/me/imports/dry-run') {
        return reply.code(403).send(failureEnvelope('FORBIDDEN', 'Writes are disabled', request.id))
      }
    },
  })
  // Keep the shared board off until its moderation policy is approved.
  async function boardAllowed(accountId: string, reply: any, requestId: string) {
    const adult = config.wantBoardEnabled && await wants.isAdult(accountId)
    if (!adult) reply.code(403).send(failureEnvelope('FORBIDDEN', 'Want Board is unavailable', requestId))
    return Boolean(adult)
  }

  // --- Importers -----------------------------------------------------------
  app.post('/v1/me/imports/dry-run', write({bodyLimit: 1024 * 1024, schema: {body: importBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'imports:manage')
      if (!auth) return
      try {
        return reply.send(successEnvelope(await imports.dryRun(auth.accountId, request.body ?? {}), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to read that file') }
    })

  app.post('/v1/me/imports', write({bodyLimit: 1024 * 1024, schema: {body: importBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'imports:manage')
      if (!auth) return
      try {
        const result = await imports.commit(auth.accountId, request.body ?? {})
        return reply.code(result.created ? 201 : 200).send(successEnvelope(result, request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to import that file') }
    })

  app.get('/v1/me/imports', read({
    schema: {querystring: {type: 'object', additionalProperties: false,
      properties: {limit: {type: 'integer', minimum: 1, maximum: 50}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'imports:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await imports.listBatches(auth.accountId, parseLimit(request.query?.limit)), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load imports') }
  })

  app.get('/v1/me/imported-records', read({
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {
      kind: {type: 'string', enum: ['contact', 'event', 'note']},
      limit: {type: 'integer', minimum: 1, maximum: 50},
    }}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'imports:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await imports.listRecords(
        auth.accountId, request.query?.kind ?? null, parseLimit(request.query?.limit)), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load imported records') }
  })

  app.post('/v1/me/imports/:id/undo', write({schema: {params: idParams, body: emptyBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'imports:manage')
      if (!auth) return
      try {
        return reply.send(successEnvelope(await imports.undo(auth.accountId, request.params.id), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to undo that import') }
    })

  // --- Want Board ----------------------------------------------------------
  app.post('/v1/wants', write({
    schema: {body: {
      type: 'object', additionalProperties: false,
      required: ['title', 'description', 'contributionType'],
      properties: {
        title: {type: 'string', minLength: 4, maxLength: 120},
        description: {type: 'string', minLength: 10, maxLength: 2000},
        contributionType: {type: 'string', enum: ['module', 'game', 'plugin', 'extension', 'panel', 'other']},
      },
    }},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'wants:manage')
    if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
    try {
      const result = await wants.create(auth.accountId, request.body ?? {})
      return reply.code(result.created ? 201 : 200).send(successEnvelope(result, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to add that want') }
  })

  app.get('/v1/wants', read({
    schema: {querystring: {type: 'object', additionalProperties: false, properties: {
      status: {type: 'string', enum: ['open', 'claimed', 'closed']},
      contributionType: {type: 'string', enum: ['module', 'game', 'plugin', 'extension', 'panel', 'other']},
      limit: {type: 'integer', minimum: 1, maximum: 50},
    }}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'wants:manage')
    if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await wants.list(auth.accountId, {
        status: request.query?.status ?? null,
        contributionType: request.query?.contributionType ?? null,
        limit: parseLimit(request.query?.limit),
      }), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load the Want Board') }
  })

  app.get('/v1/wants/:id', read({schema: {params: idParams}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'wants:manage')
    if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await wants.get(auth.accountId, request.params.id), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load that want') }
  })

  app.post('/v1/wants/:id/join', write({schema: {params: idParams, body: emptyBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'wants:manage')
      if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
      try {
        return reply.send(successEnvelope(await wants.join(auth.accountId, request.params.id), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to join that want') }
    })

  app.delete('/v1/wants/:id/join', write({schema: {params: idParams}}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'wants:manage')
    if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
    try {
      return reply.send(successEnvelope(await wants.leave(auth.accountId, request.params.id), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to leave that want') }
  })

  app.post('/v1/wants/:id/claim', write({
    schema: {params: idParams, body: {
      type: 'object', additionalProperties: false, properties: {forgeDraftId: UUID},
    }},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'wants:manage')
    if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
    try {
      return reply.send(successEnvelope(
        await wants.claim(auth.accountId, request.params.id, request.body?.forgeDraftId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to claim that want') }
  })

  app.post('/v1/wants/:id/release', write({schema: {params: idParams, body: emptyBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'wants:manage')
      if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
      try {
        return reply.send(successEnvelope(await wants.release(auth.accountId, request.params.id), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to release that claim') }
    })

  app.post('/v1/wants/:id/close', write({schema: {params: idParams, body: emptyBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'wants:manage')
      if (!auth || !await boardAllowed(auth.accountId, reply, request.id)) return
      try {
        return reply.send(successEnvelope(await wants.close(auth.accountId, request.params.id), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to close that want') }
    })

  // --- Identities for things -----------------------------------------------
  app.post('/v1/me/things', write({
    schema: {body: {
      type: 'object', additionalProperties: false, required: ['kind', 'label'],
      properties: {
        kind: {type: 'string', enum: ['vehicle', 'caravan', 'bike', 'boat', 'equipment', 'other']},
        label: {type: 'string', minLength: 2, maxLength: 120},
        description: {type: 'string', maxLength: 2000},
      },
    }},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(await things.create(auth.accountId, request.body ?? {}), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to add that thing') }
  })

  app.get('/v1/me/things', read({
    schema: {querystring: {type: 'object', additionalProperties: false,
      properties: {limit: {type: 'integer', minimum: 1, maximum: 50}}}},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await things.list(auth.accountId, parseLimit(request.query?.limit)), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load your things') }
  })

  app.get('/v1/me/things/:id', read({schema: {
    params: idParams, querystring: {type: 'object', additionalProperties: false, properties: {after: {type: 'string', maxLength: 36}}},
  }}), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await things.get(auth.accountId, request.params.id, request.query?.after), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load that thing') }
  })

  app.post('/v1/me/things/:id/history', write({
    schema: {params: idParams, body: {
      type: 'object', additionalProperties: false, required: ['body'],
      properties: {
        entryType: {type: 'string', enum: ['note', 'service', 'correction']},
        visibility: {type: 'string', enum: ['private', 'chain']},
        body: {type: 'string', minLength: 2, maxLength: 2000},
        occurredOn: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'},
      },
    }},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(
        await things.addHistory(auth.accountId, request.params.id, request.body ?? {}), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to add that entry') }
  })

  app.delete('/v1/me/things/:id/history/:entryId', write({
    schema: {params: {
      type: 'object', additionalProperties: false, required: ['id', 'entryId'],
      properties: {id: UUID, entryId: UUID},
    }},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(
        await things.deletePrivateHistory(auth.accountId, request.params.id, request.params.entryId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete that entry') }
  })

  app.post('/v1/me/things/:id/transfer-offers', write({
    schema: {params: idParams, body: {
      type: 'object', additionalProperties: false, required: ['toHandle'],
      properties: {toHandle: {type: 'string', minLength: 1, maxLength: 120}},
    }},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.code(201).send(successEnvelope(
        await things.offerTransfer(auth.accountId, request.params.id, request.body?.toHandle), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to offer that transfer') }
  })

  app.get('/v1/me/thing-transfer-offers', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'things:manage')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await things.listOffers(auth.accountId), request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load transfer offers') }
  })

  app.post('/v1/me/thing-transfer-offers/:id/accept', write({schema: {params: idParams, body: emptyBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'things:manage')
      if (!auth) return
      try {
        return reply.send(successEnvelope(await things.decideOffer(auth.accountId, request.params.id, true), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to accept that offer') }
    })

  app.post('/v1/me/thing-transfer-offers/:id/decline', write({schema: {params: idParams, body: emptyBody}}),
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'things:manage')
      if (!auth) return
      try {
        return reply.send(successEnvelope(await things.decideOffer(auth.accountId, request.params.id, false), request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to decline that offer') }
    })
}
