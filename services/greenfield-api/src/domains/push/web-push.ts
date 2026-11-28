import {randomUUID} from 'node:crypto'
import type {ModulaDb} from '../../database/client.js'

export interface WebPushSubscriptionInput {
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
  userAgent?: string
}

export interface WebPushSubscriptionDto {
  id: string
  endpoint: string
  userAgent: string | null
  createdAt: string
  lastUsedAt: string | null
}

function isBase64Url(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)
}

function decodeKeyBytes(value: string): number {
  return Buffer.from(value, 'base64url').length
}

function validationError(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

/**
 * Validate a browser PushSubscription as sent by the client. The endpoint
 * must be an HTTPS push-service URL; p256dh is the 65-byte uncompressed
 * P-256 public key and auth is the 16-byte secret, both base64url-encoded
 * (RFC 8291 §3.4). Throws a VALIDATION_FAILED error on bad input.
 */
export function validateWebPushSubscription(input: unknown): WebPushSubscriptionInput {
  if (!input || typeof input !== 'object') throw validationError('subscription is required')
  const record = input as Record<string, unknown>
  const endpoint = record.endpoint
  if (typeof endpoint !== 'string' || endpoint.length < 1 || endpoint.length > 2000 || !endpoint.startsWith('https://')) {
    throw validationError('endpoint must be an https URL')
  }
  const keys = record.keys
  if (!keys || typeof keys !== 'object') throw validationError('keys.p256dh and keys.auth are required')
  const keysRecord = keys as Record<string, unknown>
  if (!isBase64Url(keysRecord.p256dh) || decodeKeyBytes(keysRecord.p256dh) !== 65) {
    throw validationError('keys.p256dh must be a base64url-encoded 65-byte public key')
  }
  if (!isBase64Url(keysRecord.auth) || decodeKeyBytes(keysRecord.auth) !== 16) {
    throw validationError('keys.auth must be a base64url-encoded 16-byte secret')
  }
  const userAgent = record.userAgent
  if (userAgent !== undefined && (typeof userAgent !== 'string' || userAgent.length > 512)) {
    throw validationError('userAgent must be a string of at most 512 characters')
  }
  return {
    endpoint,
    keys: {p256dh: keysRecord.p256dh, auth: keysRecord.auth},
    ...(userAgent === undefined ? {} : {userAgent}),
  }
}

function toDto(row: {
  id: string
  endpoint: string
  user_agent: string | null
  created_at: Date
  last_used_at: Date | null
}): WebPushSubscriptionDto {
  return {
    id: row.id,
    endpoint: row.endpoint,
    userAgent: row.user_agent,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  }
}

export class WebPushSubscriptionService {
  constructor(private readonly db: ModulaDb) {}

  /**
   * Create (or re-enable) a subscription. The endpoint is the natural key:
   * a browser re-subscribing after an unsubscribe, or the same browser
   * signing in as a different account, re-assigns the row to the latest
   * account and clears the disabled state — the same rule as APNs device
   * tokens, because a browser endpoint belongs to one browser at a time.
   * Keys are stored; they are never returned by the API.
   */
  async subscribe(
    auth: {accountId: string; actorId: string},
    input: WebPushSubscriptionInput,
  ): Promise<WebPushSubscriptionDto> {
    const row = await this.db
      .insertInto('web_push_subscriptions')
      .values({
        id: randomUUID(),
        account_id: auth.accountId,
        actor_id: auth.actorId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        user_agent: input.userAgent ?? null,
        created_at: new Date(),
        updated_at: new Date(),
        disabled_at: null,
        disabled_reason: null,
      })
      .onConflict(oc =>
        oc.column('endpoint').doUpdateSet({
          account_id: auth.accountId,
          actor_id: auth.actorId,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          user_agent: input.userAgent ?? null,
          updated_at: new Date(),
          disabled_at: null,
          disabled_reason: null,
        }),
      )
      .returning(['id', 'endpoint', 'user_agent', 'created_at', 'last_used_at'])
      .executeTakeFirstOrThrow()
    return toDto(row)
  }

  async list(actorId: string): Promise<WebPushSubscriptionDto[]> {
    const rows = await this.db
      .selectFrom('web_push_subscriptions')
      .select(['id', 'endpoint', 'user_agent', 'created_at', 'last_used_at'])
      .where('actor_id', '=', actorId)
      .where('disabled_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute()
    return rows.map(toDto)
  }

  /**
   * Disable one subscription (the user unsubscribed in the browser). The
   * row is kept so a later re-subscribe re-enables the same endpoint.
   * Returns true when an active subscription was disabled.
   */
  async unsubscribe(actorId: string, endpoint: string): Promise<boolean> {
    const updated = await this.db
      .updateTable('web_push_subscriptions')
      .set({disabled_at: new Date(), disabled_reason: 'unsubscribed', updated_at: new Date()})
      .where('actor_id', '=', actorId)
      .where('endpoint', '=', endpoint)
      .where('disabled_at', 'is', null)
      .executeTakeFirst()
    return updated.numUpdatedRows > 0n
  }
}
