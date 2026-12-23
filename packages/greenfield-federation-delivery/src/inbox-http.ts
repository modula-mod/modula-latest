import type {IncomingMessage, ServerResponse} from 'node:http'
import {FEDERATION_INBOX_PATH, TRANSPORT_NONCE_HEADER} from './frame.js'
import type {FederationInboxHandler} from './inbox-handler.js'
import {FEDERATION_NODE_MAX_ENVELOPE_BYTES} from './node-identity.js'

/**
 * Bounded HTTP edge for the unmounted federation inbox (2026-12-15).
 *
 * The seam handler (inbox-handler.ts) checks size before parsing, but it
 * receives a Buffer: whoever assembled that Buffer decided how much memory
 * an unauthenticated caller could make this node hold. The two-Child proof
 * harness concatenated every chunk without a bound, and
 * docs/node/07-runtime-seam.md names an edge body limit as a mount blocker.
 * This adapter is that bound, framework-free so the proof and a future
 * mount run the same code instead of two lookalikes:
 *
 * 1. Exact route only: POST FEDERATION_INBOX_PATH, no query string.
 * 2. A declared Content-Length above the cap refuses before any body byte
 *    is read; a non-canonical one (duplicate, signed, padded) is malformed
 *    rather than guessed at.
 * 3. Chunked bodies are counted as they arrive and never stored past the
 *    cap: the chunk that crosses it settles the verdict at once, so the
 *    caller gets the same 413 OVERSIZED the seam would have sent without
 *    this node draining (or timing out on) the rest of a body that can
 *    never be accepted.
 * 4. The whole body must arrive inside one deadline, so a slow trickle
 *    cannot hold the connection (and its bounded buffer) indefinitely.
 *    BODY_TIMEOUT is a retryable wire reason, not a verdict on the envelope.
 * 5. Only a complete, in-cap body reaches the seam handler, with exactly
 *    the two headers it asks for. Handler failures answer a generic 500;
 *    internal error text never reaches an unauthenticated caller.
 *
 * Still NOT MOUNTED, and this does not claim the remaining blockers: there
 * is no unauthenticated rate limit in front of peer-resolution crypto (the
 * per-peer quota inside the store starts only once a peer is resolved), no
 * TLS, no principals, no numbered federation migration. A Fastify mount
 * must either delegate the raw request here or reproduce these bounds and
 * prove them again; a framework body parser with its own limit is not this.
 */

/** Whole-body deadline. Acks allow 10s end to end (ACK_TIMEOUT_MS); the body gets half. */
export const FEDERATION_INBOX_BODY_TIMEOUT_MS = 5_000

const CONTENT_LENGTH_PATTERN = /^(0|[1-9][0-9]*)$/

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(JSON.stringify(body))
}

function reject(
  res: ServerResponse,
  status: number,
  reason: string,
  detail: string,
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, {reason, detail}, headers)
}

/** Refuse before reading a body, then close: the caller may never send it. */
function refuseUnread(req: IncomingMessage, res: ServerResponse, status: number, reason: string, detail: string, headers: Record<string, string> = {}): void {
  reject(res, status, reason, detail, {connection: 'close', ...headers})
  // Orderly end, never destroy: destroying the socket as the response
  // finishes can lose the refusal itself (the caller sees a hang-up,
  // which reads as a server fault, not a refusal).
  res.on('finish', () => req.socket.end())
}

type BodyOutcome =
  | {kind: 'complete'; rawBody: Buffer}
  | {kind: 'oversized'}
  | {kind: 'timeout'}
  | {kind: 'aborted'}

/**
 * Read at most `maxBytes` of body. The first chunk past the cap is
 * dropped with everything stored and settles the read as oversized
 * immediately, so peak memory is the cap plus one network chunk and an
 * unfinished oversized body holds the connection for neither its own
 * duration nor the whole-body deadline.
 */
function readBoundedBody(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<BodyOutcome> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let stored = 0
    let settled = false
    const finish = (outcome: BodyOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAborted)
      req.off('error', onAborted)
      resolve(outcome)
    }
    const onData = (chunk: Buffer) => {
      if (stored + chunk.length > maxBytes) {
        chunks.length = 0
        finish({kind: 'oversized'})
        return
      }
      chunks.push(chunk)
      stored += chunk.length
    }
    const onEnd = () => finish({kind: 'complete', rawBody: Buffer.concat(chunks)})
    const onAborted = () => finish({kind: 'aborted'})
    const timer = setTimeout(() => finish({kind: 'timeout'}), timeoutMs)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onAborted)
    req.on('error', onAborted)
  })
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return typeof value === 'string' ? value : undefined
}

export function createFederationInboxHttpHandler(input: {
  handler: FederationInboxHandler
  /** The cap this node's own verified manifest advertises. */
  maxEnvelopeBytes: number
  bodyTimeoutMs?: number
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const {maxEnvelopeBytes} = input
  if (
    !Number.isSafeInteger(maxEnvelopeBytes) ||
    maxEnvelopeBytes <= 0 ||
    maxEnvelopeBytes > FEDERATION_NODE_MAX_ENVELOPE_BYTES
  ) {
    throw new RangeError(
      `maxEnvelopeBytes must be a positive integer no greater than ${FEDERATION_NODE_MAX_ENVELOPE_BYTES}`,
    )
  }
  const bodyTimeoutMs = input.bodyTimeoutMs ?? FEDERATION_INBOX_BODY_TIMEOUT_MS
  // The upper bound is Node's timer limit, not a policy choice:
  // setTimeout turns anything past 2^31-1 ms into 1 ms
  // (TimeoutOverflowWarning), so accepting it here would silently
  // turn a generous deadline into refusing essentially every body.
  if (!Number.isFinite(bodyTimeoutMs) || bodyTimeoutMs <= 0 || bodyTimeoutMs > 2_147_483_647) {
    throw new RangeError('bodyTimeoutMs must be finite, positive and no greater than 2147483647')
  }
  return async (req, res) => {
    if (req.url !== FEDERATION_INBOX_PATH) {
      return refuseUnread(req, res, 404, 'NOT_FOUND', 'unknown route')
    }
    if (req.method !== 'POST') {
      return refuseUnread(req, res, 405, 'METHOD_NOT_ALLOWED', 'federation delivery is POST', {allow: 'POST'})
    }
    const declared = req.headers['content-length']
    if (declared !== undefined) {
      if (typeof declared !== 'string' || !CONTENT_LENGTH_PATTERN.test(declared)) {
        return refuseUnread(req, res, 400, 'MALFORMED', 'Content-Length must be one canonical non-negative integer')
      }
      // Compare without Number(): a length past 2^53 must refuse as
      // oversized, not round into something that looks in-cap.
      if (BigInt(declared) > BigInt(maxEnvelopeBytes)) {
        return refuseUnread(req, res, 413, 'OVERSIZED', `Frame declares ${declared} bytes; this node advertises a maximum of ${maxEnvelopeBytes}`)
      }
    }
    const body = await readBoundedBody(req, maxEnvelopeBytes, bodyTimeoutMs)
    if (body.kind === 'aborted') {
      res.destroy()
      return
    }
    if (body.kind === 'timeout') {
      refuseUnread(req, res, 408, 'BODY_TIMEOUT', 'Frame body did not arrive inside the deadline; retry')
      return
    }
    if (body.kind === 'oversized') {
      // The body may still be arriving; refuse and close rather than
      // leaving the rest of it to be read as the next request.
      refuseUnread(req, res, 413, 'OVERSIZED', `Frame exceeds the ${maxEnvelopeBytes} bytes this node advertises`)
      return
    }
    let response
    try {
      response = await input.handler({
        rawBody: body.rawBody,
        contentType: singleHeader(req, 'content-type'),
        transportNonceHeader: singleHeader(req, TRANSPORT_NONCE_HEADER),
      })
    } catch {
      return reject(res, 500, 'INTERNAL', 'Inbox handler failed on this node; retry')
    }
    sendJson(res, response.status, response.body)
  }
}
