import {describe, expect, it} from 'vitest'
import {
  decideDirectorySnapshotRefresh,
  type DirectorySnapshotRefreshInput,
} from '../../../packages/greenfield-federation-delivery/src/directory-snapshot-refresh.js'
import type {DirectorySnapshot} from '../../../packages/greenfield-federation-delivery/src/directory-snapshot.js'
import type {
  DirectoryDocument,
  DirectoryRecord,
  NodeManifest,
} from '../../../packages/greenfield-federation-delivery/src/peer.js'

/**
 * Directory snapshot refresh decision: a verified candidate replaces the
 * running snapshot only when it is strictly fresher and still usable at
 * the injected decision time, and never when the own node's manifest
 * digest moved under an unchanged document. Pure tests -- no database,
 * no socket, no real clock.
 */

const NOW = new Date('2026-12-22T12:00:00.000Z')
const HOUR = 3600_000

const OWN_NODE_ID = 'gf-node:018f0000-0000-7000-8000-000000000001'
const OTHER_NODE_ID = 'gf-node:018f0000-0000-7000-8000-000000000002'

const DIGEST_A = 'sha256:' + 'a'.repeat(64)
const DIGEST_B = 'sha256:' + 'b'.repeat(64)

const iso = (ms: number) => new Date(ms).toISOString()

function record(nodeId: string, manifestDigest: string, recordExpiresAt: string): DirectoryRecord {
  return {
    node_id: nodeId,
    short_name: 'node',
    manifest_digest: manifestDigest,
    manifest_expires_at: recordExpiresAt,
    status: 'certified',
    trust_level: 'certified',
    operator: {name: 'Operator', contact: 'ops@example.invalid'},
    api_base_url: 'https://node.example.invalid',
    capabilities: {
      protocol_versions: ['greenfield/1.0'],
      domains: [],
      max_envelope_bytes: 1048576,
      relay_supported: false,
      mailbox: true,
      live_streaming: false,
    },
    registered_at: iso(NOW.getTime() - 30 * 24 * HOUR),
    certified_at: iso(NOW.getTime() - 29 * 24 * HOUR),
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: recordExpiresAt,
  }
}

type SnapshotOptions = {
  issuedAtMs: number
  expiresAtMs: number
  documentDigest: string
  ownRecordDigest?: string
  ownManifestDigest?: string
  snapshotExpiresAtMs?: number
  includeOwnRecord?: boolean
}

function snapshot(options: SnapshotOptions): DirectorySnapshot {
  const ownRecordDigest = options.ownRecordDigest ?? DIGEST_A
  const records: DirectoryRecord[] = []
  if (options.includeOwnRecord ?? true) {
    records.push(record(OWN_NODE_ID, ownRecordDigest, iso(options.expiresAtMs)))
  }
  records.push(record(OTHER_NODE_ID, DIGEST_A, iso(options.expiresAtMs)))
  const document: DirectoryDocument = {
    protocol_version: 'greenfield-directory-document/1.0',
    records,
    issued_at: iso(options.issuedAtMs),
    expires_at: iso(options.expiresAtMs),
    signer_key_id: 'master-test',
    digest: options.documentDigest,
    signature: 'test-signature',
  }
  const manifests = new Map<string, NodeManifest>()
  const ownManifestDigest = options.ownManifestDigest ?? ownRecordDigest
  manifests.set(OWN_NODE_ID, {digest: ownManifestDigest} as unknown as NodeManifest)
  return {
    document,
    manifests,
    previousManifests: new Map(),
    trustRoots: [{keyId: 'master-test', publicKeyDerBase64: 'test-only'}],
    expiresAt: iso(options.snapshotExpiresAtMs ?? options.expiresAtMs),
  }
}

function currentSnapshot(): DirectorySnapshot {
  return snapshot({
    issuedAtMs: NOW.getTime() - 2 * HOUR,
    expiresAtMs: NOW.getTime() + 4 * HOUR,
    documentDigest: 'document-digest-current',
  })
}

function fresherCandidate(overrides: Partial<SnapshotOptions> = {}): DirectorySnapshot {
  return snapshot({
    issuedAtMs: NOW.getTime() - HOUR,
    expiresAtMs: NOW.getTime() + 8 * HOUR,
    documentDigest: 'document-digest-candidate',
    ...overrides,
  })
}

function decide(
  overrides: Partial<DirectorySnapshotRefreshInput> = {},
) {
  return decideDirectorySnapshotRefresh({
    current: currentSnapshot(),
    candidate: fresherCandidate(),
    ownNodeId: OWN_NODE_ID,
    now: NOW,
    ...overrides,
  })
}

describe('directory snapshot refresh decision', () => {
  it('accepts a strictly fresher, unexpired candidate', () => {
    expect(decide()).toEqual({accepted: true, reason: 'ACCEPTED'})
  })

  it('accepts a valid candidate when there is no current snapshot', () => {
    expect(decide({current: null})).toEqual({accepted: true, reason: 'ACCEPTED'})
  })

  it('accepts a candidate expiring one millisecond after now when there is no current snapshot', () => {
    const candidate = snapshot({
      issuedAtMs: NOW.getTime() - HOUR,
      expiresAtMs: NOW.getTime() + 1,
      documentDigest: 'document-digest-candidate',
    })
    expect(decide({current: null, candidate})).toEqual({accepted: true, reason: 'ACCEPTED'})
  })

  it('refuses an expired candidate', () => {
    const candidate = fresherCandidate({expiresAtMs: NOW.getTime() - HOUR})
    expect(decide({candidate})).toEqual({accepted: false, reason: 'CANDIDATE_EXPIRED'})
  })

  it('refuses a candidate at exactly its expiry instant', () => {
    const candidate = fresherCandidate({expiresAtMs: NOW.getTime()})
    expect(decide({candidate})).toEqual({accepted: false, reason: 'CANDIDATE_EXPIRED'})
  })

  it('refuses a candidate whose snapshot expiry is already past at decision time', () => {
    const candidate = fresherCandidate({snapshotExpiresAtMs: NOW.getTime() - HOUR})
    expect(decide({candidate})).toEqual({accepted: false, reason: 'CANDIDATE_STALE'})
  })

  it('refuses a candidate at exactly its snapshot-expiry instant as stale', () => {
    const candidate = fresherCandidate({snapshotExpiresAtMs: NOW.getTime()})
    expect(decide({candidate})).toEqual({accepted: false, reason: 'CANDIDATE_STALE'})
  })

  it('refuses a candidate issued in the future', () => {
    const candidate = fresherCandidate({
      issuedAtMs: NOW.getTime() + HOUR,
      expiresAtMs: NOW.getTime() + 10 * HOUR,
    })
    expect(decide({candidate})).toEqual({accepted: false, reason: 'CANDIDATE_NOT_YET_VALID'})
  })

  it('refuses a candidate whose expiry moves backwards versus current', () => {
    const candidate = fresherCandidate({expiresAtMs: NOW.getTime() + 2 * HOUR})
    expect(decide({candidate})).toEqual({accepted: false, reason: 'EXPIRY_REGRESSED'})
  })

  it('refuses a candidate with expiry equal to current (not strictly fresher)', () => {
    const candidate = fresherCandidate({expiresAtMs: NOW.getTime() + 4 * HOUR})
    expect(decide({candidate})).toEqual({accepted: false, reason: 'NOT_FRESHER'})
  })

  it('refuses expiry regression when the document expiry moves backwards while the snapshot expiry advances', () => {
    // Divergent copies: document expires_at now+2h (backwards from the
    // current now+4h) while snapshot-level expiresAt is now+8h. The
    // earlier copy is binding, so this is a regression, not a refresh.
    const candidate = fresherCandidate({
      expiresAtMs: NOW.getTime() + 2 * HOUR,
      snapshotExpiresAtMs: NOW.getTime() + 8 * HOUR,
    })
    expect(decide({candidate})).toEqual({accepted: false, reason: 'EXPIRY_REGRESSED'})
  })

  it('refuses a divergent-copies candidate whose effective expiry only equals current', () => {
    // Document expires_at now+4h (equal to current) while snapshot-level
    // expiresAt advances to now+8h: effective expiry buys nothing.
    const candidate = fresherCandidate({
      expiresAtMs: NOW.getTime() + 4 * HOUR,
      snapshotExpiresAtMs: NOW.getTime() + 8 * HOUR,
    })
    expect(decide({candidate})).toEqual({accepted: false, reason: 'NOT_FRESHER'})
  })

  it('compares against the effective expiry of a divergent current snapshot too', () => {
    // Current's binding expiry is its document copy (now+4h), not its
    // snapshot copy (now+8h); a candidate effectively expiring at
    // now+6h is therefore strictly fresher and accepts.
    const current = snapshot({
      issuedAtMs: NOW.getTime() - 2 * HOUR,
      expiresAtMs: NOW.getTime() + 4 * HOUR,
      snapshotExpiresAtMs: NOW.getTime() + 8 * HOUR,
      documentDigest: 'document-digest-current',
    })
    const candidate = fresherCandidate({expiresAtMs: NOW.getTime() + 6 * HOUR})
    expect(decide({current, candidate})).toEqual({accepted: true, reason: 'ACCEPTED'})
  })

  it('refuses an own-node record digest change under an unchanged document', () => {
    const candidate = snapshot({
      issuedAtMs: NOW.getTime() - 2 * HOUR,
      expiresAtMs: NOW.getTime() + 4 * HOUR,
      documentDigest: 'document-digest-current',
      ownRecordDigest: DIGEST_B,
      ownManifestDigest: DIGEST_B,
    })
    expect(decide({candidate})).toEqual({
      accepted: false,
      reason: 'OWN_NODE_DIGEST_CHANGED_WITHOUT_DOCUMENT_CHANGE',
    })
  })

  it('refuses an own manifest digest change under an unchanged document even when the record is untouched', () => {
    const candidate = snapshot({
      issuedAtMs: NOW.getTime() - 2 * HOUR,
      expiresAtMs: NOW.getTime() + 4 * HOUR,
      documentDigest: 'document-digest-current',
      ownRecordDigest: DIGEST_A,
      ownManifestDigest: DIGEST_B,
    })
    expect(decide({candidate})).toEqual({
      accepted: false,
      reason: 'OWN_NODE_DIGEST_CHANGED_WITHOUT_DOCUMENT_CHANGE',
    })
  })

  it('refuses when the own record disappears under an unchanged document', () => {
    const candidate = snapshot({
      issuedAtMs: NOW.getTime() - 2 * HOUR,
      expiresAtMs: NOW.getTime() + 4 * HOUR,
      documentDigest: 'document-digest-current',
      includeOwnRecord: false,
    })
    expect(decide({candidate})).toEqual({
      accepted: false,
      reason: 'OWN_NODE_DIGEST_CHANGED_WITHOUT_DOCUMENT_CHANGE',
    })
  })

  it('accepts an own-node digest change when the document itself changed and the candidate is fresher', () => {
    const candidate = fresherCandidate({ownRecordDigest: DIGEST_B, ownManifestDigest: DIGEST_B})
    expect(decide({candidate})).toEqual({accepted: true, reason: 'ACCEPTED'})
  })

  it('refuses malformed inputs instead of guessing', () => {
    expect(decide({candidate: null as unknown as DirectorySnapshot})).toEqual({
      accepted: false,
      reason: 'MALFORMED',
    })
    expect(decide({candidate: {} as DirectorySnapshot})).toEqual({
      accepted: false,
      reason: 'MALFORMED',
    })
    expect(decide({current: {} as DirectorySnapshot})).toEqual({
      accepted: false,
      reason: 'MALFORMED',
    })
    expect(decide({ownNodeId: ''})).toEqual({accepted: false, reason: 'MALFORMED'})
    expect(decide({now: new Date('not a date')})).toEqual({
      accepted: false,
      reason: 'MALFORMED',
    })
    const unparseableExpiry = fresherCandidate()
    unparseableExpiry.expiresAt = 'not a timestamp'
    expect(decide({candidate: unparseableExpiry})).toEqual({
      accepted: false,
      reason: 'MALFORMED',
    })
    const manifestsNotAMap = fresherCandidate()
    manifestsNotAMap.manifests = [] as unknown as Map<string, NodeManifest>
    expect(decide({candidate: manifestsNotAMap})).toEqual({
      accepted: false,
      reason: 'MALFORMED',
    })
  })
})
