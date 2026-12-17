import {sql} from 'kysely'
import type {FinanceActivityKindFilter} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {escapeLike} from './money.js'

/**
 * Unified Finance activity: manual entries, live invoice payments and
 * creator-ledger rows in one account-scoped UNION ALL, newest first.
 * Every branch fences on the account in SQL; filters arrive as bound
 * parameters (null = not filtering), the search text is ILIKE-escaped,
 * and the cursor is the (sort_ts, id) of the last row served.
 *
 * Bookkeeping is date-only, so its sort instant is midnight UTC of its
 * date; ledger rows sort by their real instant and take their date from
 * the caller's timezone. A voided payment and a deleted entry are not
 * activity. Pending tips/gifts are not activity either — only settled
 * ledger rows are money that happened.
 */
// @atlas-reads greenfield_finance_entries greenfield_finance_invoice_payments greenfield_finance_invoices greenfield_creator_ledger_entries

export type FinanceActivityRow = {
  id: string
  source: 'manual' | 'invoice_payment' | 'creator_ledger'
  kind: string
  amount_minor: string
  currency: string
  occurred_on: string
  occurred_at: Date | null
  title: string
  counterparty: string | null
  category: string | null
  invoice_id: string | null
  invoice_number: string | null
  ledger_source: string | null
  receipt_attachment_id: string | null
  manual: boolean
  sort_ts: Date
}

export type FinanceActivityQuery = {
  q?: string | null
  kind?: FinanceActivityKindFilter
  currency?: string | null
  from?: string | null
  to?: string | null
  hasReceipt?: boolean | null
  /** Find 359: exact stored category text (manual entries only). */
  category?: string | null
  /** Find 359: only manual entries with no category. */
  uncategorised?: boolean
  timeZone: string
  cursor: {ts: string; id: string} | null
  limit: number
}

export async function queryFinanceActivity(
  db: ModulaDb,
  accountId: string,
  query: FinanceActivityQuery,
): Promise<FinanceActivityRow[]> {
  const pattern = query.q ? `%${escapeLike(query.q)}%` : null
  const kind = query.kind ?? 'all'
  const currency = query.currency ?? null
  const from = query.from ?? null
  const to = query.to ?? null
  const hasReceipt = query.hasReceipt ?? null
  const category = query.category ?? null
  const uncategorised = query.uncategorised ?? false
  // A category filter can only ever match manual entries: invoice
  // payments and ledger rows carry no category, so their branches are
  // switched off rather than silently leaking into a filtered ledger.
  const categoryFiltered = category !== null || uncategorised
  const timeZone = query.timeZone
  const cursorTs = query.cursor?.ts ?? null
  const cursorId = query.cursor?.id ?? null
  const result = await sql<FinanceActivityRow>`
    SELECT * FROM (
      SELECT
        e.entry_id AS id, 'manual'::text AS source, e.kind AS kind,
        (CASE WHEN e.kind = 'income' THEN e.amount_minor ELSE -e.amount_minor END) AS amount_minor,
        e.currency AS currency, e.occurred_on::text AS occurred_on,
        NULL::timestamptz AS occurred_at, e.title AS title,
        e.counterparty AS counterparty, e.category AS category,
        NULL::text AS invoice_id, NULL::text AS invoice_number,
        NULL::text AS ledger_source, e.receipt_attachment_id AS receipt_attachment_id,
        TRUE AS manual, (e.occurred_on::timestamp AT TIME ZONE 'UTC') AS sort_ts
      FROM greenfield_finance_entries e
      WHERE e.account_id = ${accountId} AND e.deleted_at IS NULL
        AND (${kind}::text = 'all'
          OR (${kind}::text = 'income' AND e.kind = 'income')
          OR (${kind}::text = 'expense' AND e.kind = 'expense')
          OR (${kind}::text = 'receipts' AND e.receipt_attachment_id IS NOT NULL))
        AND (${currency}::text IS NULL OR e.currency = ${currency}::text)
        AND (${from}::date IS NULL OR e.occurred_on >= ${from}::date)
        AND (${to}::date IS NULL OR e.occurred_on <= ${to}::date)
        AND (${hasReceipt}::boolean IS NULL OR (e.receipt_attachment_id IS NOT NULL) = ${hasReceipt}::boolean)
        AND (${category}::text IS NULL OR e.category = ${category}::text)
        AND (NOT ${uncategorised}::boolean OR e.category IS NULL)
        AND (${pattern}::text IS NULL
          OR e.title ILIKE ${pattern}::text ESCAPE '\\'
          OR COALESCE(e.counterparty, '') ILIKE ${pattern}::text ESCAPE '\\'
          OR COALESCE(e.category, '') ILIKE ${pattern}::text ESCAPE '\\'
          OR COALESCE(e.note, '') ILIKE ${pattern}::text ESCAPE '\\')
      UNION ALL
      SELECT
        p.payment_id, 'invoice_payment'::text, 'invoice_payment'::text,
        p.amount_minor, i.currency, p.paid_on::text,
        NULL::timestamptz, COALESCE(i.invoice_number, 'Invoice'),
        i.client_name, NULL::text,
        i.invoice_id, i.invoice_number,
        NULL::text, NULL::text,
        TRUE, (p.paid_on::timestamp AT TIME ZONE 'UTC')
      FROM greenfield_finance_invoice_payments p
      INNER JOIN greenfield_finance_invoices i ON i.invoice_id = p.invoice_id
      WHERE NOT ${categoryFiltered}::boolean
        AND p.account_id = ${accountId} AND i.account_id = ${accountId}
        AND p.voided_at IS NULL AND i.deleted_at IS NULL
        AND ${kind}::text IN ('all', 'income', 'invoices')
        AND (${currency}::text IS NULL OR i.currency = ${currency}::text)
        AND (${from}::date IS NULL OR p.paid_on >= ${from}::date)
        AND (${to}::date IS NULL OR p.paid_on <= ${to}::date)
        AND (${hasReceipt}::boolean IS NULL OR ${hasReceipt}::boolean = FALSE)
        AND (${pattern}::text IS NULL
          OR COALESCE(i.invoice_number, '') ILIKE ${pattern}::text ESCAPE '\\'
          OR i.client_name ILIKE ${pattern}::text ESCAPE '\\'
          OR COALESCE(p.reference, '') ILIKE ${pattern}::text ESCAPE '\\')
      UNION ALL
      SELECT
        l.entry_id, 'creator_ledger'::text, l.entry_kind,
        l.amount_minor, l.currency,
        ((l.occurred_at AT TIME ZONE ${timeZone}::text)::date)::text,
        l.occurred_at, l.description,
        NULL::text, NULL::text,
        NULL::text, NULL::text,
        l.source, NULL::text,
        FALSE, l.occurred_at
      FROM greenfield_creator_ledger_entries l
      WHERE NOT ${categoryFiltered}::boolean AND l.account_id = ${accountId}
        AND (${kind}::text IN ('all', 'creator')
          OR (${kind}::text = 'income' AND l.entry_kind = 'earning'))
        AND (${currency}::text IS NULL OR l.currency = ${currency}::text)
        AND (${from}::date IS NULL OR (l.occurred_at AT TIME ZONE ${timeZone}::text)::date >= ${from}::date)
        AND (${to}::date IS NULL OR (l.occurred_at AT TIME ZONE ${timeZone}::text)::date <= ${to}::date)
        AND (${hasReceipt}::boolean IS NULL OR ${hasReceipt}::boolean = FALSE)
        AND (${pattern}::text IS NULL
          OR l.description ILIKE ${pattern}::text ESCAPE '\\'
          OR l.source ILIKE ${pattern}::text ESCAPE '\\')
    ) items
    WHERE ${cursorTs}::timestamptz IS NULL
      OR (items.sort_ts, items.id) < (${cursorTs}::timestamptz, ${cursorId}::text)
    ORDER BY items.sort_ts DESC, items.id DESC
    LIMIT ${query.limit + 1}
  `.execute(db)
  return result.rows
}
