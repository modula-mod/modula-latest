import {sendNotification} from 'web-push'

/**
 * Web Push (W3C Push API, VAPID RFC 8291/8292) sender for the worker's push
 * pass. The same push_deliveries queue that feeds APNs feeds this sender;
 * the pass decides per row which channels deliver.
 *
 * The VAPID private key is read from the environment only (never the repo):
 *   MODULA_WEBPUSH_VAPID_SUBJECT   e.g. mailto:andrei@modula.digital
 *   MODULA_WEBPUSH_VAPID_PUBLIC_KEY  base64url P-256 public key
 *   MODULA_WEBPUSH_VAPID_PRIVATE_KEY base64url P-256 private key
 * When any of the three is missing the sender is not constructed and Web
 * Push delivery is skipped (APNs is unaffected).
 */

export interface WebPushConfig {
  subject: string
  publicKey: string
  privateKey: string
}

export function loadWebPushConfig(env: Record<string, string | undefined> = process.env): WebPushConfig | null {
  const subject = env.MODULA_WEBPUSH_VAPID_SUBJECT
  const publicKey = env.MODULA_WEBPUSH_VAPID_PUBLIC_KEY
  const privateKey = env.MODULA_WEBPUSH_VAPID_PRIVATE_KEY
  if (!subject || !publicKey || !privateKey) return null
  return {subject, publicKey, privateKey}
}

export interface WebPushSubscription {
  endpoint: string
  p256dh: string
  auth: string
}

export interface WebPushSendRequest {
  subscription: WebPushSubscription
  /** Plain JSON payload; encrypted with the subscription keys before send. */
  payload: Record<string, unknown>
  /** Seconds the push service may retain the message (default 7 days). */
  ttlSeconds?: number
  /** Collapse key: a newer message with the same topic replaces an older one. */
  topic?: string
}

export interface WebPushSendResult {
  status: number
  reason?: string
}

export type WebPushOutcome = 'sent' | 'gone' | 'retry' | 'rejected'

/**
 * Classify a push-service response the way the APNs classifier does:
 *  - 201 (created) is the success code for the Push API; 200 is accepted too.
 *  - 404/410 means the subscription is gone — disable it, never retry.
 *  - 429/5xx/network failure is retryable.
 *  - Anything else (e.g. 400/401/413) is rejected, not retryable.
 */
export function classifyWebPushResponse(result: WebPushSendResult): WebPushOutcome {
  if (result.status === 201 || result.status === 200) return 'sent'
  if (result.status === 404 || result.status === 410) return 'gone'
  if (result.status === 429 || result.status >= 500 || result.status === 0) return 'retry'
  return 'rejected'
}

export class WebPushSender {
  private readonly config: WebPushConfig

  constructor(config: WebPushConfig) {
    this.config = config
  }

  async send(request: WebPushSendRequest): Promise<WebPushSendResult> {
    try {
      const response = await sendNotification(
        {
          endpoint: request.subscription.endpoint,
          keys: {p256dh: request.subscription.p256dh, auth: request.subscription.auth},
        },
        JSON.stringify(request.payload),
        {
          vapidDetails: {
            subject: this.config.subject,
            publicKey: this.config.publicKey,
            privateKey: this.config.privateKey,
          },
          TTL: request.ttlSeconds ?? 7 * 24 * 60 * 60,
          topic: request.topic,
          urgency: 'normal',
        },
      )
      return {status: response.statusCode}
    } catch (error) {
      const status = typeof (error as {statusCode?: unknown}).statusCode === 'number'
        ? (error as {statusCode: number}).statusCode
        : 0
      const reason = error instanceof Error ? error.message : undefined
      return {status, reason}
    }
  }

  // No persistent connections to close (the library POSTs per message).
  close(): void {}
}
