import {describe, expect, it} from 'vitest'
import {
  approveCreatorCollection,
  cancelCreatorCollection,
  createCreatorCollectionDraft,
  pendingCreatorCollectionOwners,
  prunePendingCreatorCollectionOwners,
  reviseCreatorCollectionDraft,
  supersedeCreatorCollection,
  withdrawFromCreatorCollection,
  type CreatorCollectionTerms,
} from '../src/forge/creator-collection-deal.js'

/**
 * Find 589, terms-and-approvals slice only: first approval locks,
 * material change is a new version needing fresh approvals, pruning
 * only under the rule the locked terms disclosed. Nothing here sells,
 * publishes, signs or pays — APPROVED is terms, not a shop.
 */
const terms = (over: Partial<CreatorCollectionTerms> = {}): CreatorCollectionTerms => ({
  items: [
    {productId: 'digital.modula.beta', ownerAccountId: 'account-b', shareBps: 3_000},
    {productId: 'digital.modula.alpha', ownerAccountId: 'account-a', shareBps: 5_000},
    {productId: 'digital.modula.gamma', ownerAccountId: 'account-c', shareBps: 2_000},
  ],
  proposedPriceMinor: 1_500,
  currency: 'GBP',
  approvalDeadline: '2027-01-10T00:00:00Z',
  startsAt: '2027-02-01T00:00:00Z',
  endsAt: '2027-02-15T00:00:00Z',
  pruning: {maxPendingShareBps: 2_000, maxPendingOwners: 1},
  ...over,
})
const draft = () => createCreatorCollectionDraft({collectionId: 'collection-1', hostAccountId: 'host-1', terms: terms()})
const approve = (sheet: ReturnType<typeof draft>, accountId: string, at = '2027-01-05T00:00:00Z') =>
  approveCreatorCollection(sheet, {accountId, version: sheet.version, digest: sheet.digest, at})

describe('find 589 creator collection deal sheet', () => {
  it('canonicalises terms and digests the same terms the same way', () => {
    const a = draft()
    const b = createCreatorCollectionDraft({
      collectionId: 'collection-1', hostAccountId: 'host-1',
      terms: terms({items: [...terms().items].reverse()}),
    })
    expect(a.terms.items.map(item => item.productId)).toEqual([
      'digital.modula.alpha', 'digital.modula.beta', 'digital.modula.gamma',
    ])
    expect(a.digest).toBe(b.digest)
    expect(a.status).toBe('DRAFT')
  })

  it('refuses cuts that do not sum, duplicate products, one owner, and bad dates', () => {
    const bad = (over: Partial<CreatorCollectionTerms>) => () =>
      createCreatorCollectionDraft({collectionId: 'c1', hostAccountId: 'h1', terms: terms(over)})
    expect(bad({items: terms().items.map((i, n) => n === 0 ? {...i, shareBps: 2_999} : i)})).toThrow(/10000/)
    expect(bad({items: [...terms().items.slice(0, 2), {...terms().items[0], shareBps: 2_000}]})).toThrow(/twice/)
    expect(bad({items: terms().items.map(i => ({...i, ownerAccountId: 'only'}))})).toThrow(/two product owners/)
    expect(bad({approvalDeadline: '2027-02-02T00:00:00Z'})).toThrow(/before startsAt/)
    expect(bad({proposedPriceMinor: 10.5})).toThrow(/integer/)
    expect(bad({pruning: {maxPendingShareBps: 5_000, maxPendingOwners: 1}})).toThrow(/integer/)
  })

  it('first approval locks; revision closes and only owners may approve', () => {
    const locked = approve(draft(), 'account-a')
    expect(locked.status).toBe('LOCKED')
    expect(pendingCreatorCollectionOwners(locked)).toEqual(['account-b', 'account-c'])
    expect(() => reviseCreatorCollectionDraft(locked, 'host-1', terms({proposedPriceMinor: 900}))).toThrow(/locked/)
    expect(() => approve(locked, 'host-1')).toThrow(/Only an owner/)
    expect(() => approve(locked, 'stranger')).toThrow(/Only an owner/)
    // Repeating your own approval changes nothing.
    expect(approve(locked, 'account-a')).toEqual(locked)
  })

  it('an approval for a stale version or digest is refused, never applied to new terms', () => {
    const v1 = draft()
    const v2 = reviseCreatorCollectionDraft(v1, 'host-1', terms({proposedPriceMinor: 900}))
    expect(v2.version).toBe(2)
    expect(v2.previousDigest).toBe(v1.digest)
    expect(() => approveCreatorCollection(v2, {
      accountId: 'account-a', version: v1.version, digest: v1.digest, at: '2027-01-05T00:00:00Z',
    })).toThrow(/different version or digest/)
    expect(() => approveCreatorCollection(v2, {
      accountId: 'account-a', version: v2.version, digest: 'f'.repeat(64), at: '2027-01-05T00:00:00Z',
    })).toThrow(/different version or digest/)
  })

  it('deadline is hard, all owners approving approves the terms, and input is never mutated', () => {
    const sheet = draft()
    const before = structuredClone(sheet)
    expect(() => approve(sheet, 'account-a', '2027-01-10T00:00:01Z')).toThrow(/deadline/)
    const approved = approve(approve(approve(sheet, 'account-a'), 'account-b'), 'account-c')
    expect(approved.status).toBe('APPROVED')
    expect(approved.approvals).toHaveLength(3)
    expect(sheet).toEqual(before)
    expect(() => approve(approved, 'account-a')).toThrow(/cannot be approved/)
  })

  it('material change after lock is a new version with zero approvals; identical terms refused', () => {
    const locked = approve(draft(), 'account-a')
    const next = supersedeCreatorCollection(locked, 'host-1', terms({proposedPriceMinor: 1_200}))
    expect(next).toMatchObject({version: 2, status: 'DRAFT', approvals: [], previousDigest: locked.digest})
    expect(next.digest).not.toBe(locked.digest)
    expect(() => supersedeCreatorCollection(locked, 'host-1', terms())).toThrow(/actually change/)
    expect(() => supersedeCreatorCollection(locked, 'account-a', terms({proposedPriceMinor: 1}))).toThrow(/Only the collection host/)
  })

  it('withdrawal finishes the version, even after approving; cancelled is terminal', () => {
    const locked = approve(draft(), 'account-a')
    const withdrawn = withdrawFromCreatorCollection(locked, 'account-a', '2027-01-06T00:00:00Z')
    expect(withdrawn).toMatchObject({status: 'WITHDRAWN', closedByAccountId: 'account-a'})
    expect(() => approve(withdrawn, 'account-b')).toThrow(/cannot be approved/)
    expect(supersedeCreatorCollection(withdrawn, 'host-1', terms({proposedPriceMinor: 800})).version).toBe(2)
    const cancelled = cancelCreatorCollection(draft(), 'host-1', '2027-01-06T00:00:00Z')
    expect(() => supersedeCreatorCollection(cancelled, 'host-1', terms({proposedPriceMinor: 800}))).toThrow(/cancelled/)
  })

  it('prunes only a disclosed small pending minority, after the deadline, into a fresh version', () => {
    const locked = approve(approve(draft(), 'account-a'), 'account-b')
    const prune = (sheet: typeof locked, at = '2027-01-11T00:00:00Z') => prunePendingCreatorCollectionOwners(sheet, {
      hostAccountId: 'host-1', at, nextApprovalDeadline: '2027-01-20T00:00:00Z',
    })
    expect(() => prune(locked, '2027-01-09T00:00:00Z')).toThrow(/deadline to answer/)
    const pruned = prune(locked)
    expect(pruned).toMatchObject({version: 2, status: 'DRAFT', approvals: [], previousDigest: locked.digest})
    expect(pruned.terms.items).toEqual([
      {productId: 'digital.modula.alpha', ownerAccountId: 'account-a', shareBps: 6_250},
      {productId: 'digital.modula.beta', ownerAccountId: 'account-b', shareBps: 3_750},
    ])
    expect(pruned.terms.approvalDeadline).toBe('2027-01-20T00:00:00.000Z')
    // No disclosed rule, no pruning. A pending owner over the cap, no pruning.
    const undisclosed = approve(approve(
      createCreatorCollectionDraft({collectionId: 'c2', hostAccountId: 'host-1', terms: terms({pruning: null})}),
      'account-a'), 'account-b')
    expect(() => prune(undisclosed)).toThrow(/no pruning rule/)
    const bigPending = approve(approve(draft(), 'account-b'), 'account-c')
    expect(() => prune(bigPending)).toThrow(/larger than the disclosed/)
  })

  it('a tampered sheet is refused outright', () => {
    const locked = approve(draft(), 'account-a')
    const tampered = structuredClone(locked)
    tampered.terms.proposedPriceMinor = 1
    expect(() => approve(tampered, 'account-b')).toThrow(/digest does not match/)
    const forged = structuredClone(locked)
    forged.approvals.push({accountId: 'account-b', version: 1, digest: 'f'.repeat(64), approvedAt: '2027-01-05T00:00:00.000Z'})
    expect(() => approve(forged, 'account-c')).toThrow(/other terms/)
    const lying = {...structuredClone(locked), status: 'APPROVED' as const}
    expect(() => withdrawFromCreatorCollection(lying, 'account-a', '2027-01-06T00:00:00Z')).toThrow(/does not match its approvals/)
  })
})
