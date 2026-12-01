import {ImapFlow} from 'imapflow'

/**
 * The IMAP side of inbound mail (DESIGN.md §2). The poller talks only to
 * the `InboundImapClient` interface, so tests inject a stand-in; production
 * uses the ImapFlow implementation below.
 *
 * Read-only by construction: the client only ever SELECTs INBOX and fetches
 * with `source: true`, which imapflow implements as `BODY.PEEK[]` — the
 * poller never deletes, moves, or flags mail on the server and never sets
 * `\Seen`. The worker's In-Mail copy is a read projection; the server is
 * the source of truth.
 */

export type ImapFetchMessage = {
  uid: number
  source: Buffer
}

export type InboxStatus = {
  uidvalidity: number
  /** Next UID the server will assign (null when the mailbox is empty/unknown). */
  uidNext: number | null
}

export interface InboundImapClient {
  connect(): Promise<void>
  /** SELECT INBOX; the returned UIDVALIDITY is the cursor's validity epoch. */
  openInbox(): Promise<InboxStatus>
  /** Messages with UID greater than `uid`, oldest first, at most `limit`. */
  fetchAfter(uid: number, limit: number): Promise<ImapFetchMessage[]>
  /** The most recent `limit` messages by UID, oldest first (first-poll bound). */
  fetchRecent(limit: number): Promise<ImapFetchMessage[]>
  logout(): Promise<void>
}

/** Authentication failure: permanent for this tick (DESIGN.md §2). */
export class ImapAuthenticationError extends Error {
  readonly code = 'MAIL_IMAP_AUTHENTICATION_FAILED' as const
  constructor(message: string) {
    super(message)
    this.name = 'ImapAuthenticationError'
  }
}

/** Network/TLS/timeout and every other IMAP failure: transient, retried. */
export class ImapTransientError extends Error {
  readonly code = 'MAIL_IMAP_TRANSIENT_FAILURE' as const
  constructor(message: string) {
    super(message)
    this.name = 'ImapTransientError'
  }
}

const AUTH_PATTERNS = [
  /AUTHENTICATIONFAILED/i,
  /authentication failed/i,
  /invalid credentials/i,
  /login (failed|incorrect|denied)/i,
  /bad (username|password)/i,
  /\[AUTHENTICATIONFAILED\]/i,
]

export function isImapAuthenticationError(error: unknown): boolean {
  if (error instanceof ImapAuthenticationError) return true
  if (!error || typeof error !== 'object') return false
  const record = error as {code?: unknown; responseCode?: unknown; message?: unknown}
  const code = typeof record.code === 'string' ? record.code : ''
  const responseCode = typeof record.responseCode === 'string' ? record.responseCode : ''
  const message = error instanceof Error ? error.message : typeof record.message === 'string' ? record.message : ''
  if (code.toUpperCase() === 'AUTHENTICATIONFAILED' || responseCode.toUpperCase() === 'AUTHENTICATIONFAILED') return true
  return AUTH_PATTERNS.some(pattern => pattern.test(message))
}

/** Classifies a raw IMAP failure without ever including a credential. */
export function classifyImapError(error: unknown): ImapAuthenticationError | ImapTransientError {
  const message = error instanceof Error ? error.message : String(error)
  if (isImapAuthenticationError(error)) return new ImapAuthenticationError(redactImapMessage(message))
  return new ImapTransientError(redactImapMessage(message))
}

function redactImapMessage(message: string): string {
  return message
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[address]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .slice(0, 500)
}

export type ImapFlowClientOptions = {
  host: string
  port: number
  username: string
  /** Plaintext password (held as a string only inside this client; the caller zeroes its Buffer). */
  password: string
}

export function createImapFlowClient(options: ImapFlowClientOptions): InboundImapClient {
  const client = new ImapFlow({
    host: options.host,
    port: options.port,
    secure: true,
    auth: {user: options.username, pass: options.password},
    logger: false,
    tls: {rejectUnauthorized: true, servername: options.host},
  })

  const wrap = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation()
    } catch (error) {
      throw classifyImapError(error)
    }
  }

  return {
    async connect(): Promise<void> {
      await wrap(() => client.connect())
    },

    async openInbox(): Promise<InboxStatus> {
      const mailbox = await wrap(() => client.mailboxOpen('INBOX'))
      // imapflow 2.x types UIDVALIDITY as a bigint; the sync state stores it
      // as a Postgres BIGINT, which Kysely surfaces as a number.
      return {uidvalidity: Number(mailbox.uidValidity), uidNext: mailbox.uidNext ?? null}
    },

    async fetchAfter(uid: number, limit: number): Promise<ImapFetchMessage[]> {
      const messages: ImapFetchMessage[] = []
      await wrap(async () => {
        for await (const message of client.fetch(`${uid + 1}:*`, {uid: true, source: true})) {
          if (typeof message.uid !== 'number' || !message.source) continue
          messages.push({uid: message.uid, source: message.source})
          if (messages.length >= limit) break
        }
      })
      messages.sort((a, b) => a.uid - b.uid)
      return messages
    },

    async fetchRecent(limit: number): Promise<ImapFetchMessage[]> {
      const status = await wrap(() => client.status('INBOX', {uidNext: true}))
      const uidNext = status && typeof status.uidNext === 'number' ? status.uidNext : null
      if (uidNext === null || uidNext <= 1) return []
      const fromUid = Math.max(1, uidNext - limit)
      const messages: ImapFetchMessage[] = []
      await wrap(async () => {
        for await (const message of client.fetch(`${fromUid}:*`, {uid: true, source: true})) {
          if (typeof message.uid !== 'number' || !message.source) continue
          messages.push({uid: message.uid, source: message.source})
        }
      })
      messages.sort((a, b) => a.uid - b.uid)
      return messages.slice(-limit)
    },

    async logout(): Promise<void> {
      try {
        await client.logout()
      } catch {
        // Logout is best-effort: a failed logout must not fail the poll.
      }
    },
  }
}
