import type {
  DirectoryRecord as DeliveryDirectoryRecord,
  DirectoryTrustLevel,
  MasterTrustRoot,
  NodeCapabilities,
  NodeManifest,
} from '@modula/greenfield-federation-delivery'
import type {GreenfieldKeyDescriptor} from '@modula/greenfield-identity'

export type {DirectoryTrustLevel, MasterTrustRoot, NodeCapabilities, NodeManifest}
export type {GreenfieldKeyDescriptor}

/**
 * Directory record status (D04 04-node-directory.md §5 + D06 quarantine,
 * U6). `quarantined` is a directory status alongside `suspended` — a
 * distinct row in the §5 permits table, not a separate list.
 */
export type DirectoryRecordStatus =
  | 'pending'
  | 'certified'
  | 'suspended'
  | 'quarantined'
  | 'revoked'
  | 'retired'

/** The 14 D04 fields, plus the D06 quarantine fields and the stored manifest. */
export type StoredDirectoryRecord = {
  node_id: string
  short_name: string
  manifest_digest: string
  manifest_expires_at: string
  status: DirectoryRecordStatus
  trust_level: DirectoryTrustLevel
  operator: {name: string; contact: string}
  api_base_url: string
  capabilities: NodeCapabilities
  registered_at: string
  certified_at: string | null
  suspended_at: string | null
  suspension_reason: string | null
  revoked_at: string | null
  revocation_reason: string | null
  retired_at: string | null
  record_expires_at: string
  quarantined_at: string | null
  quarantine_reason: string | null
  quarantined_by: string | null
  /** Status the node held before quarantine; recorded for audit, not restored on lift (lift always goes to `pending` — re-certification is required, U6). */
  status_before_quarantine: DirectoryRecordStatus | null
  /** The full signed manifest this record was built from (re-issue chain + key-directory source). */
  manifest: NodeManifest
  updated_at: string
}

/**
 * A record never outlives the manifest it names: pull a record expiry
 * back to the manifest expiry when it runs past it. An expiry already
 * inside the manifest life is returned as given, and an unparseable
 * timestamp on either side is returned untouched rather than invented
 * into a usable one — cached-record read checks fail closed on an
 * unparseable record_expires_at, and discovery already refuses an
 * unparseable manifest expiry.
 */
export function capRecordExpiresAt(recordExpiresAt: string, manifestExpiresAt: string): string {
  const recordMs = new Date(recordExpiresAt).getTime()
  const manifestMs = new Date(manifestExpiresAt).getTime()
  if (!Number.isFinite(recordMs) || !Number.isFinite(manifestMs)) return recordExpiresAt
  return recordMs > manifestMs ? new Date(manifestMs).toISOString() : recordExpiresAt
}

/**
 * The public view of a stored record: the 14 D04 fields exactly
 * (D05's DirectoryRecord shape). Quarantine internals and the stored
 * manifest never leave the directory.
 *
 * record_expires_at is clamped to the manifest expiry here, on the one
 * public view every read path shares, so a row stored before
 * registration and re-issue capped it cannot outlive its manifest on
 * discovery or in the record set. Direct fetch is clamped too, on
 * purpose: it stays an explicit status answer (a suspended record is
 * still returned, even past its manifest), but record_expires_at is a
 * trust TTL cached-record checks rely on alone, so the status answer
 * must not carry record life the manifest no longer backs.
 */
export function toPublicRecord(record: StoredDirectoryRecord): DeliveryDirectoryRecord {
  if (record.status === 'quarantined') {
    // Fail closed, never misrepresent: quarantined records are not served
    // for new discovery and not returned by record fetch (U6). Callers
    // filter with isServableForDiscovery() first; reaching here is a bug.
    throw new Error('toPublicRecord: a quarantined record must never be published or served')
  }
  return {
    node_id: record.node_id,
    short_name: record.short_name,
    manifest_digest: record.manifest_digest,
    manifest_expires_at: record.manifest_expires_at,
    status: record.status,
    trust_level: record.trust_level,
    operator: record.operator,
    api_base_url: record.api_base_url,
    capabilities: record.capabilities,
    registered_at: record.registered_at,
    certified_at: record.certified_at,
    suspended_at: record.suspended_at,
    suspension_reason: record.suspension_reason,
    revoked_at: record.revoked_at,
    revocation_reason: record.revocation_reason,
    retired_at: record.retired_at,
    record_expires_at: capRecordExpiresAt(record.record_expires_at, record.manifest_expires_at),
  }
}

/** A lifecycle transition: every status change carries timestamp + reason + actor (AC3) and is enumerable. */
export type DirectoryTransition = {
  id: string
  node_id: string
  from_status: DirectoryRecordStatus | 'lapsed' | null
  to_status: DirectoryRecordStatus | 'lapsed'
  reason: string
  actor: string
  created_at: string
}

/** A tombstone: a retired node_id, never reused, never re-registered (D04 §5-lifecycle). */
export type DirectoryTombstone = {
  node_id: string
  retired_at: string
  reason: string
  last_known_record: DeliveryDirectoryRecord
  created_at: string
}

/** One Master trust root as stored: public key material only, never a private key. */
export type TrustRootRow = {
  key_id: string
  public_key_der_base64: string
  state: 'active' | 'retired'
  valid_from: string
  /** Grace end for a retired root (rotation + 7 days, U7); null while active. */
  valid_until: string | null
  created_at: string
}

export const TRUST_ROOT_DOCUMENT_PROTOCOL_VERSION = 'greenfield-trust-roots/1.0' as const
export const MASTER_ROLLOVER_PROTOCOL_VERSION = 'greenfield-master-rollover/1.0' as const

/** The published Master trust roots (U7): the document peers verify record sets against. */
export type TrustRootDocument = {
  protocol_version: typeof TRUST_ROOT_DOCUMENT_PROTOCOL_VERSION
  roots: Array<{
    keyId: string
    publicKeyDerBase64: string
    state: 'active' | 'retired'
    validFrom: string
    validUntil: string | null
  }>
  issued_at: string
  expires_at: string
  digest: string
  signature: string
}

/**
 * The rollover statement (U7): signed by the OLD Master key, naming the new
 * key — so a peer that trusts the old roots can verify the new ones without
 * trusting an untrusted channel.
 */
export type MasterRolloverStatement = {
  protocol_version: typeof MASTER_ROLLOVER_PROTOCOL_VERSION
  oldKeyId: string
  newKeyId: string
  newPublicKeyDerBase64: string
  effectiveAt: string
  signature: string
}

export type MasterRolloverRow = {
  id: string
  old_key_id: string
  new_key_id: string
  new_public_key_der_base64: string
  effective_at: string
  signature: string
  created_at: string
}

/** A NODE_IDENTITY rotation record, exactly D04 03-node-manifest.md §6 (distinct from D02's delegation-only KeyRotationRecord). */
export type NodeIdentityRotationRecord = {
  nodeId: string
  oldKeyId: string
  newKey: GreenfieldKeyDescriptor
  rotatedAt: string
  signature: string
}

/** A rotation submission: the D04 record plus proof-of-possession of the NEW key (U8). */
export type NodeRotationSubmission = {
  rotationRecord: NodeIdentityRotationRecord
  /** Base64 Ed25519 by the NEW key over the canonical JSON of the rotation record without `signature` (the same bytes the old key signed). */
  newKeyProof: string
}

export type NodeRotationRow = {
  id: string
  node_id: string
  old_key_id: string
  new_key_id: string
  new_key: GreenfieldKeyDescriptor
  rotated_at: string
  signature: string
  created_at: string
}

/** The re-key event a successful rotation emits (U8). Senders learn it via directory re-fetch only (U3: no push). */
export type RekeyEvent = {
  nodeId: string
  oldKeyId: string
  newKeyId: string
  rotatedAt: string
}

/** A proof-of-possession challenge (AC2 step 4): a random nonce the registrant signs with its NODE_IDENTITY key. */
export type RegistrationChallenge = {
  nonce: string
  node_id: string
  short_name: string
  manifest_digest: string
  manifest: NodeManifest
  issued_at: string
  expires_at: string
  used: boolean
}

/** The D04 §5 certification checklist (6 items), as evidence supplied by the Master operator at certify time. */
export type CertificationChecklist = {
  operatorIdentity: boolean
  certifiedRelease: boolean
  tls: boolean
  keysOnNode: boolean
  backupsRestoreDrill: boolean
  abuseContact: boolean
  notes?: string
}

export type CertificationRecord = {
  node_id: string
  checklist: CertificationChecklist
  certified_by: string
  certified_at: string
}

/** The signed account-authority attestation a node submits with its retirement request (U13). */
export type RetirementAttestation = {
  node_id: string
  /** Authoritative accounts the node still holds; empty means none. */
  accounts: string[]
  /** Base64 Ed25519 by the node's ACTIVE NODE_IDENTITY key over the canonical JSON of {node_id, accounts}. */
  signature: string
}

/** The Master operator's out-of-band confirmation, recorded in the retirement record (U13 fallback: no account-home ledger exists in the repo). */
export type OperatorConfirmation = {
  confirmedBy: string
  confirmedAt: string
  note: string
}

export type RetirementRecord = {
  node_id: string
  attested_account_count: number
  attestation: RetirementAttestation
  emergency_plan_id: string | null
  operator_confirmation: OperatorConfirmation
  created_at: string
}

/** The Master signing capability, injected by the caller. The directory never holds a Master private key: the operator ceremony signs, the service only verifies and publishes. Test keys only in proofs, generated per run. */
export type MasterSigner = {
  keyId: string
  publicKeyDerBase64: string
  sign: (bytes: Uint8Array) => string
}

export type {DeliveryDirectoryRecord}
