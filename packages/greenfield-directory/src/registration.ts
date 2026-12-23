import {
  generateTransportNonce,
  manifestDigest,
  verifyManifest,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {ed25519Verify, keyMaySignFederationEnvelope} from '@modula/greenfield-identity'
import {DirectoryError, DIRECTORY_ERROR_HTTP_STATUS, isUniqueViolation} from './errors.js'
import {isServableForDirectFetch, isServableForDiscovery} from './record-set.js'
import type {DirectoryStore} from './store.js'
import type {
  CertificationChecklist,
  CertificationRecord,
  RegistrationChallenge,
  StoredDirectoryRecord,
} from './types.js'
import {capRecordExpiresAt, toPublicRecord} from './types.js'

export const PENDING_HOLD_MS = 7 * 24 * 60 * 60 * 1000
export const CHALLENGE_TTL_MS = 10 * 60 * 1000
export const RECORD_TTL_MS = 24 * 60 * 60 * 1000
/** PROPOSED, not measured (U11): max 10 submissions per operator identity per hour. */
export const MAX_SUBMISSIONS_PER_HOUR_DEFAULT = 10
/** PROPOSED (U11): max 1,000 pending records directory-wide, oldest lapse first. */
export const MAX_PENDING_DEFAULT = 1000

export type DirectoryOptions = {
  now?: () => Date
  maxPending?: number
  maxSubmissionsPerHour?: number
  challengeTtlMs?: number
}

export function resolveNow(opts: DirectoryOptions | undefined): Date {
  return opts?.now ? opts.now() : new Date()
}

function operatorIdentityOf(manifest: NodeManifest): string {
  return manifest.operator.contact.trim().toLowerCase()
}

/**
 * The stored record life for a manifest accepted at `now`: 24h, capped
 * at the manifest expiry. verifyManifest accepts any still-future
 * expiry, so a flat now+24h would store a record that outlives a
 * manifest expiring inside the day — and discovery served that stored
 * value as-is.
 */
function recordExpiresAt(manifest: NodeManifest, now: Date): string {
  return capRecordExpiresAt(
    new Date(now.getTime() + RECORD_TTL_MS).toISOString(),
    manifest.expires_at,
  )
}

function buildPendingRecord(manifest: NodeManifest, now: Date): StoredDirectoryRecord {
  const at = now.toISOString()
  return {
    node_id: manifest.node_id,
    short_name: manifest.short_name,
    manifest_digest: `sha256:${manifestDigest(manifest)}`,
    manifest_expires_at: manifest.expires_at,
    status: 'pending',
    trust_level: 'unverified',
    operator: manifest.operator,
    api_base_url: manifest.api_base_url,
    capabilities: manifest.capabilities,
    registered_at: at,
    certified_at: null,
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: recordExpiresAt(manifest, now),
    quarantined_at: null,
    quarantine_reason: null,
    quarantined_by: null,
    status_before_quarantine: null,
    manifest,
    updated_at: at,
  }
}

export type RegistrationSubmission = {
  /** The issued challenge the registrant must answer (AC2 step 4). */
  challenge: {nonce: string; expiresAt: string}
  nodeId: string
  shortName: string
  /** True when this submission re-issues the manifest of an already-registered node. */
  reissue: boolean
}

/**
 * Submit a signed manifest for registration (D04 §2 steps 2–3, AC2).
 *
 * Order: rate limit (per operator identity, U11) → all 10 manifest
 * verification steps (first failure wins, step named) → tombstone /
 * revoked / retired / quarantine guards → short-name hold → pending cap
 * (oldest lapse first) → proof-of-possession challenge. Nothing is
 * recorded as `pending` until the challenge is answered: a manifest alone
 * proves nothing about possession, because a manifest is public.
 */
export async function submitRegistration(
  store: DirectoryStore,
  manifestValue: unknown,
  opts: DirectoryOptions = {},
): Promise<RegistrationSubmission> {
  const now = resolveNow(opts)
  const maxSubmissionsPerHour = opts.maxSubmissionsPerHour ?? MAX_SUBMISSIONS_PER_HOUR_DEFAULT

  // Rate limit first, when the submission carries an attributable operator
  // identity. An unparseable submission has no identity to count against
  // and is rejected below without counting.
  if (
    typeof manifestValue === 'object' &&
    manifestValue !== null &&
    'operator' in manifestValue &&
    typeof (manifestValue as {operator: unknown}).operator === 'object' &&
    (manifestValue as {operator: {contact?: unknown}}).operator !== null &&
    typeof (manifestValue as {operator: {contact: unknown}}).operator.contact === 'string'
  ) {
    const identity = (manifestValue as {operator: {contact: string}}).operator.contact
      .trim()
      .toLowerCase()
    if (identity.length > 0) {
      const count = await store.recordSubmission(identity, now)
      if (count > maxSubmissionsPerHour) {
        throw new DirectoryError(
          'RATE_LIMITED',
          `Max ${maxSubmissionsPerHour} registration submissions per operator identity per hour`,
        )
      }
    }
  }

  // Tombstone / existing-record guards need the node_id; read it leniently
  // before full verification so a retired/revoked node gets the terminal
  // answer instead of a manifest error.
  const claimedNodeId =
    typeof manifestValue === 'object' &&
    manifestValue !== null &&
    'node_id' in manifestValue &&
    typeof (manifestValue as {node_id: unknown}).node_id === 'string'
      ? (manifestValue as {node_id: string}).node_id
      : null
  if (claimedNodeId !== null) {
    const tombstone = await store.getTombstone(claimedNodeId)
    if (tombstone) {
      throw new DirectoryError('NODE_RETIRED', `Node ${claimedNodeId} is retired; the node_id is tombstoned and never re-registered`)
    }
    const existing = await store.getRecordByNodeId(claimedNodeId)
    if (existing?.status === 'revoked') {
      throw new DirectoryError('NODE_REVOKED', `Node ${claimedNodeId} is revoked; it is never reinstated under the same node_id`)
    }
    if (existing?.status === 'retired') {
      throw new DirectoryError('NODE_RETIRED', `Node ${claimedNodeId} is retired; the node_id is tombstoned and never re-registered`)
    }
    if (existing?.status === 'quarantined') {
      throw new DirectoryError('NODE_QUARANTINED', `Node ${claimedNodeId} is quarantined; it cannot register a new manifest while quarantined`)
    }
  }

  // The 10 manifest verification steps (D04 03-node-manifest.md §5).
  const storedManifest =
    claimedNodeId !== null ? (await store.getRecordByNodeId(claimedNodeId))?.manifest ?? null : null
  const verification = verifyManifest(manifestValue, {previousManifest: storedManifest, now})
  if (!verification.valid) {
    // verifyManifest only returns manifest-step reasons; guard the cast so
    // an unexpected reason can never produce an unmapped HTTP status.
    const reason = verification.reason as DirectoryError['reason']
    if (!(reason in DIRECTORY_ERROR_HTTP_STATUS)) {
      throw new DirectoryError('MALFORMED', verification.detail)
    }
    throw new DirectoryError(reason, verification.detail)
  }
  const manifest = verification.manifest
  const isReissue = storedManifest !== null

  if (isReissue && manifest.previous_manifest_hash === null) {
    throw new DirectoryError(
      'ALREADY_REGISTERED',
      `Node ${manifest.node_id} is already registered; a re-issued manifest must link the previous manifest via previous_manifest_hash`,
    )
  }

  // Key-directory change on re-issue must be backed by a rotation ceremony
  // record (U8): a node cannot invent a new NODE_IDENTITY key without one.
  if (isReissue && storedManifest !== null) {
    const knownKeyIds = new Set(storedManifest.key_directory.keys.map(key => key.keyId))
    for (const key of manifest.key_directory.keys) {
      if (key.purpose === 'NODE_IDENTITY' && !knownKeyIds.has(key.keyId)) {
        const rotation = await store.findRotation(manifest.node_id, key.keyId)
        if (!rotation) {
          throw new DirectoryError(
            'KEY_ROTATION_UNRECORDED',
            `New NODE_IDENTITY key ${key.keyId} has no rotation ceremony record; submit the rotation first`,
          )
        }
      }
    }
  }

  // Short-name hold: 7 days, non-renewable (U11). A live record of any
  // status holds its name; retired/revoked names stay held so a new node
  // cannot impersonate a retired or revoked one.
  const nameHolder = await store.getRecordByShortName(manifest.short_name)
  if (nameHolder && nameHolder.node_id !== manifest.node_id) {
    throw new DirectoryError('SHORT_NAME_UNAVAILABLE', `Short name ${manifest.short_name} is already held`)
  }

  // Pending cap (U11): oldest lapse first, then the new registration fits.
  if (!isReissue) {
    const maxPending = opts.maxPending ?? MAX_PENDING_DEFAULT
    const pendingCount = await store.countPending()
    if (pendingCount >= maxPending) {
      await lapseOldestPending(store, pendingCount - maxPending + 1, now)
    }
  }

  const nonce = generateTransportNonce()
  const challenge: RegistrationChallenge = {
    nonce,
    node_id: manifest.node_id,
    short_name: manifest.short_name,
    manifest_digest: `sha256:${manifestDigest(manifest)}`,
    manifest,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + (opts.challengeTtlMs ?? CHALLENGE_TTL_MS)).toISOString(),
    used: false,
  }
  await store.insertChallenge(challenge)
  return {
    challenge: {nonce, expiresAt: challenge.expires_at},
    nodeId: manifest.node_id,
    shortName: manifest.short_name,
    reissue: isReissue,
  }
}

/**
 * Answer the proof-of-possession challenge (D04 §2 step 4, AC2): the
 * registrant signs the nonce with its NODE_IDENTITY key. On success the
 * record is created `pending` / trust `unverified` (fresh registration)
 * or the stored manifest is updated (re-issue, status preserved unless
 * a local_proof manifest withdraws certification; see below).
 */
export async function answerChallenge(
  store: DirectoryStore,
  input: {nodeId: string; nonce: string; signature: string},
  opts: DirectoryOptions = {},
): Promise<{record: StoredDirectoryRecord; reissued: boolean}> {
  const now = resolveNow(opts)
  const challenge = await store.getChallenge(input.nonce)
  if (!challenge || challenge.used || challenge.node_id !== input.nodeId) {
    // Same shape for missing, used, or wrong-node challenges: a nonce is
    // unguessable, and the endpoint must not become a probing oracle (U11).
    throw new DirectoryError('CHALLENGE_NOT_FOUND', 'No such challenge')
  }
  if (new Date(challenge.expires_at).getTime() <= now.getTime()) {
    throw new DirectoryError('CHALLENGE_EXPIRED', 'The challenge expired; submit the manifest again')
  }
  const manifest = challenge.manifest
  const key = manifest.key_directory.keys.find(item => item.keyId === manifest.key_id) ?? null
  if (!key || !keyMaySignFederationEnvelope(key)) {
    throw new DirectoryError('PROOF_INVALID', 'The manifest key cannot prove possession (must be an ACTIVE NODE_IDENTITY key)')
  }
  const ok = ed25519Verify(key.publicKeyDerBase64, Buffer.from(input.nonce, 'utf8'), input.signature)
  if (!ok) {
    throw new DirectoryError('PROOF_INVALID', 'The nonce signature does not verify under the manifest NODE_IDENTITY key')
  }
  await store.markChallengeUsed(input.nonce)

  const existing = await store.getRecordByNodeId(manifest.node_id)
  if (existing) {
    if (existing.status === 'quarantined') {
      throw new DirectoryError('NODE_QUARANTINED', `Node ${manifest.node_id} is quarantined; it cannot register a new manifest while quarantined`)
    }
    if (existing.status === 'revoked' || existing.status === 'retired') {
      throw new DirectoryError(
        existing.status === 'revoked' ? 'NODE_REVOKED' : 'NODE_RETIRED',
        `Node ${manifest.node_id} is ${existing.status} and can never re-register under the same node_id`,
      )
    }
    // Re-issue: short name may change, subject to the same hold.
    if (manifest.short_name !== existing.short_name) {
      const holder = await store.getRecordByShortName(manifest.short_name)
      if (holder && holder.node_id !== manifest.node_id) {
        throw new DirectoryError('SHORT_NAME_UNAVAILABLE', `Short name ${manifest.short_name} is already held`)
      }
    }
    // Certification was granted against a production manifest: certifyNode
    // refuses a local_proof manifest outright, so a re-issue onto one cannot
    // carry that certification over. Withdraw it here rather than serving a
    // certified local_proof record. A suspended node stays suspended (the
    // operator still decides reinstatement, which then lands in pending);
    // only a certified node changes status. An eligible production re-issue
    // preserves status and certification exactly as before. Whether other
    // material manifest changes should also require re-certification is a
    // policy question this does not decide.
    const holdsCertification =
      existing.status === 'certified' ||
      existing.trust_level === 'certified' ||
      existing.certified_at !== null
    const withdrawCertification = manifest.local_proof === true && holdsCertification
    const status =
      withdrawCertification && existing.status === 'certified' ? 'pending' : existing.status
    const updated = await store.updateRecord(manifest.node_id, {
      short_name: manifest.short_name,
      manifest_digest: `sha256:${manifestDigest(manifest)}`,
      manifest_expires_at: manifest.expires_at,
      // Restamped with the manifest, capped at it: leaving the old
      // value let a short re-issued manifest keep the record life a
      // longer one had earned (and a renewed one keep a stale expiry).
      record_expires_at: recordExpiresAt(manifest, now),
      operator: manifest.operator,
      api_base_url: manifest.api_base_url,
      capabilities: manifest.capabilities,
      manifest,
      updated_at: now.toISOString(),
      ...(withdrawCertification
        ? {status, trust_level: 'unverified' as const, certified_at: null}
        : {}),
    })
    if (!updated) throw new DirectoryError('NODE_NOT_FOUND', `Node ${manifest.node_id} is not registered`)
    await store.insertTransition({
      node_id: manifest.node_id,
      from_status: existing.status,
      to_status: status,
      reason: withdrawCertification
        ? 'manifest re-issued as local_proof; certification withdrawn'
        : 'manifest re-issued',
      actor: `node:${manifest.node_id}`,
      created_at: now.toISOString(),
    })
    return {record: updated, reissued: true}
  }

  const record = buildPendingRecord(manifest, now)
  try {
    await store.insertRecord(record)
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new DirectoryError('SHORT_NAME_UNAVAILABLE', `Short name ${manifest.short_name} is already held`)
    }
    throw error
  }
  await store.insertTransition({
    node_id: manifest.node_id,
    from_status: null,
    to_status: 'pending',
    reason: 'registration',
    actor: `node:${manifest.node_id}`,
    created_at: now.toISOString(),
  })
  return {record, reissued: false}
}

/**
 * Certify a pending node against the D04 §5 checklist (D04 §2 step 6,
 * AC2). Only the Master directory authority certifies; the caller is the
 * operator endpoint (admin-gated in the API). A `local_proof` manifest
 * can never be certified.
 */
export async function certifyNode(
  store: DirectoryStore,
  nodeId: string,
  checklist: CertificationChecklist,
  actor: string,
  opts: DirectoryOptions = {},
): Promise<{record: StoredDirectoryRecord; certification: CertificationRecord}> {
  const now = resolveNow(opts)
  const record = await store.getRecordByNodeId(nodeId)
  if (!record) throw new DirectoryError('NODE_NOT_FOUND', `Node ${nodeId} is not registered`)
  if (record.status !== 'pending') {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Only a pending node can be certified; node ${nodeId} is ${record.status}`,
    )
  }
  if (record.manifest.local_proof === true) {
    throw new DirectoryError(
      'CERTIFICATION_LOCAL_PROOF',
      'A local_proof manifest can never be certified (D04 §5 checklist item 3)',
    )
  }
  if (record.manifest.tls_fingerprint === null || !record.api_base_url.startsWith('https://')) {
    throw new DirectoryError(
      'CERTIFICATION_FAILED',
      'Certification requires a public TLS certificate matching the manifest fingerprint (D04 §5 checklist item 3)',
    )
  }
  const CHECKLIST_ITEMS = [
    'operatorIdentity',
    'certifiedRelease',
    'tls',
    'keysOnNode',
    'backupsRestoreDrill',
    'abuseContact',
  ] as const
  const failed = CHECKLIST_ITEMS.filter(item => checklist[item] !== true)
  if (failed.length > 0) {
    throw new DirectoryError(
      'CERTIFICATION_FAILED',
      `Certification checklist incomplete: ${failed.join(', ')}`,
    )
  }
  const updated = await store.updateRecord(nodeId, {
    status: 'certified',
    trust_level: 'certified',
    certified_at: now.toISOString(),
    updated_at: now.toISOString(),
  })
  if (!updated) throw new DirectoryError('NODE_NOT_FOUND', `Node ${nodeId} is not registered`)
  const certification: CertificationRecord = {
    node_id: nodeId,
    checklist,
    certified_by: actor,
    certified_at: now.toISOString(),
  }
  await store.insertCertification(certification)
  await store.insertTransition({
    node_id: nodeId,
    from_status: 'pending',
    to_status: 'certified',
    reason: 'certified against the D04 §5 checklist',
    actor,
    created_at: now.toISOString(),
  })
  return {record: updated, certification}
}

/** Lapse `pending` registrations older than 7 days; the record is removed and the short name released (D04 05-lifecycle.md, AC2). A lapse is not a suspension and not a revocation — the node simply never joined. */
export async function lapseExpiredPending(store: DirectoryStore, now: Date): Promise<number> {
  const expired = await store.listExpiredPending(now)
  for (const record of expired) {
    await store.deleteRecord(record.node_id)
    await store.insertTransition({
      node_id: record.node_id,
      from_status: 'pending',
      to_status: 'lapsed',
      reason: 'pending registration lapsed after 7 days; short name released',
      actor: 'directory',
      created_at: now.toISOString(),
    })
  }
  return expired.length
}

/** Lapse the oldest `count` pending records (pending-cap enforcement, U11). */
export async function lapseOldestPending(
  store: DirectoryStore,
  count: number,
  now: Date,
): Promise<number> {
  if (count <= 0) return 0
  const oldest = await store.listOldestPending(count)
  for (const record of oldest) {
    await store.deleteRecord(record.node_id)
    await store.insertTransition({
      node_id: record.node_id,
      from_status: 'pending',
      to_status: 'lapsed',
      reason: 'pending cap reached; oldest lapsed first',
      actor: 'directory',
      created_at: now.toISOString(),
    })
  }
  return oldest.length
}

/** The directory record as a peer sees it for discovery: null when the record is not served (suspended, quarantined, expired manifest, unknown). */
export async function getRecordForDiscovery(
  store: DirectoryStore,
  nodeId: string,
  now: Date,
): Promise<ReturnType<typeof toPublicRecord> | null> {
  const record = await store.getRecordByNodeId(nodeId)
  if (!record) return null
  if (!isServableForDiscovery(record, now)) return null
  return toPublicRecord(record)
}

/** The directory record as a direct fetch sees it: suspended records are an explicit answer; quarantined records are not served at all (U6). */
export async function getRecordForDirectFetch(
  store: DirectoryStore,
  nodeId: string,
): Promise<ReturnType<typeof toPublicRecord> | null> {
  const record = await store.getRecordByNodeId(nodeId)
  if (!record) return null
  if (!isServableForDirectFetch(record)) return null
  return toPublicRecord(record)
}
