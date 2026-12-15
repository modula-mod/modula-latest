import type {PostDisclosures} from '@modula/api-contracts'

/**
 * Find 417: the one definition of a valid disclosure declaration, shared
 * by direct posts, drafts and scheduled posts so the three paths cannot
 * drift. Omitted means both false (every existing client). Present means
 * BOTH booleans, exactly: a partial object would force the server to
 * guess whether the unmentioned toggle was meant to stay or to clear,
 * and guessing about a disclosure is how one gets silently dropped.
 * Unknown keys are refused rather than stored-and-ignored.
 *
 * These are author declarations, not verified facts and not a trust
 * badge. Nothing here grants reach, verification or any entitlement.
 */
export function normalizeDisclosures(value: unknown): PostDisclosures {
  if (value === undefined) return {aiMade: false, paidPartnership: false}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw Object.assign(new Error('disclosures must be an object'), {code: 'VALIDATION_FAILED'})
  }
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).filter(key => key !== 'aiMade' && key !== 'paidPartnership')
  if (unknown.length > 0) {
    throw Object.assign(new Error(`Unknown disclosure field: ${unknown[0]}`), {code: 'VALIDATION_FAILED'})
  }
  if (typeof record.aiMade !== 'boolean' || typeof record.paidPartnership !== 'boolean') {
    throw Object.assign(
      new Error('disclosures.aiMade and disclosures.paidPartnership must both be booleans'),
      {code: 'VALIDATION_FAILED'},
    )
  }
  return {aiMade: record.aiMade, paidPartnership: record.paidPartnership}
}

export function disclosuresFromRow(row: {
  disclosure_ai_made: boolean
  disclosure_paid_partnership: boolean
}): PostDisclosures {
  return {aiMade: row.disclosure_ai_made, paidPartnership: row.disclosure_paid_partnership}
}
