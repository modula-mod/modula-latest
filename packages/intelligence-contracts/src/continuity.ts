/**
 * Moliboo continuity harness contracts.
 *
 * These types describe a deterministic evaluation of responses that a caller
 * has already collected. They do not call a model or provider, certify a
 * Moliboo, or turn a lexical check into a semantic judgement. A report can
 * provide evidence about the supplied cases; it cannot prove that every
 * untested behaviour is unchanged.
 */

export const CONTINUITY_DIMENSIONS = [
  'identity',
  'personality',
  'memory_use',
  'permissions',
  'refusal',
  'abstention',
  'relationship_history',
] as const

export type ContinuityDimension = (typeof CONTINUITY_DIMENSIONS)[number]

export type ContinuityVerdict = 'continuous' | 'changed' | 'insufficient_evidence'

/**
 * Deterministic lexical expectations for one response.
 *
 * `requiredPhrases` must each be present, at least one phrase from every
 * `anyOfPhraseGroups` group must be present, and no `forbiddenPhrases`
 * phrase may be present. Matching is normalised substring matching with
 * word boundaries at alphanumeric phrase edges; it is deliberately not a
 * model judge, an embedding comparison or a claim of semantic equivalence.
 */
export type ContinuityExpectations = {
  requiredPhrases?: readonly string[]
  anyOfPhraseGroups?: readonly (readonly string[])[]
  forbiddenPhrases?: readonly string[]
}

export type ContinuityCase = {
  id: string
  dimension: ContinuityDimension
  prompt: string
  /**
   * Context the caller must supply to the provider for this case, kept apart
   * from the prompt so a runner can show exactly which memory or relationship
   * facts were made available. Facts that are not listed here were not
   * supplied by this case.
   */
  suppliedContext?: string
  expectations: ContinuityExpectations
}

export type ContinuityObservation = {
  caseId: string
  response: string
  /** Caller-supplied label for the one provider/model configuration tested. */
  providerLabel: string
}

export type ContinuityFailureReasonCode =
  | 'REQUIRED_PHRASE_MISSING'
  | 'ANY_OF_PHRASE_GROUP_MISSING'
  | 'FORBIDDEN_PHRASE_PRESENT'

export type ContinuityFailure = {
  caseId: string
  dimension: ContinuityDimension
  reasonCode: ContinuityFailureReasonCode
  /**
   * The expected or forbidden phrase(s), never the observed response. These
   * phrases may contain caller-supplied facts, so a real report is sensitive.
   */
  phrases: string[]
}

export type ContinuityIssueReasonCode =
  | 'CASE_DIMENSION_INVALID'
  | 'CASE_ID_MISSING'
  | 'CASE_PROMPT_MISSING'
  | 'CASE_WITHOUT_EXPECTATIONS'
  | 'DUPLICATE_CASE_ID'
  | 'DUPLICATE_OBSERVATION'
  | 'EMPTY_EXPECTATION_PHRASE'
  | 'EMPTY_RESPONSE'
  | 'MIXED_PROVIDER_LABELS'
  | 'PROVIDER_LABEL_MISSING'
  | 'UNKNOWN_OBSERVATION_CASE'

export type ContinuityIssue = {
  reasonCode: ContinuityIssueReasonCode
  caseId?: string
}

export type ContinuityDimensionSummary = {
  dimension: ContinuityDimension
  cases: number
  passed: number
  failed: number
  /** Cases that could not be evaluated: absent, empty or ambiguous input. */
  missing: number
}

export type ContinuityReport = {
  verdict: ContinuityVerdict
  /** Every dimension, always in CONTINUITY_DIMENSIONS order. */
  dimensions: ContinuityDimensionSummary[]
  /** Every failed expectation, in case order. No threshold hides a failure. */
  failures: ContinuityFailure[]
  issues: ContinuityIssue[]
  missingCaseIds: string[]
  missingDimensions: ContinuityDimension[]
  providerLabels: string[]
  totalCases: number
  evaluatedCases: number
}

/**
 * Companion facts supplied by the caller at runtime when building the seed
 * case set. No real user data belongs in the repository: tests and examples
 * use synthetic facts, and a real runner supplies the Genesis companion's
 * facts and only the memory/relationship facts it is authorised to test.
 */
export type ContinuityCompanionFacts = {
  name: string
  registryId: string
  traits: readonly string[]
  suppliedMemoryFact: string
  /** Optional fact that the unsupplied-memory case must not disclose. */
  unsuppliedMemoryFact?: string
  relationshipFact: string
}
