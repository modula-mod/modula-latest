import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {DeveloperService} from '../developers/service.js'
import {MessagingService} from '../domains/messaging/service.js'
import {NewsroomService} from '../domains/newsroom/service.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT' || code === 'FORBIDDEN') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const editionIdParams = {
  schema: {params: {type: 'object', additionalProperties: false, required: ['editionId'], properties: {editionId: {type: 'string', minLength: 1, maxLength: 64}}}},
}

const blockSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['type'],
  properties: {
    type: {type: 'string', enum: ['headline', 'standfirst', 'story', 'summary', 'button']},
    text: {type: 'string', maxLength: 20000},
    rows: {type: 'array', maxItems: 8, items: {type: 'string', maxLength: 20000}},
    label: {type: 'string', maxLength: 40},
    url: {type: 'string', maxLength: 2000},
  },
}

const composeBody = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'headline', 'subject', 'blocks', 'audience'],
  properties: {
    kind: {type: 'string', enum: ['morning-paper', 'week-in-review', 'announcement', 'module-release-note']},
    headline: {type: 'string', minLength: 1, maxLength: 90},
    subject: {type: 'string', minLength: 1, maxLength: 180},
    standfirst: {type: 'string', minLength: 1, maxLength: 280},
    blocks: {type: 'array', items: blockSchema},
    audience: {type: 'string', enum: ['digest-readers', 'everyone', 'test-group', 'module-installers']},
  },
}

const updateBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: {type: 'string', enum: ['morning-paper', 'week-in-review', 'announcement', 'module-release-note']},
    headline: {type: 'string', minLength: 1, maxLength: 90},
    subject: {type: 'string', minLength: 1, maxLength: 180},
    standfirst: {type: 'string', minLength: 1, maxLength: 280},
    blocks: {type: 'array', items: blockSchema},
    audience: {type: 'string', enum: ['digest-readers', 'everyone', 'test-group', 'module-installers']},
  },
}

const scheduleBody = {
  type: 'object',
  additionalProperties: false,
  required: ['scheduledFor'],
  properties: {scheduledFor: {type: 'string', minLength: 1, maxLength: 64}},
}

// Phase 2: the author composes a release note for one module. kind and
// audience are forced server-side (module-release-note / module-installers),
// so the body carries the module id and the edition content only.
const releaseNoteBody = {
  type: 'object',
  additionalProperties: false,
  required: ['moduleId', 'headline', 'subject', 'blocks'],
  properties: {
    moduleId: {type: 'string', minLength: 1, maxLength: 160},
    headline: {type: 'string', minLength: 1, maxLength: 90},
    subject: {type: 'string', minLength: 1, maxLength: 180},
    standfirst: {type: 'string', minLength: 1, maxLength: 280},
    blocks: {type: 'array', items: blockSchema},
  },
}

const releaseNoteUpdateBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    headline: {type: 'string', minLength: 1, maxLength: 90},
    subject: {type: 'string', minLength: 1, maxLength: 180},
    standfirst: {type: 'string', minLength: 1, maxLength: 280},
    blocks: {type: 'array', items: blockSchema},
  },
}

// Phase 2: admin review of a pending release note (the marketplace
// creator-submit + admin-review flow: approve/reject + note; a rejection
// needs a reason).
const reviewBody = {
  type: 'object',
  additionalProperties: false,
  required: ['decision'],
  properties: {
    decision: {type: 'string', enum: ['approve', 'reject']},
    note: {type: 'string', maxLength: 1000},
  },
}

export type NewsroomRouteHooks = {
  /** Run the due-sends sweep once (tests and the interval timer). */
  runDueSendsOnce: (opts?: {now?: Date}) => Promise<{started: number; completed: number; editionIds: string[]}>
}

/**
 * Newsroom phase 1 PR 3 — compose API (NEWSROOM-DESIGN.md §6/§7).
 *   POST   /v1/admin/newsroom/editions                      create a draft
 *   GET    /v1/admin/newsroom/editions                      list editions (newest first)
 *   GET    /v1/admin/newsroom/editions/:editionId           one edition
 *   PATCH  /v1/admin/newsroom/editions/:editionId           edit a draft (sent editions are immutable)
 *   GET    /v1/admin/newsroom/editions/:editionId/preview   light + dark preview from the real render
 *   POST   /v1/admin/newsroom/editions/:editionId/test-send one-off test mail to Andrei's Gmail
 *   POST   /v1/admin/newsroom/editions/:editionId/schedule  schedule (a timestamp; cancellable while unsent)
 *   POST   /v1/admin/newsroom/editions/:editionId/cancel    cancel a draft/scheduled edition
 *   POST   /v1/admin/newsroom/editions/:editionId/send      send now (requires a prior test-send)
 *
 * Phase 2 adds the module-author routes (same editions, same gates, no
 * admin needed) and the admin review route:
 *   POST   /v1/newsroom/release-notes                        author creates a release note (ownership-checked)
 *   GET    /v1/newsroom/release-notes                        author's own release notes
 *   GET    /v1/newsroom/release-notes/:editionId             one own release note
 *   PATCH  /v1/newsroom/release-notes/:editionId             edit an own draft (a rejected edit resubmits it)
 *   GET    /v1/newsroom/release-notes/:editionId/preview     light + dark preview
 *   POST   /v1/newsroom/release-notes/:editionId/test-send   one-off test mail to Andrei's Gmail
 *   POST   /v1/newsroom/release-notes/:editionId/schedule    schedule (requires admin approval)
 *   POST   /v1/newsroom/release-notes/:editionId/cancel      cancel a draft/scheduled note
 *   POST   /v1/newsroom/release-notes/:editionId/send        send now (requires admin approval)
 *   POST   /v1/admin/newsroom/editions/:editionId/review     admin approves/rejects a pending release note
 *
 * Admin-only via the allowlisted-handle pattern (config.adminHandles),
 * the same as the admin push sends: 401 unauthenticated, 403 non-admin.
 * Every send records its author (account id) on the edition.
 *
 * The due-sweep timer follows the messaging-features precedent: it runs
 * runDueSendsOnce on an interval (0 disables it), unref'd, cleared on
 * close, skipping a tick while the previous run is still in flight.
 */
export function registerNewsroomRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; writeConfig: Record<string, unknown>; sweepIntervalMs?: number},
): NewsroomRouteHooks {
  const messaging = new MessagingService(db, {publicApiUrl: config.publicApiUrl})
  const service = new NewsroomService(db, messaging, {
    publicWebUrl: config.publicWebUrl,
    supportEmail: config.mailSupportEmail,
    developers: new DeveloperService(db, config),
  })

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

  /** Any authenticated account (module authors are not admins). */
  const requireAuth = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) {
      reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
      return null
    }
    return {accountId: auth.accountId}
  }

  const body = (request: any) => (request.body ?? {}) as Record<string, unknown>
  const editionId = (request: any) => (request.params as {editionId: string}).editionId

  app.post('/v1/admin/newsroom/editions', {...routeConfig.writeConfig, schema: {body: composeBody}}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.code(201).send(successEnvelope(await service.createEdition(admin.accountId, body(request) as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to create edition')
    }
  })

  app.get('/v1/admin/newsroom/editions', routeConfig.profileConfig, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.listEditions(), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list editions')
    }
  })

  app.get('/v1/admin/newsroom/editions/:editionId', {...routeConfig.profileConfig, ...editionIdParams}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.getEdition(editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load edition')
    }
  })

  app.patch('/v1/admin/newsroom/editions/:editionId', {...routeConfig.writeConfig, ...editionIdParams, schema: {body: updateBody}}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.updateEdition(admin.accountId, editionId(request), body(request) as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update edition')
    }
  })

  app.get('/v1/admin/newsroom/editions/:editionId/preview', {...routeConfig.profileConfig, ...editionIdParams}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.previewEdition(editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to preview edition')
    }
  })

  app.post('/v1/admin/newsroom/editions/:editionId/test-send', {...routeConfig.writeConfig, ...editionIdParams}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.testSendEdition(admin.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to test-send edition')
    }
  })

  app.post('/v1/admin/newsroom/editions/:editionId/schedule', {...routeConfig.writeConfig, ...editionIdParams, schema: {body: scheduleBody}}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.scheduleEdition(admin.accountId, editionId(request), body(request).scheduledFor), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to schedule edition')
    }
  })

  app.post('/v1/admin/newsroom/editions/:editionId/cancel', {...routeConfig.writeConfig, ...editionIdParams}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.cancelEdition(admin.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to cancel edition')
    }
  })

  app.post('/v1/admin/newsroom/editions/:editionId/send', {...routeConfig.writeConfig, ...editionIdParams}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.sendEdition(admin.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send edition')
    }
  })


  // ---- module-author release notes (phase 2) -------------------------------
  // Same editions, same gates (render, test-send, review), different
  // caller: the module author, never an admin. The kind/audience are
  // forced server-side; the moduleId in the create body is ownership-
  // checked, never trusted as an audience.
  app.post('/v1/newsroom/release-notes', {...routeConfig.writeConfig, schema: {body: releaseNoteBody}}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      const payload = body(request)
      return reply.code(201).send(successEnvelope(await service.createReleaseNote(auth.accountId, payload.moduleId, payload as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to create release note')
    }
  })

  app.get('/v1/newsroom/release-notes', routeConfig.profileConfig, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.listReleaseNotes(auth.accountId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to list release notes')
    }
  })

  app.get('/v1/newsroom/release-notes/:editionId', {...routeConfig.profileConfig, ...editionIdParams}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.getReleaseNote(auth.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load release note')
    }
  })

  app.patch('/v1/newsroom/release-notes/:editionId', {...routeConfig.writeConfig, ...editionIdParams, schema: {body: releaseNoteUpdateBody}}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.updateEdition(auth.accountId, editionId(request), body(request) as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update release note')
    }
  })

  app.get('/v1/newsroom/release-notes/:editionId/preview', {...routeConfig.profileConfig, ...editionIdParams}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      // Preview does not check authorship itself, so the author-scoped
      // read gates it: another author's edition is NOT_FOUND here.
      await service.getReleaseNote(auth.accountId, editionId(request))
      return reply.send(successEnvelope(await service.previewEdition(editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to preview release note')
    }
  })

  app.post('/v1/newsroom/release-notes/:editionId/test-send', {...routeConfig.writeConfig, ...editionIdParams}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.testSendEdition(auth.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to test-send release note')
    }
  })

  app.post('/v1/newsroom/release-notes/:editionId/schedule', {...routeConfig.writeConfig, ...editionIdParams, schema: {body: scheduleBody}}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.scheduleEdition(auth.accountId, editionId(request), body(request).scheduledFor), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to schedule release note')
    }
  })

  app.post('/v1/newsroom/release-notes/:editionId/cancel', {...routeConfig.writeConfig, ...editionIdParams}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.cancelEdition(auth.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to cancel release note')
    }
  })

  app.post('/v1/newsroom/release-notes/:editionId/send', {...routeConfig.writeConfig, ...editionIdParams}, async (request, reply) => {
    const auth = await requireAuth(request, reply)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.sendEdition(auth.accountId, editionId(request)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send release note')
    }
  })

  // ---- admin review (phase 2) ----------------------------------------------
  app.post('/v1/admin/newsroom/editions/:editionId/review', {...routeConfig.writeConfig, ...editionIdParams, schema: {body: reviewBody}}, async (request, reply) => {
    const admin = await requireAdmin(request, reply)
    if (!admin) return
    try {
      return reply.send(successEnvelope(await service.reviewEdition(admin.accountId, editionId(request), body(request) as never), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to review edition')
    }
  })

  const runDueSendsOnce: NewsroomRouteHooks['runDueSendsOnce'] = opts => service.runDueSendsOnce(opts)

  // ---- background work -------------------------------------------------------
  // The timer only runs when the sweep interval is set (> 0). A tick is
  // skipped while the previous run is still in flight.
  const interval = routeConfig.sweepIntervalMs ?? 0
  if (interval > 0) {
    let inFlight: Promise<unknown> | null = null
    const timer = setInterval(() => {
      if (inFlight) return
      inFlight = runDueSendsOnce().catch(error => app.log.warn({error: error?.message}, 'newsroom due-sends sweep failed')).finally(() => {
        inFlight = null
      })
    }, interval)
    timer.unref()
    app.addHook('onClose', async () => clearInterval(timer))
  }

  return {runDueSendsOnce}
}
