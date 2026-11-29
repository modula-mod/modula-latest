import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {NodusBackupService} from '../domains/nodus-backup/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  const details =
    error && typeof error === 'object' && 'details' in error && (error as any).details
    && typeof (error as any).details === 'object'
      ? (error as any).details as Record<string, unknown>
      : undefined
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId,
    details ? {details} : undefined))
}

const kindParam = {type: 'string', pattern: '^(memory|conversation)$'}
const clientIdParam = {type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9-]+$'}
const snapshotParams = {
  type: 'object', additionalProperties: false, required: ['kind', 'clientId'],
  properties: {kind: kindParam, clientId: clientIdParam},
}

// Base64url of 1 MiB: ceil(1048576 / 3) * 4, minus padding (base64url has none).
const maxCiphertextChars = 1398102

/**
 * NODUS-BACKUP-01. Opt-in encrypted backup of Nodus memory + conversations.
 *
 * The server stores ciphertext only and has no decryption path: the client
 * derives the key from the account password and encrypts before upload.
 * Every response here carries metadata or opaque ciphertext — never
 * plaintext, and no request or response body for this domain is ever
 * logged. A 409 on PUT carries the current snapshot metadata (no
 * ciphertext) so the client can download, decrypt and decide.
 *
 * Each handler calls requireCapability inline (rather than through a shared
 * wrapper) so the Atlas static analysis records these routes as
 * AUTHENTICATED with capability nodus:backup — the wrapper form hides the
 * auth call from the analyser, which is how the Genesis routes ended up
 * misclassified as PUBLIC. Runtime behaviour is identical either way.
 */
export async function registerNodusBackupRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  void config
  const backup = new NodusBackupService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  app.get('/v1/me/nodus/backup', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'nodus:backup')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await backup.getStatus(auth.accountId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load your Nodus backup')
    }
  })

  app.post('/v1/me/nodus/backup/opt-in', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['keySalt', 'keyVersion'],
        properties: {
          keySalt: {type: 'string', pattern: '^[A-Za-z0-9_-]{22}$'},
          keyVersion: {type: 'integer', minimum: 1},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'nodus:backup')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await backup.optIn(auth.accountId, {
        keySalt: (request.body as any)?.keySalt,
        keyVersion: (request.body as any)?.keyVersion,
      }), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to enable Nodus backup')
    }
  })

  app.post('/v1/me/nodus/backup/opt-out', write(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'nodus:backup')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await backup.optOut(auth.accountId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to disable Nodus backup')
    }
  })

  app.put('/v1/me/nodus/backup/snapshots/:kind/:clientId', write({
    schema: {
      params: snapshotParams,
      body: {
        type: 'object', additionalProperties: false,
        required: ['ciphertext', 'nonce', 'keyVersion', 'clientUpdatedAt'],
        properties: {
          ciphertext: {type: 'string', minLength: 1, maxLength: maxCiphertextChars},
          nonce: {type: 'string', pattern: '^[A-Za-z0-9_-]{16}$'},
          keyVersion: {type: 'integer', minimum: 1},
          clientUpdatedAt: {type: 'string', minLength: 1, maxLength: 64},
          expectedVersion: {type: 'integer', minimum: 1},
        },
      },
    },
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'nodus:backup')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await backup.upsertSnapshot(
        auth.accountId,
        (request.params as any)?.kind,
        (request.params as any)?.clientId,
        {
          ciphertext: (request.body as any)?.ciphertext,
          nonce: (request.body as any)?.nonce,
          keyVersion: (request.body as any)?.keyVersion,
          clientUpdatedAt: (request.body as any)?.clientUpdatedAt,
          expectedVersion: (request.body as any)?.expectedVersion,
        },
      ), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to save Nodus backup snapshot')
    }
  })

  app.get('/v1/me/nodus/backup/snapshots/:kind/:clientId', read({
    schema: {params: snapshotParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'nodus:backup')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await backup.getSnapshot(auth.accountId, (request.params as any)?.kind, (request.params as any)?.clientId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load Nodus backup snapshot')
    }
  })

  app.delete('/v1/me/nodus/backup/snapshots/:kind/:clientId', write({
    schema: {params: snapshotParams},
  }), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'nodus:backup')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await backup.deleteSnapshot(auth.accountId, (request.params as any)?.kind, (request.params as any)?.clientId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to delete Nodus backup snapshot')
    }
  })
}
