import {randomBytes} from 'node:crypto'

/**
 * Transport nonce (GF-D05-01, decision D05-6).
 *
 * D01 04-transport requires nonce / replay prevention on the transport
 * layer IN ADDITION to envelope-level replay rejection. The nonce is a
 * 128-bit random value, fresh per POST, carried both as the
 * `x-greenfield-nonce` header and as the frame's `transport_nonce` field.
 * The receiver records it durably (federation_transport_nonces, 48h
 * retention) and rejects any reuse with TRANSPORT_NONCE_REPLAY — before
 * envelope verification. An in-memory-only store would not survive the
 * outage test (AC1), so the store is a table, not a Set.
 *
 * A replayed POST with a fresh nonce but the same envelope is still caught
 * by envelope-level EVENT_REPLAY; a replayed POST with the same nonce is
 * caught here. The two layers are independent on purpose.
 */
/** 16 random bytes as unpadded base64url: exactly 22 characters. */
export const TRANSPORT_NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/

export function generateTransportNonce(): string {
  return randomBytes(16).toString('base64url')
}
