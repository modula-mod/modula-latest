import {createPublicKey} from 'node:crypto'
import {FederationNodeConfigError, readBoundedJsonFile} from './node-identity.js'
import {
  verifyDirectoryDocument,
  type DirectoryDocument,
  type MasterTrustRoot,
  type NodeManifest,
} from './peer.js'

/**
 * Operator-pinned directory snapshot + Master trust roots (GF node runtime
 * seam, 2026-12-14).
 *
 * D05 peer resolution already knows how to verify the chain Master trust
 * root -> signed directory document -> manifest, but nothing could supply
 * it outside a test fixture: there is no directory client, and the D06
 * directory tables are proof DDL with no Master roots in any real database.
 * This module defines the smallest honest input a node can run on before a
 * client exists — two operator-provided files:
 *
 * - Pinned trust roots (`greenfield-pinned-trust-roots/1.0`): the Master
 *   public keys obtained out of band (D06 U14). Public material only. This
 *   file IS the trust decision; it is never fetched, never defaulted, and
 *   an empty or malformed root set refuses instead of trusting nothing
 *   silently or everything accidentally.
 * - A directory snapshot (`greenfield-directory-snapshot/1.0`): one
 *   Master-signed directory document plus the node manifests (and optional
 *   previous manifests for hash-chain checks) it names. The document
 *   signature is verified wholesale at load; a bad signature rejects the
 *   whole snapshot, never a subset.
 *
 * What this deliberately does NOT do: fetch, refresh, or cache-invalidate.
 * Directory documents live at most 24h (D04), so a snapshot goes stale by
 * design and peer resolution starts refusing — the inbox handler reports
 * that as a retryable 503, and docs/node/07-runtime-seam.md names the
 * client/refresh work still owed. Individual manifests are shape-checked
 * here but cryptographically verified per peer by resolvePeer, so one
 * expired peer cannot take the whole snapshot down with it.
 */

export const PINNED_TRUST_ROOTS_PROTOCOL_VERSION = 'greenfield-pinned-trust-roots/1.0' as const
export const DIRECTORY_SNAPSHOT_PROTOCOL_VERSION = 'greenfield-directory-snapshot/1.0' as const

export const TRUST_ROOTS_FILE_MAX_BYTES = 64 * 1024
export const DIRECTORY_SNAPSHOT_FILE_MAX_BYTES = 8 * 1024 * 1024
export const MAX_PINNED_TRUST_ROOTS = 16
export const MAX_SNAPSHOT_MANIFESTS = 1024

const NODE_ID_PATTERN = /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MANIFEST_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
const RECORD_STATUSES = new Set(['pending', 'certified', 'suspended', 'revoked', 'retired'])
const TRUST_LEVELS = new Set(['unverified', 'certified'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function refuse(message: string): never {
  throw new FederationNodeConfigError('DIRECTORY_INVALID', message)
}

function assertExactFields(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) refuse(`${what} carries an unknown field "${key}"`)
  }
}

/** Validate the pinned Master trust roots document. Public keys only. */
export function parsePinnedTrustRoots(value: unknown): MasterTrustRoot[] {
  if (!isPlainRecord(value)) refuse('pinned trust roots must be an object')
  assertExactFields(value, ['protocol_version', 'roots'], 'pinned trust roots')
  if (value.protocol_version !== PINNED_TRUST_ROOTS_PROTOCOL_VERSION) {
    refuse(`pinned trust roots protocol_version must be ${PINNED_TRUST_ROOTS_PROTOCOL_VERSION}`)
  }
  if (!Array.isArray(value.roots) || value.roots.length === 0) {
    refuse('pinned trust roots must name at least one Master root; an empty root set trusts no directory')
  }
  if (value.roots.length > MAX_PINNED_TRUST_ROOTS) {
    refuse(`pinned trust roots name ${value.roots.length} roots; the maximum is ${MAX_PINNED_TRUST_ROOTS}`)
  }
  const roots: MasterTrustRoot[] = []
  const seenKeyIds = new Set<string>()
  const seenPublicKeys = new Set<string>()
  for (const root of value.roots) {
    if (!isPlainRecord(root)) refuse('each pinned trust root must be an object')
    assertExactFields(root, ['keyId', 'publicKeyDerBase64'], 'pinned trust root')
    if (typeof root.keyId !== 'string' || root.keyId.length === 0) {
      refuse('each pinned trust root needs a non-empty keyId')
    }
    if (typeof root.publicKeyDerBase64 !== 'string' || root.publicKeyDerBase64.length === 0) {
      refuse(`pinned trust root ${root.keyId} needs a publicKeyDerBase64`)
    }
    if (seenKeyIds.has(root.keyId)) refuse(`pinned trust root keyId ${root.keyId} appears twice`)
    if (seenPublicKeys.has(root.publicKeyDerBase64)) {
      refuse('the same Master public key is pinned under two keyIds')
    }
    let publicKey
    try {
      publicKey = createPublicKey({
        key: Buffer.from(root.publicKeyDerBase64, 'base64'),
        format: 'der',
        type: 'spki',
      })
    } catch {
      refuse(`pinned trust root ${root.keyId} is not a parseable SPKI public key`)
    }
    if (publicKey!.asymmetricKeyType !== 'ed25519') {
      refuse(`pinned trust root ${root.keyId} is not Ed25519`)
    }
    // One spelling per key. Buffer base64 decoding ignores whitespace
    // and tolerates missing padding, so a re-spelled copy of a pinned
    // key would pass the string duplicate check above and pin the same
    // Master key under a second keyId. This file is the trust decision:
    // only the canonical base64 of the SPKI DER is accepted.
    if (publicKey!.export({format: 'der', type: 'spki'}).toString('base64') !== root.publicKeyDerBase64) {
      refuse('pinned trust root ' + root.keyId + ' publicKeyDerBase64 is not the canonical base64 SPKI encoding of its key')
    }
    seenKeyIds.add(root.keyId)
    seenPublicKeys.add(root.publicKeyDerBase64)
    roots.push({keyId: root.keyId, publicKeyDerBase64: root.publicKeyDerBase64})
  }
  return roots
}

export type DirectorySnapshot = {
  document: DirectoryDocument
  manifests: Map<string, NodeManifest>
  previousManifests: Map<string, NodeManifest>
  trustRoots: MasterTrustRoot[]
  /** When the signed document stops being usable (at most 24h after issue). */
  expiresAt: string
}

function indexManifests(
  value: unknown,
  what: string,
  recordNodeIds: Set<string>,
): Map<string, NodeManifest> {
  if (value === undefined) return new Map()
  if (!Array.isArray(value)) refuse(`${what} must be an array`)
  if (value.length > MAX_SNAPSHOT_MANIFESTS) {
    refuse(`${what} carries ${value.length} manifests; the maximum is ${MAX_SNAPSHOT_MANIFESTS}`)
  }
  const byNodeId = new Map<string, NodeManifest>()
  for (const manifest of value) {
    if (!isPlainRecord(manifest) || typeof manifest.node_id !== 'string' || !NODE_ID_PATTERN.test(manifest.node_id)) {
      refuse(`each entry in ${what} must be a manifest naming a gf-node:<uuidv7> node_id`)
    }
    if (byNodeId.has(manifest.node_id)) refuse(`${what} carries two manifests for node ${manifest.node_id}`)
    if (!recordNodeIds.has(manifest.node_id)) {
      refuse(
        `${what} carries a manifest for node ${manifest.node_id}, which the signed directory document does not name; a bare manifest proves nothing`,
      )
    }
    byNodeId.set(manifest.node_id, manifest as unknown as NodeManifest)
  }
  return byNodeId
}

/**
 * Validate one directory snapshot against pinned roots. The signed document
 * is verified wholesale (digest, Master signature, expiry, TTL) and then
 * checked for the ambiguities a signature cannot rule out: a document
 * issued in the future, two records for one node, malformed statuses or
 * digests, and manifests the document never named.
 */
export function parseDirectorySnapshot(
  value: unknown,
  trustRoots: MasterTrustRoot[],
  now: Date = new Date(),
): DirectorySnapshot {
  if (!isPlainRecord(value)) refuse('directory snapshot must be an object')
  assertExactFields(
    value,
    ['protocol_version', 'directory_document', 'manifests', 'previous_manifests'],
    'directory snapshot',
  )
  if (value.protocol_version !== DIRECTORY_SNAPSHOT_PROTOCOL_VERSION) {
    refuse(`directory snapshot protocol_version must be ${DIRECTORY_SNAPSHOT_PROTOCOL_VERSION}`)
  }
  const verification = verifyDirectoryDocument(value.directory_document, trustRoots, now)
  if (!verification.valid) {
    refuse(`directory document does not verify (${verification.reason}): ${verification.detail}`)
  }
  const document = verification.document
  if (new Date(document.issued_at).getTime() > now.getTime()) {
    refuse('directory document issued_at is in the future')
  }
  const recordNodeIds = new Set<string>()
  for (const record of document.records) {
    if (!isPlainRecord(record) || typeof record.node_id !== 'string' || !NODE_ID_PATTERN.test(record.node_id)) {
      refuse('each directory record must name a gf-node:<uuidv7> node_id')
    }
    if (recordNodeIds.has(record.node_id)) {
      refuse(`directory document carries two records for node ${record.node_id}; which one is true cannot be guessed`)
    }
    if (!RECORD_STATUSES.has(record.status) || !TRUST_LEVELS.has(record.trust_level)) {
      refuse(`directory record for node ${record.node_id} carries an unknown status or trust level`)
    }
    if (typeof record.manifest_digest !== 'string' || !MANIFEST_DIGEST_PATTERN.test(record.manifest_digest)) {
      refuse(`directory record for node ${record.node_id} does not name a sha256 manifest digest`)
    }
    if (Number.isNaN(new Date(record.record_expires_at).getTime())) {
      refuse(`directory record for node ${record.node_id} has an unparseable record_expires_at`)
    }
    recordNodeIds.add(record.node_id)
  }
  if (value.manifests === undefined) refuse('directory snapshot must carry a manifests array')
  return {
    document,
    manifests: indexManifests(value.manifests, 'manifests', recordNodeIds),
    previousManifests: indexManifests(value.previous_manifests, 'previous_manifests', recordNodeIds),
    trustRoots,
    expiresAt: document.expires_at,
  }
}

/** Load both operator files and validate them as one snapshot. */
export function loadDirectorySnapshot(input: {
  snapshotPath: string
  trustRootsPath: string
  now?: Date
}): DirectorySnapshot {
  const trustRoots = parsePinnedTrustRoots(
    readBoundedJsonFile(input.trustRootsPath, 'pinned trust roots', TRUST_ROOTS_FILE_MAX_BYTES),
  )
  return parseDirectorySnapshot(
    readBoundedJsonFile(input.snapshotPath, 'directory snapshot', DIRECTORY_SNAPSHOT_FILE_MAX_BYTES),
    trustRoots,
    input.now ?? new Date(),
  )
}
