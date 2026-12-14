import {Readable} from 'node:stream'
import type {FastifyReply} from 'fastify'
import type {StoredAttachmentFile} from '../domains/attachments/service.js'

export function applyBrowserVisibleMediaHeaders(reply: FastifyReply): FastifyReply {
  return reply
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cross-Origin-Resource-Policy', 'same-site')
}

export function sendBrowserVisibleMedia(reply: FastifyReply, contentType: string, bytes: Buffer) {
  return applyBrowserVisibleMediaHeaders(reply).type(contentType).send(bytes)
}

/**
 * Playback rate limit for media bytes, deliberately separate from the
 * 60/minute feed limit. One reel is many requests — AVPlayer probes
 * `bytes=0-1`, reads the tail for a `moov` atom stored at the end, then
 * streams and seeks in ranges, plus a poster — and a person scrolling
 * Reels, or a household behind one NAT address, blows through a feed-sized
 * bucket in well under a minute and gets 429s mid-playback. 600/minute is
 * ten media requests a second per IP: ample for playback, still a bound.
 * @fastify/rate-limit keeps a child store per route, so content, thumbnail
 * and preview each get their own bucket and none of them drains the feed's.
 */
export const MEDIA_CONTENT_RATE_LIMIT = {max: 600, timeWindow: '1 minute'} as const

export type ByteRange = {start: number; end: number}

export type ByteRangeDecision =
  /** No Range, an unknown unit, or a multi-range set: serve the full body. */
  | {kind: 'full'}
  | {kind: 'range'; range: ByteRange}
  /** A single bytes range that cannot be satisfied for this size: 416. */
  | {kind: 'unsatisfiable'}

/**
 * Single-range parsing for media playback, following the module-artifact and
 * Nodus download handlers (`bytes=start-end`, open-ended and suffix forms,
 * end clamped to the file) with two deliberate differences a player needs:
 *
 * - A multi-range set (`bytes=0-1,4-5`) or an unknown unit is ignored and
 *   answered with the full 200 body, which RFC 9110 allows, instead of a
 *   416 a player would surface as "couldn't play this video". No
 *   multipart/byteranges is produced.
 * - Only a syntactically single `bytes` range that cannot be satisfied
 *   (start at or past the end, a zero suffix, an end before the start, or
 *   any range of an empty file) is `unsatisfiable`.
 *
 * A suffix longer than the file is the whole file as a 206, per RFC 9110.
 */
export function parseByteRange(value: string | string[] | undefined, size: number): ByteRangeDecision {
  if (value === undefined) return {kind: 'full'}
  // Repeated Range headers arrive as an array; that is a range set we do
  // not serve piecemeal, so it gets the same full body as a multi-range.
  if (Array.isArray(value)) return {kind: 'full'}
  const header = value.trim()
  if (!/^bytes\s*=/i.test(header)) return {kind: 'full'}
  if (header.includes(',')) return {kind: 'full'}
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/i.exec(header)
  if (!match || (!match[1] && !match[2])) return {kind: 'unsatisfiable'}
  if (size <= 0) return {kind: 'unsatisfiable'}
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return {kind: 'unsatisfiable'}
    return {kind: 'range', range: {start: Math.max(0, size - suffix), end: size - 1}}
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
    return {kind: 'unsatisfiable'}
  }
  return {kind: 'range', range: {start, end: Math.min(end, size - 1)}}
}

function ifNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false
  const values = Array.isArray(header) ? header : [header]
  // Weak comparison, as RFC 9110 requires for If-None-Match.
  const opaque = etag.replace(/^W\//, '')
  return values.some(value =>
    value.trim() === '*'
    || value.split(',').some(part => part.trim().replace(/^W\//, '') === opaque))
}

/**
 * Serve a stored media file the way a player needs it.
 *
 * The caller must have authorised the viewer BEFORE calling this: size,
 * ETag and range answers are all information about the file, so a private
 * attachment must be refused without any of them (an unsatisfiable range
 * on a private file is a 403, never a 416 that reveals the size).
 *
 * Behaviour: `Accept-Ranges: bytes`, an exact `Content-Length` and the
 * stored content type on every answer; no Range is a 200 full body; a valid
 * single range is a 206 with `Content-Range` streaming only those bytes
 * from disk; an unsatisfiable single range is a 416 with
 * `Content-Range: bytes *​/size`; HEAD gets the GET headers with no body.
 * `If-Range` with a validator that no longer matches falls back to the full
 * body, and `If-None-Match` without a Range may answer 304. The privacy
 * headers are unchanged (`private, no-store`): the ETag exists so a player
 * can pin its ranges to one version of the bytes, not to make private media
 * cacheable.
 */
export function sendStoredMediaFile(
  request: {method: string; headers: Record<string, string | string[] | undefined>},
  reply: FastifyReply,
  stored: StoredAttachmentFile,
) {
  applyBrowserVisibleMediaHeaders(reply)
    .header('Accept-Ranges', 'bytes')
    .type(stored.contentType)
  if (stored.etag) reply.header('ETag', stored.etag)

  const rangeHeader = request.headers.range
  const ifRange = request.headers['if-range']
  // If-Range carries the validator the client's earlier ranges came from.
  // Anything but an exact strong-ETag match (including a date, which we do
  // not issue) means the ranges cannot be trusted against these bytes.
  const rangeApplies = rangeHeader !== undefined
    && (ifRange === undefined || (stored.etag !== null && ifRange === stored.etag))
  const decision = rangeApplies ? parseByteRange(rangeHeader, stored.size) : {kind: 'full' as const}

  if (decision.kind === 'unsatisfiable') {
    return reply
      .header('Content-Range', `bytes */${stored.size}`)
      .header('Content-Length', '0')
      .code(416)
      .send()
  }
  if (decision.kind === 'range') {
    const {start, end} = decision.range
    reply
      .header('Content-Range', `bytes ${start}-${end}/${stored.size}`)
      .header('Content-Length', String(end - start + 1))
      .code(206)
    return reply.send(request.method === 'HEAD' ? emptyBody() : stored.openStream(decision.range))
  }
  if (stored.etag && rangeHeader === undefined && ifNoneMatch(request.headers['if-none-match'], stored.etag)) {
    return reply.code(304).send()
  }
  reply.header('Content-Length', String(stored.size))
  return reply.send(request.method === 'HEAD' ? emptyBody() : stored.openStream())
}

/**
 * HEAD body. Fastify's automatic HEAD route rewrites Content-Length to the
 * payload size (0 for an empty reply) unless the payload is a stream, and
 * it drains a real stream — so HEAD answers with an already-ended stream:
 * the exact GET headers survive and no file bytes are read.
 */
function emptyBody(): Readable {
  return Readable.from([])
}
