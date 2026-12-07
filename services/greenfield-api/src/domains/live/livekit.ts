import {createHmac, randomUUID} from 'node:crypto'

/**
 * LiveKit access tokens (self-hosted SFU ingest).
 *
 * LiveKit tokens are plain HS256 JWTs: header + payload signed with the
 * API secret. No new dependency — node:crypto HMAC-SHA256 is the whole
 * signer. The API mints short-lived tokens scoped to one room and one
 * role; clients never talk to LiveKit without a token the API issued for
 * that stream and that role (same trust pattern as the calls TURN REST
 * credentials in domains/calls/policy.ts).
 *
 * Video grant shape (LiveKit server): room, roomJoin, canPublish,
 * canSubscribe, canPublishData. The room name is `live-<streamId>`; the
 * room is created on first join, so no server-side room management call
 * is needed at mint time.
 *
 * Verification of the round-trip (token mint -> publish -> subscribe)
 * happens after the media-plane deploy go, not in this PR — see
 * docs/ops/live-livekit.md.
 */

export type LiveKitRole = 'publisher' | 'subscriber'

export type MintLiveKitTokenInput = {
  apiKey: string
  apiSecret: string
  room: string
  identity: string
  /** Display name carried in the token (shown to other participants). */
  name: string
  role: LiveKitRole
  ttlSeconds: number
  now?: Date
}

export type MintedLiveKitToken = {
  token: string
  expiresAt: Date
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

export function mintLiveKitToken(input: MintLiveKitTokenInput): MintedLiveKitToken {
  const now = input.now ?? new Date()
  const issuedAt = Math.floor(now.getTime() / 1000)
  const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000)
  const header = {alg: 'HS256', typ: 'JWT'}
  const payload = {
    iss: input.apiKey,
    sub: input.identity,
    iat: issuedAt,
    exp: issuedAt + input.ttlSeconds,
    nbf: issuedAt,
    jti: randomUUID(),
    name: input.name,
    video: {
      room: input.room,
      roomJoin: true,
      canPublish: input.role === 'publisher',
      canSubscribe: true,
      canPublishData: true,
    },
  }
  const encodedHeader = base64url(JSON.stringify(header))
  const encodedPayload = base64url(JSON.stringify(payload))
  const signature = createHmac('sha256', input.apiSecret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest('base64url')
  return {token: `${encodedHeader}.${encodedPayload}.${signature}`, expiresAt}
}

/** Decode a minted token's payload without verifying (tests + logging). */
export function decodeLiveKitToken(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/** Verify a token's HMAC-SHA256 signature against the API secret. */
export function verifyLiveKitToken(token: string, apiSecret: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const expected = createHmac('sha256', apiSecret).update(`${parts[0]}.${parts[1]}`).digest('base64url')
  const actual = Buffer.from(parts[2]!, 'base64url')
  const wanted = Buffer.from(expected, 'base64url')
  if (actual.length !== wanted.length) return false
  // Constant-time comparison: a token is a bearer credential.
  let diff = 0
  for (let i = 0; i < actual.length; i++) diff |= actual[i]! ^ wanted[i]!
  return diff === 0
}
