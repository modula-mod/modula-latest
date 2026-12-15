import {createHash} from 'node:crypto'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {FEDERATION_PROTOCOL_VERSION} from './envelope.js'

/**
 * Account handoff contract and cutover state machine (GF-D09-01, first
 * slice), implementing docs/protocol/05-transfer-contract.md and
 * docs/protocol/schemas/transfer-contract.schema.json.
 *
 * This is the decision layer only, in the style of reconciliation.ts: pure,
 * I/O-free, no tables, no routes, no transport, no snapshot, no peers.
 * Nobody can migrate because this file exists. A runtime engine must still
 * persist the record durably, perform the authority compare-and-swap in a
 * strongly consistent store, move encrypted bytes (media-blob.ts is the
 * blob format), and prove itself between two actual independent nodes
 * before any UI is enabled (doc 05 minimum acceptance). What this slice
 * fixes now is the part that must never be improvised later: which
 * transitions exist, what evidence each one demands, and where rollback
 * stops being possible.
 *
 * Rules, fail-closed:
 * - The contract is validated against the schema plus the normative
 *   exclusions: licences, installation instances, mailbox credentials,
 *   passwords, keys, tokens, payment/wallet secrets, private messaging
 *   keys and certificate records can never appear in selected_domains, and
 *   a module reinstall candidate carries a catalogue id and an optional
 *   version preference only - extra fields (where a licence object would
 *   hide) are rejected.
 * - The happy path is doc 05's, in order, with no silent jump forward.
 *   Evidence gates: a checkpoint before transfer, manifest/count/media
 *   verification before fencing, a confirmed fence plus final delta check
 *   before switching, an explicit compare-and-swap expectation at the
 *   switch, and a receipt plus an explicit mailbox outcome before
 *   completion. Mailbox continuity has no decided mechanism, so completion
 *   requires a mailbox_result_ref that records either a verified outcome
 *   or an explicitly unsupported one - silence is not an outcome, and this
 *   code promises no portability.
 * - Authority is one node at one epoch. The contract epoch must be greater
 *   than the current epoch; the switch succeeds only if the caller's
 *   expected node/epoch still match (a stale writer loses). After the
 *   switch there is no rollback: recovery is forward, or an independently
 *   authorised reverse handoff with a new contract and a higher epoch.
 * - Before the switch, rollback is allowed - but after fencing it demands
 *   proof of which authority epoch is valid (doc 05 failure policy), and
 *   that proof must still name the source. Ambiguous authority goes to
 *   MANUAL_RECOVERY_REQUIRED, never to a guess.
 * - Every transition carries an idempotency event id; re-offering the same
 *   event is rejected as a replay rather than applied twice. Records are
 *   immutable: each transition returns a new record with history.
 * - A source tombstone can be recorded only after COMPLETED, under a named
 *   retention policy. It is a statement that the source copy is final and
 *   must not be reactivated; it deletes nothing by itself.
 */

export const HANDOFF_HAPPY_PATH = [
  'DRAFT',
  'PREFLIGHTING',
  'READY',
  'APPROVED',
  'SNAPSHOTTING',
  'TRANSFERRING',
  'IMPORTING',
  'REPLAYING_DELTA',
  'VERIFYING',
  'FENCING_SOURCE',
  'SWITCHING_AUTHORITY',
  'FINALISING',
  'COMPLETED',
] as const

export const HANDOFF_EXCEPTION_STATES = [
  'PAUSED',
  'FAILED',
  'ROLLING_BACK',
  'ROLLED_BACK',
  'MANUAL_RECOVERY_REQUIRED',
] as const

export type HandoffState =
  | (typeof HANDOFF_HAPPY_PATH)[number]
  | (typeof HANDOFF_EXCEPTION_STATES)[number]

/** Doc 05 normative exclusions, as domain identifiers that may never be selected. */
export const HANDOFF_NEVER_TRANSFERRED_DOMAINS = [
  'module_licences',
  'licences',
  'licence_grants',
  'installation_instances',
  'module_installations',
  'mailbox_credentials',
  'passwords',
  'keys',
  'private_keys',
  'tokens',
  'oauth_tokens',
  'payment_credentials',
  'wallet_secrets',
  'private_messaging_keys',
  'certificate_records',
] as const

export type ModuleReinstallCandidate = {
  catalogue_id: string
  version_preference?: string
}

/** Doc 05 transfer contract, wire field names, all fields required. */
export type TransferContract = {
  migration_id: string
  principal_id: string
  source_node_id: string
  destination_node_id: string
  /** The epoch the cutover will switch to. Greater than the source's current epoch. */
  authority_epoch: number
  protocol_version: typeof FEDERATION_PROTOCOL_VERSION
  selected_domains: string[]
  excluded_domains: string[]
  manifest_digest: string
  consent_proof_ref: string
  state: HandoffState
  checkpoint_ref: string | null
  receipt_ref: string | null
  created_at: string
  updated_at: string
  module_reinstall_candidates: ModuleReinstallCandidate[]
  eligible_module_data_manifest_refs: string[]
  mailbox_plan_ref: string | null
  module_reinstall_result_ref: string | null
  mailbox_result_ref: string | null
}

export type HandoffAuthority = {
  nodeId: string
  epoch: number
  /** True once the source writer is fenced and until authority switches. */
  sourceFenced: boolean
}

export type HandoffTombstone = {
  principalId: string
  sourceNodeId: string
  destinationNodeId: string
  authorityEpoch: number
  retentionPolicyRef: string
  tombstonedAt: string
}

export type HandoffHistoryEntry = {
  eventId: string
  from: HandoffState
  to: HandoffState
  at: string
  detail: string
}

export type HandoffRecord = {
  contract: TransferContract
  authority: HandoffAuthority
  /** State to return to from PAUSED; null otherwise. */
  resumeState: HandoffState | null
  tombstone: HandoffTombstone | null
  appliedEventIds: readonly string[]
  history: readonly HandoffHistoryEntry[]
}

export type HandoffErrorCode =
  | 'INVALID_CONTRACT'
  | 'ILLEGAL_TRANSITION'
  | 'MISSING_EVIDENCE'
  | 'VERIFICATION_MISMATCH'
  | 'AUTHORITY_CONFLICT'
  | 'ROLLBACK_FORBIDDEN'
  | 'EVENT_REPLAY'
  | 'TERMINAL'

export class HandoffError extends Error {
  constructor(
    readonly code: HandoffErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'HandoffError'
  }
}

const CONTRACT_FIELDS = [
  'migration_id', 'principal_id', 'source_node_id', 'destination_node_id',
  'authority_epoch', 'protocol_version', 'selected_domains', 'excluded_domains',
  'manifest_digest', 'consent_proof_ref', 'state', 'checkpoint_ref',
  'receipt_ref', 'created_at', 'updated_at', 'module_reinstall_candidates',
  'eligible_module_data_manifest_refs', 'mailbox_plan_ref',
  'module_reinstall_result_ref', 'mailbox_result_ref',
] as const

const ALL_STATES: readonly string[] = [...HANDOFF_HAPPY_PATH, ...HANDOFF_EXCEPTION_STATES]
const MANIFEST_DIGEST_PATTERN = /^(sha256:)?[0-9a-f]{64}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmptyString)
}

function nullableRef(value: unknown): value is string | null {
  return value === null || nonEmptyString(value)
}

/**
 * Validate a transfer contract. Returns every problem found, so a caller
 * can show them all; an empty array means the contract is well-formed.
 * Well-formed is not authorised: consent, trust and preflight are engine
 * checks this pure layer cannot perform.
 */
export function transferContractProblems(value: unknown): string[] {
  if (!isPlainRecord(value)) return ['contract must be an object']
  const problems: string[] = []
  const keys = Object.keys(value)
  if (keys.length !== CONTRACT_FIELDS.length || !CONTRACT_FIELDS.every(f => keys.includes(f))) {
    problems.push('contract must have exactly the doc 05 fields (additionalProperties: false)')
  }
  for (const field of ['migration_id', 'principal_id', 'source_node_id', 'destination_node_id', 'consent_proof_ref'] as const) {
    if (!nonEmptyString(value[field])) problems.push(`${field} must be a non-empty string`)
  }
  if (nonEmptyString(value.source_node_id) && value.source_node_id === value.destination_node_id) {
    problems.push('source_node_id and destination_node_id must differ')
  }
  if (!Number.isSafeInteger(value.authority_epoch) || (value.authority_epoch as number) < 1) {
    problems.push('authority_epoch must be an integer >= 1')
  }
  if (value.protocol_version !== FEDERATION_PROTOCOL_VERSION) {
    problems.push(`protocol_version must be exactly ${FEDERATION_PROTOCOL_VERSION}`)
  }
  if (!stringArray(value.selected_domains) || value.selected_domains.length === 0) {
    problems.push('selected_domains must be a non-empty array of strings')
  }
  if (!stringArray(value.excluded_domains)) problems.push('excluded_domains must be an array of strings')
  if (stringArray(value.selected_domains) && stringArray(value.excluded_domains)) {
    const selected = value.selected_domains
    const excluded = value.excluded_domains
    if (new Set(selected).size !== selected.length) problems.push('selected_domains must not repeat a domain')
    if (new Set(excluded).size !== excluded.length) problems.push('excluded_domains must not repeat a domain')
    for (const domain of selected) {
      if (excluded.includes(domain)) problems.push(`domain ${domain} is both selected and excluded`)
      if ((HANDOFF_NEVER_TRANSFERRED_DOMAINS as readonly string[]).includes(domain)) {
        problems.push(`domain ${domain} is never transferred (doc 05 exclusions)`)
      }
    }
  }
  if (typeof value.manifest_digest !== 'string' || !MANIFEST_DIGEST_PATTERN.test(value.manifest_digest)) {
    problems.push('manifest_digest must be SHA-256 hex, optionally sha256: prefixed')
  }
  if (typeof value.state !== 'string' || !ALL_STATES.includes(value.state)) {
    problems.push('state must be a doc 05 cutover state')
  }
  for (const field of ['checkpoint_ref', 'receipt_ref', 'mailbox_plan_ref', 'module_reinstall_result_ref', 'mailbox_result_ref'] as const) {
    if (!nullableRef(value[field])) problems.push(`${field} must be present and a non-empty string or null`)
  }
  for (const field of ['created_at', 'updated_at'] as const) {
    if (!nonEmptyString(value[field]) || Number.isNaN(Date.parse(value[field] as string))) {
      problems.push(`${field} must be an ISO 8601 timestamp`)
    }
  }
  if (
    nonEmptyString(value.created_at) && nonEmptyString(value.updated_at) &&
    !(Date.parse(value.created_at) <= Date.parse(value.updated_at))
  ) {
    problems.push('updated_at must not be before created_at')
  }
  if (!Array.isArray(value.module_reinstall_candidates)) {
    problems.push('module_reinstall_candidates must be an array')
  } else {
    for (const candidate of value.module_reinstall_candidates) {
      if (!isPlainRecord(candidate) || !nonEmptyString(candidate.catalogue_id)) {
        problems.push('each module reinstall candidate needs a catalogue_id')
        continue
      }
      const extra = Object.keys(candidate).filter(k => k !== 'catalogue_id' && k !== 'version_preference')
      if (extra.length > 0) {
        problems.push(`module reinstall candidate ${candidate.catalogue_id} carries extra fields (${extra.join(', ')}); candidates are informational only, never licence or installation state`)
      }
      if (candidate.version_preference !== undefined && !nonEmptyString(candidate.version_preference)) {
        problems.push(`module reinstall candidate ${candidate.catalogue_id} version_preference must be a non-empty string`)
      }
    }
  }
  if (!stringArray(value.eligible_module_data_manifest_refs)) {
    problems.push('eligible_module_data_manifest_refs must be an array of strings')
  }
  return problems
}

/** SHA-256 hex of the canonical JSON (doc 05). A digest, not a signature. */
export function transferContractDigest(contract: TransferContract): string {
  return createHash('sha256').update(Buffer.from(canonicalJsonStringify(contract), 'utf8')).digest('hex')
}

/**
 * Prepare a handoff record from a DRAFT contract and the principal's
 * current authority, as read from the strongly consistent store by the
 * caller. Refuses a contract that does not move authority forward.
 */
export function prepareHandoff(
  contract: TransferContract,
  currentAuthority: {nodeId: string; epoch: number},
): HandoffRecord {
  const problems = transferContractProblems(contract)
  if (problems.length > 0) throw new HandoffError('INVALID_CONTRACT', problems.join('; '))
  if (contract.state !== 'DRAFT') {
    throw new HandoffError('INVALID_CONTRACT', `A handoff is prepared from DRAFT, not ${contract.state}`)
  }
  if (currentAuthority.nodeId !== contract.source_node_id) {
    throw new HandoffError('AUTHORITY_CONFLICT', 'Current authority is not the contract source node')
  }
  if (!Number.isSafeInteger(currentAuthority.epoch) || currentAuthority.epoch < 0) {
    throw new HandoffError('AUTHORITY_CONFLICT', 'Current authority epoch must be an integer >= 0')
  }
  if (contract.authority_epoch <= currentAuthority.epoch) {
    throw new HandoffError(
      'AUTHORITY_CONFLICT',
      `Contract epoch ${contract.authority_epoch} must be greater than the current epoch ${currentAuthority.epoch}`,
    )
  }
  return {
    contract: {...contract},
    authority: {nodeId: currentAuthority.nodeId, epoch: currentAuthority.epoch, sourceFenced: false},
    resumeState: null,
    tombstone: null,
    appliedEventIds: [],
    history: [],
  }
}

export type HandoffVerificationEvidence = {
  /** Digest of the manifest the destination actually verified. */
  manifestDigest: string
  expectedCounts: Record<string, number>
  observedCounts: Record<string, number>
  mediaBlobsExpected: number
  /** Blobs that opened and were accepted exactly once (media-blob.ts). */
  mediaBlobsVerified: number
}

export type HandoffTransitionInput = {
  /** Idempotency key for this transition. Re-offering it is a replay. */
  eventId: string
  to: HandoffState
  at?: Date
  detail?: string
  checkpointRef?: string
  receiptRef?: string
  mailboxResultRef?: string
  moduleReinstallResultRef?: string
  verification?: HandoffVerificationEvidence
  /** Confirmation that the source writer is fenced and the final delta verified. */
  fence?: {fencedNodeId: string; fencedEpoch: number; finalDeltaVerified: boolean}
  /** Compare-and-swap expectation for the authority switch. */
  expectedAuthority?: {nodeId: string; epoch: number}
  /** Proof of which authority is valid, demanded for rollback after fencing. */
  authorityProof?: {nodeId: string; epoch: number}
  /** Confirmation that destination staging was discarded, for ROLLED_BACK. */
  stagingDiscarded?: boolean
}

const TERMINAL: readonly HandoffState[] = ['COMPLETED', 'ROLLED_BACK']
/** States in which the source may already be fenced or the switch in flight. */
const FENCED_OR_SWITCHING: readonly HandoffState[] = ['FENCING_SOURCE', 'SWITCHING_AUTHORITY']

function countsMatch(expected: Record<string, number>, observed: Record<string, number>): boolean {
  const keys = Object.keys(expected)
  if (keys.length !== Object.keys(observed).length) return false
  return keys.every(
    key =>
      Number.isSafeInteger(expected[key]) && expected[key] >= 0 &&
      Object.prototype.hasOwnProperty.call(observed, key) &&
      observed[key] === expected[key],
  )
}

function normaliseDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest
}

/**
 * Apply one transition, returning a new record. Throws HandoffError on any
 * illegal move or missing/mismatching evidence; a failed transition changes
 * nothing. The engine persists the returned record (and, at the switch,
 * performs the real compare-and-swap) - this function decides, it does not
 * store.
 */
export function transitionHandoff(record: HandoffRecord, input: HandoffTransitionInput): HandoffRecord {
  const from = record.contract.state
  const to = input.to
  const at = (input.at ?? new Date()).toISOString()
  if (!nonEmptyString(input.eventId)) throw new HandoffError('MISSING_EVIDENCE', 'eventId is required')
  if (record.appliedEventIds.includes(input.eventId)) {
    throw new HandoffError('EVENT_REPLAY', `event ${input.eventId} was already applied`)
  }
  if (TERMINAL.includes(from)) {
    throw new HandoffError(
      'TERMINAL',
      from === 'COMPLETED'
        ? 'A completed handoff is final; moving back needs an independently authorised reverse handoff'
        : 'A rolled-back handoff is final; a new attempt needs a new contract',
    )
  }
  if (to === from) throw new HandoffError('ILLEGAL_TRANSITION', `Already in ${from}`)

  let contract: TransferContract = {...record.contract, state: to, updated_at: at}
  let authority = record.authority
  let resumeState = record.resumeState

  const happyIndex = (HANDOFF_HAPPY_PATH as readonly string[]).indexOf(from)
  const isNextHappy =
    happyIndex >= 0 && HANDOFF_HAPPY_PATH[happyIndex + 1] === to

  if (isNextHappy) {
    if (to === 'TRANSFERRING') {
      const checkpointRef = input.checkpointRef ?? contract.checkpoint_ref
      if (!nonEmptyString(checkpointRef)) {
        throw new HandoffError('MISSING_EVIDENCE', 'A retained source checkpoint_ref is required before transfer')
      }
      contract = {...contract, checkpoint_ref: checkpointRef}
    }
    if (to === 'FENCING_SOURCE') {
      const evidence = input.verification
      if (!evidence) throw new HandoffError('MISSING_EVIDENCE', 'Verification evidence is required before fencing the source')
      if (normaliseDigest(evidence.manifestDigest) !== normaliseDigest(contract.manifest_digest)) {
        throw new HandoffError('VERIFICATION_MISMATCH', 'Verified manifest digest does not match the contract')
      }
      if (!countsMatch(evidence.expectedCounts, evidence.observedCounts)) {
        throw new HandoffError('VERIFICATION_MISMATCH', 'Observed counts do not match the manifest counts')
      }
      if (
        !Number.isSafeInteger(evidence.mediaBlobsExpected) || evidence.mediaBlobsExpected < 0 ||
        evidence.mediaBlobsVerified !== evidence.mediaBlobsExpected
      ) {
        throw new HandoffError('VERIFICATION_MISMATCH', 'Not every expected media blob was verified exactly once')
      }
    }
    if (to === 'SWITCHING_AUTHORITY') {
      const fence = input.fence
      if (!fence || fence.finalDeltaVerified !== true) {
        throw new HandoffError('MISSING_EVIDENCE', 'A confirmed source fence with final delta verification is required before switching authority')
      }
      if (fence.fencedNodeId !== contract.source_node_id || fence.fencedEpoch !== authority.epoch) {
        throw new HandoffError('AUTHORITY_CONFLICT', 'The fence does not name the source node at the current epoch')
      }
      authority = {...authority, sourceFenced: true}
    }
    if (to === 'FINALISING') {
      // The cutover itself. The engine performs this compare-and-swap in
      // its strongly consistent store; here the expectation must match the
      // record exactly, so a stale writer's switch is refused, not merged.
      const expected = input.expectedAuthority
      if (!expected) throw new HandoffError('MISSING_EVIDENCE', 'The authority switch requires a compare-and-swap expectation')
      if (!authority.sourceFenced) throw new HandoffError('AUTHORITY_CONFLICT', 'The source is not fenced')
      if (expected.nodeId !== authority.nodeId || expected.epoch !== authority.epoch) {
        throw new HandoffError(
          'AUTHORITY_CONFLICT',
          `Expected authority ${expected.nodeId}@${expected.epoch}, actual ${authority.nodeId}@${authority.epoch}; a stale writer does not switch authority`,
        )
      }
      authority = {nodeId: contract.destination_node_id, epoch: contract.authority_epoch, sourceFenced: false}
    }
    if (to === 'COMPLETED') {
      const receiptRef = input.receiptRef ?? contract.receipt_ref
      const mailboxResultRef = input.mailboxResultRef ?? contract.mailbox_result_ref
      if (!nonEmptyString(receiptRef)) {
        throw new HandoffError('MISSING_EVIDENCE', 'A signed receipt_ref is required to complete')
      }
      if (!nonEmptyString(mailboxResultRef)) {
        throw new HandoffError(
          'MISSING_EVIDENCE',
          'An explicit mailbox_result_ref is required to complete: a verified outcome or a recorded unsupported state, never silence',
        )
      }
      contract = {
        ...contract,
        receipt_ref: receiptRef,
        mailbox_result_ref: mailboxResultRef,
        module_reinstall_result_ref: input.moduleReinstallResultRef ?? contract.module_reinstall_result_ref,
      }
    }
  } else if (to === 'PAUSED') {
    if (happyIndex < 1 || FENCED_OR_SWITCHING.includes(from) || from === 'FINALISING') {
      throw new HandoffError('ILLEGAL_TRANSITION', `A handoff in ${from} cannot pause; a fenced source is resolved, not parked`)
    }
    resumeState = from
  } else if (from === 'PAUSED' && record.resumeState !== null && to === record.resumeState) {
    resumeState = null
  } else if (to === 'FAILED') {
    if (FENCED_OR_SWITCHING.includes(from) || from === 'FINALISING' || from === 'ROLLING_BACK') {
      throw new HandoffError(
        'ILLEGAL_TRANSITION',
        `Failure in ${from} is not a plain FAILED: authority may be ambiguous, so it requires manual recovery or an evidenced rollback`,
      )
    }
    resumeState = null
  } else if (to === 'MANUAL_RECOVERY_REQUIRED') {
    resumeState = null
  } else if (to === 'ROLLING_BACK') {
    if (from === 'FINALISING' || authority.nodeId === contract.destination_node_id) {
      throw new HandoffError(
        'ROLLBACK_FORBIDDEN',
        'Authority has switched; the stale source is never simply reactivated. Recover forward or run an independently authorised reverse handoff',
      )
    }
    if (from === 'DRAFT') throw new HandoffError('ILLEGAL_TRANSITION', 'A draft has nothing to roll back')
    if (FENCED_OR_SWITCHING.includes(from) || from === 'MANUAL_RECOVERY_REQUIRED' || authority.sourceFenced) {
      const proof = input.authorityProof
      if (!proof) {
        throw new HandoffError('MISSING_EVIDENCE', 'Rollback after fencing must prove which authority epoch is valid')
      }
      if (proof.nodeId !== contract.source_node_id || proof.epoch !== authority.epoch) {
        throw new HandoffError('AUTHORITY_CONFLICT', 'The authority proof does not still name the source at the current epoch')
      }
    }
    resumeState = null
  } else if (to === 'ROLLED_BACK') {
    if (from !== 'ROLLING_BACK') throw new HandoffError('ILLEGAL_TRANSITION', `ROLLED_BACK is reached from ROLLING_BACK, not ${from}`)
    if (input.stagingDiscarded !== true) {
      throw new HandoffError('MISSING_EVIDENCE', 'Destination staging must be confirmed discarded; the source stays authoritative')
    }
    authority = {...authority, sourceFenced: false}
  } else {
    throw new HandoffError('ILLEGAL_TRANSITION', `${from} -> ${to} is not a doc 05 transition; there is no silent jump forward`)
  }

  return {
    ...record,
    contract,
    authority,
    resumeState,
    appliedEventIds: [...record.appliedEventIds, input.eventId],
    history: [
      ...record.history,
      {eventId: input.eventId, from, to, at, detail: input.detail ?? ''},
    ],
  }
}

/**
 * Record the source tombstone after completion, under a named retention
 * policy (doc 05 step 11). A statement of finality for the source copy -
 * peers repair from the destination at the new epoch (reconciliation.ts
 * requires the handoff proof) and the source must not be reactivated. It
 * deletes nothing; retention/deletion execution is engine and policy work.
 */
export function tombstoneHandoffSource(
  record: HandoffRecord,
  input: {retentionPolicyRef: string; at?: Date},
): HandoffRecord {
  if (record.contract.state !== 'COMPLETED') {
    throw new HandoffError('ILLEGAL_TRANSITION', `Only a completed handoff tombstones its source, not ${record.contract.state}`)
  }
  if (record.tombstone !== null) throw new HandoffError('TERMINAL', 'The source is already tombstoned')
  if (!nonEmptyString(input.retentionPolicyRef)) {
    throw new HandoffError('MISSING_EVIDENCE', 'A retention policy reference is required; source finalisation is never policy-free')
  }
  return {
    ...record,
    tombstone: {
      principalId: record.contract.principal_id,
      sourceNodeId: record.contract.source_node_id,
      destinationNodeId: record.contract.destination_node_id,
      authorityEpoch: record.contract.authority_epoch,
      retentionPolicyRef: input.retentionPolicyRef,
      tombstonedAt: (input.at ?? new Date()).toISOString(),
    },
  }
}
