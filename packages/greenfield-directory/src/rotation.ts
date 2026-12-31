import {canonicalSignableBytes, ed25519Verify, type GreenfieldKeyDirectory} from '@modula/greenfield-identity'
import {DirectoryError} from './errors.js'
import {
  MASTER_ROTATION_GRACE_MS,
  buildRolloverStatement,
  buildTrustRootDocument,
  verifiableTrustRoots,
  verifyRolloverStatement,
  verifyTrustRootDocument,
} from './record-set.js'
import type {DirectoryOptions} from './registration.js'
import {resolveNow} from './registration.js'
import type {DirectoryStore} from './store.js'
import type {
  MasterRolloverStatement,
  MasterSigner,
  NodeIdentityRotationRecord,
  NodeRotationSubmission,
  RekeyEvent,
  TrustRootDocument,
  TrustRootRow,
} from './types.js'

/**
 * Master key rotation + NODE_IDENTITY rotation ceremony (U7, U8, AC9).
 *
 * Master: test keys only in proofs, generated per run; the production
 * Master key never appears in the repo or in fixtures. Rotation publishes
 * a Master-signed trust-root document plus a rollover statement signed by
 * the OLD key naming the new key (U7). Overlap/grace is 7 days, matching
 * the NODE_IDENTITY rotation grace. Records signed by the old key verify
 * inside the window and are rejected after it; a peer that misses a
 * rotation fails closed, and recovers by re-fetching the trust roots via
 * the operator out-of-band channel (U14).
 *
 * NODE_IDENTITY: the rotation record is signed by the OLD key (D04 §6)
 * and published BY THE NODE to the directory; the directory verifies the
 * old-key signature + proof-of-possession of the new key, then stores the
 * record and emits the re-key event. Senders learn via directory re-fetch
 * only (U3: no push). Compromise → DECOMMISSION with a NEW node_id; a
 * rotation never answers a compromise (D04 §6).
 */

/** The roots a peer may verify against right now: active + retired inside the 7-day grace (AC9). */
export async function listVerifiableTrustRoots(
  store: DirectoryStore,
  now: Date,
): Promise<Array<{keyId: string; publicKeyDerBase64: string}>> {
  const roots = await store.listTrustRoots()
  return verifiableTrustRoots(roots, now)
}

export type MasterRotationResult = {
  rollover: MasterRolloverStatement
  trustRootDocument: TrustRootDocument
  oldKeyId: string
  newKeyId: string
  graceUntil: string
}

/**
 * Rotate the Master key (U7). The caller holds both keys (operator
 * ceremony): the OLD signer signs the rollover statement, the NEW signer
 * signs the new trust-root document. The old root is retired with a
 * 7-day grace; the new root becomes active.
 */
export async function rotateMasterKey(
  store: DirectoryStore,
  input: {
    oldSigner: MasterSigner
    newKeyId: string
    newPublicKeyDerBase64: string
    newSigner: MasterSigner
  },
  opts: DirectoryOptions = {},
): Promise<MasterRotationResult> {
  const now = resolveNow(opts)
  const oldRoot = await store.getTrustRoot(input.oldSigner.keyId)
  if (!oldRoot) {
    throw new DirectoryError('UNKNOWN_MASTER_KEY', `No trust root for old Master key ${input.oldSigner.keyId}`)
  }
  if (oldRoot.state !== 'active') {
    throw new DirectoryError('ROLLOVER_INVALID', `Old Master key ${input.oldSigner.keyId} is not active`)
  }
  if (oldRoot.public_key_der_base64 !== input.oldSigner.publicKeyDerBase64) {
    throw new DirectoryError('ROLLOVER_INVALID', 'Old signer public key does not match the stored trust root')
  }
  const existingNew = await store.getTrustRoot(input.newKeyId)
  if (existingNew) {
    throw new DirectoryError('ROLLOVER_INVALID', `New Master key ${input.newKeyId} already exists as a trust root`)
  }
  if (input.newSigner.keyId !== input.newKeyId) {
    throw new DirectoryError('ROLLOVER_INVALID', 'New signer keyId does not match newKeyId')
  }
  if (input.newSigner.publicKeyDerBase64 !== input.newPublicKeyDerBase64) {
    throw new DirectoryError('ROLLOVER_INVALID', 'New signer public key does not match newPublicKeyDerBase64')
  }

  const graceUntil = new Date(now.getTime() + MASTER_ROTATION_GRACE_MS).toISOString()
  const rollover = buildRolloverStatement(input.oldSigner, input.newKeyId, input.newPublicKeyDerBase64, now)
  const retiredOld: TrustRootRow = {
    ...oldRoot,
    state: 'retired',
    valid_until: graceUntil,
  }
  const newRoot: TrustRootRow = {
    key_id: input.newKeyId,
    public_key_der_base64: input.newPublicKeyDerBase64,
    state: 'active',
    valid_from: now.toISOString(),
    valid_until: null,
    created_at: now.toISOString(),
  }
  await store.upsertTrustRoot(retiredOld)
  await store.upsertTrustRoot(newRoot)
  await store.insertRollover({
    old_key_id: rollover.oldKeyId,
    new_key_id: rollover.newKeyId,
    new_public_key_der_base64: rollover.newPublicKeyDerBase64,
    effective_at: rollover.effectiveAt,
    signature: rollover.signature,
    created_at: now.toISOString(),
  })
  const trustRootDocument = buildTrustRootDocument([retiredOld, newRoot], input.newSigner, now)
  await store.storeTrustRootDocument(trustRootDocument)
  return {rollover, trustRootDocument, oldKeyId: rollover.oldKeyId, newKeyId: rollover.newKeyId, graceUntil}
}

/**
 * Accept a published rollover + trust-root document (operator submission):
 * the rollover must verify under the stored OLD root, and the trust-root
 * document must verify under the NEW key and list the rotation
 * consistently (new root active, old root retired with the grace end).
 * The directory never signs here — it verifies and stores.
 */
export async function submitMasterRollover(
  store: DirectoryStore,
  input: {rollover: MasterRolloverStatement; trustRootDocument: TrustRootDocument},
  opts: DirectoryOptions = {},
): Promise<MasterRotationResult> {
  const now = resolveNow(opts)
  const oldRoot = await store.getTrustRoot(input.rollover.oldKeyId)
  if (!oldRoot || oldRoot.state !== 'active') {
    throw new DirectoryError('ROLLOVER_INVALID', `Old Master key ${input.rollover.oldKeyId} is not an active trust root`)
  }
  const rolloverCheck = verifyRolloverStatement(input.rollover, {
    keyId: oldRoot.key_id,
    publicKeyDerBase64: oldRoot.public_key_der_base64,
  })
  if (!rolloverCheck.valid) {
    throw new DirectoryError('ROLLOVER_INVALID', rolloverCheck.detail)
  }
  const docCheck = verifyTrustRootDocument(
    input.trustRootDocument,
    [{keyId: input.rollover.newKeyId, publicKeyDerBase64: input.rollover.newPublicKeyDerBase64}],
    now,
  )
  if (!docCheck.valid) {
    throw new DirectoryError('TRUST_ROOT_DOCUMENT_INVALID', docCheck.detail)
  }
  const doc = docCheck.document
  const newRootEntry = doc.roots.find(root => root.keyId === input.rollover.newKeyId)
  const oldRootEntry = doc.roots.find(root => root.keyId === input.rollover.oldKeyId)
  if (!newRootEntry || newRootEntry.state !== 'active') {
    throw new DirectoryError('TRUST_ROOT_DOCUMENT_INVALID', 'Trust-root document must list the new key as active')
  }
  if (!oldRootEntry || oldRootEntry.state !== 'retired' || oldRootEntry.validUntil === null) {
    throw new DirectoryError(
      'TRUST_ROOT_DOCUMENT_INVALID',
      'Trust-root document must list the old key as retired with a grace end',
    )
  }
  const graceUntil = oldRootEntry.validUntil
  const retiredOld: TrustRootRow = {
    ...oldRoot,
    state: 'retired',
    valid_until: graceUntil,
  }
  const newRoot: TrustRootRow = {
    key_id: input.rollover.newKeyId,
    public_key_der_base64: input.rollover.newPublicKeyDerBase64,
    state: 'active',
    valid_from: now.toISOString(),
    valid_until: null,
    created_at: now.toISOString(),
  }
  await store.upsertTrustRoot(retiredOld)
  await store.upsertTrustRoot(newRoot)
  await store.insertRollover({
    old_key_id: input.rollover.oldKeyId,
    new_key_id: input.rollover.newKeyId,
    new_public_key_der_base64: input.rollover.newPublicKeyDerBase64,
    effective_at: input.rollover.effectiveAt,
    signature: input.rollover.signature,
    created_at: now.toISOString(),
  })
  await store.storeTrustRootDocument(doc)
  return {
    rollover: input.rollover,
    trustRootDocument: doc,
    oldKeyId: input.rollover.oldKeyId,
    newKeyId: input.rollover.newKeyId,
    graceUntil,
  }
}

function rotationPayload(record: NodeIdentityRotationRecord): Record<string, unknown> {
  const {signature: _signature, ...payload} = record as unknown as Record<string, unknown>
  return payload
}

/**
 * Verify a NODE_IDENTITY rotation record (D04 §6 apply rules 1–6) plus
 * proof-of-possession of the new key (U8). Pure: no store writes.
 */
export function verifyNodeRotationRecord(
  record: NodeIdentityRotationRecord,
  newKeyProof: string,
  storedManifestKeyDirectory: GreenfieldKeyDirectory,
  opts: {now?: Date} = {},
): {valid: true} | {valid: false; reason: string; detail: string} {
  const now = opts.now ?? new Date()
  if (typeof record !== 'object' || record === null) {
    return {valid: false, reason: 'MALFORMED', detail: 'Rotation record must be an object'}
  }
  // 1. The record names the node whose stored key directory verifies it.
  // Key ids are only unique per node, so without this binding valid
  // signatures over a record naming another node (or no node) would
  // verify against this node's directory.
  if (
    typeof record.nodeId !== 'string' ||
    record.nodeId.length === 0 ||
    record.nodeId !== storedManifestKeyDirectory.nodeId
  ) {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'Rotation record nodeId does not match the stored key directory node'}
  }
  const rotatedAtMs = new Date(record.rotatedAt).getTime()
  if (Number.isNaN(rotatedAtMs)) {
    return {valid: false, reason: 'MALFORMED', detail: 'rotatedAt must be an ISO 8601 timestamp'}
  }
  // 2. rotatedAt is not in the future.
  if (rotatedAtMs > now.getTime()) {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'rotatedAt is in the future'}
  }
  // 3. The old key exists and is an ACTIVE NODE_IDENTITY key.
  const oldKey = storedManifestKeyDirectory.keys.find(item => item.keyId === record.oldKeyId) ?? null
  if (!oldKey) {
    return {valid: false, reason: 'ROTATION_INVALID', detail: `Old key ${record.oldKeyId} is not in the node key directory`}
  }
  if (oldKey.purpose !== 'NODE_IDENTITY' || oldKey.state !== 'ACTIVE') {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'Old key must be an ACTIVE NODE_IDENTITY key'}
  }
  // 4. The new key has a fresh keyId, purpose NODE_IDENTITY, state ACTIVE.
  const newKey = record.newKey
  if (!newKey || typeof newKey.keyId !== 'string' || newKey.keyId.length === 0) {
    return {valid: false, reason: 'MALFORMED', detail: 'newKey.keyId must be non-empty'}
  }
  if (storedManifestKeyDirectory.keys.some(item => item.keyId === newKey.keyId)) {
    return {valid: false, reason: 'ROTATION_INVALID', detail: `New key ${newKey.keyId} is already in the node key directory`}
  }
  if (newKey.purpose !== 'NODE_IDENTITY') {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'New key purpose must be NODE_IDENTITY'}
  }
  if (newKey.state !== 'ACTIVE') {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'New key state must be ACTIVE'}
  }
  // 5. The new key's validity window covers rotatedAt (negated comparisons, so an unparseable date fails too, as in D02).
  const validFromMs = new Date(newKey.validFrom).getTime()
  const validUntilMs = newKey.validUntil === null ? null : new Date(newKey.validUntil).getTime()
  if (!(validFromMs <= rotatedAtMs) || (validUntilMs !== null && !(rotatedAtMs <= validUntilMs))) {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'New key validity window does not cover rotatedAt'}
  }
  // 6. The signature verifies under the OLD NODE_IDENTITY key.
  const canonicalPayload = canonicalSignableBytes(rotationPayload(record))
  if (!ed25519Verify(oldKey.publicKeyDerBase64, canonicalPayload, record.signature)) {
    return {valid: false, reason: 'ROTATION_INVALID', detail: 'Rotation signature does not verify under the old NODE_IDENTITY key'}
  }
  // U8 proof-of-possession: the new key signs the same canonical bytes.
  if (typeof newKeyProof !== 'string' || newKeyProof.length === 0) {
    return {valid: false, reason: 'ROTATION_PROOF_INVALID', detail: 'Proof-of-possession of the new key is required'}
  }
  if (!ed25519Verify(newKey.publicKeyDerBase64, canonicalPayload, newKeyProof)) {
    return {valid: false, reason: 'ROTATION_PROOF_INVALID', detail: 'Proof-of-possession does not verify under the new key'}
  }
  return {valid: true}
}

/**
 * Apply a NODE_IDENTITY rotation submission (U8): verify (D04 §6 rules +
 * new-key proof-of-possession), store the ceremony record, emit the
 * re-key event. The stored manifest is NOT mutated — the node re-issues
 * its manifest with the new key directory afterwards (D05-4), and the
 * re-issue path requires this rotation record to exist.
 */
export async function submitNodeRotation(
  store: DirectoryStore,
  submission: NodeRotationSubmission,
  opts: DirectoryOptions = {},
): Promise<RekeyEvent> {
  const now = resolveNow(opts)
  const record = submission.rotationRecord
  const stored = await store.getRecordByNodeId(record.nodeId)
  if (!stored) {
    throw new DirectoryError('NODE_NOT_FOUND', `Node ${record.nodeId} is not registered`)
  }
  if (stored.status === 'revoked' || stored.status === 'retired') {
    throw new DirectoryError(
      stored.status === 'revoked' ? 'NODE_REVOKED' : 'NODE_RETIRED',
      `Node ${record.nodeId} is ${stored.status}; a rotation never answers a compromise — decommission with a new node_id`,
    )
  }
  if (stored.status === 'quarantined') {
    throw new DirectoryError('NODE_QUARANTINED', `Node ${record.nodeId} is quarantined; it cannot rotate keys while quarantined`)
  }
  const existing = await store.findRotation(record.nodeId, record.newKey.keyId)
  if (existing) {
    throw new DirectoryError('ROTATION_INVALID', `Key ${record.newKey.keyId} already has a rotation record for node ${record.nodeId}`)
  }
  const check = verifyNodeRotationRecord(record, submission.newKeyProof, stored.manifest.key_directory, {now})
  if (!check.valid) {
    throw new DirectoryError(
      check.reason === 'ROTATION_PROOF_INVALID' ? 'ROTATION_PROOF_INVALID' : 'ROTATION_INVALID',
      check.detail,
    )
  }
  await store.insertRotation({
    node_id: record.nodeId,
    old_key_id: record.oldKeyId,
    new_key_id: record.newKey.keyId,
    new_key: record.newKey,
    rotated_at: record.rotatedAt,
    signature: record.signature,
    created_at: now.toISOString(),
  })
  return {
    nodeId: record.nodeId,
    oldKeyId: record.oldKeyId,
    newKeyId: record.newKey.keyId,
    rotatedAt: record.rotatedAt,
  }
}
