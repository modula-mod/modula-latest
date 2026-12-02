import {createConnection} from 'node:net'
import type {WorkerConfig} from '../config.js'

/**
 * Worker startup connectivity probe for the mail transports (mail
 * hardening step 1).
 *
 * The worker used to sit silent for 90+ minutes behind poll backoff when
 * the mail host was unreachable (e.g. while fail2ban had the worker
 * banned): polls and sends just timed out, one job at a time. Probing
 * IMAP + SMTP with a plain TCP connect at startup makes a transport
 * outage loud within seconds — the worker refuses to start and the
 * failure is in the startup log, not buried in job timeouts.
 *
 * The probe opens a bare TCP connection. It never sends credentials and
 * never authenticates, so no secret can leak into its logs; failures
 * carry only the endpoint (host:port) and the Node error code.
 */

/** Short TCP-connect timeout for the probe: fail fast, never hang boot. */
export const MAIL_TRANSPORT_PROBE_TIMEOUT_MS = 5_000

export type MailTransportProbeEndpointKind = 'imap' | 'smtp'

export type MailTransportProbeEndpoint = {
  kind: MailTransportProbeEndpointKind
  host: string
  port: number
  latencyMs: number
}

export type MailTransportProbeResult =
  | {skipped: true}
  | {skipped: false; imap: MailTransportProbeEndpoint; smtp: MailTransportProbeEndpoint}

export type MailTransportProbeFailure = {
  kind: MailTransportProbeEndpointKind
  host: string
  port: number
  /** Node error code (ECONNREFUSED, ETIMEDOUT, ENOTFOUND, …). */
  code: string
  message: string
}

export class MailTransportProbeError extends Error {
  constructor(readonly failures: MailTransportProbeFailure[]) {
    super(
      `mail transport unreachable: ${failures.map(f => `${f.kind} ${f.host}:${f.port} (${f.code})`).join(', ')}`,
    )
    this.name = 'MailTransportProbeError'
  }
}

/** Test seam: a TCP connect that resolves with the connect latency. */
export type MailTransportProbeConnect = (host: string, port: number, timeoutMs: number) => Promise<number>

/** Plain TCP connect with its own socket timeout, so a blackholed endpoint cannot leak a live socket. */
export function tcpConnect(host: string, port: number, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const socket = createConnection({host, port})
    const fail = (error: Error): void => {
      socket.destroy()
      reject(error)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      const latencyMs = Date.now() - startedAt
      socket.destroy()
      resolve(latencyMs)
    })
    socket.once('timeout', () =>
      fail(
        Object.assign(new Error(`TCP connect to ${host}:${port} timed out after ${timeoutMs} ms`), {
          code: 'ETIMEDOUT',
        }),
      ),
    )
    socket.once('error', fail)
  })
}

function timeoutError(host: string, port: number, timeoutMs: number): Error {
  return Object.assign(new Error(`TCP connect to ${host}:${port} timed out after ${timeoutMs} ms`), {
    code: 'ETIMEDOUT',
  })
}

/** Resolves/rejects with `promise`, unless `timeoutMs` passes first. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function toFailure(
  kind: MailTransportProbeEndpointKind,
  host: string,
  port: number,
  error: unknown,
): MailTransportProbeFailure {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const code = typeof record.code === 'string' ? record.code : 'UNKNOWN'
  const message = error instanceof Error ? error.message : String(error)
  return {kind, host, port, code, message: message.slice(0, 200)}
}

/**
 * Probe the configured mail transports. Returns `{skipped: true}` when
 * mail is disabled — a disabled worker must never be blocked by mail
 * reachability. Otherwise both endpoints are probed (IMAP first, then
 * SMTP) and any unreachable endpoint fails the whole probe: a worker
 * that cannot reach its mail host must not start and then fail jobs
 * quietly. Throws {@link MailTransportProbeError} listing every failed
 * endpoint.
 */
export async function probeMailTransport(
  config: Pick<WorkerConfig, 'mailTransport' | 'mailImapHost' | 'mailImapPort' | 'smtpHost' | 'smtpPort'>,
  deps: {connect?: MailTransportProbeConnect; timeoutMs?: number} = {},
): Promise<MailTransportProbeResult> {
  if (config.mailTransport === 'disabled') return {skipped: true}
  const timeoutMs = deps.timeoutMs ?? MAIL_TRANSPORT_PROBE_TIMEOUT_MS
  const connect = deps.connect ?? tcpConnect
  const endpoints: Array<{kind: MailTransportProbeEndpointKind; host: string; port: number}> = [
    {kind: 'imap', host: config.mailImapHost, port: config.mailImapPort},
    {kind: 'smtp', host: config.smtpHost, port: config.smtpPort},
  ]
  const failures: MailTransportProbeFailure[] = []
  const reached: Partial<Record<MailTransportProbeEndpointKind, MailTransportProbeEndpoint>> = {}
  for (const endpoint of endpoints) {
    try {
      const latencyMs = await withTimeout(
        connect(endpoint.host, endpoint.port, timeoutMs),
        timeoutMs,
        () => timeoutError(endpoint.host, endpoint.port, timeoutMs),
      )
      reached[endpoint.kind] = {...endpoint, latencyMs}
    } catch (error) {
      failures.push(toFailure(endpoint.kind, endpoint.host, endpoint.port, error))
    }
  }
  if (failures.length > 0) throw new MailTransportProbeError(failures)
  return {
    skipped: false,
    // Both endpoints reached here — the failure branch above throws otherwise.
    imap: reached.imap as MailTransportProbeEndpoint,
    smtp: reached.smtp as MailTransportProbeEndpoint,
  }
}
