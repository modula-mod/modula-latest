/**
 * modula Money x DIMON anchor records (LINKAGE-DESIGN.md, 2026-12-29).
 *
 * Every FINAL Money event gets one Canonical Money Anchor Record v1:
 * a fixed-key-order, no-whitespace JSON document whose SHA-256 is the
 * eventHash. Records chain through prevHash (the previous record's
 * eventHash, or the literal GENESIS for the first), so rewriting any
 * earlier Greenfield mirror row breaks every later record's chain.
 *
 * - MoneyAnchorRecorder writes the anchor row inside the settlement
 *   transaction itself (outbox pattern), gated by
 *   MODULA_MONEY_ANCHOR_ENABLED (default false: flag off = no rows,
 *   no behaviour change).
 * - MoneyAnchorSubmitter drains pending rows and anchors each digest
 *   on the DIMON devnet through the configured transport command
 *   (MODULA_DIMON_ANCHOR_CMD — the sibling Cordon x DIMON track's
 *   dimon-anchor.sh), then stores the cordon-anchor-bundle v1 receipt
 *   fields on the row. No transport configured = the submitter
 *   refuses to run (fail-closed); rows stay pending and retryable.
 * - FakeAnchorTransport mirrors providers/fake.ts for tests.
 *
 * Only the 32-byte digest and the `cordon-anchor:money-...` edition
 * label ever go on-chain. Amounts, account ids and provider
 * references stay inside the Greenfield-held record; account ids
 * appear there only as SHA-256 commitments.
 */
import {exec} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {sql, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'

type DbTransaction = Transaction<Database>

export const MONEY_ANCHOR_SCHEME = 'modula-money-anchor/v1'
export const MONEY_ANCHOR_GENESIS = 'GENESIS'
/** Bounded retries: a pending row whose attempts reach this count is
 * marked 'failed' by the submitter (visible, never silently dropped;
 * an operator can reset it to 'pending' once the transport is fixed). */
export const MAX_ANCHOR_ATTEMPTS = 5

export type MoneyAnchorEventInput = {
  eventType: string
  aggregateType: string
  aggregateId: string
  provider: string
  providerReference: string
  amountMinor: number
  currency: string
  senderAccountId: string
  creatorAccountId: string
  occurredAt: Date
}

export type CanonicalMoneyAnchorRecord = {
  v: 1
  scheme: typeof MONEY_ANCHOR_SCHEME
  eventType: string
  aggregateType: string
  aggregateId: string
  provider: string
  providerReference: string
  amountMinor: number
  currency: string
  senderCommit: string
  creatorCommit: string
  occurredAt: string
  prevHash: string
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** RFC3339 UTC with second precision, as the canonical format requires. */
export function canonicalTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Build the canonical record for an event. The canonical bytes are
 * constructed by hand in the design's fixed key order — never by
 * serialising an object whose key order could drift.
 */
export function buildCanonicalRecord(
  input: MoneyAnchorEventInput,
  prevHash: string,
): {record: CanonicalMoneyAnchorRecord; canonical: string; eventHash: string} {
  const record: CanonicalMoneyAnchorRecord = {
    v: 1,
    scheme: MONEY_ANCHOR_SCHEME,
    eventType: input.eventType,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    provider: input.provider,
    providerReference: input.providerReference,
    amountMinor: input.amountMinor,
    currency: input.currency,
    senderCommit: sha256Hex(input.senderAccountId),
    creatorCommit: sha256Hex(input.creatorAccountId),
    occurredAt: canonicalTimestamp(input.occurredAt),
    prevHash,
  }
  const canonical =
    `{"v":1,"scheme":${JSON.stringify(record.scheme)},"eventType":${JSON.stringify(record.eventType)},` +
    `"aggregateType":${JSON.stringify(record.aggregateType)},"aggregateId":${JSON.stringify(record.aggregateId)},` +
    `"provider":${JSON.stringify(record.provider)},"providerReference":${JSON.stringify(record.providerReference)},` +
    `"amountMinor":${record.amountMinor},"currency":${JSON.stringify(record.currency)},` +
    `"senderCommit":${JSON.stringify(record.senderCommit)},"creatorCommit":${JSON.stringify(record.creatorCommit)},` +
    `"occurredAt":${JSON.stringify(record.occurredAt)},"prevHash":${JSON.stringify(record.prevHash)}}`
  return {record, canonical, eventHash: sha256Hex(canonical)}
}

/** Rebuild the canonical bytes from a stored record (verify path). */
export function canonicalFromStoredRecord(record: CanonicalMoneyAnchorRecord): {canonical: string; eventHash: string} {
  const canonical =
    `{"v":1,"scheme":${JSON.stringify(record.scheme)},"eventType":${JSON.stringify(record.eventType)},` +
    `"aggregateType":${JSON.stringify(record.aggregateType)},"aggregateId":${JSON.stringify(record.aggregateId)},` +
    `"provider":${JSON.stringify(record.provider)},"providerReference":${JSON.stringify(record.providerReference)},` +
    `"amountMinor":${record.amountMinor},"currency":${JSON.stringify(record.currency)},` +
    `"senderCommit":${JSON.stringify(record.senderCommit)},"creatorCommit":${JSON.stringify(record.creatorCommit)},` +
    `"occurredAt":${JSON.stringify(record.occurredAt)},"prevHash":${JSON.stringify(record.prevHash)}}`
  return {canonical, eventHash: sha256Hex(canonical)}
}

/** The full descriptive label for an anchor. This is the label the
 * bundle header carries (and verification reads) — it is NOT the
 * on-chain edition: for a UUID aggregateId it is ~66 chars, so
 * prefixing it for the chain would exceed DIMON's edition limit. */
export function anchorLabel(input: {aggregateType: string; aggregateId: string; eventHash: string}): string {
  return `money-${input.aggregateType}-${input.aggregateId}-${input.eventHash.slice(0, 12)}`
}

export const ANCHOR_EDITION_PREFIX = 'cordon-anchor:'
/** dimond's mempool rejects editions over this many printable characters. */
export const DIMON_EDITION_MAX_LENGTH = 64

/**
 * The on-chain edition actually submitted to DIMON, prefix included.
 * Deliberately built only from the event-hash prefix — never from the
 * aggregate id — so its length is constant (32 chars:
 * 'cordon-anchor:' 14 + 'money-' 6 + 12 hash chars) and always within
 * DIMON's 64-char edition limit, for any aggregateId. The full
 * descriptive label stays in the bundle header (see anchorLabel),
 * which is what verification checks. Throws if a future change ever
 * pushes the edition past the limit, rather than letting dimond's
 * mempool reject it at submit time.
 */
export function anchorEdition(input: {eventHash: string}): string {
  const edition = `${ANCHOR_EDITION_PREFIX}money-${input.eventHash.slice(0, 12)}`
  if (edition.length > DIMON_EDITION_MAX_LENGTH) {
    throw new Error(`Anchor edition exceeds DIMON's ${DIMON_EDITION_MAX_LENGTH}-character edition limit`)
  }
  return edition
}

/** The edition a transport must submit for an input: the caller's
 * explicit edition when given, else the derived short edition. */
export function resolveAnchorEdition(input: AnchorTransportInput): string {
  return input.edition ?? anchorEdition(input)
}

/**
 * Writes anchor rows inside the caller's transaction. A no-op unless
 * constructed enabled (MODULA_MONEY_ANCHOR_ENABLED). Chain appends are
 * serialised with a transaction-scoped advisory lock so concurrent
 * settlements can never fork the chain.
 */
export class MoneyAnchorRecorder {
  constructor(private readonly enabled: boolean) {}

  async record(trx: DbTransaction, input: MoneyAnchorEventInput): Promise<void> {
    if (!this.enabled) return
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'greenfield-money-anchors'}, 0))`.execute(trx)
    const latest = await trx
      .selectFrom('greenfield_money_anchors')
      .select('event_hash')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const prevHash = latest?.event_hash ?? MONEY_ANCHOR_GENESIS
    const {record, eventHash} = buildCanonicalRecord(input, prevHash)
    const now = new Date()
    await trx
      .insertInto('greenfield_money_anchors')
      .values({
        anchor_id: `anchor-${randomUUID()}`,
        event_type: input.eventType,
        aggregate_type: input.aggregateType,
        aggregate_id: input.aggregateId,
        event_hash: eventHash,
        prev_hash: prevHash,
        record: JSON.parse(JSON.stringify(record)),
        status: 'pending',
        dimon_chain_id: null,
        dimon_asset_id: null,
        dimon_tx_hash: null,
        dimon_height: null,
        attempts: 0,
        last_error: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
  }
}

// MARK: Transport

export type AnchorTransportInput = {
  /** Path of the file holding the canonical record bytes. */
  recordPath: string
  /** The full descriptive label (anchorLabel). Bundle-header material
   * only — a transport must never submit this as the on-chain edition. */
  label: string
  /** The exact on-chain edition to submit, `cordon-anchor:` prefix
   * included (anchorEdition). Optional for direct callers: transports
   * fall back to resolveAnchorEdition, which derives it from the
   * event hash. Always within DIMON's 64-char edition limit. */
  edition?: string
  /** Directory the transport must fill with the cordon-anchor-bundle v1 outputs. */
  bundleDir: string
  eventHash: string
}

export type AnchorTransport = {
  anchor(input: AnchorTransportInput): Promise<void>
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The real transport: runs MODULA_DIMON_ANCHOR_CMD, a shell command
 * template for the sibling track's dimon-anchor.sh. The template may
 * use {record}, {label}, {edition} and {bundle} placeholders ({edition}
 * is the short on-chain edition to submit; {label} is the full
 * descriptive label for the bundle header); without placeholders the
 * record, label and bundle values are appended as quoted arguments.
 */
export class ShellAnchorTransport implements AnchorTransport {
  constructor(private readonly commandTemplate: string) {}

  async anchor(input: AnchorTransportInput): Promise<void> {
    const template = this.commandTemplate.trim()
    if (!template) throw new Error('MODULA_DIMON_ANCHOR_CMD is not configured')
    const command = template.includes('{record}')
      ? template
          .replaceAll('{record}', shellQuote(input.recordPath))
          .replaceAll('{label}', shellQuote(input.label))
          .replaceAll('{edition}', shellQuote(resolveAnchorEdition(input)))
          .replaceAll('{bundle}', shellQuote(input.bundleDir))
      : `${template} ${shellQuote(input.recordPath)} ${shellQuote(input.label)} ${shellQuote(input.bundleDir)}`
    await new Promise<void>((resolve, reject) => {
      exec(command, {timeout: 120_000, maxBuffer: 4 * 1024 * 1024}, (error, _stdout, stderr) => {
        if (error) reject(new Error(`DIMON anchor transport failed: ${stderr?.trim() || error.message}`))
        else resolve()
      })
    })
  }
}

/**
 * Fake transport for tests, in the style of providers/fake.ts: writes
 * a well-formed cordon-anchor-bundle v1 directory (header, asset and
 * receipt JSON) with deterministic fake receipt values, or fails when
 * constructed with {fail: true}. Never touches a chain.
 */
export class FakeAnchorTransport implements AnchorTransport {
  readonly calls: AnchorTransportInput[] = []

  constructor(private readonly options: {fail?: boolean} = {}) {}

  async anchor(input: AnchorTransportInput): Promise<void> {
    this.calls.push(input)
    if (this.options.fail) throw new Error('Fake DIMON anchor transport failure')
    await mkdir(input.bundleDir, {recursive: true})
    const asset = {
      asset_id: `asset-fake-${input.eventHash.slice(0, 16)}`,
      chain_id: 'dimon-devnet-anchor-1',
      metadata_sha256: input.eventHash,
      edition: resolveAnchorEdition(input),
      tx_hash: `txfake${input.eventHash.slice(0, 26)}`,
      height: 4242,
    }
    const receipt = {
      chain_id: 'dimon-devnet-anchor-1',
      asset_id: asset.asset_id,
      tx_hash: asset.tx_hash,
      height: 4242,
      event_sha256: input.eventHash,
    }
    await writeFile(join(input.bundleDir, 'bundle.txt'), `cordon-anchor-bundle v1\nanchor_record cordon-anchor-v1 kind=money label=${input.label} event_sha256=${input.eventHash}\n`)
    await writeFile(join(input.bundleDir, `${input.label}.asset.json`), JSON.stringify(asset, null, 2))
    await writeFile(join(input.bundleDir, `${input.label}.receipt.json`), JSON.stringify(receipt, null, 2))
  }
}

// MARK: Bundle parsing

export type AnchorReceipt = {
  chainId: string
  assetId: string
  txHash: string
  height: number
}

function pickString(sources: Array<Record<string, unknown>>, keys: string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key]
      if (typeof value === 'string' && value.length > 0) return value
    }
  }
  return null
}

/** Like pickString, but also accepts finite numbers, normalised to
 * their decimal string. dimond's raw receipt carries asset_id as a
 * JSON number (e.g. 4), not a string. */
function pickId(sources: Array<Record<string, unknown>>, keys: string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key]
      if (typeof value === 'string' && value.length > 0) return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
  }
  return null
}

function pickHeight(sources: Array<Record<string, unknown>>): number | null {
  for (const source of sources) {
    for (const key of ['height', 'block_height', 'blockHeight', 'created_height']) {
      const value = source[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
    }
  }
  return null
}

/**
 * Parse a cordon-anchor-bundle v1 directory: the bundle header plus
 * the .asset.json and .receipt.json outputs. Throws unless the header
 * names this bundle format, the asset's metadata_sha256 equals the
 * expected event hash, and every receipt field is present — a partial
 * or mismatched bundle never confirms a row.
 */
export async function parseAnchorBundle(bundleDir: string, expectedEventHash: string): Promise<AnchorReceipt> {
  const names = await readdir(bundleDir)
  const headerName = names.find(name => name.endsWith('.txt') || name.includes('bundle') || name.includes('header'))
  const assetName = names.find(name => name.endsWith('.asset.json') || name === 'asset.json')
  const receiptName = names.find(name => name.endsWith('.receipt.json') || name === 'receipt.json')
  if (!headerName || !assetName || !receiptName) {
    throw new Error(`Anchor bundle in ${bundleDir} is incomplete (header/asset/receipt required)`)
  }
  const header = await readFile(join(bundleDir, headerName), 'utf8')
  if (!header.startsWith('cordon-anchor-bundle v1')) {
    throw new Error('Anchor bundle header is not cordon-anchor-bundle v1')
  }
  const asset = JSON.parse(await readFile(join(bundleDir, assetName), 'utf8')) as Record<string, unknown>
  const receipt = JSON.parse(await readFile(join(bundleDir, receiptName), 'utf8')) as Record<string, unknown>
  if (asset.metadata_sha256 !== expectedEventHash) {
    throw new Error('Anchor bundle asset metadata_sha256 does not match the record event hash')
  }
  // Fallback source: the header's own `key value` lines (chain_id,
  // height, asset_id). A bundle whose receipt is dimond's raw receipt
  // (receipt-raw.json) carries no chain_id in the receipt or the
  // asset — the header is where it lives.
  const headerFields: Record<string, unknown> = {}
  for (const line of header.split('\n').slice(1)) {
    const match = /^([a-z_]+)\s+(\S+)$/.exec(line.trim())
    const key = match?.[1]
    const value = match?.[2]
    if (key && value && ['chain_id', 'asset_id', 'height'].includes(key)) headerFields[key] = value
  }
  const sources = [receipt, asset, headerFields]
  const chainId = pickString(sources, ['chain_id', 'chainId'])
  // dimond's raw receipt: asset_id is a NUMBER; the normalised bundle
  // receipt carries it as a string. Accept both (pickId).
  const assetId = pickId(sources, ['asset_id', 'assetId', 'id'])
  // dimond's raw receipt names the tx hash tx_id; the normalised
  // bundle receipt renames it tx_hash. Accept both.
  const txHash = pickString(sources, ['tx_hash', 'txHash', 'tx_id', 'txid', 'transaction_hash'])
  const height = pickHeight(sources)
  if (!chainId || !assetId || !txHash || height === null) {
    throw new Error('Anchor bundle receipt is missing chain id, asset id, tx hash or height')
  }
  return {chainId, assetId, txHash, height}
}

// MARK: Submitter

export type AnchorDrainResult = {
  confirmed: number
  failed: number
  retried: number
}

/**
 * Drains pending anchor rows through a transport. Constructing it
 * without a transport is refused by the factory below — the CLI
 * checks MODULA_DIMON_ANCHOR_CMD before it ever gets here.
 */
export class MoneyAnchorSubmitter {
  constructor(
    private readonly db: ModulaDb,
    private readonly transport: AnchorTransport,
    private readonly stagingRoot: string,
  ) {}

  async drain(limit = 50): Promise<AnchorDrainResult> {
    const rows = await this.db
      .selectFrom('greenfield_money_anchors')
      .selectAll()
      .where('status', '=', 'pending')
      .where('attempts', '<', MAX_ANCHOR_ATTEMPTS)
      .orderBy('created_at', 'asc')
      .limit(limit)
      .execute()
    const result: AnchorDrainResult = {confirmed: 0, failed: 0, retried: 0}
    for (const row of rows) {
      try {
        await this.submitOne(row)
        result.confirmed += 1
      } catch (error) {
        const attempts = row.attempts + 1
        const exhausted = attempts >= MAX_ANCHOR_ATTEMPTS
        await this.db
          .updateTable('greenfield_money_anchors')
          .set({
            status: exhausted ? 'failed' : 'pending',
            attempts,
            last_error: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
            updated_at: new Date(),
          })
          .where('anchor_id', '=', row.anchor_id)
          .execute()
        if (exhausted) result.failed += 1
        else result.retried += 1
      }
    }
    return result
  }

  private async submitOne(row: Database['greenfield_money_anchors']): Promise<void> {
    const stored = row.record as CanonicalMoneyAnchorRecord
    // Re-derive the canonical bytes from the stored record and refuse
    // to anchor anything whose bytes no longer hash to the stored
    // event hash — a tampered row must never reach the chain.
    const {canonical, eventHash} = canonicalFromStoredRecord(stored)
    if (eventHash !== row.event_hash) {
      throw new Error('Stored anchor record does not hash to its event_hash; refusing to submit')
    }
    const label = anchorLabel({aggregateType: row.aggregate_type, aggregateId: row.aggregate_id, eventHash})
    const edition = anchorEdition({eventHash})
    const bundleDir = join(this.stagingRoot, row.anchor_id)
    await mkdir(bundleDir, {recursive: true})
    const recordPath = join(bundleDir, 'record.json')
    await writeFile(recordPath, canonical, 'utf8')
    await this.db
      .updateTable('greenfield_money_anchors')
      .set({status: 'submitted', updated_at: new Date()})
      .where('anchor_id', '=', row.anchor_id)
      .execute()
    await this.transport.anchor({recordPath, label, edition, bundleDir, eventHash})
    const receipt = await parseAnchorBundle(bundleDir, eventHash)
    await this.db
      .updateTable('greenfield_money_anchors')
      .set({
        status: 'confirmed',
        dimon_chain_id: receipt.chainId,
        dimon_asset_id: receipt.assetId,
        dimon_tx_hash: receipt.txHash,
        dimon_height: receipt.height,
        last_error: null,
        updated_at: new Date(),
      })
      .where('anchor_id', '=', row.anchor_id)
      .execute()
  }
}

/**
 * Build a submitter from configuration. Returns null (with the reason
 * on the console by the caller) when no transport command is
 * configured — fail-closed: pending rows simply wait.
 */
export function createMoneyAnchorSubmitter(
  db: ModulaDb,
  config: {dimonAnchorCmd: string | null},
  stagingRoot: string,
  transportOverride?: AnchorTransport,
): MoneyAnchorSubmitter | null {
  if (transportOverride) return new MoneyAnchorSubmitter(db, transportOverride, stagingRoot)
  if (!config.dimonAnchorCmd?.trim()) return null
  return new MoneyAnchorSubmitter(db, new ShellAnchorTransport(config.dimonAnchorCmd), stagingRoot)
}
