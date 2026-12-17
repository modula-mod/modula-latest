import type {CursorPage} from './pagination.js'

/**
 * Modula Finance contracts (migration 180). Finance, not Bank: creator
 * earnings read from the existing creator ledger, plus the person's own
 * bookkeeping (manual income/expenses, invoices they issue, manual
 * records of payments they say they received). There is deliberately no
 * wire shape for sending money, topping up, a bank feed, a card, or
 * Modula holding funds — none of that exists.
 *
 * Money rules, contract-level:
 * - Every amount is an integer count of the currency's minor units with
 *   the currency explicit beside it. No conversion, ever: totals are
 *   per-currency and a client shows the others separately.
 * - Bookkeeping dates are date-only strings (YYYY-MM-DD); ledger rows
 *   keep ISO instants. Nothing bookkeeping can drift across a timezone.
 * - Totals, invoice numbers and invoice status are SERVER-derived and
 *   appear in no input type. A manual record is labelled `manual: true`;
 *   a payout in state `paid` means the provider accepted it, never that
 *   money arrived anywhere.
 * - Creates accept an idempotency key (one UUID per user intent, reused
 *   on retry). Mutations of existing rows require `expectedVersion`.
 */

export type FinanceEntryKind = 'income' | 'expense'
export type FinanceInvoiceStatus = 'draft' | 'sent' | 'partially_paid' | 'overdue' | 'paid' | 'void'
export type FinancePaymentMethod = 'bank_transfer' | 'cash' | 'card' | 'other'
/** income = manual income + invoice payments + creator earnings;
 * expense = manual expenses (a payout is never an expense). */
export type FinanceActivityKindFilter = 'all' | 'income' | 'expense' | 'invoices' | 'creator' | 'receipts'

export type FinanceCurrencyAmount = {currency: string; amountMinor: number}

export type FinanceReceiptDto = {
  attachmentId: string
  kind: string
  mimeType: string
  filename: string
  byteSize: number
  contentUrl: string
  thumbnailUrl: string | null
}

export type FinanceActivityItem = {
  id: string
  source: 'manual' | 'invoice_payment' | 'creator_ledger'
  kind: 'income' | 'expense' | 'invoice_payment' | 'earning' | 'refund' | 'payout' | 'fee' | 'adjustment'
  direction: 'in' | 'out'
  /** Signed: positive in, negative out. */
  amountMinor: number
  currency: string
  occurredOn: string
  /** Ledger rows only; bookkeeping is date-only. */
  occurredAt: string | null
  title: string
  counterparty: string | null
  category: string | null
  invoiceId: string | null
  invoiceNumber: string | null
  /** tip | gift | subscription | ad | payout ... on ledger rows. */
  ledgerSource: string | null
  receipt: FinanceReceiptDto | null
  /** True when the person recorded it themselves. */
  manual: boolean
}

export type FinanceSettingsDto = {
  defaultCurrency: string | null
  businessName: string | null
  businessEmail: string | null
  businessAddress: string | null
  taxId: string | null
  invoicePrefix: string
  /** Read-only; a PUT carrying it is rejected as an unknown field. */
  nextInvoiceNumber: number
}

/** Full replace of the editable fields; an omitted nullable becomes null. */
export type UpdateFinanceSettingsInput = {
  defaultCurrency?: string | null
  businessName?: string | null
  businessEmail?: string | null
  businessAddress?: string | null
  taxId?: string | null
  invoicePrefix: string
}

export type FinanceEntryInput = {
  kind: FinanceEntryKind
  amountMinor: number
  currency: string
  occurredOn: string
  title: string
  counterparty?: string | null
  category?: string | null
  note?: string | null
  /** A ready image/PDF attachment the account owns; null unbinds. */
  receiptAttachmentId?: string | null
}
export type CreateFinanceEntryInput = FinanceEntryInput & {idempotencyKey?: string}
/** Full replace (same shape as create, minus the idempotency key). */
export type UpdateFinanceEntryInput = FinanceEntryInput & {expectedVersion: number}

export type FinanceEntryDto = {
  id: string
  kind: FinanceEntryKind
  amountMinor: number
  currency: string
  occurredOn: string
  title: string
  counterparty: string | null
  category: string | null
  note: string | null
  receipt: FinanceReceiptDto | null
  manual: true
  version: number
  createdAt: string
  updatedAt: string
}

export type FinanceInvoiceLineInput = {
  description: string
  /** 1.5 units = 1500. No floats anywhere near money. */
  quantityThousandths: number
  unitPriceMinor: number
}

export type FinanceInvoiceInput = {
  currency: string
  clientName: string
  clientEmail?: string | null
  clientAddress?: string | null
  issueDate?: string | null
  dueDate?: string | null
  /** 2000 = 20%. */
  taxRateBps?: number
  discountMinor?: number
  /** Shown on the invoice. */
  notes?: string | null
  /** Never shared. */
  internalNote?: string | null
  lines: FinanceInvoiceLineInput[]
}
export type CreateFinanceInvoiceInput = FinanceInvoiceInput & {idempotencyKey?: string}
/** Draft-only full replace; lines are replaced wholesale. */
export type UpdateFinanceInvoiceInput = FinanceInvoiceInput & {expectedVersion: number}

export type FinanceInvoiceLineDto = FinanceInvoiceLineInput & {id: string; lineTotalMinor: number}

export type FinanceInvoicePaymentDto = {
  id: string
  amountMinor: number
  paidOn: string
  method: FinancePaymentMethod
  reference: string | null
  voidedAt: string | null
  createdAt: string
}

export type FinanceIssuerDto = {
  businessName: string | null
  businessEmail: string | null
  businessAddress: string | null
  taxId: string | null
}

export type FinanceInvoiceDto = {
  id: string
  /** Assigned at send, never reused; null while a draft. */
  number: string | null
  /** SERVER-derived. `overdue` wins over `partially_paid`; see isOverdue. */
  status: FinanceInvoiceStatus
  isOverdue: boolean
  currency: string
  clientName: string
  clientEmail: string | null
  clientAddress: string | null
  issueDate: string | null
  dueDate: string | null
  taxRateBps: number
  discountMinor: number
  notes: string | null
  internalNote: string | null
  lines: FinanceInvoiceLineDto[]
  subtotalMinor: number
  taxMinor: number
  totalMinor: number
  paidMinor: number
  remainingMinor: number
  payments: FinanceInvoicePaymentDto[]
  /** Snapshot taken at send; later settings edits never rewrite it. */
  issuer: FinanceIssuerDto | null
  /** Never the token or its hash. Sharing routes ship separately. */
  share: {active: boolean; expiresAt: string | null}
  sentAt: string | null
  voidedAt: string | null
  version: number
  createdAt: string
  updatedAt: string
}

/** The full DTO minus lines/payments/internalNote, plus the line count. */
export type FinanceInvoiceListItem = Omit<FinanceInvoiceDto, 'lines' | 'payments' | 'internalNote'> & {lineCount: number}

export type RecordFinancePaymentInput = {
  idempotencyKey?: string
  amountMinor: number
  paidOn: string
  method: FinancePaymentMethod
  reference?: string | null
}

export type FinanceCreatorSummary = {
  monetisationEnabled: boolean
  providerConfigured: boolean
  payoutsEnabled: boolean
  payoutsReason: string | null
  creatorEnabled: boolean
  payoutAccountConnected: boolean
  creatorShare: number
  currency: string
  /** Real ledger sums; one honest zero row when the ledger is empty. */
  balances: FinanceCurrencyAmount[]
  pending: {currency: string; amountMinor: number; count: number}[]
}

export type FinanceOverviewDto = {
  month: string
  timeZone: string
  defaultCurrency: string
  creator: FinanceCreatorSummary
  currencies: {
    currency: string
    /** Manual income + live invoice payments + signed ledger
     * earning/refund/fee. Payout and adjustment rows are NOT income:
     * a payout moves earnings that were already counted, so recording
     * one manually as income would double-count it. */
    moneyInMinor: number
    moneyOutMinor: number
    inBreakdown: {manualIncomeMinor: number; invoicePaymentsMinor: number; creatorEarningsMinor: number}
    outBreakdown: {expensesMinor: number}
    invoicesDue: {count: number; amountMinor: number; overdueCount: number; overdueAmountMinor: number}
  }[]
  recent: FinanceActivityItem[]
}

/**
 * Find 359 — the segmented bar that filters the ledger. Manual entries
 * only, because they are the only Finance rows that carry a category:
 * for `expense` that is the whole money-out total of the overview, for
 * `income` it is manual income only and deliberately NOT invoice
 * payments or creator earnings, which have no category to segment by.
 * `source` says so on the wire so a client can never label it as all
 * income. Categories are the person's own exact text (trimmed at write,
 * case preserved), `category: null` is the uncategorised segment, and
 * every segment is returned — no top-N and no invented "Other" — so the
 * segment totals sum to `totalMinor` and `shareBps` (10000 = 100%,
 * largest-remainder) sums to exactly 10000 whenever the total is
 * positive. Tapping a segment filters GET /v1/me/finance/activity with
 * the same kind/currency/month bounds plus `category=<exact text>`, or
 * `uncategorised=true` for the null segment; amounts stay hideable and
 * the text equivalent is category + share, never colour alone.
 */
export type FinanceCategorySegmentsDto = {
  month: string
  kind: FinanceEntryKind
  source: 'manual_entries'
  currencies: {
    currency: string
    totalMinor: number
    entryCount: number
    segments: {
      category: string | null
      totalMinor: number
      entryCount: number
      /** Basis points of this currency total; sums to 10000 when positive. */
      shareBps: number
    }[]
  }[]
}

export type FinancePayoutDto = {
  id: string
  amountMinor: number
  currency: string
  /** `paid` = the provider accepted it, never bank arrival. */
  state: 'requested' | 'processing' | 'paid' | 'failed'
  provider: string
  providerReference: string | null
  requestedAt: string
  completedAt: string | null
}

export type FinanceCreatorDto = {
  monetisationEnabled: boolean
  provider: string
  providerConfigured: boolean
  payoutsEnabled: boolean
  payoutsReason: string | null
  creatorEnabled: boolean
  payoutAccountConnected: boolean
  currency: string
  creatorShare: number
  tipPlatformFee: number
  payoutThresholdMinor: number
  balances: FinanceCurrencyAmount[]
  /** Tips/gifts awaiting provider payment. Expected, not earned:
   * excluded from every balance and total. Subscriptions carry no
   * amount while pending, so they are not listed here. */
  pending: {
    items: {id: string; kind: 'tip' | 'gift'; grossMinor: number; expectedShareMinor: number; currency: string; createdAt: string}[]
    totals: {currency: string; expectedShareMinor: number; count: number}[]
  }
  payouts: FinancePayoutDto[]
  entries: CursorPage<FinanceActivityItem>
}

export type FinanceExportDto = {
  format: 'modula.finance-export.v1'
  exportedAt: string
  settings: FinanceSettingsDto
  entries: FinanceEntryDto[]
  invoices: FinanceInvoiceDto[]
  creatorLedger: {
    id: string; kind: string; amountMinor: number; currency: string
    description: string; source: string; occurredAt: string
  }[]
  payouts: FinancePayoutDto[]
}

/** Share creation: the token exists on the wire exactly once. */
export type FinanceInvoiceShareCreatedDto = {url: string; token: string; expiresAt: string}

/**
 * The public shared invoice. An allowlist, not a filtered DTO: no ids,
 * no client email or address, no internal note, no payment detail, and
 * nothing about the account. Unknown, expired and revoked tokens are
 * the same 404.
 */
export type FinanceSharedInvoiceDto = {
  number: string
  status: FinanceInvoiceStatus
  currency: string
  clientName: string
  issueDate: string | null
  dueDate: string | null
  lines: {description: string; quantityThousandths: number; unitPriceMinor: number; lineTotalMinor: number}[]
  subtotalMinor: number
  discountMinor: number
  taxRateBps: number
  taxMinor: number
  totalMinor: number
  paidMinor: number
  remainingMinor: number
  notes: string | null
  issuer: FinanceIssuerDto | null
}
