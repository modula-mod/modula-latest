import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MolibooInventoryService} from '../domains/moliboo-inventory/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set(['VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN'])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  if (publicCode === 'SERVER_ERROR') reply.log?.error?.({err: error}, fallback)
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const idempotencyKey = {type: 'string', minLength: 8, maxLength: 160, pattern: '^[A-Za-z0-9._:-]+$'}

/**
 * I1 Moliboo inventory and scrolls. Account-keyed and server-authoritative:
 * definitions and effects come from the server catalogue, quantities are
 * never accepted from a client, every use is idempotent, and the safety
 * rename is always free and never item-gated. No payments, no currency.
 * Earned scrolls (first milestone, Genesis anniversaries) settle inside
 * the inventory read and scroll use; the only grant ROUTE is the explicit
 * admin grant (docs/moliboo/INVENTORY-I1.md).
 */
export async function registerMolibooInventoryRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  _config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const inventory = new MolibooInventoryService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const handle = (
    cap: 'social:read' | 'profile:customize' | 'admin:ops',
    fallback: string,
    fn: (accountId: string, request: any) => Promise<unknown>,
    status = 200,
  ) =>
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, cap)
      if (!auth) return
      try {
        return reply.code(status).send(successEnvelope(await fn(auth.accountId, request), request.id))
      } catch (error) {
        return mapError(reply, error, request.id, fallback)
      }
    }

  app.get('/v1/me/moliboo/inventory', read(), handle('social:read', 'Unable to load your inventory', accountId =>
    inventory.inventory(accountId)))

  app.get('/v1/me/moliboo/inventory/ledger', read(), handle('social:read', 'Unable to load your inventory history', accountId =>
    inventory.ledger(accountId)))

  app.get('/v1/me/moliboo/name-history', read(), handle('social:read', 'Unable to load name history', accountId =>
    inventory.nameHistory(accountId)))

  // Use one scroll. The body carries the idempotency key and the effect
  // input (today: the new name) -- never an effect, never a quantity.
  app.post('/v1/me/moliboo/inventory/items/:itemId/use', write({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['itemId'],
        properties: {itemId: {type: 'string', minLength: 1, maxLength: 160, pattern: '^[A-Za-z0-9._-]+$'}},
      },
      body: {
        type: 'object', additionalProperties: false, required: ['idempotencyKey'],
        properties: {idempotencyKey, name: {type: 'string', minLength: 1, maxLength: 80}},
      },
    },
  }), handle('profile:customize', 'Unable to use that scroll', (accountId, request) =>
    inventory.useItem(accountId, (request.params as {itemId: string}).itemId, request.body ?? {})))

  app.post('/v1/me/moliboo/inventory/ledger/:ledgerId/undo', write({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['ledgerId'],
        properties: {ledgerId: {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}},
      },
      body: {
        type: 'object', additionalProperties: false, required: ['idempotencyKey'],
        properties: {idempotencyKey},
      },
    },
  }), handle('profile:customize', 'Unable to undo that scroll use', (accountId, request) =>
    inventory.undoUse(accountId, (request.params as {ledgerId: string}).ledgerId, request.body ?? {})))

  // "I need to change this name": always free, never item-gated, no reason
  // demanded. Earlier private name history is purged by the service.
  app.post('/v1/me/moliboo/name/safety-rename', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['name'],
        properties: {name: {type: 'string', minLength: 1, maxLength: 80}},
      },
    },
  }), handle('profile:customize', 'Unable to rename your Moliboo', (accountId, request) =>
    inventory.safetyRename(accountId, (request.body as any)?.name)))

  // Explicit operator grant. The source is fixed server-side; the caller
  // supplies the source reference and the idempotency key for the event.
  app.post('/v1/admin/moliboo/inventory/grants', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        required: ['accountId', 'itemId', 'sourceRef', 'idempotencyKey'],
        properties: {
          accountId: {type: 'string', minLength: 1, maxLength: 160},
          itemId: {type: 'string', minLength: 1, maxLength: 160},
          quantity: {type: 'integer', minimum: 1, maximum: 100},
          sourceRef: {type: 'string', minLength: 1, maxLength: 300},
          idempotencyKey,
        },
      },
    },
  }), handle('admin:ops', 'Unable to grant that item', (_accountId, request) => {
    const body = request.body as any
    return inventory.grant({
      accountId: body.accountId,
      itemId: body.itemId,
      quantity: body.quantity,
      source: 'admin_grant',
      sourceRef: body.sourceRef,
      idempotencyKey: body.idempotencyKey,
    })
  }, 201))
}
