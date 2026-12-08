import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {AccountExportService} from '../domains/account-export/service.js'
import {requireCapability} from '../security/auth-context.js'
import {requireStepUp} from '../auth/step-up/http.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

/**
 * ACCOUNT-EXPORT-01. One read-only endpoint: the requesting account's own
 * data as a structured JSON export, generated on demand. Data only:
 * nothing is sent, pushed or emailed, nothing is written, and no
 * background job is created. Everything is scoped to the requesting
 * account; another account's data is never visible here.
 *
 * The payload is `modula.account-export.v1`: the account, its profiles,
 * posts, comments, engagements, social graph, conversation/message
 * metadata (never bodies), saved items, module installations and
 * settings, its Moliboo, preferences, attachments, drafts, record
 * references, commerce, support cases, security events and Nodus backup
 * metadata — with per-section counts and truncation flags. Secrets,
 * password hashes, tokens, signing keys, device push tokens, the
 * Moliboo DNA seed, certificate signatures, module secrets, record
 * data payloads, attachment storage keys, message bodies and backup
 * ciphertext are never included.
 *
 * GET /v1/me/export — requires step-up authentication (`account_export`
 * policy in auth/step-up/policy.ts); a plain session receives
 * STEP_UP_REQUIRED.
 */
export async function registerAccountExportRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>},
): Promise<void> {
  const accountExport = new AccountExportService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})

  app.get('/v1/me/export', read(), async (request: any, reply: any) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    // M3: the export carries security events, commerce and message metadata,
    // so the default session scope is not enough. Require the existing
    // `account_export` step-up policy (strong, recent authentication:
    // passkey, or password + TOTP) exactly like revoke-all-sessions, TOTP
    // and passkey management do. A session without it gets the honest
    // client-facing STEP_UP_REQUIRED error, never the export.
    if (!requireStepUp('account_export', auth, reply, request.id)) return
    try {
      const exported = await accountExport.getAccountExport(auth.accountId)
      const filename = `modula-export-${exported.account.primaryHandle}-${exported.exportedAt.slice(0, 10)}.json`
      return reply
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .send(successEnvelope(exported, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to export your account data')
    }
  })
}
