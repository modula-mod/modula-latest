import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  anchorEdition,
  anchorLabel,
  DIMON_EDITION_MAX_LENGTH,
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

  it('edition fits DIMON\'s 64-char limit for a UUID aggregateId; the full label stays in the header form', () => {
    // Real demo shapes (attempt 5): a UUID aggregateId made the full
    // label 66 chars, so 'cordon-anchor:' + label was 80 chars and
    // dimond's mempool rejected it ("edition must be 1..64 printable
    // characters", attempt 4). The submitted edition must be the
    // short form; the full label remains what the bundle header (and
    // verification) carries.
    const eventHash = 'd71c782c0695bd2632bd456144640423591f1dd02d2b2ab16388c0bdfc78849a'
    const aggregateId = '882494c3-5a64-49bf-8bae-262d8a0984c0'
    const label = anchorLabel({aggregateType: 'creatorTip', aggregateId, eventHash})
    expect(label).toBe(`money-creatorTip-${aggregateId}-d71c782c0695`)
    expect(label).toHaveLength(66)
    expect(`cordon-anchor:${label}`).toHaveLength(80)
    // The demo's tip-prefixed aggregateId is longer still: 70 / 84.
    const tipLabel = anchorLabel({aggregateType: 'creatorTip', aggregateId: `tip-${aggregateId}`, eventHash})
    expect(tipLabel).toHaveLength(70)
    expect(`cordon-anchor:${tipLabel}`).toHaveLength(84)
    expect(`cordon-anchor:${label}`.length).toBeGreaterThan(DIMON_EDITION_MAX_LENGTH)

    const edition = anchorEdition({eventHash})
    expect(edition).toBe('cordon-anchor:money-d71c782c0695')
    expect(edition).toHaveLength(32)
    expect(edition.length).toBeLessThanOrEqual(DIMON_EDITION_MAX_LENGTH)

    // A bare UUID aggregateId is bounded the same way.
    const bareUuid = anchorEdition({eventHash})
    expect(bareUuid.length).toBeLessThanOrEqual(DIMON_EDITION_MAX_LENGTH)
    expect(anchorLabel({aggregateType: 'creatorTip', aggregateId: 'e1b68f28-6450-45d4-8c1b-0ec7593fbc4b', eventHash})).toBe(
      'money-creatorTip-e1b68f28-6450-45d4-8c1b-0ec7593fbc4b-d71c782c0695',
    )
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

  it('fake transport submits the short edition on-chain and keeps the full label in the bundle header', async () => {
    const eventHash = 'd71c782c0695bd2632bd456144640423591f1dd02d2b2ab16388c0bdfc78849a'
    const label = anchorLabel({aggregateType: 'creatorTip', aggregateId: 'tip-882494c3-5a64-49bf-8bae-262d8a0984c0', eventHash})
    const transport = new FakeAnchorTransport()
    const bundleDir = join(root, 'bundle-edition')
    await transport.anchor({recordPath: join(root, 'record.json'), label, edition: anchorEdition({eventHash}), bundleDir, eventHash})
    const asset = JSON.parse(await readFile(join(bundleDir, `${label}.asset.json`), 'utf8')) as {edition: string}
    expect(asset.edition).toBe('cordon-anchor:money-d71c782c0695')
    expect(asset.edition.length).toBeLessThanOrEqual(DIMON_EDITION_MAX_LENGTH)
    const header = await readFile(join(bundleDir, 'bundle.txt'), 'utf8')
    expect(header).toContain(`label=${label}`)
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

describe('Money anchor bundle parsing: real dimond receipt shapes', () => {
  let root: string
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-money-anchor-receipts-'))
  })
  afterAll(async () => {
    await rm(root, {recursive: true, force: true})
  })

  const eventHash = 'd71c782c0695bd2632bd456144640423591f1dd02d2b2ab16388c0bdfc78849a'
  const txHash = '370dd748dcf54c39617551e823cf4aa46f920d74877b71ab82222280bb3d84ba'
  const expected: AnchorReceiptShape = {chainId: 'dimon-devnet-anchor-1', assetId: '4', txHash, height: 920}
  type AnchorReceiptShape = {chainId: string; assetId: string; txHash: string; height: number}

  async function writeBundle(
    dir: string,
    header: string,
    asset: Record<string, unknown>,
    receipt: Record<string, unknown>,
  ): Promise<void> {
    await mkdir(dir, {recursive: true})
    await writeFile(join(dir, 'bundle'), header)
    await writeFile(join(dir, 'bundle.asset.json'), JSON.stringify(asset, null, 2))
    await writeFile(join(dir, 'bundle.receipt.json'), JSON.stringify(receipt, null, 2))
  }

  it('parses the REAL raw dimond receipt (numeric asset_id, tx_id, numeric height)', async () => {
    // Shaped exactly like the demo bundle's receipt-raw.json and
    // bundle.asset.json: asset_id/id are JSON numbers, the tx hash is
    // tx_id, and chain_id lives only in the bundle header lines.
    const dir = join(root, 'bundle-raw')
    const header =
      'cordon-anchor-bundle v1\n' +
      `record cordon-anchor-v1 kind=money label=money-creatorTip-tip-882494c3-5a64-49bf-8bae-262d8a0984c0-d71c782c0695 event_sha256=${eventHash}\n` +
      'chain_id dimon-devnet-anchor-1\nheight 920\nasset_id 4\n' +
      'app_hash 4D766F3DB1BABC719B9A25CB2B490084E8CEFBAE92302D11D6F16F1D597DCE92\n'
    const asset = {
      binding_cap: 1,
      created_height: 920,
      creator: 'dmn1afr6fpk5jtxcwmebwcpzpchg64kwug3thpzzb4cxea3oyipey3ijyfx3djla',
      edition: 'cordon-anchor:money-d71c782c0695',
      id: 4,
      issued: 0,
      metadata_sha256: eventHash,
      royalty_bps: 0,
    }
    const receiptRaw = {
      asset_id: 4,
      cometbft_tx_hash: 'B872DAA591693F7A91B576FE182DF829F3B85808233C10DDDAB75B2EA500592C',
      height: 920,
      tx_id: txHash,
      type: 'asset_create',
    }
    await writeBundle(dir, header, asset, receiptRaw)
    await expect(parseAnchorBundle(dir, eventHash)).resolves.toEqual(expected)
  })

  it('parses the normalised bundle receipt to the same AnchorReceipt', async () => {
    // The demo transport's normalised bundle.receipt.json: string
    // asset_id, tx_hash, chain_id in the receipt itself.
    const dir = join(root, 'bundle-normalised')
    const header = `cordon-anchor-bundle v1\nanchor_record cordon-anchor-v1 kind=money label=money-x event_sha256=${eventHash}\n`
    const asset = {asset_id: '4', chain_id: 'dimon-devnet-anchor-1', metadata_sha256: eventHash, height: 920}
    const receipt = {
      chain_id: 'dimon-devnet-anchor-1',
      asset_id: '4',
      tx_hash: txHash,
      cometbft_tx_hash: 'B872DAA591693F7A91B576FE182DF829F3B85808233C10DDDAB75B2EA500592C',
      height: 920,
      event_sha256: eventHash,
    }
    await writeBundle(dir, header, asset, receipt)
    await expect(parseAnchorBundle(dir, eventHash)).resolves.toEqual(expected)
  })

  it('still throws on a raw-shaped bundle with no tx hash under any accepted key', async () => {
    const dir = join(root, 'bundle-raw-partial')
    const header = 'cordon-anchor-bundle v1\nchain_id dimon-devnet-anchor-1\nheight 920\nasset_id 4\n'
    const asset = {id: 4, metadata_sha256: eventHash, created_height: 920}
    const receiptRaw = {asset_id: 4, height: 920, type: 'asset_create'}
    await writeBundle(dir, header, asset, receiptRaw)
    await expect(parseAnchorBundle(dir, eventHash)).rejects.toThrow('missing chain id, asset id, tx hash or height')
  })
})
