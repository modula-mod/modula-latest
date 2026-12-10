/**
 * AKI knowledge incubation, deterministic v1.
 *
 * GAIA proposes, AKI verifies, the Governor authorises, MAR/Modula Runtime
 * executes through the revalidating Command Layer, the Ledger remembers.
 * This module is AKI verification for claims only: pure rules over stored
 * provenance and structured claims. No model call, no deliberation theatre,
 * no source-quality scoring, no free-text semantic contradiction claim.
 * Contradiction is deterministic over normalised subject and predicate
 * within one scope. Confidence is null because no calibrated method exists.
 *
 * Nothing here touches the mission evidence path: AKI v0 action verdicts,
 * evidenceState and MAR verification are unaffected.
 */
import type {
  KnowledgeAssessment,
  KnowledgeEvidence,
  KnowledgeKind,
  KnowledgePolarity,
  KnowledgeScope,
  KnowledgeState,
} from '@modula/intelligence-contracts'

/** Trim, collapse whitespace, lower-case. The only normalisation claimed. */
export function normalizeClaimKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Knowledge lifecycle. PostgreSQL carries the identical guard (migration
 * 176); code and database agree. Canonical is challengeable: it can return
 * to incubating. Rejected, superseded and expired are terminal.
 */
export const KNOWLEDGE_TRANSITIONS: Record<KnowledgeState, readonly KnowledgeState[]> = {
  observed: ['incubating', 'quarantined', 'rejected', 'expired'],
  hypothesised: ['incubating', 'quarantined', 'rejected', 'expired'],
  incubating: ['validated', 'quarantined', 'rejected', 'expired'],
  validated: ['canonical', 'incubating', 'quarantined', 'superseded', 'expired'],
  canonical: ['incubating', 'quarantined', 'superseded', 'expired'],
  quarantined: ['incubating', 'rejected', 'expired'],
  rejected: [],
  superseded: [],
  expired: [],
}

export function canTransitionKnowledge(from: KnowledgeState, to: KnowledgeState): boolean {
  return from === to || KNOWLEDGE_TRANSITIONS[from].includes(to)
}

export function isTerminalKnowledgeState(state: KnowledgeState): boolean {
  return KNOWLEDGE_TRANSITIONS[state].length === 0
}

export type ClaimContradictionInput = {
  id: string
  state: KnowledgeState
  subject: string
  predicate: string
  value: string
  polarity: KnowledgePolarity
}

/** States in which another claim can conflict with the assessed claim. */
const LIVE_CONTRADICTION_STATES: readonly KnowledgeState[] = ['incubating', 'validated', 'canonical']

/**
 * Same normalised subject and predicate, and either a different normalised
 * value or the same value with opposite polarity. Candidates are expected
 * to be from the same scope already (the service query enforces it); only
 * live states count, and a claim never contradicts itself.
 */
export function findClaimContradictions(
  claim: ClaimContradictionInput,
  candidates: readonly ClaimContradictionInput[],
): ClaimContradictionInput[] {
  const subject = normalizeClaimKey(claim.subject)
  const predicate = normalizeClaimKey(claim.predicate)
  const value = normalizeClaimKey(claim.value)
  return candidates.filter(candidate => {
    if (candidate.id === claim.id) return false
    if (!LIVE_CONTRADICTION_STATES.includes(candidate.state)) return false
    if (normalizeClaimKey(candidate.subject) !== subject) return false
    if (normalizeClaimKey(candidate.predicate) !== predicate) return false
    const candidateValue = normalizeClaimKey(candidate.value)
    return candidateValue !== value || candidate.polarity !== claim.polarity
  })
}

export type KnowledgeAssessmentInput = {
  claim: ClaimContradictionInput & {
    ownerAccountId: string
    scope: KnowledgeScope
    kind: KnowledgeKind
    expiresAt: string | null
  }
  evidence: readonly KnowledgeEvidence[]
  /** Same-scope claims that may contradict; filtered deterministically here. */
  candidates?: readonly ClaimContradictionInput[]
  now?: Date
}

/**
 * Independent supporting sources: distinct source id, falling back to
 * distinct content hash. The same source twice is one source. Intake
 * provenance and unidentified evidence never count as corroboration.
 */
function independentSourceKeys(evidence: readonly KnowledgeEvidence[]): Set<string> {
  const keys = new Set<string>()
  for (const row of evidence) {
    if (row.relation !== 'supports' || row.provenance) continue
    if (row.sourceId) keys.add(`source:${row.sourceId}`)
    else if (row.contentHash) keys.add(`hash:${row.contentHash}`)
  }
  return keys
}

export function assessKnowledgeClaim(input: KnowledgeAssessmentInput): KnowledgeAssessment {
  const {claim, evidence} = input
  const now = input.now ?? new Date()
  const supporting = evidence.filter(row => row.relation === 'supports')
  const contradicting = evidence.filter(row => row.relation === 'contradicts')
  const independent = independentSourceKeys(evidence)
  const conflicting = findClaimContradictions(claim, input.candidates ?? [])
  const base = {
    supporting: supporting.length,
    contradicting: contradicting.length,
    independentSources: independent.size,
    conflictingClaimIds: conflicting.map(row => row.id),
    confidence: null,
  } as const

  if (claim.expiresAt && new Date(claim.expiresAt).getTime() <= now.getTime()) {
    return {...base, outcome: 'rejected', reasonCodes: ['CLAIM_EXPIRED']}
  }
  // Provenance is the server-written intake row, explicitly. Corroboration
  // without it proves nothing about where the claim came from, so any
  // evidence at all is not provenance.
  if (!evidence.some(row => row.provenance)) {
    return {...base, outcome: 'insufficient', reasonCodes: ['NO_PROVENANCE']}
  }
  // Conflicts are surfaced, never averaged away, and block eligibility
  // whatever the supporting evidence says.
  if (contradicting.length > 0 || conflicting.length > 0) {
    const reasonCodes: string[] = []
    if (contradicting.length > 0) reasonCodes.push('CONTRADICTING_EVIDENCE')
    if (conflicting.length > 0) reasonCodes.push('CONTRADICTORY_CLAIM')
    return {...base, outcome: 'conflicting', reasonCodes}
  }

  const ownerUserInput = supporting.some(
    row => row.sourceKind === 'user_input' && row.capturedByAccountId === claim.ownerAccountId,
  )

  switch (claim.kind) {
    case 'user_preference':
    case 'user_instruction': {
      // The owner is authoritative about their own preference or instruction
      // in personal scope; no public-fact deliberation. Workspace scope
      // does not get this rule: another member must confirm, or an
      // independent source must support it.
      if (claim.scope === 'personal') {
        return ownerUserInput
          ? {...base, outcome: 'eligible', reasonCodes: ['OWNER_AUTHORITATIVE_IN_PERSONAL_SCOPE']}
          : {...base, outcome: 'insufficient', reasonCodes: ['OWNER_CONFIRMATION_REQUIRED']}
      }
      const memberConfirmation = supporting.some(
        row => row.sourceKind === 'user_input' && row.capturedByAccountId !== claim.ownerAccountId,
      )
      return memberConfirmation || independent.size >= 1
        ? {...base, outcome: 'eligible', reasonCodes: ['WORKSPACE_CONFIRMED']}
        : {...base, outcome: 'insufficient', reasonCodes: ['WORKSPACE_CONFIRMATION_REQUIRED']}
    }
    case 'personal_memory':
      return ownerUserInput
        ? {...base, outcome: 'eligible', reasonCodes: ['OWNER_CONFIRMED']}
        : {...base, outcome: 'insufficient', reasonCodes: ['OWNER_CONFIRMATION_REQUIRED']}
    case 'model_inference': {
      // Never eligible on model or derived evidence alone. An independent
      // non-derived supporting source makes it eligible for the explicit
      // human validate and promote acts; assessment alone promotes nothing.
      const nonDerived = supporting.some(
        row => !row.provenance && row.sourceKind !== 'derived' && Boolean(row.sourceId ?? row.contentHash),
      )
      return nonDerived
        ? {...base, outcome: 'eligible', reasonCodes: ['INDEPENDENT_SOURCE_PRESENT', 'HUMAN_PROMOTION_REQUIRED']}
        : {...base, outcome: 'insufficient', reasonCodes: ['MODEL_INFERENCE_NOT_AUTHORITATIVE']}
    }
    case 'third_party_claim':
    case 'public_factual':
      return independent.size >= 2
        ? {...base, outcome: 'eligible', reasonCodes: ['CORROBORATED']}
        : {...base, outcome: 'insufficient', reasonCodes: ['INSUFFICIENT_CORROBORATION']}
    case 'permission_delegation':
      // Unreachable through the API, refused here too: delegations are
      // authority records, not knowledge.
      return {...base, outcome: 'rejected', reasonCodes: ['AUTHORITY_RECORD_NOT_KNOWLEDGE']}
  }
}
