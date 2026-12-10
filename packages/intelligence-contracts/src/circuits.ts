/**
 * Circuit Memory contracts beyond the 056 card and revision shapes in
 * domain.ts.
 *
 * A Circuit revision definition is a retained governed objective template,
 * not executable code and not a stored permission: no inputs, no capability
 * grants, no record contents, no credentials. Reuse creates an ordinary
 * mission from the objective, so GAIA plans against the live catalogue, AKI
 * verifies, the Governor authorises, and approval and Command revalidation
 * apply exactly as for any mission. Retained never means trusted forever,
 * and a Circuit can never carry a permission its owner no longer has,
 * because it carries none.
 */

export type CircuitDefinition = {
  version: 1
  /** The governed objective a reuse turns into an ordinary draft mission. */
  objective: string
  description?: string
  /** Informational only: families the owner expects. Never a grant, never
   * checked against the live catalogue as authority, never financial. */
  expectedFamilies?: string[]
  /** Claims justifying retention. Validation and reuse require each cited
   * claim to be in the same scope and still validated or canonical. */
  claimIds?: string[]
}

/** Deterministic validation outcome. Reason codes are stable and content-free. */
export type CircuitValidation = {
  eligible: boolean
  reasonCodes: string[]
}

export type CircuitProvenance = {
  id: string
  circuitId: string
  revisionId: string | null
  kind: 'mission' | 'claim' | 'user'
  missionId: string | null
  claimId: string | null
  claimHash: string | null
  note: string | null
  createdAt: string
}

/** One reuse: which exact revision produced which ordinary draft mission. */
export type CircuitReuse = {
  id: string
  circuitId: string
  revisionId: string
  missionId: string
  accountId: string
  createdAt: string
}
