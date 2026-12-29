import {createHash} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  anchorLabel,
  buildCanonicalRecord,
  canonicalFromStoredRecord,
  createMoneyAnchorSubmitter,
  FakeAnchorTransport,
  MONEY_ANCHOR_GENESIS,
  parseAnchorBundle,
  sha256Hex,
} from '../src/domains/monetisation/anchors.js'

// Money x DIMON anchors: canonical-record golden vector, bundle
// parsing and the fake transport. No database, no chain.
describe('Money anchor canonical record', () => {
  const input = {
    eventType: 'creator.tip-settled',
    aggregateType: 'creatorTip',
    aggregateId: 'tip-123',
    provider: 'stripe',
    providerReference: 'pi_abc123',
    amountMinor: 500,
    currency: 'GBP',
    senderAccountId: 'acct-sender-1',
    creatorAccountId: 'acct-creator-1',
    occurredAt: new Date('2026-12-29T10:15:30.987Z'),
  }

  it('matches the hand-rolled golden vector', () => {
    // Independently hand-rolled canonical string (design doc key
    // order, no whitespace, seconds-precision timestamp) — this test
    // does not reuse the builder's serialisation.
    const senderCommit = createHash('sha256').update('acct-sender-1', 'utf8').digest('hex')
    const creatorCommit = createHash('sha256').update('acct-creator-1', 'utf8').digest('hex')
    const canonical =
      `{"v":1,"scheme":"modula-money-anchor/v1","eventType":"creator.tip-settled","aggregateType":"creatorTip",` +
      `"aggregateId":"tip-123","provider":"stripe","providerReference":"pi_abc123","amountMinor":500,"currency":"GBP",` +
      `"senderCommit":"${senderCommit}","creatorCommit":"${creatorCommit}","occurredAt":"2026-12-29T10:15:30Z","prevHash":"GENESIS"}`
    const expectedHash = createHash('sha256').update(canonical, 'utf8').digest('hex')

    const built = buildCanonicalRecord(input, MONEY_ANCHOR_GENESIS)
    expect(built.canonical).toBe(canonical)
    expect(built.eventHash).toBe(expectedHash)
    expect(built.record).toMatchObject({
      v: 1,
      scheme: 'modula-money-anchor/v1',
      senderCommit,
      creatorCommit,
      occurredAt: '2026-12-29T10:15:30Z',
      prevHash: 'GENESIS',
    })
    // The stored-record rebuild (verify path) reproduces the bytes.
    expect(canonicalFromStoredRecord(built.record)).toEqual({canonical, eventHash: expectedHash})
  })

  it('chains: the second record binds the first record hash', () => {
    const first = buildCanonicalRecord(input, MONEY_ANCHOR_GENESIS)
    const second = buildCanonicalRecord({...input, aggregateId: 'tip-124'}, first.eventHash)
    expect(second.record.prevHash).toBe(first.eventHash)
    expect(second.eventHash).not.toBe(first.eventHash)
    expect(sha256Hex('x')).toMatch(/^[0-9a-f]{64}$/)
    expect(anchorLabel({aggregateType: 'creatorTip', aggregateId: 'tip-123', eventHash: first.eventHash})).toBe(
      `money-creatorTip-tip-123-${first.eventHash.slice(0, 12)}`,
    )
  })
})

describe('Money anchor bundle parsing + fake transport', () => {
  let root: string
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-money-anchor-unit-'))
  })
  afterAll(async () => {
    await rm(root, {recursive: true, force: true})
  })

  it('round-trips a fake bundle into receipt fields', async () => {
    const transport = new FakeAnchorTransport()
    const bundleDir = join(root, 'bundle-ok')
    await transport.anchor({recordPath: join(root, 'record.json'), label: 'money-creatorTip-tip-1-abcdef', bundleDir, eventHash: 'a'.repeat(64)})
    const receipt = await parseAnchorBundle(bundleDir, 'a'.repeat(64))
    expect(receipt).toEqual({
      chainId: 'dimon-devnet-anchor-1',
      assetId: `asset-fake-${'a'.repeat(16)}`,
      txHash: `txfake${'a'.repeat(26)}`,
      height: 4242,
    })
    expect(transport.calls).toHaveLength(1)
  })

  it('rejects a bundle whose asset digest does not match the record hash', async () => {
    const transport = new FakeAnchorTransport()
    const bundleDir = join(root, 'bundle-mismatch')
    await transport.anchor({recordPath: join(root, 'record.json'), label: 'money-x', bundleDir, eventHash: 'b'.repeat(64)})
    await expect(parseAnchorBundle(bundleDir, 'c'.repeat(64))).rejects.toThrow('does not match')
  })

  it('fake transport failure surfaces as an error', async () => {
    const transport = new FakeAnchorTransport({fail: true})
    await expect(
      transport.anchor({recordPath: join(root, 'record.json'), label: 'money-x', bundleDir: join(root, 'bundle-fail'), eventHash: 'd'.repeat(64)}),
    ).rejects.toThrow('Fake DIMON anchor transport failure')
  })

  it('submitter factory refuses to build without a transport command', () => {
    expect(createMoneyAnchorSubmitter(null as never, {dimonAnchorCmd: null}, root)).toBeNull()
    expect(createMoneyAnchorSubmitter(null as never, {dimonAnchorCmd: '  '}, root)).toBeNull()
    expect(createMoneyAnchorSubmitter(null as never, {dimonAnchorCmd: null}, root, new FakeAnchorTransport())).not.toBeNull()
  })
})
