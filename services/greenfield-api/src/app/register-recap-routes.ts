import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {parseRecapYearParam, YearRecapService} from '../domains/recap/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'CAPABILITY_DISABLED'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

function mutationsDisabledError(): Error & {code: string} {
  return Object.assign(new Error('Mutations disabled'), {code: 'CAPABILITY_DISABLED'})
}

/**
 * YEAR-IN-REVIEW-01 (P20). The requesting account's personalised annual
 * recap: up to 13 cards generated from data that already exists (top
 * posts, top Moliboo moments, most-played games, year in numbers).
 *
 * GET /v1/me/recap — years available for this account.
 * GET /v1/me/recap/:year — generate-or-read the year's recap (a snapshot
 *   generated after the year ended is final; while the year runs the
 *   stored snapshot refreshes at most once an hour).
 * POST /v1/me/recap/:year/regenerate — always recompute (data corrections).
 * POST /v1/me/recap/:year/share — create (or rotate) the share token.
 * DELETE /v1/me/recap/:year/share — revoke the share token.
 * GET /v1/recap/share/:shareToken — public read of a shared recap. No
 *   auth: the unguessable token IS the capability. The token itself is
 *   never echoed back.
 *
 * Everything owner-scoped is the requesting account's own data; another
 * account's recap is unreachable by construction (there is no
 * account-id parameter anywhere). Share create/rotate/revoke are
 * audit-logged by the service.
 */
export async function registerRecapRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  const recap = new YearRecapService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  // No Fastify param schemas here on purpose: year/token validation goes
  // through the service (parseRecapYearParam / getSharedRecap) so every
  // bad input comes back in the same failure envelope (VALIDATION_FAILED
  // for a bad year, NOT_FOUND for an unknown or malformed share token)
  // instead of Fastify's own validation-error shape.

  app.get('/v1/me/recap', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await recap.listRecapYears(auth.accountId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to list your recaps')
    }
  })

  app.get('/v1/me/recap/:year', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const year = parseRecapYearParam((request.params as {year: string}).year, new Date())
      return reply.send(successEnvelope(await recap.getRecap(auth.accountId, year), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load your recap')
    }
  })

  app.post('/v1/me/recap/:year/regenerate', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const year = parseRecapYearParam((request.params as {year: string}).year, new Date())
      return reply.send(successEnvelope(await recap.regenerateRecap(auth.accountId, year), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to regenerate your recap')
    }
  })

  app.post('/v1/me/recap/:year/share', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const year = parseRecapYearParam((request.params as {year: string}).year, new Date())
      return reply.code(201).send(successEnvelope(await recap.createShare(auth.accountId, year, auth.actorId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to share your recap')
    }
  })

  app.delete('/v1/me/recap/:year/share', write(), async (request: any, reply: any) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const year = parseRecapYearParam((request.params as {year: string}).year, new Date())
      return reply.send(successEnvelope(await recap.revokeShare(auth.accountId, year, auth.actorId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to unshare your recap')
    }
  })

  app.get('/v1/recap/share/:shareToken', read(), async (request: any, reply: any) => {
    try {
      const shareToken = (request.params as {shareToken: string}).shareToken
      return reply.send(successEnvelope(await recap.getSharedRecap(shareToken), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load this shared recap')
    }
  })
}
