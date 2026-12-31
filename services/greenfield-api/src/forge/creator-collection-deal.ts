import {createHash} from 'node:crypto'

/**
 * Forge Creator Collection deal sheets (find 589) — terms and approvals
 * ONLY. This is a pure, fail-closed state machine: it has no database,
 * no routes, no payment provider, and no way to sell, publish, sign,
 * grant an entitlement, or pay anybody. APPROVED means every product
 * owner approved exactly these terms; it never means a collection is
 * on sale. Selling stays behind the real payment, publishing, tax,
 * refund, entitlement and signing gates, none of which exist for
 * collections yet (see docs/audits/finds-585-587-589-assessment.md).
 *
 * The rule the find asks for: a host drafts, participants review, and
 * the FIRST approval locks products, proposed price, cuts and dates.
 * Any material change is a new version with a new digest and zero
 * approvals, so nobody is ever bound by an approval they gave to
 * different terms. Approvals name the version and digest they saw;
 * a stale version or digest is refused, never silently applied to
 * the current terms.
 *
 * What a future persistence layer must still do, in its transaction,
 * before trusting any of this: verify each product exists and is
 * really owned by the account named here (this module cannot know),
 * store versions append-only, and make the version check-and-write
 * atomic so two concurrent transitions cannot both win.
 */

export type CreatorCollectionItem = {
  productId: string
  ownerAccountId: string
  /** This item's cut of the proposed price, basis points. All items sum to 10_000. */
  shareBps: number
}

export type CreatorCollectionPruningPolicy = {
  /** Largest combined cut (bps) the still-pending owners may hold for pruning. */
  maxPendingShareBps: number
  /** Most still-pending owners that may be pruned at once. */
  maxPendingOwners: number
}

export type CreatorCollectionTerms = {
  items: CreatorCollectionItem[]
  /** Proposed price only. Nothing here charges it. Integer minor units. */
  proposedPriceMinor: number
  currency: string
  /** Approvals after this instant are refused. ISO 8601. */
  approvalDeadline: string
  startsAt: string
  endsAt: string
  /**
   * Pre-disclosed pruning of a small pending minority, or null. Because
   * it lives inside the terms, it is inside the digest every approver
   * saw — a host cannot invent a pruning rule after the first approval.
   */
  pruning: CreatorCollectionPruningPolicy | null
}

export type CreatorCollectionApproval = {
  accountId: string
  version: number
  digest: string
  approvedAt: string
}

export type CreatorCollectionStatus = 'DRAFT' | 'LOCKED' | 'APPROVED' | 'WITHDRAWN' | 'CANCELLED'

export type CreatorCollectionDealSheet = {
  collectionId: string
  hostAccountId: string
  version: number
  /** SHA-256 of collection, host, version, previous digest and canonical terms. */
  digest: string
  previousDigest: string | null
  status: CreatorCollectionStatus
  terms: CreatorCollectionTerms
  approvals: CreatorCollectionApproval[]
  closedByAccountId: string | null
  closedAt: string | null
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/
const MAX_ITEMS = 100
const MAX_PROPOSED_PRICE_MINOR = 10_000_000
/** A "small" pending minority: at most a fifth of the cuts. */
const MAX_PRUNABLE_SHARE_BPS = 2_000

function fail(code: 'VALIDATION_FAILED' | 'FORBIDDEN' | 'CONFLICT', message: string): never {
  throw Object.assign(new Error(message), {code})
}

function id(value: string, name: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail('VALIDATION_FAILED', `${name} is invalid`)
  return value
}

function instant(value: string, name: string): string {
  if (typeof value !== 'string' || !value) fail('VALIDATION_FAILED', `${name} is required`)
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) fail('VALIDATION_FAILED', `${name} is not a valid instant`)
  return date.toISOString()
}

function integer(value: number, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail('VALIDATION_FAILED', `${name} must be an integer ${min}-${max}`)
  }
  return value
}

/** Validate and canonicalise terms: items sorted by product, dates normalised, input never mutated. */
export function canonicalCreatorCollectionTerms(input: CreatorCollectionTerms): CreatorCollectionTerms {
  if (!input || !Array.isArray(input.items) || input.items.length < 2 || input.items.length > MAX_ITEMS) {
    fail('VALIDATION_FAILED', `A creator collection needs 2-${MAX_ITEMS} items`)
  }
  const products = new Set<string>()
  const items = input.items.map(item => {
    const productId = id(item?.productId, 'productId')
    if (products.has(productId)) fail('VALIDATION_FAILED', `Product ${productId} appears twice`)
    products.add(productId)
    return {
      productId,
      ownerAccountId: id(item.ownerAccountId, 'ownerAccountId'),
      shareBps: integer(item.shareBps, 1, 10_000, 'shareBps'),
    }
  }).sort((a, b) => a.productId < b.productId ? -1 : 1)
  if (items.reduce((sum, item) => sum + item.shareBps, 0) !== 10_000) {
    fail('VALIDATION_FAILED', 'Item cuts must sum to exactly 10000 basis points')
  }
  if (new Set(items.map(item => item.ownerAccountId)).size < 2) {
    fail('VALIDATION_FAILED', 'A creator collection needs at least two product owners')
  }
  if (typeof input.currency !== 'string' || !CURRENCY_PATTERN.test(input.currency)) {
    fail('VALIDATION_FAILED', 'currency must be a 3-letter code')
  }
  const approvalDeadline = instant(input.approvalDeadline, 'approvalDeadline')
  const startsAt = instant(input.startsAt, 'startsAt')
  const endsAt = instant(input.endsAt, 'endsAt')
  if (!(approvalDeadline < startsAt && startsAt < endsAt)) {
    fail('VALIDATION_FAILED', 'approvalDeadline must be before startsAt, and startsAt before endsAt')
  }
  const pruning = input.pruning === null ? null : {
    maxPendingShareBps: integer(input.pruning?.maxPendingShareBps, 1, MAX_PRUNABLE_SHARE_BPS, 'pruning.maxPendingShareBps'),
    maxPendingOwners: integer(input.pruning?.maxPendingOwners, 1, 10, 'pruning.maxPendingOwners'),
  }
  return {
    items,
    proposedPriceMinor: integer(input.proposedPriceMinor, 0, MAX_PROPOSED_PRICE_MINOR, 'proposedPriceMinor'),
    currency: input.currency,
    approvalDeadline,
    startsAt,
    endsAt,
    pruning,
  }
}

function digestOf(sheet: Omit<CreatorCollectionDealSheet, 'digest' | 'status' | 'approvals' | 'closedByAccountId' | 'closedAt'>): string {
  // Fixed key order, canonical terms: the same terms always digest the
  // same, and any material change digests differently.
  return createHash('sha256').update(JSON.stringify({
    collectionId: sheet.collectionId,
    hostAccountId: sheet.hostAccountId,
    version: sheet.version,
    previousDigest: sheet.previousDigest,
    terms: sheet.terms,
  })).digest('hex')
}

function build(
  collectionId: string, hostAccountId: string, version: number,
  previousDigest: string | null, terms: CreatorCollectionTerms,
): CreatorCollectionDealSheet {
  const base = {collectionId, hostAccountId, version, previousDigest, terms}
  return {...base, digest: digestOf(base), status: 'DRAFT', approvals: [], closedByAccountId: null, closedAt: null}
}

export function creatorCollectionOwners(sheet: CreatorCollectionDealSheet): string[] {
  return [...new Set(sheet.terms.items.map(item => item.ownerAccountId))].sort()
}

export function pendingCreatorCollectionOwners(sheet: CreatorCollectionDealSheet): string[] {
  const approved = new Set(sheet.approvals.map(approval => approval.accountId))
  return creatorCollectionOwners(sheet).filter(owner => !approved.has(owner))
}

/**
 * Re-verify a sheet before any transition: a stored or transmitted
 * sheet whose digest, approvals or status do not match its terms is
 * refused outright, never repaired or trusted.
 */
function assertSheet(sheet: CreatorCollectionDealSheet): void {
  id(sheet?.collectionId, 'collectionId')
  id(sheet.hostAccountId, 'hostAccountId')
  integer(sheet.version, 1, Number.MAX_SAFE_INTEGER, 'version')
  const terms = canonicalCreatorCollectionTerms(sheet.terms)
  if (JSON.stringify(terms) !== JSON.stringify(sheet.terms)) fail('CONFLICT', 'Deal sheet terms are not canonical')
  if (digestOf(sheet) !== sheet.digest) fail('CONFLICT', 'Deal sheet digest does not match its terms')
  if (!Array.isArray(sheet.approvals)) fail('CONFLICT', 'Deal sheet approvals are malformed')
  const owners = new Set(creatorCollectionOwners(sheet))
  const seen = new Set<string>()
  for (const approval of sheet.approvals) {
    if (!owners.has(approval.accountId) || seen.has(approval.accountId)
      || approval.version !== sheet.version || approval.digest !== sheet.digest) {
      fail('CONFLICT', 'Deal sheet carries an approval for other terms or a non-owner')
    }
    seen.add(approval.accountId)
  }
  const allApproved = seen.size === owners.size
  const consistent =
    (sheet.status === 'DRAFT' && seen.size === 0)
    || (sheet.status === 'LOCKED' && seen.size > 0 && !allApproved)
    || (sheet.status === 'APPROVED' && allApproved)
    || sheet.status === 'WITHDRAWN' || sheet.status === 'CANCELLED'
  if (!consistent) fail('CONFLICT', `Deal sheet status ${sheet.status} does not match its approvals`)
}

function assertHost(sheet: CreatorCollectionDealSheet, accountId: string): void {
  if (accountId !== sheet.hostAccountId) fail('FORBIDDEN', 'Only the collection host may do this')
}

export function createCreatorCollectionDraft(input: {
  collectionId: string
  hostAccountId: string
  terms: CreatorCollectionTerms
}): CreatorCollectionDealSheet {
  return build(
    id(input.collectionId, 'collectionId'), id(input.hostAccountId, 'hostAccountId'),
    1, null, canonicalCreatorCollectionTerms(input.terms),
  )
}

/**
 * Revise a draft nobody has approved yet. Still a new version with a
 * new digest, so a participant reading version 1 can never approve
 * version 2 by accident. Once locked, this path is closed.
 */
export function reviseCreatorCollectionDraft(
  sheet: CreatorCollectionDealSheet, hostAccountId: string, terms: CreatorCollectionTerms,
): CreatorCollectionDealSheet {
  assertSheet(sheet)
  assertHost(sheet, hostAccountId)
  if (sheet.status !== 'DRAFT') {
    fail('CONFLICT', 'The first approval locked these terms; a material change needs a superseding version')
  }
  return superseding(sheet, terms)
}

/**
 * A material change to locked, approved or withdrawn terms: new
 * version, new digest, ZERO approvals. Identical terms are refused —
 * a "new" version that changes nothing would only launder approvals.
 */
export function supersedeCreatorCollection(
  sheet: CreatorCollectionDealSheet, hostAccountId: string, terms: CreatorCollectionTerms,
): CreatorCollectionDealSheet {
  assertSheet(sheet)
  assertHost(sheet, hostAccountId)
  if (sheet.status === 'CANCELLED') fail('CONFLICT', 'A cancelled collection cannot be superseded')
  if (sheet.status === 'DRAFT') fail('CONFLICT', 'An unapproved draft is revised, not superseded')
  return superseding(sheet, terms)
}

function superseding(sheet: CreatorCollectionDealSheet, terms: CreatorCollectionTerms): CreatorCollectionDealSheet {
  const canonical = canonicalCreatorCollectionTerms(terms)
  if (JSON.stringify(canonical) === JSON.stringify(sheet.terms)) {
    fail('VALIDATION_FAILED', 'A new version must actually change the terms')
  }
  return build(sheet.collectionId, sheet.hostAccountId, sheet.version + 1, sheet.digest, canonical)
}

/**
 * One product owner's approval of exactly the version and digest they
 * saw. The first approval locks the terms; the last one makes the
 * terms APPROVED (terms only — nothing becomes sellable). Repeating
 * your own approval of the same terms is a no-op, not an error.
 */
export function approveCreatorCollection(
  sheet: CreatorCollectionDealSheet,
  input: {accountId: string; version: number; digest: string; at: string},
): CreatorCollectionDealSheet {
  assertSheet(sheet)
  if (sheet.status !== 'DRAFT' && sheet.status !== 'LOCKED') {
    fail('CONFLICT', `A ${sheet.status} deal sheet cannot be approved`)
  }
  if (input.version !== sheet.version || input.digest !== sheet.digest) {
    fail('CONFLICT', 'Approval names a different version or digest than the current terms')
  }
  if (!creatorCollectionOwners(sheet).includes(input.accountId)) {
    fail('FORBIDDEN', 'Only an owner of a product in the collection may approve it')
  }
  const at = instant(input.at, 'at')
  if (at > sheet.terms.approvalDeadline) fail('CONFLICT', 'The approval deadline for these terms has passed')
  if (sheet.approvals.some(approval => approval.accountId === input.accountId)) return structuredClone(sheet)
  const approvals = [...sheet.approvals, {accountId: input.accountId, version: sheet.version, digest: sheet.digest, approvedAt: at}]
  return {
    ...structuredClone(sheet), approvals,
    status: approvals.length === creatorCollectionOwners(sheet).length ? 'APPROVED' : 'LOCKED',
  }
}

/**
 * An owner declines, or withdraws an approval they already gave. The
 * version is finished either way: nobody stays in a collection they
 * have left, and the host must supersede to try again.
 */
export function withdrawFromCreatorCollection(
  sheet: CreatorCollectionDealSheet, accountId: string, at: string,
): CreatorCollectionDealSheet {
  assertSheet(sheet)
  if (sheet.status === 'WITHDRAWN' || sheet.status === 'CANCELLED') fail('CONFLICT', `A ${sheet.status} deal sheet is closed`)
  if (!creatorCollectionOwners(sheet).includes(accountId)) fail('FORBIDDEN', 'Only a product owner in the collection may withdraw')
  return {...structuredClone(sheet), status: 'WITHDRAWN', closedByAccountId: accountId, closedAt: instant(at, 'at')}
}

export function cancelCreatorCollection(
  sheet: CreatorCollectionDealSheet, hostAccountId: string, at: string,
): CreatorCollectionDealSheet {
  assertSheet(sheet)
  assertHost(sheet, hostAccountId)
  if (sheet.status === 'WITHDRAWN' || sheet.status === 'CANCELLED') fail('CONFLICT', `A ${sheet.status} deal sheet is closed`)
  return {...structuredClone(sheet), status: 'CANCELLED', closedByAccountId: hostAccountId, closedAt: instant(at, 'at')}
}

/**
 * Prune a small still-pending minority under the rule disclosed in the
 * locked terms themselves, after the approval deadline. Pruning
 * changes products and cuts, so — like every material change — it
 * produces a NEW version with zero approvals and a fresh deadline the
 * host must name. Remaining cuts are renormalised to 10_000 bps by
 * largest remainder, ties broken by product id, so the result is
 * deterministic and nobody's relative cut moves by more than rounding.
 */
export function prunePendingCreatorCollectionOwners(
  sheet: CreatorCollectionDealSheet,
  input: {hostAccountId: string; at: string; nextApprovalDeadline: string},
): CreatorCollectionDealSheet {
  assertSheet(sheet)
  assertHost(sheet, input.hostAccountId)
  if (sheet.status !== 'LOCKED') fail('CONFLICT', 'Only a locked, partly approved deal sheet can be pruned')
  const policy = sheet.terms.pruning
  if (!policy) fail('CONFLICT', 'These terms disclosed no pruning rule, so nobody may be pruned')
  const at = instant(input.at, 'at')
  if (at <= sheet.terms.approvalDeadline) fail('CONFLICT', 'Pending owners keep until the approval deadline to answer')
  const pending = new Set(pendingCreatorCollectionOwners(sheet))
  const pendingShare = sheet.terms.items
    .filter(item => pending.has(item.ownerAccountId))
    .reduce((sum, item) => sum + item.shareBps, 0)
  if (pending.size === 0 || pending.size > policy.maxPendingOwners || pendingShare > policy.maxPendingShareBps) {
    fail('CONFLICT', 'The pending owners are larger than the disclosed pruning rule allows')
  }
  const remaining = sheet.terms.items.filter(item => !pending.has(item.ownerAccountId))
  if (new Set(remaining.map(item => item.ownerAccountId)).size < 2) {
    fail('CONFLICT', 'Pruning would leave fewer than two product owners')
  }
  const nextApprovalDeadline = instant(input.nextApprovalDeadline, 'nextApprovalDeadline')
  if (nextApprovalDeadline <= at) fail('VALIDATION_FAILED', 'nextApprovalDeadline must be in the future')
  return build(sheet.collectionId, sheet.hostAccountId, sheet.version + 1, sheet.digest, canonicalCreatorCollectionTerms({
    ...sheet.terms,
    items: renormalise(remaining),
    approvalDeadline: nextApprovalDeadline,
  }))
}

function renormalise(items: CreatorCollectionItem[]): CreatorCollectionItem[] {
  const total = items.reduce((sum, item) => sum + item.shareBps, 0)
  const scaled = items.map(item => {
    const exact = item.shareBps * 10_000
    return {item, floor: Math.floor(exact / total), remainder: exact % total}
  })
  let left = 10_000 - scaled.reduce((sum, entry) => sum + entry.floor, 0)
  const order = [...scaled].sort((a, b) =>
    b.remainder - a.remainder || (a.item.productId < b.item.productId ? -1 : 1))
  for (const entry of order) {
    if (left === 0) break
    entry.floor += 1
    left -= 1
  }
  return scaled.map(entry => ({...entry.item, shareBps: entry.floor}))
}
