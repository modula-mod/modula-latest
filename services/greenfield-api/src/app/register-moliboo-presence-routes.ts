import type {FastifyInstance, FastifyReply} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MolibooPresenceService} from '../domains/moliboo-presence/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * Matei's ideas 4-8 (migration 187 provisional). Own account only: the
 * account always comes from auth, never the body or a path parameter.
 * Reads 'social:read', writes 'profile:customize' (celebrations precedent).
 */
export async function registerMolibooPresenceRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const svc = new MolibooPresenceService(db)
  const gate = (reply: FastifyReply, id: string) => {
    if (options.mutationsAllowed) return true
    reply.code(statusForError('CAPABILITY_DISABLED' as any)).send(failureEnvelope('CAPABILITY_DISABLED' as any, 'Mutations disabled', id))
    return false
  }
  const handle = (capability: string, write: boolean, fallback: string, fn: (accountId: string, request: any) => Promise<unknown>) =>
    async (request: any, reply: any) => {
      if (write && !gate(reply, request.id)) return
      const auth = requireCapability(request, reply, capability as any)
      if (!auth) return
      try { return reply.send(successEnvelope(await fn(auth.accountId, request), request.id)) }
      catch (error) { return mapError(reply, error, request.id, fallback) }
    }
  const read = (f: string, fn: any) => handle('social:read', false, f, fn)
  const write = (f: string, fn: any) => handle('profile:customize', true, f, fn)
  const body = (properties: any, required: string[] = []) => ({
    schema: {body: {type: 'object', additionalProperties: false, required, properties}},
  })

  app.get('/v1/me/moliboo/presence', options.feedConfig,
    read('Unable to load presence', (a: string) => svc.getPresence(a)))
  app.post('/v1/me/moliboo/presence/return', options.writeConfig,
    write('Unable to record return', (a: string) => svc.recordReturn(a)))
  app.post('/v1/me/moliboo/presence/quiet',
    {...options.writeConfig, ...body({hours: {type: 'number', exclusiveMinimum: 0, maximum: 72}}, ['hours'])},
    write('Unable to start Quiet Company', (a: string, r: any) => svc.startQuiet(a, r.body?.hours)))
  app.delete('/v1/me/moliboo/presence/quiet', options.writeConfig,
    write('Unable to end Quiet Company', (a: string) => svc.endQuiet(a)))

  app.get('/v1/me/moliboo/passport', options.feedConfig,
    read('Unable to load Communication Passport', (a: string) => svc.getPassport(a)))
  app.put('/v1/me/moliboo/passport', {...options.writeConfig, ...body({
    language: {type: 'string', enum: ['system', 'en', 'ro', 'ro-en']},
    plainLanguage: {type: 'boolean'}, literalFirst: {type: 'boolean'},
    pace: {type: 'string', enum: ['slow', 'normal', 'fast']},
    verbosity: {type: 'string', enum: ['brief', 'normal', 'detailed']},
    captions: {type: 'string', enum: ['always', 'on-request', 'off']},
    humour: {type: 'string', enum: ['off', 'gentle', 'playful']},
  })}, write('Unable to save Communication Passport', (a: string, r: any) => svc.setPassport(a, r.body ?? {})))

  app.get('/v1/me/moliboo/dictionary', options.feedConfig,
    read('Unable to load dictionary', (a: string) => svc.listDictionary(a)))
  // Export is the same own-account rows, labelled; nothing leaves the account.
  app.get('/v1/me/moliboo/dictionary/export', options.feedConfig,
    read('Unable to export dictionary', async (a: string) => ({format: 'modula-our-dictionary-v1', ...(await svc.listDictionary(a))})))
  app.put('/v1/me/moliboo/dictionary', {...options.writeConfig, ...body({
    term: {type: 'string', minLength: 1, maxLength: 80},
    meaning: {type: 'string', minLength: 1, maxLength: 400},
    note: {type: ['string', 'null'], maxLength: 400},
    useInChat: {type: 'boolean'},
  }, ['term', 'meaning'])}, write('Unable to save dictionary entry', (a: string, r: any) => svc.upsertDictionaryEntry(a, r.body ?? {})))
  app.delete('/v1/me/moliboo/dictionary/:entryId',
    {...options.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['entryId'],
      properties: {entryId: {type: 'string', minLength: 1, maxLength: 96}}}}},
    write('Unable to delete dictionary entry', (a: string, r: any) => svc.deleteDictionaryEntry(a, r.params.entryId)))

  app.get('/v1/me/keys', options.feedConfig,
    read('Unable to load keys', (a: string) => svc.listKeys(a)))
  app.post('/v1/me/keys/revoke',
    {...options.writeConfig, ...body({keyId: {type: 'string', minLength: 1, maxLength: 300}}, ['keyId'])},
    write('Unable to revoke key', (a: string, r: any) => svc.revokeKey(a, r.body.keyId)))
}
