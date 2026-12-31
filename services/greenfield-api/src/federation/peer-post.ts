import {
  ACK_TIMEOUT_MS,
  DELIVERY_RESPONSE_MAX_BYTES,
  FEDERATION_INBOX_PATH,
  TRANSPORT_NONCE_HEADER,
  type ResolvedPeer,
} from '@modula/greenfield-federation-delivery'
import {assertSafeHttpsUrl, safeFetch} from '../security/ssrf.js'

/**
 * Peer POST adapter (GF-D05-01, decision D05-1).
 *
 * The delivery engine is transport-agnostic: it calls the injected
 * `postFrame` function. This is the production adapter, built on the
 * existing SSRF module:
 *
 * - Production peers: HTTPS only, hostname resolved and checked against
 *   private/loopback/link-local ranges BEFORE connecting
 *   (`assertSafeHttpsUrl`), no redirects, response capped at 64 KiB.
 *   A peer-supplied URL is never fetched without allow-listing, scheme
 *   restriction and size/time limits.
 * - Local-proof peers (verified manifest with `local_proof: true` and a
 *   null `tls_fingerprint`): loopback `http://127.0.0.1:<port>` only,
 *   via plain fetch. This is an explicit code path the proof enables —
 *   the exception applies ONLY to a peer whose verified manifest carries
 *   `local_proof: true`. A certified node may never receive loopback
 *   delivery, and a `local_proof` peer may never be treated as certified
 *   (enforced by resolvePeer, not here). It is not a hole in `safeFetch`:
 *   `safeFetch` itself is never called with a loopback URL. The proof
 *   exception is scheme/host only: the response carries the same 64 KiB
 *   cap as production, enforced while streaming, so a broken or hostile
 *   proof peer cannot make the sender buffer an unbounded ack.
 */

export type PostFrameResult = {status: number; body: Buffer}
export type PostFrame = (peer: ResolvedPeer, body: string, transportNonce: string) => Promise<PostFrameResult>

function inboxUrl(peer: ResolvedPeer): string {
  const base = peer.apiBaseUrl.replace(/\/+$/, '')
  return `${base}${FEDERATION_INBOX_PATH}`
}

/**
 * Read a local-proof response under the production response cap. The
 * declared length is refused up front when present, and the stream is
 * cancelled the moment the bytes actually received cross the cap, so a
 * chunked or length-lying peer is bounded by what it sends, not by what
 * it claims. Exactly the cap is accepted, matching safeFetch.
 */
async function readBoundedResponse(response: Response, nodeId: string): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > DELIVERY_RESPONSE_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(
      `Local-proof peer ${nodeId} response exceeds ${DELIVERY_RESPONSE_MAX_BYTES} bytes`,
    )
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > DELIVERY_RESPONSE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new Error(
        `Local-proof peer ${nodeId} response exceeds ${DELIVERY_RESPONSE_MAX_BYTES} bytes`,
      )
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks, total)
}

export function createSafePeerPost(): PostFrame {
  return async (peer, body, transportNonce) => {
    const url = inboxUrl(peer)
    if (peer.localProof) {
      const parsed = new URL(url)
      if (
        parsed.protocol !== 'http:' ||
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
      ) {
        throw new Error(
          `Local-proof peer ${peer.nodeId} must use a loopback http api_base_url, got ${peer.apiBaseUrl}`,
        )
      }
      const response = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json', [TRANSPORT_NONCE_HEADER]: transportNonce},
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
      })
      return {status: response.status, body: await readBoundedResponse(response, peer.nodeId)}
    }
    // Production path: SSRF enforcement first (throws SsrfBlockedError
    // before any fetch for private/loopback targets).
    await assertSafeHttpsUrl(url)
    const result = await safeFetch(url, {
      method: 'POST',
      headers: {'content-type': 'application/json', [TRANSPORT_NONCE_HEADER]: transportNonce},
      body,
      timeoutMs: ACK_TIMEOUT_MS,
      maxRedirects: 0,
      maxResponseBytes: DELIVERY_RESPONSE_MAX_BYTES,
      allowedContentTypes: ['application/json'],
    })
    return {status: result.status, body: result.body}
  }
}
