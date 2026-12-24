import {canonicalSignableBytes, ed25519Verify} from '@modula/greenfield-identity'
import {DirectoryError} from './errors.js'
import type {DirectoryOptions} from './registration.js'
import {resolveNow} from './registration.js'
import {toPublicRecord} from './types.js'
import type {DirectoryStore} from './store.js'
import type {
  DirectoryRecordStatus,
  OperatorConfirmation,
  RetirementAttestation,
  RetirementRecord,
  StoredDirectoryRecord,
} from './types.js'

/**
 * Lifecycle transitions, executed (D04 05-lifecycle.md, AC3). Only the
 * Master directory authority changes a node's status (v1.0: the Master
 * operator — admin-gated in the API). Every transition is recorded with
 * timestamp + reason + actor and is enumerable via listTransitions().
 *
 * State machine:
 *   pending/certified → suspended → certified (reinstate, only a node still holding certification) | pending (reinstate otherwise, or when re-certification is required)
 *   pending/certified/suspended/quarantined → revoked (terminal; never reinstated under the same node_id)
 *   certified/suspended/quarantined → retired (terminal; tombstoned; retirement gate applies)
 *   certified/suspended → quarantined → pending (lift; re-certification required, U6)
 *   pending → certified (certify; see registration.ts)
 *   pending → lapsed (lapse; see registration.ts)
 */

function requireRecord(record: StoredDirectoryRecord | null, nodeId: string): StoredDirectoryRecord {
  if (!record) throw new DirectoryError('NODE_NOT_FOUND', `Node ${nodeId} is not registered`)
  return record
}

async function applyTransition(
  store: DirectoryStore,
  record: StoredDirectoryRecord,
  to: DirectoryRecordStatus,
  reason: string,
  actor: string,
  now: Date,
  patch: Partial<Omit<StoredDirectoryRecord, 'node_id'>>,
): Promise<StoredDirectoryRecord> {
  const updated = await store.updateRecord(record.node_id, {
    ...patch,
    status: to,
    updated_at: now.toISOString(),
  })
  if (!updated) throw new DirectoryError('NODE_NOT_FOUND', `Node ${record.node_id} is not registered`)
  await store.insertTransition({
    node_id: record.node_id,
    from_status: record.status,
    to_status: to,
    reason,
    actor,
    created_at: now.toISOString(),
  })
  return updated
}

/** Suspend: the directory stops serving the node's records for new discovery (excluded from the published set); peers re-checking refuse authority-changing events from it. */
export async function suspendNode(
  store: DirectoryStore,
  nodeId: string,
  reason: string,
  actor: string,
  opts: DirectoryOptions = {},
): Promise<StoredDirectoryRecord> {
  const now = resolveNow(opts)
  const record = requireRecord(await store.getRecordByNodeId(nodeId), nodeId)
  if (record.status !== 'pending' && record.status !== 'certified') {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Only a pending or certified node can be suspended; node ${nodeId} is ${record.status}`,
    )
  }
  return applyTransition(store, record, 'suspended', reason, actor, now, {
    suspended_at: now.toISOString(),
    suspension_reason: reason,
  })
}

/** Reinstate a suspended node: back to `certified` only when it still
 * holds the certification it was suspended with, otherwise to `pending`
 * (D04 05-lifecycle.md). Reinstatement never certifies — that is
 * certifyNode and its checklist alone. */
export async function reinstateNode(
  store: DirectoryStore,
  nodeId: string,
  reason: string,
  actor: string,
  opts: DirectoryOptions & {requireRecertification?: boolean} = {},
): Promise<StoredDirectoryRecord> {
  const now = resolveNow(opts)
  const record = requireRecord(await store.getRecordByNodeId(nodeId), nodeId)
  if (record.status !== 'suspended') {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Only a suspended node can be reinstated; node ${nodeId} is ${record.status}`,
    )
  }
  // Suspension preserves trust_level and certified_at, so they are what
  // tells a suspended certified node from a suspended pending one: a
  // node that never certified, and one whose certification an earlier
  // reinstatement already withdrew for re-certification, both carry
  // unverified/null and must return to pending, not be certified here
  // without the checklist. An inconsistent record, and a local_proof
  // manifest (which certifyNode can never certify), fail the same way.
  const mayRestoreCertification =
    !opts.requireRecertification &&
    record.trust_level === 'certified' &&
    record.certified_at !== null &&
    record.manifest.local_proof !== true
  const target = mayRestoreCertification ? 'certified' : 'pending'
  return applyTransition(store, record, target, reason, actor, now, {
    suspended_at: null,
    suspension_reason: null,
    trust_level: target === 'certified' ? 'certified' : 'unverified',
    certified_at: target === 'certified' ? record.certified_at : null,
  })
}

/** Revoke: permanent. The NODE_IDENTITY key is distrusted once the revocation is published, and the node is never reinstated under the same node_id. */
export async function revokeNode(
  store: DirectoryStore,
  nodeId: string,
  reason: string,
  actor: string,
  opts: DirectoryOptions = {},
): Promise<StoredDirectoryRecord> {
  const now = resolveNow(opts)
  const record = requireRecord(await store.getRecordByNodeId(nodeId), nodeId)
  if (
    record.status !== 'pending' &&
    record.status !== 'certified' &&
    record.status !== 'suspended' &&
    record.status !== 'quarantined'
  ) {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Node ${nodeId} is ${record.status} and cannot be revoked`,
    )
  }
  return applyTransition(store, record, 'revoked', reason, actor, now, {
    revoked_at: now.toISOString(),
    revocation_reason: reason,
    quarantined_at: null,
    quarantine_reason: null,
    quarantined_by: null,
    status_before_quarantine: null,
  })
}

export type RetireInput = {
  attestation: RetirementAttestation
  /** Id of the Master-operator-signed emergency-plan record covering the remaining accounts, when any remain. */
  emergencyPlanId?: string | null
  /** The Master operator's out-of-band confirmation (U13 fallback: no account-home ledger exists in the repo). Always required. */
  operatorConfirmation: OperatorConfirmation
}

function verifyRetirementAttestation(record: StoredDirectoryRecord, attestation: RetirementAttestation): void {
  if (attestation.node_id !== record.node_id) {
    throw new DirectoryError('RETIREMENT_ATTESTATION_INVALID', 'Attestation node_id does not match the retiring node')
  }
  if (!Array.isArray(attestation.accounts)) {
    throw new DirectoryError('RETIREMENT_ATTESTATION_INVALID', 'Attestation accounts must be an array')
  }
  const key = record.manifest.key_directory.keys.find(item => item.keyId === record.manifest.key_id) ?? null
  if (!key || key.purpose !== 'NODE_IDENTITY' || key.state !== 'ACTIVE') {
    throw new DirectoryError(
      'RETIREMENT_ATTESTATION_INVALID',
      'The attestation must be signed by the node\u2019s ACTIVE NODE_IDENTITY key',
    )
  }
  const payload = {accounts: attestation.accounts, node_id: attestation.node_id}
  const ok = ed25519Verify(key.publicKeyDerBase64, canonicalSignableBytes(payload), attestation.signature)
  if (!ok) {
    throw new DirectoryError('RETIREMENT_ATTESTATION_INVALID', 'Attestation signature does not verify under the node NODE_IDENTITY key')
  }
}

/**
 * Retire a node (D04 05-lifecycle.md, AC3, U13 fallback). The node_id is
 * tombstoned and the last-known record is served with status `retired`, so
 * peers fail closed. The gate is a check, not a checkbox: retirement is
 * refused while the node still holds authoritative accounts (attested
 * accounts non-empty) unless covered by an approved emergency plan, and
 * refused without the Master operator's out-of-band confirmation recorded
 * in the retirement record. (No account-home ledger exists in the repo to
 * check the attestation against — a false empty attestation is a protocol
 * violation leading to suspension.)
 */
export async function retireNode(
  store: DirectoryStore,
  nodeId: string,
  reason: string,
  actor: string,
  input: RetireInput,
  opts: DirectoryOptions = {},
): Promise<{record: StoredDirectoryRecord; retirement: RetirementRecord}> {
  const now = resolveNow(opts)
  const record = requireRecord(await store.getRecordByNodeId(nodeId), nodeId)
  if (record.status !== 'certified' && record.status !== 'suspended' && record.status !== 'quarantined') {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Only a certified, suspended or quarantined node can retire; node ${nodeId} is ${record.status}`,
    )
  }
  if (!input.operatorConfirmation?.confirmedBy || !input.operatorConfirmation?.confirmedAt) {
    throw new DirectoryError(
      'RETIREMENT_NEEDS_OPERATOR_CONFIRMATION',
      'Retirement needs the Master operator\u2019s out-of-band confirmation recorded in the retirement record (U13 fallback)',
    )
  }
  verifyRetirementAttestation(record, input.attestation)
  const emergencyPlanId = input.emergencyPlanId ?? null
  if (input.attestation.accounts.length > 0 && !emergencyPlanId) {
    throw new DirectoryError(
      'RETIREMENT_REFUSED_ACCOUNTS',
      `Node ${nodeId} still holds ${input.attestation.accounts.length} authoritative account(s); retire it only under an approved emergency plan`,
    )
  }
  const retired = await applyTransition(store, record, 'retired', reason, actor, now, {
    retired_at: now.toISOString(),
    quarantined_at: null,
    quarantine_reason: null,
    quarantined_by: null,
    status_before_quarantine: null,
  })
  const retirement: RetirementRecord = {
    node_id: nodeId,
    attested_account_count: input.attestation.accounts.length,
    attestation: input.attestation,
    emergency_plan_id: emergencyPlanId,
    operator_confirmation: input.operatorConfirmation,
    created_at: now.toISOString(),
  }
  await store.insertRetirement(retirement)
  await store.insertTombstone({
    node_id: nodeId,
    retired_at: now.toISOString(),
    reason,
    last_known_record: toPublicRecord(retired),
    created_at: now.toISOString(),
  })
  return {record: retired, retirement}
}

/**
 * Quarantine (U6, AC7): active containment after a trust incident.
 * Trigger: Master directory authority only, manual, reason + actor
 * recorded. No automatic quarantine in v1.0. Effects: the quarantined
 * peer's envelopes are HELD (a separate hold state in the receiver's
 * inbox — D05 `federation_inbox_received.status = 'held'`, NOT
 * dead-lettered); its discovery records are not accepted; it cannot
 * certify, register a new manifest, or have delegations accepted while
 * quarantined. Its records are not served at all (direct fetch 404s),
 * unlike suspension, where the last-known record is still returned as an
 * explicit answer. Exit is by Master lift only; lift always goes to
 * `pending` — reinstatement requires re-certification.
 */
export async function quarantineNode(
  store: DirectoryStore,
  nodeId: string,
  reason: string,
  actor: string,
  opts: DirectoryOptions = {},
): Promise<StoredDirectoryRecord> {
  const now = resolveNow(opts)
  const record = requireRecord(await store.getRecordByNodeId(nodeId), nodeId)
  if (record.status !== 'certified' && record.status !== 'suspended') {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Only a certified or suspended node can be quarantined; node ${nodeId} is ${record.status}`,
    )
  }
  return applyTransition(store, record, 'quarantined', reason, actor, now, {
    quarantined_at: now.toISOString(),
    quarantine_reason: reason,
    quarantined_by: actor,
    status_before_quarantine: record.status,
  })
}

/** Lift quarantine (U6): Master authority only, reason + actor recorded; the node returns to `pending` and must re-certify. History is retained in the transitions log. */
export async function liftQuarantine(
  store: DirectoryStore,
  nodeId: string,
  reason: string,
  actor: string,
  opts: DirectoryOptions = {},
): Promise<StoredDirectoryRecord> {
  const now = resolveNow(opts)
  const record = requireRecord(await store.getRecordByNodeId(nodeId), nodeId)
  if (record.status !== 'quarantined') {
    throw new DirectoryError(
      'INVALID_TRANSITION',
      `Only a quarantined node can leave quarantine; node ${nodeId} is ${record.status}`,
    )
  }
  return applyTransition(store, record, 'pending', reason, actor, now, {
    quarantined_at: null,
    quarantine_reason: null,
    quarantined_by: null,
    status_before_quarantine: null,
    // Quarantine can be entered from suspension; the pending record lift
    // returns must not keep that suspension stamp or reason (the history
    // is retained in the transitions log).
    suspended_at: null,
    suspension_reason: null,
    trust_level: 'unverified',
    certified_at: null,
  })
}

/** Every transition for a node, oldest first (AC3: enumerable by an operator). Works for lapsed nodes too — the transitions outlive the record. */
export async function listNodeTransitions(store: DirectoryStore, nodeId: string) {
  return store.listTransitions(nodeId)
}
