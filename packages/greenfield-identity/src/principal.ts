import {randomBytes} from 'node:crypto'

/**
 * Portable principal and node identifiers (GF-D02-01).
 *
 * The portable principal is a Greenfield-namespaced identifier, NOT a DID:
 * there is no `did:` scheme, no DID document, no DID resolver and no external
 * registry. Resolution is via a signed home-node delegation pointer (see
 * delegation.ts). This is what reconciles the V2 portable-principal split
 * with ADR-007 ("Do not introduce a custom DID method"): the principal is a
 * separate stable identifier alongside the node-local account ID, not a DID
 * and not an account ID.
 */

export class PrincipalIdentityError extends Error {
  constructor(
    readonly code: 'INVALID_PRINCIPAL_ID' | 'INVALID_NODE_ID' | 'INVALID_ACCOUNT_ID',
    message: string,
  ) {
    super(message)
    this.name = 'PrincipalIdentityError'
  }
}

/** Namespace prefix for portable principal IDs. */
export const PRINCIPAL_ID_PREFIX = 'gf-principal:'

/** Namespace prefix for node IDs (candidate format; D01/D04 certify). */
export const NODE_ID_PREFIX = 'gf-node:'

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * RFC 9562 UUIDv7: millisecond timestamp plus cryptographically random bits.
 * Same construction as the API's uuidv7 helper
 * (services/greenfield-api/src/lib/uuidv7.ts); duplicated here because this
 * package must stay self-contained (it cannot import from services).
 */
export function uuidv7(now = Date.now()): string {
  const bytes = randomBytes(16)
  let timestamp = BigInt(now)
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(timestamp & 0xffn)
    timestamp >>= 8n
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Mint a new portable principal ID: `gf-principal:<uuidv7>`.
 * Minted once, at account creation, alongside the node-local account ID.
 * It never changes — not on handle change, not on relocation, not on
 * re-registration. The UUIDv7 core gives the same generation properties as
 * account IDs (time-ordered, collision-resistant); the prefix makes a
 * principal unmistakable against a bare account ID in logs, envelopes and
 * database columns.
 */
export function mintPrincipalId(now = Date.now()): string {
  return `${PRINCIPAL_ID_PREFIX}${uuidv7(now)}`
}

/** Parse and validate a portable principal ID; returns it unchanged. */
export function parsePrincipalId(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith(PRINCIPAL_ID_PREFIX)) {
    throw new PrincipalIdentityError(
      'INVALID_PRINCIPAL_ID',
      'Principal ID must start with "gf-principal:"',
    )
  }
  const core = value.slice(PRINCIPAL_ID_PREFIX.length)
  if (!UUID_V7_PATTERN.test(core)) {
    throw new PrincipalIdentityError(
      'INVALID_PRINCIPAL_ID',
      'Principal ID must carry a UUIDv7 after the "gf-principal:" prefix',
    )
  }
  return value
}

export function isPrincipalId(value: unknown): boolean {
  try {
    parsePrincipalId(value)
    return true
  } catch {
    return false
  }
}

/**
 * Mint a node ID: `gf-node:<uuidv7>`.
 * Candidate format for D01 (protocol spec) / D04 (node bootstrap) to certify.
 * Requirements the format must satisfy: globally unique, stable for the life
 * of the node, Greenfield-namespaced, and never a bare UUID (so a node ID can
 * never be confused with an account ID or a principal ID).
 */
export function mintNodeId(now = Date.now()): string {
  return `${NODE_ID_PREFIX}${uuidv7(now)}`
}

/** Parse and validate a node ID; returns it unchanged. */
export function parseNodeId(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith(NODE_ID_PREFIX)) {
    throw new PrincipalIdentityError('INVALID_NODE_ID', 'Node ID must start with "gf-node:"')
  }
  const core = value.slice(NODE_ID_PREFIX.length)
  if (!UUID_V7_PATTERN.test(core)) {
    throw new PrincipalIdentityError(
      'INVALID_NODE_ID',
      'Node ID must carry a UUIDv7 after the "gf-node:" prefix',
    )
  }
  return value
}

export function isNodeId(value: unknown): boolean {
  try {
    parseNodeId(value)
    return true
  } catch {
    return false
  }
}

/**
 * Parse and validate a node-local account ID.
 * Accepts any well-formed UUID (not only v7): the local ID is the node's own
 * business, and the federation contract must not reject legitimate legacy
 * accounts that predate UUIDv7. New accounts are UUIDv7 per ADR-007.
 */
export function parseAccountId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new PrincipalIdentityError(
      'INVALID_ACCOUNT_ID',
      'Account ID must be a well-formed UUID',
    )
  }
  return value
}

export function isAccountId(value: unknown): boolean {
  try {
    parseAccountId(value)
    return true
  } catch {
    return false
  }
}
