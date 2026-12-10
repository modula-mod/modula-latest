/**
 * Knowledge contracts — claims, evidence, relations and deterministic
 * AKI assessment (docs/intelligence/contracts/KNOWLEDGE_CONTRACT.md).
 *
 * Knowledge states are epistemic states of claims, never AKI action
 * verdicts. The live action verdicts stay exactly
 * allow | allow_with_conditions | require_approval | deny | abstain.
 *
 * `permission_delegation` is named here so the boundary is explicit: it is
 * an authority record, not knowledge, and the knowledge API rejects it.
 * `platform` and `public` scopes are named for the same reason; no
 * platform-knowledge authority model exists yet, so the API rejects them.
 * Confidence is null: no calibrated method exists, and confidence is not
 * evidence.
 */

export type KnowledgeKind =
  | 'user_preference'
  | 'user_instruction'
  | 'personal_memory'
  | 'model_inference'
  | 'third_party_claim'
  | 'public_factual'
  | 'permission_delegation'

export type KnowledgeScope = 'personal' | 'workspace' | 'platform' | 'public'

export type KnowledgeState =
  | 'observed'
  | 'hypothesised'
  | 'incubating'
  | 'validated'
  | 'canonical'
  | 'quarantined'
  | 'rejected'
  | 'superseded'
  | 'expired'

export type KnowledgePolarity = 'affirm' | 'deny'

/** `local_only` knowledge never reaches the server; the API rejects it. */
export type KnowledgePrivacyClass = 'private' | 'workspace' | 'local_only'

export type KnowledgeClaim = {
  id: string
  ownerAccountId: string
  workspaceId: string | null
  scope: KnowledgeScope
  kind: KnowledgeKind
  state: KnowledgeState
  subject: string
  predicate: string
  value: string
  polarity: KnowledgePolarity
  statement: string
  privacyClass: KnowledgePrivacyClass
  confidence: null
  calibrationMethod: null
  expiresAt: string | null
  supersededByClaimId: string | null
  canonicalAt: string | null
  canonicalByAccountId: string | null
  createdAt: string
  updatedAt: string
}

export type KnowledgeEvidenceRelation = 'supports' | 'contradicts'

export type KnowledgeEvidenceSourceKind =
  | 'user_input'
  | 'record'
  | 'document'
  | 'api'
  | 'system'
  | 'derived'
  | 'third_party'

export type KnowledgeEvidence = {
  id: string
  claimId: string
  relation: KnowledgeEvidenceRelation
  sourceKind: KnowledgeEvidenceSourceKind
  sourceId: string | null
  /** Recorded, length-capped, never fetched by the server. */
  uri: string | null
  contentHash: string | null
  capturedAt: string
  capturedByAccountId: string
  captureAuthority: 'owner' | 'workspace_member' | 'system'
  /**
   * True only for the server-written intake provenance row. Intake proves
   * who stated the claim and when; it is never counted as an independent
   * corroborating source.
   */
  provenance: boolean
  note: string | null
  createdAt: string
}

export type ClaimRelationKind = 'contradicts' | 'supersedes' | 'challenges'

export type ClaimRelation = {
  id: string
  fromClaimId: string
  toClaimId: string
  relation: ClaimRelationKind
  createdByAccountId: string
  createdAt: string
}

/**
 * Deterministic AKI knowledge assessment. The outcome vocabulary is
 * deliberately not the AKI action verdict contract and not
 * PASS | DENY | ABSTAIN | QUARANTINE. `insufficient` is abstention: the
 * assessment says it cannot establish the claim, and promotion is refused,
 * not guessed.
 */
export type KnowledgeAssessment = {
  outcome: 'eligible' | 'insufficient' | 'conflicting' | 'rejected'
  reasonCodes: string[]
  supporting: number
  contradicting: number
  independentSources: number
  conflictingClaimIds: string[]
  confidence: null
}
