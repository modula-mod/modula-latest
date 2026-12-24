/**
 * Collect links (X find 498), authenticated slice. EVERY route requires a
 * session -- there is no anonymous resolve, upload or download, on
 * purpose (docs/security/collect-links-threat-model.md). The token travels
 * in a POST body, never a URL path or query, so it stays out of access
 * logs, referrers and history. Personal account only: X-Acting-Actor is
 * never read.
 */
import type {FastifyInstance} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AttachmentService} from '../domains/attachments/service.js'
import {CollectError, CollectService} from '../domains/collect/service.js'
import {requireAuth} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {sendStoredMediaFile} from './media-response.js'

type RouteConfig = Record<string, unknown>

function sendError(reply: any, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}
function mapError(reply: any, error: unknown, requestId: string) {
  if (error instanceof CollectError) return sendError(reply, error.code, error.message, requestId)
  return sendError(reply, 'SERVER_ERROR', 'Collect request failed', requestId)
}

export async function registerCollectRoutes(
  app: FastifyInstance, db: ModulaDb, config: AppConfig,
  options: {writeConfig: RouteConfig; profileConfig: RouteConfig; mutationsAllowed: boolean},
) {
  const collect = new CollectService(db)
  const attachments = new AttachmentService(db, config)
  const {writeConfig, profileConfig, mutationsAllowed} = options

  const write = (run: (accountId: string, request: any) => Promise<unknown>, code = 200) =>
    async (request: any, reply: any) => {
      if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
      const auth = requireAuth(request, reply)
      if (!auth) return
      try { return reply.code(code).send(successEnvelope(await run(auth.accountId, request), request.id)) }
      catch (error) { return mapError(reply, error, request.id) }
    }
  const read = (run: (accountId: string, request: any) => Promise<unknown>) =>
    async (request: any, reply: any) => {
      const auth = requireAuth(request, reply)
      if (!auth) return
      try { return reply.send(successEnvelope(await run(auth.accountId, request), request.id)) }
      catch (error) { return mapError(reply, error, request.id) }
    }

  app.post('/v1/collect/links', writeConfig, write((a, r) => collect.createLink(a, r.body), 201))
  app.get('/v1/collect/links', profileConfig, read(a => collect.listLinks(a)))
  app.post('/v1/collect/links/:linkId/revoke', writeConfig, write((a, r) => collect.revokeLink(a, String(r.params.linkId))))
  app.get('/v1/collect/links/:linkId/submissions', profileConfig, read((a, r) => collect.listSubmissions(a, String(r.params.linkId))))
  // Resolve is a POST so the token is in the body; it still needs a session.
  app.post('/v1/collect/resolve', writeConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try { return reply.send(successEnvelope(await collect.resolveToken(request.body), request.id)) }
    catch (error) { return mapError(reply, error, request.id) }
  })
  app.post('/v1/collect/submissions', writeConfig, write((a, r) => collect.submit(a, r.body), 201))
  app.get('/v1/collect/submissions/mine', profileConfig, read(a => collect.mySubmissions(a)))
  app.post('/v1/collect/submissions/:submissionId/accept', writeConfig, write((a, r) => collect.decide(a, String(r.params.submissionId), 'accepted')))
  app.post('/v1/collect/submissions/:submissionId/reject', writeConfig, write((a, r) => collect.decide(a, String(r.params.submissionId), 'rejected')))

  app.get('/v1/collect/submissions/:submissionId/content', profileConfig, async (request, reply) => {
    const auth = requireAuth(request, reply)
    if (!auth) return
    try {
      const {attachmentId, filename} = await collect.acceptedAttachment(auth.accountId, String((request.params as any).submissionId))
      const stored = await attachments.openStored(attachmentId)
      if (!stored) return sendError(reply, 'NOT_FOUND', 'Submission not found', request.id)
      // Always a download, never inline in our origin -- the file is
      // unscanned and came from someone else. nosniff rides the media
      // response helper.
      const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').trim() || 'file'
      reply.header('Content-Disposition', `attachment; filename="${ascii}"`)
      return sendStoredMediaFile(request, reply, stored)
    } catch (error) { return mapError(reply, error, request.id) }
  })
}
