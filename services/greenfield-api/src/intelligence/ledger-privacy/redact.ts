/**
 * Pure read redaction for a tombstoned mission (migration 179).
 *
 * Accountability for the fact and authority of an action survives; private
 * content stops being served. Each function is an allowlist in effect: the
 * mapped record keeps its ids, types, timestamps, actors and system codes,
 * and every field a person, a planner, a module result or a note can put
 * content into is replaced or dropped:
 *
 * - mission objective, plan summary, step description, approval reason:
 *   the fixed string below (the contract types are strings);
 * - proposal input, execution result, artefact metadata, Ledger payload:
 *   {redacted: true, reason};
 * - evidence source id and URI, artefact URI, idempotency keys, AKI check
 *   detail: dropped. Evidence keeps its kind and hash, never notes.
 *
 * Verdicts, risks, reversibility, tiers, policy versions, checks (id,
 * source, status, reason code) and capabilities are system-produced codes,
 * never client content, and stay. Condition, conflict and constraint
 * strings stay only when they are code-shaped (see codes()), so a future
 * producer that copies free text into one cannot leak it through here.
 *
 * This is logical redaction at the API read paths. The stored rows remain,
 * access-controlled and append-only; physical erasure is required design
 * work, and nothing here claims otherwise.
 */
import type {
  AkiDecision,
  EvidenceReference,
  GovernorDecision,
  IntelligenceApproval,
  IntelligenceArtifact,
  IntelligenceExecution,
  IntelligenceLedgerEvent,
  IntelligenceMission,
  ModulaActionProposal,
} from '@modula/intelligence-contracts'

export type LedgerTombstone = {
  id: string
  missionId: string
  scope: 'mission_payloads'
  reason: 'user_erasure' | 'retention'
  createdAt: string
}

export const REDACTED_TEXT = '[redacted]'

export function redactedPayload(tombstone: LedgerTombstone): {redacted: true; reason: string} {
  return {redacted: true, reason: tombstone.reason}
}

export function redactMission(mission: IntelligenceMission): IntelligenceMission {
  return {...mission, objective: REDACTED_TEXT}
}

export function redactLedgerEvent(event: IntelligenceLedgerEvent, tombstone: LedgerTombstone): IntelligenceLedgerEvent {
  return {...event, payload: redactedPayload(tombstone)}
}

export function redactPlan<T extends {summary: string}>(plan: T): T {
  return {...plan, summary: REDACTED_TEXT}
}

export function redactPlanStep<T extends {description: string}>(step: T): T {
  return {...step, description: REDACTED_TEXT}
}

export function redactProposal(proposal: ModulaActionProposal, tombstone: LedgerTombstone): ModulaActionProposal {
  const {idempotencyKey: _dropped, ...rest} = proposal
  return {...rest, input: redactedPayload(tombstone)}
}

export function redactEvidence(evidence: EvidenceReference): EvidenceReference {
  return {id: evidence.id, kind: evidence.kind, hash: evidence.hash, capturedAt: evidence.capturedAt}
}

export function redactAkiDecision(decision: AkiDecision): AkiDecision {
  return {
    ...decision,
    checks: decision.checks.map(check => ({
      id: check.id, source: check.source, status: check.status, reasonCode: check.reasonCode,
    })),
    evidence: decision.evidence.map(redactEvidence),
    conflicts: codes(decision.conflicts),
    conditions: codes(decision.conditions),
  }
}

export function redactGovernorDecision(decision: GovernorDecision): GovernorDecision {
  return {...decision, constraints: codes(decision.constraints)}
}

export function redactApproval(approval: IntelligenceApproval): IntelligenceApproval {
  return {...approval, reason: REDACTED_TEXT}
}

export function redactExecution(execution: IntelligenceExecution, tombstone: LedgerTombstone): IntelligenceExecution {
  const {idempotencyKey: _dropped, ...rest} = execution
  return {...rest, result: execution.result === undefined ? undefined : redactedPayload(tombstone)}
}

export function redactArtifact(artifact: IntelligenceArtifact, tombstone: LedgerTombstone): IntelligenceArtifact {
  const {uri: _dropped, ...rest} = artifact
  return {...rest, metadata: redactedPayload(tombstone)}
}

/**
 * System codes only: an upper-case code, optionally carrying one
 * identifier-shaped value (AKI_DECISION:<id>, RISK:read_only, TIER:T2,
 * POLICY:tiers-v1, GRANT:<id>). Anything with spaces, lower-case prose or
 * length beyond a code is dropped rather than served.
 */
const CODE = /^[A-Z][A-Z0-9_]{0,63}(:[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/

export function codes(values: readonly string[]): string[] {
  return values.filter(value => CODE.test(value))
}
