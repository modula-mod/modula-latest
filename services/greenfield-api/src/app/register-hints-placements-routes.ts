import type {FastifyInstance} from 'fastify'
import {resolveCanonicalModuleId} from '@modula/greenfield-contracts'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {HintsPlacementsService} from '../domains/hints-placements/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'CAPABILITY_DISABLED'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(
    publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback,
    requestId,
  ))
}
const id = {type: 'string', minLength: 1, maxLength: 160}
const params = (properties: Record<string, unknown>) => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
})

/** Finds 495 (developer hint ladder) and 497 (note placements). */
export async function registerHintsPlacementsRoutes(
  app: FastifyInstance, db: ModulaDb, config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  const service = new HintsPlacementsService(db, config)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const handler = (fallback: string, run: (accountId: string, request: any) => Promise<unknown>) =>
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'productPage')
      if (!auth) return
      try { return reply.send(successEnvelope(await run(auth.accountId, request), request.id)) }
      catch (error) { return mapError(reply, error, request.id, fallback) }
    }
  const gameId = (request: any) => resolveCanonicalModuleId(String(request.params.gameId ?? ''))
  // Mutations-disabled mode fails every write here closed, like the
  // neighbouring write surfaces.
  const writeHandler = (fallback: string, run: (accountId: string, request: any) => Promise<unknown>) =>
    async (request: any, reply: any) => {
      if (!options.mutationsAllowed) {
        return mapError(reply, Object.assign(new Error('Mutations disabled'), {code: 'CAPABILITY_DISABLED'}), request.id, 'Mutations disabled')
      }
      return handler(fallback, run)(request, reply)
    }

  app.get('/v1/gubic/games/:gameId/hints', read({schema: {
    params: params({gameId: id}),
    querystring: {type: 'object', additionalProperties: false, required: ['version'], properties: {version: {type: 'string', maxLength: 80}}},
  }}), handler('Unable to load hints', (accountId, r) => service.hints(accountId, gameId(r), r.query ?? {})))

  app.post('/v1/gubic/games/:gameId/hints/:objectiveId/reveal', write({schema: {
    params: params({gameId: id, objectiveId: id}),
    body: {type: 'object', additionalProperties: false, required: ['version'], properties: {version: {type: 'string', maxLength: 80}}},
  }}), writeHandler('Unable to reveal the next hint', (accountId, r) =>
    service.reveal(accountId, gameId(r), String(r.params.objectiveId), r.body ?? {})))

  app.get('/v1/vault-notes/notes/:noteId/placements', read({schema: {params: params({noteId: id})}}),
    handler('Unable to load note homes', (accountId, r) => service.placements(accountId, String(r.params.noteId))))

  app.post('/v1/vault-notes/notes/:noteId/placements', write({schema: {
    params: params({noteId: id}),
    body: {type: 'object', additionalProperties: false, required: ['folderId'], properties: {
      folderId: id, confirmSharing: {type: 'boolean'},
    }},
  }}), writeHandler('Unable to place this note', (accountId, r) =>
    service.place(accountId, String(r.params.noteId), r.body ?? {})))

  app.delete('/v1/vault-notes/notes/:noteId/placements/:folderId', write({schema: {
    params: params({noteId: id, folderId: id}),
  }}), writeHandler('Unable to remove this placement', (accountId, r) =>
    service.removePlacement(accountId, String(r.params.noteId), String(r.params.folderId))))

  app.get('/v1/vault-notes/notes/:noteId/delete-preview', read({schema: {params: params({noteId: id})}}),
    handler('Unable to load the delete preview', (accountId, r) => service.deletePreview(accountId, String(r.params.noteId))))

  app.get('/v1/vault-notes/folders/:folderId/notes', read({schema: {params: params({folderId: id})}}),
    handler('Unable to load folder notes', (accountId, r) => service.folderNotes(accountId, String(r.params.folderId))))
}
