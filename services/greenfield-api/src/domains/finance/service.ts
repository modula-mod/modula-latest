import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {sql, type Kysely, type Transaction} from 'kysely'
import type {
  CreateFinanceEntryInput,
  CreateFinanceInvoiceInput,
  FinanceActivityItem,
  FinanceActivityKindFilter,
  FinanceCategorySegmentsDto,
  FinanceCreatorDto,
  FinanceEntryDto,
  FinanceEntryInput,
  FinanceExportDto,
  FinanceInvoiceDto,
  FinanceInvoiceInput,
  FinanceInvoiceListItem,
  FinanceOverviewDto,
  FinancePayoutDto,
  FinanceReceiptDto,
  FinanceSettingsDto,
  FinanceInvoiceShareCreatedDto,
  FinanceSharedInvoiceDto,
  RecordFinancePaymentInput,
  UpdateFinanceEntryInput,
  UpdateFinanceInvoiceInput,
  UpdateFinanceSettingsInput,
} from '@modula/api-contracts'
import type {MonetisationConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {assertAttachmentBindable} from '../drafts/attachment-binding.js'
import {creatorShareOf} from '../monetisation/config.js'
import {queryFinanceActivity, type FinanceActivityRow} from './activity.js'
import {
  FINANCE_AMOUNT_MAX_MINOR,
  FINANCE_ENTRY_CAP,
  FINANCE_INVOICE_CAP,
  FINANCE_LINE_CAP,
  assertDateOnly,
  assertTimeZone,
  decodeActivityCursor,
  derivedInvoiceStatus,
  encodeActivityCursor,
  financeError,
  invoiceTotals,
  lineTotalMinor,
  minor,
  monthBounds,
  shareBasisPoints,
} from './money.js'

type Exec = Kysely<Database> | Transaction<Database>
type SettingsRow = Database['greenfield_finance_settings']
type EntryRow = Database['greenfield_finance_entries']
type InvoiceRow = Database['greenfield_finance_invoices']
type LineRow = Database['greenfield_finance_invoice_lines']
type PaymentRow = Database['greenfield_finance_invoice_payments']

export type FinanceRequestContext = {requestId?: string | null; correlationId?: string | null}

const CURRENCY = /^[A-Z]{3}$/
const INVOICE_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,11}$/
const PAYMENT_METHODS = ['bank_transfer', 'cash', 'card', 'other'] as const

function invalid(message: string): never {
  throw financeError(message, 'VALIDATION_FAILED')
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') invalid(`${field} is required`)
  const text = (value as string).trim()
  if (text.length < 1 || text.length > max) invalid(`${field} must be 1-${max} characters`)
  return text
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') invalid(`${field} must be text`)
  const text = (value as string).trim()
  if (text.length > max) invalid(`${field} must be at most ${max} characters`)
  return text || null
}

function assertCurrency(value: unknown, field = 'currency'): string {
  if (typeof value !== 'string' || !CURRENCY.test(value)) invalid(`${field} must be a 3-letter uppercase currency code`)
  return value as string
}

function assertInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${field} must be an integer between ${min} and ${max}`)
  }
  return value as number
}

function optionalDate(value: unknown, field: string): string | null {
  return value === undefined || value === null ? null : assertDateOnly(value, field)
}

function idempotencyKeyOf(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') invalid('idempotencyKey must be text')
  const key = (value as string).trim()
  if (key.length > 200) invalid('idempotencyKey is too long')
  return key || null
}

function payloadHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/** DATE columns arrive as strings or local-midnight Dates depending on the driver path. */
function dateText(value: string | Date | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string') return value.slice(0, 10)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}

export function financeToday(value: unknown): string {
  if (value === undefined || value === null || value === '') return new Date().toISOString().slice(0, 10)
  return assertDateOnly(value, 'today')
}

type NormalizedEntry = ReturnType<typeof normalizeEntry>
function normalizeEntry(input: FinanceEntryInput) {
  if (input.kind !== 'income' && input.kind !== 'expense') invalid('kind must be income or expense')
  return {
    kind: input.kind,
    amountMinor: assertInteger(input.amountMinor, 'amountMinor', 1, FINANCE_AMOUNT_MAX_MINOR),
    currency: assertCurrency(input.currency),
    occurredOn: assertDateOnly(input.occurredOn, 'occurredOn'),
    title: requiredText(input.title, 'title', 120),
    counterparty: optionalText(input.counterparty, 'counterparty', 120),
    category: optionalText(input.category, 'category', 40),
    note: optionalText(input.note, 'note', 500),
    receiptAttachmentId: optionalText(input.receiptAttachmentId, 'receiptAttachmentId', 200),
  }
}

type NormalizedInvoice = ReturnType<typeof normalizeInvoice>
function normalizeInvoice(input: FinanceInvoiceInput) {
  if (!Array.isArray(input.lines) || input.lines.length > FINANCE_LINE_CAP) {
    invalid(`lines must list at most ${FINANCE_LINE_CAP} lines`)
  }
  const lines = input.lines.map((line, index) => {
    const normalized = {
      description: requiredText(line?.description, `lines[${index}].description`, 300),
      quantityThousandths: assertInteger(line?.quantityThousandths, `lines[${index}].quantityThousandths`, 1, 1_000_000),
      unitPriceMinor: assertInteger(line?.unitPriceMinor, `lines[${index}].unitPriceMinor`, 0, FINANCE_AMOUNT_MAX_MINOR),
    }
    if (lineTotalMinor(normalized.quantityThousandths, normalized.unitPriceMinor) > FINANCE_AMOUNT_MAX_MINOR) {
      invalid(`lines[${index}] total must be at most ${FINANCE_AMOUNT_MAX_MINOR} minor units`)
    }
    return normalized
  })
  const discountMinor = assertInteger(input.discountMinor ?? 0, 'discountMinor', 0, FINANCE_AMOUNT_MAX_MINOR * FINANCE_LINE_CAP)
  const taxRateBps = assertInteger(input.taxRateBps ?? 0, 'taxRateBps', 0, 10_000)
  if (discountMinor > invoiceTotals(lines, 0, 0).subtotalMinor) invalid('discountMinor must not exceed the subtotal')
  const issueDate = optionalDate(input.issueDate, 'issueDate')
  const dueDate = optionalDate(input.dueDate, 'dueDate')
  if (issueDate && dueDate && dueDate < issueDate) invalid('dueDate must not be before issueDate')
  return {
    currency: assertCurrency(input.currency),
    clientName: requiredText(input.clientName, 'clientName', 120),
    clientEmail: optionalText(input.clientEmail, 'clientEmail', 200),
    clientAddress: optionalText(input.clientAddress, 'clientAddress', 500),
    issueDate,
    dueDate,
    taxRateBps,
    discountMinor,
    notes: optionalText(input.notes, 'notes', 1000),
    internalNote: optionalText(input.internalNote, 'internalNote', 500),
    lines,
  }
}

/**
 * Modula Finance (migration 180): bookkeeping the account keeps for
 * itself, plus honest reads of the creator ledger monetisation already
 * owns. Account-scoped on every query — the X-Acting-Actor header is
 * never consulted, so a company page can never see or write personal
 * finance, and a cross-account id is indistinguishable from nonexistent.
 *
 * No money moves here. "Send" issues an invoice (the server emails
 * nobody and collects nothing), a payment is a manual record of what
 * the person says they received, and the creator section only sums the
 * append-only ledger — in SQL, over all rows, per currency. With
 * monetisation or the provider off, reads still answer 200 with the
 * flags, the reason, and the real (usually zero) sums; bookkeeping
 * works in full either way.
 */
export class FinanceService {
  constructor(
    private readonly db: ModulaDb,
    private readonly options: {
      monetisation: MonetisationConfig
      providerConfigured: boolean
      publicApiUrl: string
    },
  ) {}

  private audit(trx: Exec, accountId: string, event: string, metadata: Record<string, unknown>,
    resource: {type: string; id: string}, context: FinanceRequestContext) {
    // Ids, amounts, currency and state only — never client names, emails or notes.
    return new AuditRepository(trx).append(event, metadata, resource, {
      accountId, requestId: context.requestId ?? null,
      correlationId: context.correlationId ?? context.requestId ?? null,
    })
  }

  // MARK: Settings

  private settingsDto(row: SettingsRow | undefined): FinanceSettingsDto {
    return {
      defaultCurrency: row?.default_currency ?? null,
      businessName: row?.business_name ?? null,
      businessEmail: row?.business_email ?? null,
      businessAddress: row?.business_address ?? null,
      taxId: row?.tax_id ?? null,
      invoicePrefix: row?.invoice_prefix ?? 'INV-',
      nextInvoiceNumber: row?.next_invoice_number ?? 1,
    }
  }

  async settings(accountId: string): Promise<FinanceSettingsDto> {
    const row = await this.db.selectFrom('greenfield_finance_settings').selectAll()
      .where('account_id', '=', accountId).executeTakeFirst()
    return this.settingsDto(row)
  }

  async updateSettings(accountId: string, input: UpdateFinanceSettingsInput,
    context: FinanceRequestContext = {}): Promise<FinanceSettingsDto> {
    if (typeof input.invoicePrefix !== 'string' || !INVOICE_PREFIX.test(input.invoicePrefix)) {
      invalid('invoicePrefix must be 1-12 letters, digits, dots, slashes or hyphens')
    }
    const values = {
      default_currency: input.defaultCurrency == null ? null : assertCurrency(input.defaultCurrency, 'defaultCurrency'),
      business_name: optionalText(input.businessName, 'businessName', 120),
      business_email: optionalText(input.businessEmail, 'businessEmail', 200),
      business_address: optionalText(input.businessAddress, 'businessAddress', 500),
      tax_id: optionalText(input.taxId, 'taxId', 60),
      invoice_prefix: input.invoicePrefix,
    }
    const now = new Date()
    const row = await this.db.transaction().execute(async trx => {
      const saved = await trx.insertInto('greenfield_finance_settings')
        .values({account_id: accountId, ...values, next_invoice_number: 1, created_at: now, updated_at: now})
        .onConflict(oc => oc.column('account_id').doUpdateSet({...values, updated_at: now}))
        .returningAll().executeTakeFirstOrThrow()
      await this.audit(trx, accountId, 'finance.settings-updated',
        {defaultCurrency: values.default_currency, invoicePrefix: values.invoice_prefix},
        {type: 'financeSettings', id: accountId}, context)
      return saved
    })
    return this.settingsDto(row)
  }

  // MARK: Receipts

  private receiptDto(row: Database['attachments']): FinanceReceiptDto {
    const base = this.options.publicApiUrl.replace(/\/+$/, '')
    return {
      attachmentId: row.attachment_id,
      kind: row.kind,
      mimeType: row.mime_type,
      filename: row.original_filename,
      byteSize: Number(row.byte_size),
      contentUrl: `${base}/v1/attachments/${row.attachment_id}/content`,
      thumbnailUrl: row.thumbnail_key ? `${base}/v1/attachments/${row.attachment_id}/thumbnail` : null,
    }
  }

  private async receiptsById(db: Exec, accountId: string, ids: (string | null)[]): Promise<Map<string, FinanceReceiptDto>> {
    const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))]
    if (wanted.length === 0) return new Map()
    const rows = await db.selectFrom('attachments').selectAll()
      .where('attachment_id', 'in', wanted).where('owner_account_id', '=', accountId).execute()
    return new Map(rows.map(row => [row.attachment_id, this.receiptDto(row)]))
  }

  /**
   * Bind a receipt: the account's own ready image/PDF, unbound and not
   * reserved by a draft or scheduled post (the shared attachment-binding
   * checks). Setting attached_at is what blocks orphan deletion and
   * makes every other binder reject the receipt for free.
   */
  private async bindReceipt(trx: Transaction<Database>, accountId: string, attachmentId: string): Promise<void> {
    const attachment = await trx.selectFrom('attachments').select(['attachment_id', 'kind'])
      .where('attachment_id', '=', attachmentId).where('owner_account_id', '=', accountId).executeTakeFirst()
    if (!attachment) invalid('receiptAttachmentId is not an attachment this account owns')
    if (attachment!.kind !== 'image' && attachment!.kind !== 'pdf') invalid('A receipt must be an image or a PDF')
    await assertAttachmentBindable(trx, accountId, attachmentId)
    await trx.updateTable('attachments').set({attached_at: new Date(), updated_at: new Date()})
      .where('attachment_id', '=', attachmentId).where('owner_account_id', '=', accountId).execute()
  }

  private async unbindReceipt(trx: Exec, accountId: string, attachmentId: string | null): Promise<void> {
    if (!attachmentId) return
    await trx.updateTable('attachments').set({attached_at: null, updated_at: new Date()})
      .where('attachment_id', '=', attachmentId).where('owner_account_id', '=', accountId).execute()
  }

  // MARK: Manual entries

  private async entryDto(db: Exec, accountId: string, row: EntryRow,
    known?: Map<string, FinanceReceiptDto>): Promise<FinanceEntryDto> {
    const receipts = known ?? await this.receiptsById(db, accountId, [row.receipt_attachment_id])
    return {
      id: row.entry_id,
      kind: row.kind,
      amountMinor: minor(row.amount_minor),
      currency: row.currency,
      occurredOn: dateText(row.occurred_on)!,
      title: row.title,
      counterparty: row.counterparty,
      category: row.category,
      note: row.note,
      receipt: row.receipt_attachment_id ? receipts.get(row.receipt_attachment_id) ?? null : null,
      manual: true,
      version: row.version,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private async ownedEntry(db: Exec, accountId: string, entryId: string, forUpdate = false): Promise<EntryRow> {
    let query = db.selectFrom('greenfield_finance_entries').selectAll()
      .where('entry_id', '=', entryId).where('account_id', '=', accountId).where('deleted_at', 'is', null)
    if (forUpdate) query = query.forUpdate()
    const row = await query.executeTakeFirst()
    if (!row) throw financeError('Finance entry not found', 'NOT_FOUND')
    return row
  }

  async getEntry(accountId: string, entryId: string): Promise<FinanceEntryDto> {
    return this.entryDto(this.db, accountId, await this.ownedEntry(this.db, accountId, entryId))
  }

  async createEntry(accountId: string, input: CreateFinanceEntryInput,
    context: FinanceRequestContext = {}): Promise<{entry: FinanceEntryDto; created: boolean}> {
    const normalized = normalizeEntry(input)
    const key = idempotencyKeyOf(input.idempotencyKey)
    const hash = payloadHash(normalized)
    const replay = async () => {
      if (!key) return null
      const existing = await this.db.selectFrom('greenfield_finance_entries').selectAll()
        .where('account_id', '=', accountId).where('idempotency_key', '=', key)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (!existing) return null
      if (existing.idempotency_payload_hash !== hash) {
        throw financeError('Idempotency key was already used with a different entry payload', 'CONFLICT')
      }
      return {entry: await this.entryDto(this.db, accountId, existing), created: false}
    }
    const existing = await replay()
    if (existing) return existing
    const id = `fin_${randomUUID()}`
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        const count = await trx.selectFrom('greenfield_finance_entries')
          .select(eb => eb.fn.countAll<string>().as('count'))
          .where('account_id', '=', accountId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
        if (Number(count.count) >= FINANCE_ENTRY_CAP) {
          throw financeError(`Finance entry cap reached (${FINANCE_ENTRY_CAP} per account)`, 'CONFLICT')
        }
        if (normalized.receiptAttachmentId) await this.bindReceipt(trx, accountId, normalized.receiptAttachmentId)
        await trx.insertInto('greenfield_finance_entries').values({
          entry_id: id, account_id: accountId, idempotency_key: key,
          idempotency_payload_hash: key ? hash : null, kind: normalized.kind,
          amount_minor: normalized.amountMinor, currency: normalized.currency,
          occurred_on: normalized.occurredOn, title: normalized.title,
          counterparty: normalized.counterparty, category: normalized.category, note: normalized.note,
          receipt_attachment_id: normalized.receiptAttachmentId,
          version: 1, created_at: now, updated_at: now, deleted_at: null,
        }).execute()
        await this.audit(trx, accountId, 'finance.entry-created',
          {kind: normalized.kind, amountMinor: normalized.amountMinor, currency: normalized.currency,
            hasReceipt: Boolean(normalized.receiptAttachmentId)},
          {type: 'financeEntry', id}, context)
      })
    } catch (error) {
      if (key && (error as {code?: string})?.code === '23505') {
        const raced = await replay()
        if (raced) return raced
      }
      throw error
    }
    return {entry: await this.getEntry(accountId, id), created: true}
  }

  async updateEntry(accountId: string, entryId: string, input: UpdateFinanceEntryInput,
    context: FinanceRequestContext = {}): Promise<FinanceEntryDto> {
    const normalized = normalizeEntry(input)
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedEntry(trx, accountId, entryId, true)
      if (row.version !== input.expectedVersion) {
        throw financeError('Finance entry version conflict', 'CONFLICT',
          {entry: await this.entryDto(trx, accountId, row)})
      }
      if (normalized.receiptAttachmentId !== row.receipt_attachment_id) {
        if (normalized.receiptAttachmentId) await this.bindReceipt(trx, accountId, normalized.receiptAttachmentId)
        await this.unbindReceipt(trx, accountId, row.receipt_attachment_id)
      }
      await trx.updateTable('greenfield_finance_entries').set({
        kind: normalized.kind, amount_minor: normalized.amountMinor, currency: normalized.currency,
        occurred_on: normalized.occurredOn, title: normalized.title, counterparty: normalized.counterparty,
        category: normalized.category, note: normalized.note,
        receipt_attachment_id: normalized.receiptAttachmentId,
        version: row.version + 1, updated_at: new Date(),
      }).where('entry_id', '=', entryId).where('account_id', '=', accountId)
        .where('version', '=', input.expectedVersion).executeTakeFirstOrThrow()
      await this.audit(trx, accountId, 'finance.entry-updated',
        {kind: normalized.kind, amountMinor: normalized.amountMinor, currency: normalized.currency},
        {type: 'financeEntry', id: entryId}, context)
    })
    return this.getEntry(accountId, entryId)
  }

  async deleteEntry(accountId: string, entryId: string, expectedVersion: number,
    context: FinanceRequestContext = {}): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedEntry(trx, accountId, entryId, true)
      if (row.version !== expectedVersion) {
        throw financeError('Finance entry version conflict', 'CONFLICT',
          {entry: await this.entryDto(trx, accountId, row)})
      }
      await this.unbindReceipt(trx, accountId, row.receipt_attachment_id)
      await trx.updateTable('greenfield_finance_entries')
        .set({deleted_at: new Date(), receipt_attachment_id: null, version: row.version + 1, updated_at: new Date()})
        .where('entry_id', '=', entryId).where('account_id', '=', accountId).execute()
      await this.audit(trx, accountId, 'finance.entry-deleted',
        {kind: row.kind, amountMinor: minor(row.amount_minor), currency: row.currency},
        {type: 'financeEntry', id: entryId}, context)
    })
  }

  // MARK: Invoices

  private async invoiceDtos(db: Exec, accountId: string, rows: InvoiceRow[], today: string): Promise<FinanceInvoiceDto[]> {
    if (rows.length === 0) return []
    const ids = rows.map(row => row.invoice_id)
    const [lines, payments, shares] = await Promise.all([
      db.selectFrom('greenfield_finance_invoice_lines').selectAll()
        .where('invoice_id', 'in', ids).orderBy('sort_order', 'asc').execute(),
      db.selectFrom('greenfield_finance_invoice_payments').selectAll()
        .where('invoice_id', 'in', ids).where('account_id', '=', accountId)
        .orderBy('created_at', 'asc').execute(),
      db.selectFrom('greenfield_finance_invoice_shares')
        .select(['invoice_id', 'expires_at', 'revoked_at'])
        .where('invoice_id', 'in', ids).where('account_id', '=', accountId).execute(),
    ])
    const byInvoice = <T extends {invoice_id: string}>(items: T[]) => {
      const map = new Map<string, T[]>()
      for (const item of items) map.set(item.invoice_id, [...(map.get(item.invoice_id) ?? []), item])
      return map
    }
    const linesBy = byInvoice(lines)
    const paymentsBy = byInvoice(payments)
    const now = new Date()
    return rows.map(row => {
      const ownLines = (linesBy.get(row.invoice_id) ?? []).map((line: LineRow) => ({
        id: line.line_id,
        description: line.description,
        quantityThousandths: line.quantity_thousandths,
        unitPriceMinor: minor(line.unit_price_minor),
        lineTotalMinor: lineTotalMinor(line.quantity_thousandths, minor(line.unit_price_minor)),
      }))
      const ownPayments = (paymentsBy.get(row.invoice_id) ?? []).map((payment: PaymentRow) => ({
        id: payment.payment_id,
        amountMinor: minor(payment.amount_minor),
        paidOn: dateText(payment.paid_on)!,
        method: payment.method,
        reference: payment.reference,
        voidedAt: payment.voided_at?.toISOString() ?? null,
        createdAt: payment.created_at.toISOString(),
      }))
      const totals = invoiceTotals(ownLines, minor(row.discount_minor), row.tax_rate_bps)
      const paidMinor = ownPayments.filter(payment => !payment.voidedAt)
        .reduce((sum, payment) => sum + payment.amountMinor, 0)
      const derived = derivedInvoiceStatus({
        state: row.state, dueDate: dateText(row.due_date),
        totalMinor: totals.totalMinor, paidMinor, today,
      })
      const share = shares.find(candidate => candidate.invoice_id === row.invoice_id
        && !candidate.revoked_at && candidate.expires_at > now)
      return {
        id: row.invoice_id,
        number: row.invoice_number,
        status: derived.status,
        isOverdue: derived.isOverdue,
        currency: row.currency,
        clientName: row.client_name,
        clientEmail: row.client_email,
        clientAddress: row.client_address,
        issueDate: dateText(row.issue_date),
        dueDate: dateText(row.due_date),
        taxRateBps: row.tax_rate_bps,
        discountMinor: minor(row.discount_minor),
        notes: row.notes,
        internalNote: row.internal_note,
        lines: ownLines,
        ...totals,
        paidMinor,
        remainingMinor: Math.max(0, totals.totalMinor - paidMinor),
        payments: ownPayments,
        issuer: (row.issuer_json as FinanceInvoiceDto['issuer']) ?? null,
        share: {active: Boolean(share), expiresAt: share?.expires_at.toISOString() ?? null},
        sentAt: row.sent_at?.toISOString() ?? null,
        voidedAt: row.voided_at?.toISOString() ?? null,
        version: row.version,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      }
    })
  }

  private async ownedInvoice(db: Exec, accountId: string, invoiceId: string, forUpdate = false): Promise<InvoiceRow> {
    let query = db.selectFrom('greenfield_finance_invoices').selectAll()
      .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId).where('deleted_at', 'is', null)
    if (forUpdate) query = query.forUpdate()
    const row = await query.executeTakeFirst()
    if (!row) throw financeError('Invoice not found', 'NOT_FOUND')
    return row
  }

  async getInvoice(accountId: string, invoiceId: string, today: string): Promise<FinanceInvoiceDto> {
    const row = await this.ownedInvoice(this.db, accountId, invoiceId)
    return (await this.invoiceDtos(this.db, accountId, [row], today))[0]!
  }

  /**
   * Status is derived, so the list derives before it filters. The account
   * cap (10,000 invoices) bounds the work; currency and search still
   * fence in SQL first.
   */
  async listInvoices(accountId: string, query: {
    status?: string | null; q?: string | null; currency?: string | null
    today: string; limit: number; cursor: string | null
  }): Promise<{items: FinanceInvoiceListItem[]; nextCursor: string | null; hasMore: boolean}> {
    const statuses = ['draft', 'sent', 'partially_paid', 'overdue', 'paid', 'void', 'all']
    if (query.status && !statuses.includes(query.status)) invalid('status is not a Finance invoice status')
    let select = this.db.selectFrom('greenfield_finance_invoices').selectAll()
      .where('account_id', '=', accountId).where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc').orderBy('invoice_id', 'desc')
    if (query.currency) select = select.where('currency', '=', assertCurrency(query.currency))
    const rows = await select.execute()
    const needle = query.q?.trim().toLowerCase()
    const searched = needle
      ? rows.filter(row => [row.invoice_number ?? '', row.client_name, row.client_email ?? '']
          .some(field => field.toLowerCase().includes(needle)))
      : rows
    const dtos = await this.invoiceDtos(this.db, accountId, searched, query.today)
    const filtered = query.status && query.status !== 'all'
      ? dtos.filter(dto => dto.status === query.status)
      : dtos
    const cursor = decodeActivityCursor(query.cursor)
    const after = cursor
      ? filtered.filter(dto => dto.updatedAt < cursor.ts || (dto.updatedAt === cursor.ts && dto.id < cursor.id))
      : filtered
    const page = after.slice(0, query.limit)
    const last = page.at(-1)
    return {
      items: page.map(({lines, payments: _payments, internalNote: _internalNote, ...rest}) =>
        ({...rest, lineCount: lines.length})),
      nextCursor: after.length > query.limit && last ? encodeActivityCursor(last.updatedAt, last.id) : null,
      hasMore: after.length > query.limit,
    }
  }

  private invoiceValues(normalized: NormalizedInvoice) {
    return {
      currency: normalized.currency, client_name: normalized.clientName,
      client_email: normalized.clientEmail, client_address: normalized.clientAddress,
      issue_date: normalized.issueDate, due_date: normalized.dueDate,
      tax_rate_bps: normalized.taxRateBps, discount_minor: normalized.discountMinor,
      notes: normalized.notes, internal_note: normalized.internalNote,
    }
  }

  private async replaceLines(trx: Transaction<Database>, invoiceId: string, normalized: NormalizedInvoice): Promise<void> {
    await trx.deleteFrom('greenfield_finance_invoice_lines').where('invoice_id', '=', invoiceId).execute()
    if (normalized.lines.length === 0) return
    await trx.insertInto('greenfield_finance_invoice_lines').values(normalized.lines.map((line, index) => ({
      line_id: `inl_${randomUUID()}`, invoice_id: invoiceId, sort_order: index,
      description: line.description, quantity_thousandths: line.quantityThousandths,
      unit_price_minor: line.unitPriceMinor,
    }))).execute()
  }

  async createInvoice(accountId: string, input: CreateFinanceInvoiceInput, today: string,
    context: FinanceRequestContext = {}): Promise<{invoice: FinanceInvoiceDto; created: boolean}> {
    const normalized = normalizeInvoice(input)
    const key = idempotencyKeyOf(input.idempotencyKey)
    const hash = payloadHash(normalized)
    const replay = async () => {
      if (!key) return null
      const existing = await this.db.selectFrom('greenfield_finance_invoices').selectAll()
        .where('account_id', '=', accountId).where('idempotency_key', '=', key)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (!existing) return null
      if (existing.idempotency_payload_hash !== hash) {
        throw financeError('Idempotency key was already used with a different invoice payload', 'CONFLICT')
      }
      return {invoice: (await this.invoiceDtos(this.db, accountId, [existing], today))[0]!, created: false}
    }
    const existing = await replay()
    if (existing) return existing
    const id = `inv_${randomUUID()}`
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        const count = await trx.selectFrom('greenfield_finance_invoices')
          .select(eb => eb.fn.countAll<string>().as('count'))
          .where('account_id', '=', accountId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
        if (Number(count.count) >= FINANCE_INVOICE_CAP) {
          throw financeError(`Invoice cap reached (${FINANCE_INVOICE_CAP} per account)`, 'CONFLICT')
        }
        await trx.insertInto('greenfield_finance_invoices').values({
          invoice_id: id, account_id: accountId, idempotency_key: key,
          idempotency_payload_hash: key ? hash : null, state: 'draft', invoice_number: null,
          ...this.invoiceValues(normalized), issuer_json: null, sent_at: null, voided_at: null,
          version: 1, created_at: now, updated_at: now, deleted_at: null,
        }).execute()
        await this.replaceLines(trx, id, normalized)
        await this.audit(trx, accountId, 'finance.invoice-created',
          {currency: normalized.currency, lineCount: normalized.lines.length,
            totalMinor: invoiceTotals(normalized.lines, normalized.discountMinor, normalized.taxRateBps).totalMinor},
          {type: 'financeInvoice', id}, context)
      })
    } catch (error) {
      if (key && (error as {code?: string})?.code === '23505') {
        const raced = await replay()
        if (raced) return raced
      }
      throw error
    }
    return {invoice: await this.getInvoice(accountId, id, today), created: true}
  }

  async updateInvoice(accountId: string, invoiceId: string, input: UpdateFinanceInvoiceInput, today: string,
    context: FinanceRequestContext = {}): Promise<FinanceInvoiceDto> {
    const normalized = normalizeInvoice(input)
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
      if (row.version !== input.expectedVersion) {
        throw financeError('Invoice version conflict', 'CONFLICT',
          {invoice: (await this.invoiceDtos(trx, accountId, [row], today))[0]})
      }
      // A sent invoice is frozen; a correction is a void and a new invoice.
      if (row.state !== 'draft') throw financeError('Only a draft invoice can be edited', 'CONFLICT')
      await trx.updateTable('greenfield_finance_invoices')
        .set({...this.invoiceValues(normalized), version: row.version + 1, updated_at: new Date()})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId)
        .where('version', '=', input.expectedVersion).executeTakeFirstOrThrow()
      await this.replaceLines(trx, invoiceId, normalized)
      await this.audit(trx, accountId, 'finance.invoice-updated',
        {currency: normalized.currency, lineCount: normalized.lines.length},
        {type: 'financeInvoice', id: invoiceId}, context)
    })
    return this.getInvoice(accountId, invoiceId, today)
  }

  async deleteInvoice(accountId: string, invoiceId: string, expectedVersion: number, today: string,
    context: FinanceRequestContext = {}): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
      if (row.version !== expectedVersion) {
        throw financeError('Invoice version conflict', 'CONFLICT',
          {invoice: (await this.invoiceDtos(trx, accountId, [row], today))[0]})
      }
      if (row.state !== 'draft') throw financeError('Only a draft invoice can be deleted; void it instead', 'CONFLICT')
      await trx.updateTable('greenfield_finance_invoices')
        .set({deleted_at: new Date(), version: row.version + 1, updated_at: new Date()})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId).execute()
      await this.audit(trx, accountId, 'finance.invoice-deleted', {currency: row.currency},
        {type: 'financeInvoice', id: invoiceId}, context)
    })
  }

  /**
   * Issue a draft. "Sent" means issued by the person: the server emails
   * nobody and collects nothing; native shares the invoice itself. The
   * number comes from the settings row under a per-account advisory lock,
   * so concurrent sends take distinct sequential numbers and a number is
   * never reused, voided or not. The issuer snapshot freezes here.
   */
  async sendInvoice(accountId: string, invoiceId: string, expectedVersion: number, today: string,
    context: FinanceRequestContext = {}): Promise<FinanceInvoiceDto> {
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'finance-invoice:' + accountId}, 0))`.execute(trx)
      const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
      if (row.version !== expectedVersion) {
        throw financeError('Invoice version conflict', 'CONFLICT',
          {invoice: (await this.invoiceDtos(trx, accountId, [row], today))[0]})
      }
      if (row.state !== 'draft') throw financeError('Only a draft invoice can be sent', 'CONFLICT')
      const dto = (await this.invoiceDtos(trx, accountId, [row], today))[0]!
      if (dto.lines.length === 0) invalid('An invoice needs at least one line before it can be sent')
      if (dto.totalMinor <= 0) invalid('An invoice total must be more than zero before it can be sent')
      if (!dto.issueDate || !dto.dueDate) invalid('An invoice needs an issue date and a due date before it can be sent')
      const now = new Date()
      const settings = await trx.insertInto('greenfield_finance_settings')
        .values({account_id: accountId, default_currency: null, business_name: null, business_email: null,
          business_address: null, tax_id: null, invoice_prefix: 'INV-', next_invoice_number: 1,
          created_at: now, updated_at: now})
        .onConflict(oc => oc.column('account_id').doNothing())
        .returningAll().executeTakeFirst()
        ?? await trx.selectFrom('greenfield_finance_settings').selectAll()
          .where('account_id', '=', accountId).forUpdate().executeTakeFirstOrThrow()
      const number = `${settings.invoice_prefix}${String(settings.next_invoice_number).padStart(4, '0')}`
      await trx.updateTable('greenfield_finance_settings')
        .set({next_invoice_number: settings.next_invoice_number + 1, updated_at: now})
        .where('account_id', '=', accountId).execute()
      await trx.updateTable('greenfield_finance_invoices').set({
        state: 'sent', invoice_number: number, sent_at: now,
        issuer_json: sql<unknown>`${JSON.stringify({
          businessName: settings.business_name, businessEmail: settings.business_email,
          businessAddress: settings.business_address, taxId: settings.tax_id,
        })}::jsonb`,
        version: row.version + 1, updated_at: now,
      }).where('invoice_id', '=', invoiceId).where('account_id', '=', accountId).execute()
      await this.audit(trx, accountId, 'finance.invoice-sent',
        {number, currency: row.currency, totalMinor: dto.totalMinor},
        {type: 'financeInvoice', id: invoiceId}, context)
    })
    return this.getInvoice(accountId, invoiceId, today)
  }

  async voidInvoice(accountId: string, invoiceId: string, expectedVersion: number, today: string,
    context: FinanceRequestContext = {}): Promise<FinanceInvoiceDto> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
      if (row.version !== expectedVersion) {
        throw financeError('Invoice version conflict', 'CONFLICT',
          {invoice: (await this.invoiceDtos(trx, accountId, [row], today))[0]})
      }
      if (row.state === 'void') throw financeError('This invoice is already void', 'CONFLICT')
      const live = await trx.selectFrom('greenfield_finance_invoice_payments').select('payment_id')
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId)
        .where('voided_at', 'is', null).executeTakeFirst()
      if (live) throw financeError('Void the recorded payments first', 'CONFLICT')
      const now = new Date()
      await trx.updateTable('greenfield_finance_invoice_shares').set({revoked_at: now})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId)
        .where('revoked_at', 'is', null).execute()
      await trx.updateTable('greenfield_finance_invoices')
        .set({state: 'void', voided_at: now, version: row.version + 1, updated_at: now})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId).execute()
      await this.audit(trx, accountId, 'finance.invoice-voided',
        {number: row.invoice_number, currency: row.currency},
        {type: 'financeInvoice', id: invoiceId}, context)
    })
    return this.getInvoice(accountId, invoiceId, today)
  }

  /**
   * A manual record of a payment the person says they received — Modula
   * collected nothing. The invoice row lock serialises concurrent
   * payments, so the live sum can never pass the total.
   */
  async recordPayment(accountId: string, invoiceId: string, input: RecordFinancePaymentInput, today: string,
    context: FinanceRequestContext = {}): Promise<{invoice: FinanceInvoiceDto; created: boolean}> {
    if (!PAYMENT_METHODS.includes(input.method)) invalid('method is not a Finance payment method')
    const normalized = {
      invoiceId,
      amountMinor: assertInteger(input.amountMinor, 'amountMinor', 1, FINANCE_AMOUNT_MAX_MINOR * FINANCE_LINE_CAP),
      paidOn: assertDateOnly(input.paidOn, 'paidOn'),
      method: input.method,
      reference: optionalText(input.reference, 'reference', 120),
    }
    const key = idempotencyKeyOf(input.idempotencyKey)
    const hash = payloadHash(normalized)
    let created = true
    try {
      await this.db.transaction().execute(async trx => {
        const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
        if (key) {
          const existing = await trx.selectFrom('greenfield_finance_invoice_payments').selectAll()
            .where('account_id', '=', accountId).where('idempotency_key', '=', key).executeTakeFirst()
          if (existing) {
            if (existing.idempotency_payload_hash !== hash) {
              throw financeError('Idempotency key was already used with a different payment payload', 'CONFLICT')
            }
            created = false
            return
          }
        }
        if (row.state !== 'sent') throw financeError('Payments can only be recorded on a sent invoice', 'CONFLICT')
        const dto = (await this.invoiceDtos(trx, accountId, [row], today))[0]!
        if (normalized.amountMinor > dto.remainingMinor) {
          throw financeError('That payment is more than the amount remaining on this invoice', 'CONFLICT')
        }
        const id = `inp_${randomUUID()}`
        await trx.insertInto('greenfield_finance_invoice_payments').values({
          payment_id: id, invoice_id: invoiceId, account_id: accountId,
          idempotency_key: key, idempotency_payload_hash: key ? hash : null,
          amount_minor: normalized.amountMinor, paid_on: normalized.paidOn,
          method: normalized.method, reference: normalized.reference,
          voided_at: null, created_at: new Date(),
        }).execute()
        await trx.updateTable('greenfield_finance_invoices')
          .set({version: row.version + 1, updated_at: new Date()})
          .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId).execute()
        await this.audit(trx, accountId, 'finance.payment-recorded',
          {invoiceId, amountMinor: normalized.amountMinor, currency: row.currency, method: normalized.method},
          {type: 'financeInvoicePayment', id}, context)
      })
    } catch (error) {
      // A concurrent retry with the same key lost the unique index: the
      // payment exists exactly once, which is the answer the retry wants.
      if (!(key && (error as {code?: string})?.code === '23505')) throw error
      const existing = await this.db.selectFrom('greenfield_finance_invoice_payments').selectAll()
        .where('account_id', '=', accountId).where('idempotency_key', '=', key).executeTakeFirst()
      if (!existing || existing.idempotency_payload_hash !== hash) throw error
      created = false
    }
    return {invoice: await this.getInvoice(accountId, invoiceId, today), created}
  }

  async voidPayment(accountId: string, invoiceId: string, paymentId: string, today: string,
    context: FinanceRequestContext = {}): Promise<FinanceInvoiceDto> {
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
      const payment = await trx.selectFrom('greenfield_finance_invoice_payments').selectAll()
        .where('payment_id', '=', paymentId).where('invoice_id', '=', invoiceId)
        .where('account_id', '=', accountId).forUpdate().executeTakeFirst()
      if (!payment) throw financeError('Invoice payment not found', 'NOT_FOUND')
      if (payment.voided_at) throw financeError('This payment is already void', 'CONFLICT')
      await trx.updateTable('greenfield_finance_invoice_payments').set({voided_at: new Date()})
        .where('payment_id', '=', paymentId).where('account_id', '=', accountId).execute()
      await trx.updateTable('greenfield_finance_invoices')
        .set({version: row.version + 1, updated_at: new Date()})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId).execute()
      await this.audit(trx, accountId, 'finance.payment-voided',
        {invoiceId, amountMinor: minor(payment.amount_minor), currency: row.currency},
        {type: 'financeInvoicePayment', id: paymentId}, context)
    })
    return this.getInvoice(accountId, invoiceId, today)
  }

  // MARK: Activity

  async activity(accountId: string, query: {
    q?: string | null; kind?: string | null; currency?: string | null
    from?: string | null; to?: string | null; hasReceipt?: boolean | null
    category?: string | null; uncategorised?: boolean | null
    timeZone?: string | null; limit: number; cursor: string | null
  }): Promise<{items: FinanceActivityItem[]; nextCursor: string | null; hasMore: boolean}> {
    const kinds = ['all', 'income', 'expense', 'invoices', 'creator', 'receipts']
    if (query.kind && !kinds.includes(query.kind)) invalid('kind is not a Finance activity filter')
    if (query.q && query.q.length > 200) invalid('q must be at most 200 characters')
    // Find 359: the segment a person tapped. Exact stored text (writes
    // trim and cap category at 40), or the uncategorised segment — never
    // both, which could only ever be an empty ledger by contradiction.
    const category = query.category?.trim() || null
    if (category && category.length > 40) invalid('category must be at most 40 characters')
    if (category && query.uncategorised) invalid('category and uncategorised cannot be combined')
    const rows = await queryFinanceActivity(this.db, accountId, {
      q: query.q?.trim() || null,
      kind: (query.kind ?? 'all') as FinanceActivityKindFilter,
      currency: query.currency ? assertCurrency(query.currency) : null,
      from: query.from ? assertDateOnly(query.from, 'from') : null,
      to: query.to ? assertDateOnly(query.to, 'to') : null,
      hasReceipt: query.hasReceipt ?? null,
      category,
      uncategorised: query.uncategorised === true,
      timeZone: assertTimeZone(query.timeZone),
      cursor: decodeActivityCursor(query.cursor),
      limit: query.limit,
    })
    const page = rows.slice(0, query.limit)
    const receipts = await this.receiptsById(this.db, accountId, page.map(row => row.receipt_attachment_id))
    const last = page.at(-1)
    return {
      items: page.map(row => this.activityItem(row, receipts)),
      nextCursor: rows.length > query.limit && last
        ? encodeActivityCursor(new Date(last.sort_ts).toISOString(), last.id) : null,
      hasMore: rows.length > query.limit,
    }
  }

  private activityItem(row: FinanceActivityRow, receipts: Map<string, FinanceReceiptDto>): FinanceActivityItem {
    const amountMinor = minor(row.amount_minor)
    return {
      id: row.id,
      source: row.source,
      kind: row.kind as FinanceActivityItem['kind'],
      direction: amountMinor < 0 ? 'out' : 'in',
      amountMinor,
      currency: row.currency,
      occurredOn: row.occurred_on,
      occurredAt: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
      title: row.title,
      counterparty: row.counterparty,
      category: row.category,
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      ledgerSource: row.ledger_source,
      receipt: row.receipt_attachment_id ? receipts.get(row.receipt_attachment_id) ?? null : null,
      manual: row.manual,
    }
  }

  // MARK: Creator earnings (read-only; monetisation owns the money)

  private payoutsEnabled(): boolean {
    return this.options.monetisation.enabled && this.options.providerConfigured
  }

  private payoutsReason(): string | null {
    if (!this.options.monetisation.enabled) return 'Creator monetisation is not enabled yet.'
    if (!this.options.providerConfigured) {
      return 'No payment provider is connected to Modula yet, so nothing can be earned or paid out.'
    }
    return null
  }

  /** Ledger balances summed in SQL over ALL rows, per currency. */
  private async ledgerBalances(accountId: string): Promise<{currency: string; amountMinor: number}[]> {
    // @atlas-reads greenfield_creator_ledger_entries
    const result = await sql<{currency: string; total: string}>`
      SELECT currency, SUM(amount_minor) AS total
      FROM greenfield_creator_ledger_entries
      WHERE account_id = ${accountId}
      GROUP BY currency ORDER BY currency
    `.execute(this.db)
    const balances = result.rows.map(row => ({currency: row.currency, amountMinor: minor(row.total)}))
    // One honest zero row beats an empty list a client might render as unknown.
    return balances.length > 0 ? balances : [{currency: this.options.monetisation.currency, amountMinor: 0}]
  }

  private async pendingCreator(accountId: string) {
    const config = this.options.monetisation
    const [tips, gifts] = await Promise.all([
      this.db.selectFrom('greenfield_creator_tips')
        .select(['tip_id', 'amount_minor', 'currency', 'created_at'])
        .where('creator_account_id', '=', accountId).where('status', '=', 'pending_payment')
        .orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_creator_gifts')
        .select(['gift_id', 'amount_minor', 'currency', 'created_at'])
        .where('creator_account_id', '=', accountId).where('status', '=', 'pending_payment')
        .orderBy('created_at', 'desc').execute(),
    ])
    const items = [
      ...tips.map(row => ({
        id: row.tip_id, kind: 'tip' as const, grossMinor: minor(row.amount_minor),
        expectedShareMinor: creatorShareOf(minor(row.amount_minor), 1 - config.tipPlatformFee),
        currency: row.currency, createdAt: row.created_at.toISOString(),
      })),
      ...gifts.map(row => ({
        id: row.gift_id, kind: 'gift' as const, grossMinor: minor(row.amount_minor),
        expectedShareMinor: creatorShareOf(minor(row.amount_minor), config.creatorShare),
        currency: row.currency, createdAt: row.created_at.toISOString(),
      })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const totals = new Map<string, {currency: string; expectedShareMinor: number; count: number}>()
    for (const item of items) {
      const total = totals.get(item.currency) ?? {currency: item.currency, expectedShareMinor: 0, count: 0}
      total.expectedShareMinor += item.expectedShareMinor
      total.count += 1
      totals.set(item.currency, total)
    }
    return {items: items.slice(0, 50), totals: [...totals.values()]}
  }

  private payoutDto(row: Database['greenfield_creator_payouts']): FinancePayoutDto {
    return {
      id: row.payout_id, amountMinor: minor(row.amount_minor), currency: row.currency,
      state: row.state, provider: row.provider, providerReference: row.provider_reference,
      requestedAt: row.requested_at.toISOString(), completedAt: row.completed_at?.toISOString() ?? null,
    }
  }

  private async creatorProfile(accountId: string) {
    return this.db.selectFrom('greenfield_creator_profiles').selectAll()
      .where('account_id', '=', accountId).executeTakeFirst()
  }

  async creator(accountId: string, query: {limit: number; cursor: string | null; timeZone?: string | null}): Promise<FinanceCreatorDto> {
    const config = this.options.monetisation
    const [profile, balances, pending, payouts, entries] = await Promise.all([
      this.creatorProfile(accountId),
      this.ledgerBalances(accountId),
      this.pendingCreator(accountId),
      this.db.selectFrom('greenfield_creator_payouts').selectAll()
        .where('account_id', '=', accountId).orderBy('requested_at', 'desc').limit(50).execute(),
      this.activity(accountId, {kind: 'creator', limit: query.limit, cursor: query.cursor, timeZone: query.timeZone}),
    ])
    return {
      monetisationEnabled: config.enabled,
      provider: config.provider,
      providerConfigured: this.options.providerConfigured,
      payoutsEnabled: this.payoutsEnabled(),
      payoutsReason: this.payoutsReason(),
      creatorEnabled: profile?.enabled ?? false,
      payoutAccountConnected: Boolean(profile?.stripe_account_id),
      currency: config.currency,
      creatorShare: config.creatorShare,
      tipPlatformFee: config.tipPlatformFee,
      payoutThresholdMinor: config.payoutThresholdMinor,
      balances,
      pending,
      payouts: payouts.map(row => this.payoutDto(row)),
      entries,
    }
  }

  // MARK: Overview

  async overview(accountId: string, query: {
    month?: string | null; timeZone?: string | null; today: string
  }): Promise<FinanceOverviewDto> {
    const timeZone = assertTimeZone(query.timeZone)
    const {month, start, nextStart} = monthBounds(query.month, query.today)
    const config = this.options.monetisation
    // @atlas-reads greenfield_finance_entries greenfield_finance_invoice_payments greenfield_finance_invoices greenfield_creator_ledger_entries
    const [settings, profile, balances, pending, manual, payments, ledger, sentRows, recent] = await Promise.all([
      this.settings(accountId),
      this.creatorProfile(accountId),
      this.ledgerBalances(accountId),
      this.pendingCreator(accountId),
      sql<{currency: string; kind: string; total: string}>`
        SELECT currency, kind, SUM(amount_minor) AS total FROM greenfield_finance_entries
        WHERE account_id = ${accountId} AND deleted_at IS NULL
          AND occurred_on >= ${start}::date AND occurred_on < ${nextStart}::date
        GROUP BY currency, kind`.execute(this.db),
      sql<{currency: string; total: string}>`
        SELECT i.currency AS currency, SUM(p.amount_minor) AS total
        FROM greenfield_finance_invoice_payments p
        INNER JOIN greenfield_finance_invoices i ON i.invoice_id = p.invoice_id
        WHERE p.account_id = ${accountId} AND i.account_id = ${accountId}
          AND p.voided_at IS NULL AND i.deleted_at IS NULL
          AND p.paid_on >= ${start}::date AND p.paid_on < ${nextStart}::date
        GROUP BY i.currency`.execute(this.db),
      // Earning/refund/fee only, signed, bucketed by the caller's month.
      // Payout and adjustment rows are not income (see the contract).
      sql<{currency: string; total: string}>`
        SELECT currency, SUM(amount_minor) AS total FROM greenfield_creator_ledger_entries
        WHERE account_id = ${accountId} AND entry_kind IN ('earning', 'refund', 'fee')
          AND (occurred_at AT TIME ZONE ${timeZone}::text) >= ${start}::timestamp
          AND (occurred_at AT TIME ZONE ${timeZone}::text) < ${nextStart}::timestamp
        GROUP BY currency`.execute(this.db),
      this.db.selectFrom('greenfield_finance_invoices').selectAll()
        .where('account_id', '=', accountId).where('state', '=', 'sent')
        .where('deleted_at', 'is', null).execute(),
      this.activity(accountId, {limit: 10, cursor: null, timeZone}),
    ])
    const sent = await this.invoiceDtos(this.db, accountId, sentRows, query.today)
    const defaultCurrency = settings.defaultCurrency ?? config.currency
    type Bucket = FinanceOverviewDto['currencies'][number]
    const buckets = new Map<string, Bucket>()
    const bucket = (currency: string): Bucket => {
      const existing = buckets.get(currency) ?? {
        currency, moneyInMinor: 0, moneyOutMinor: 0,
        inBreakdown: {manualIncomeMinor: 0, invoicePaymentsMinor: 0, creatorEarningsMinor: 0},
        outBreakdown: {expensesMinor: 0},
        invoicesDue: {count: 0, amountMinor: 0, overdueCount: 0, overdueAmountMinor: 0},
      }
      buckets.set(currency, existing)
      return existing
    }
    bucket(defaultCurrency)
    for (const row of manual.rows) {
      if (row.kind === 'income') bucket(row.currency).inBreakdown.manualIncomeMinor = minor(row.total)
      else bucket(row.currency).outBreakdown.expensesMinor = minor(row.total)
    }
    for (const row of payments.rows) bucket(row.currency).inBreakdown.invoicePaymentsMinor = minor(row.total)
    for (const row of ledger.rows) bucket(row.currency).inBreakdown.creatorEarningsMinor = minor(row.total)
    for (const invoice of sent) {
      if (invoice.remainingMinor <= 0) continue
      const due = bucket(invoice.currency).invoicesDue
      due.count += 1
      due.amountMinor += invoice.remainingMinor
      if (invoice.isOverdue) {
        due.overdueCount += 1
        due.overdueAmountMinor += invoice.remainingMinor
      }
    }
    for (const entry of buckets.values()) {
      entry.moneyInMinor = entry.inBreakdown.manualIncomeMinor
        + entry.inBreakdown.invoicePaymentsMinor + entry.inBreakdown.creatorEarningsMinor
      entry.moneyOutMinor = entry.outBreakdown.expensesMinor
    }
    return {
      month,
      timeZone,
      defaultCurrency,
      creator: {
        monetisationEnabled: config.enabled,
        providerConfigured: this.options.providerConfigured,
        payoutsEnabled: this.payoutsEnabled(),
        payoutsReason: this.payoutsReason(),
        creatorEnabled: profile?.enabled ?? false,
        payoutAccountConnected: Boolean(profile?.stripe_account_id),
        creatorShare: config.creatorShare,
        currency: config.currency,
        balances,
        pending: pending.totals.length > 0
          ? pending.totals.map(total => ({currency: total.currency, amountMinor: total.expectedShareMinor, count: total.count}))
          : [{currency: config.currency, amountMinor: 0, count: 0}],
      },
      currencies: [...buckets.values()].sort((a, b) =>
        a.currency === defaultCurrency ? -1 : b.currency === defaultCurrency ? 1 : a.currency.localeCompare(b.currency)),
      recent: recent.items,
    }
  }

  /**
   * Find 359 — category segments for one month, from real manual
   * entries only (see the contract: expense is the whole money-out,
   * income is manual income, never invoice/creator money with no
   * category). Grouped in SQL per currency — no conversion, ever — and
   * every category is returned, so segment totals reconcile exactly to
   * the currency total and shares to 10000 basis points. The account
   * entry cap bounds the row count; deleted entries are not spending.
   * An explicitly requested currency with nothing in it is one honest
   * zero bucket; with no currency requested, an empty month is [].
   */
  async categorySegments(accountId: string, query: {
    month?: string | null; kind?: string | null; currency?: string | null; today: string
  }): Promise<FinanceCategorySegmentsDto> {
    const kind = query.kind ?? 'expense'
    if (kind !== 'income' && kind !== 'expense') invalid('kind must be income or expense')
    const currency = query.currency ? assertCurrency(query.currency) : null
    const {month, start, nextStart} = monthBounds(query.month, query.today)
    // @atlas-reads greenfield_finance_entries
    const result = await sql<{currency: string; category: string | null; total: string; entries: string}>`
      SELECT currency, category, SUM(amount_minor) AS total, COUNT(*) AS entries
      FROM greenfield_finance_entries
      WHERE account_id = ${accountId} AND deleted_at IS NULL AND kind = ${kind}
        AND occurred_on >= ${start}::date AND occurred_on < ${nextStart}::date
        AND (${currency}::text IS NULL OR currency = ${currency}::text)
      GROUP BY currency, category
    `.execute(this.db)
    type Bucket = FinanceCategorySegmentsDto['currencies'][number]
    const buckets = new Map<string, Bucket>()
    for (const row of result.rows) {
      const bucket = buckets.get(row.currency)
        ?? {currency: row.currency, totalMinor: 0, entryCount: 0, segments: []}
      buckets.set(row.currency, bucket)
      const totalMinor = minor(row.total)
      const entryCount = minor(row.entries)
      bucket.totalMinor += totalMinor
      bucket.entryCount += entryCount
      bucket.segments.push({category: row.category, totalMinor, entryCount, shareBps: 0})
    }
    if (currency && !buckets.has(currency)) {
      buckets.set(currency, {currency, totalMinor: 0, entryCount: 0, segments: []})
    }
    for (const bucket of buckets.values()) {
      // Biggest segment first; ties by category text, uncategorised last,
      // so the bar and its chips never reshuffle between identical reads.
      bucket.segments.sort((a, b) => b.totalMinor - a.totalMinor
        || (a.category === null ? 1 : b.category === null ? -1 : a.category.localeCompare(b.category)))
      const shares = shareBasisPoints(bucket.segments.map(segment => segment.totalMinor))
      bucket.segments.forEach((segment, index) => { segment.shareBps = shares[index]! })
    }
    return {
      month, kind, source: 'manual_entries',
      currencies: [...buckets.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    }
  }

  // MARK: Export + delete

  async exportData(accountId: string, today: string): Promise<FinanceExportDto> {
    const [settings, entryRows, invoiceRows, ledger, payouts] = await Promise.all([
      this.settings(accountId),
      this.db.selectFrom('greenfield_finance_entries').selectAll()
        .where('account_id', '=', accountId).where('deleted_at', 'is', null)
        .orderBy('occurred_on', 'desc').execute(),
      this.db.selectFrom('greenfield_finance_invoices').selectAll()
        .where('account_id', '=', accountId).where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_creator_ledger_entries').selectAll()
        .where('account_id', '=', accountId).orderBy('occurred_at', 'desc').execute(),
      this.db.selectFrom('greenfield_creator_payouts').selectAll()
        .where('account_id', '=', accountId).orderBy('requested_at', 'desc').execute(),
    ])
    // No token hashes, no storage keys, no idempotency material: the DTOs
    // carry attachment ids and filenames only. Account caps bound this.
    return {
      format: 'modula.finance-export.v1',
      exportedAt: new Date().toISOString(),
      settings,
      entries: await this.receiptsById(this.db, accountId, entryRows.map(row => row.receipt_attachment_id))
        .then(receipts => Promise.all(entryRows.map(row => this.entryDto(this.db, accountId, row, receipts)))),
      invoices: await this.invoiceDtos(this.db, accountId, invoiceRows, today),
      creatorLedger: ledger.map(row => ({
        id: row.entry_id, kind: row.entry_kind, amountMinor: minor(row.amount_minor),
        currency: row.currency, description: row.description, source: row.source,
        occurredAt: row.occurred_at.toISOString(),
      })),
      payouts: payouts.map(row => this.payoutDto(row)),
    }
  }

  /**
   * Hard-delete the bookkeeping and its shares, unbind receipts (the
   * bytes stay as the person's own attachments — erasure of attachment
   * bytes is an existing platform gap, not a claim made here), and never
   * touch the creator ledger or payouts: money history is append-only.
   */
  async deleteData(accountId: string, confirmation: unknown, context: FinanceRequestContext = {}): Promise<void> {
    if (confirmation !== 'DELETE') invalid('confirmation must be exactly DELETE')
    await this.db.transaction().execute(async trx => {
      const receipts = await trx.selectFrom('greenfield_finance_entries').select('receipt_attachment_id')
        .where('account_id', '=', accountId).where('receipt_attachment_id', 'is not', null).execute()
      for (const receipt of receipts) await this.unbindReceipt(trx, accountId, receipt.receipt_attachment_id)
      await trx.deleteFrom('greenfield_finance_invoice_shares').where('account_id', '=', accountId).execute()
      await trx.deleteFrom('greenfield_finance_invoice_payments').where('account_id', '=', accountId).execute()
      const invoices = await trx.selectFrom('greenfield_finance_invoices').select('invoice_id')
        .where('account_id', '=', accountId).execute()
      if (invoices.length > 0) {
        await trx.deleteFrom('greenfield_finance_invoice_lines')
          .where('invoice_id', 'in', invoices.map(row => row.invoice_id)).execute()
      }
      await trx.deleteFrom('greenfield_finance_invoices').where('account_id', '=', accountId).execute()
      await trx.deleteFrom('greenfield_finance_entries').where('account_id', '=', accountId).execute()
      await trx.deleteFrom('greenfield_finance_settings').where('account_id', '=', accountId).execute()
      await this.audit(trx, accountId, 'finance.data-deleted', {invoiceCount: invoices.length},
        {type: 'financeData', id: accountId}, context)
    })
  }

  // MARK: Invoice sharing (the one public Finance surface)

  /**
   * Create or rotate the share link for a sent invoice. A 32-byte token
   * is returned exactly once; only its SHA-256 is stored, so a database
   * read can never reconstruct a live link. Rotating revokes the old
   * link in the same transaction. Drafts and void invoices are
   * unshareable.
   */
  async createShare(accountId: string, invoiceId: string, expiresInDays: unknown,
    context: FinanceRequestContext = {}): Promise<FinanceInvoiceShareCreatedDto> {
    const days = expiresInDays === undefined || expiresInDays === null
      ? 30 : assertInteger(expiresInDays, 'expiresInDays', 1, 90)
    const token = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + days * 86_400_000)
    await this.db.transaction().execute(async trx => {
      const row = await this.ownedInvoice(trx, accountId, invoiceId, true)
      if (row.state !== 'sent') throw financeError('Only a sent invoice can be shared', 'CONFLICT')
      const now = new Date()
      await trx.updateTable('greenfield_finance_invoice_shares').set({revoked_at: now})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId)
        .where('revoked_at', 'is', null).execute()
      const id = `ins_${randomUUID()}`
      await trx.insertInto('greenfield_finance_invoice_shares').values({
        share_id: id, invoice_id: invoiceId, account_id: accountId,
        token_hash: createHash('sha256').update(token).digest('hex'),
        expires_at: expiresAt, revoked_at: null, last_viewed_at: null, created_at: now,
      }).execute()
      await this.audit(trx, accountId, 'finance.share-created', {invoiceId, expiresInDays: days},
        {type: 'financeInvoiceShare', id}, context)
    })
    const base = this.options.publicApiUrl.replace(/\/+$/, '')
    return {url: `${base}/v1/finance/invoices/share/${token}`, token, expiresAt: expiresAt.toISOString()}
  }

  async revokeShare(accountId: string, invoiceId: string, today: string,
    context: FinanceRequestContext = {}): Promise<FinanceInvoiceDto> {
    await this.db.transaction().execute(async trx => {
      await this.ownedInvoice(trx, accountId, invoiceId, true)
      await trx.updateTable('greenfield_finance_invoice_shares').set({revoked_at: new Date()})
        .where('invoice_id', '=', invoiceId).where('account_id', '=', accountId)
        .where('revoked_at', 'is', null).execute()
      await this.audit(trx, accountId, 'finance.share-revoked', {invoiceId},
        {type: 'financeInvoice', id: invoiceId}, context)
    })
    return this.getInvoice(accountId, invoiceId, today)
  }

  /**
   * Public read by token. Unknown, expired, revoked and no-longer-sent
   * are one constant-shape 404; the response is an allowlist built field
   * by field, never a filtered owner DTO. Status derives against the
   * server UTC date: a public caller does not choose what overdue means.
   * No audit row per view; last_viewed_at is best-effort.
   */
  async sharedInvoice(token: string): Promise<FinanceSharedInvoiceDto> {
    const notFound = () => financeError('Shared invoice not found', 'NOT_FOUND')
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw notFound()
    const share = await this.db.selectFrom('greenfield_finance_invoice_shares').selectAll()
      .where('token_hash', '=', createHash('sha256').update(token).digest('hex')).executeTakeFirst()
    if (!share || share.revoked_at || share.expires_at <= new Date()) throw notFound()
    const row = await this.db.selectFrom('greenfield_finance_invoices').selectAll()
      .where('invoice_id', '=', share.invoice_id).where('account_id', '=', share.account_id)
      .where('state', '=', 'sent').where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw notFound()
    const dto = (await this.invoiceDtos(this.db, share.account_id, [row],
      new Date().toISOString().slice(0, 10)))[0]!
    await this.db.updateTable('greenfield_finance_invoice_shares').set({last_viewed_at: new Date()})
      .where('share_id', '=', share.share_id).execute().catch(() => undefined)
    return {
      number: dto.number!,
      status: dto.status,
      currency: dto.currency,
      clientName: dto.clientName,
      issueDate: dto.issueDate,
      dueDate: dto.dueDate,
      lines: dto.lines.map(line => ({
        description: line.description, quantityThousandths: line.quantityThousandths,
        unitPriceMinor: line.unitPriceMinor, lineTotalMinor: line.lineTotalMinor,
      })),
      subtotalMinor: dto.subtotalMinor,
      discountMinor: dto.discountMinor,
      taxRateBps: dto.taxRateBps,
      taxMinor: dto.taxMinor,
      totalMinor: dto.totalMinor,
      paidMinor: dto.paidMinor,
      remainingMinor: dto.remainingMinor,
      notes: dto.notes,
      issuer: dto.issuer,
    }
  }
}
