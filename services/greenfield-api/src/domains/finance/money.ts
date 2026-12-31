import type {FinanceInvoiceStatus} from '@modula/api-contracts'

/**
 * Pure Finance money maths (migration 180). Integer minor units only,
 * BigInt where a multiplication could leave the safe-integer range,
 * round-half-up at exactly the two places rounding exists (a line total
 * and the tax). Invoice totals are derived here on every read and never
 * stored: a sent invoice is frozen, so derivation cannot drift.
 */

export const FINANCE_ENTRY_CAP = 10_000
export const FINANCE_INVOICE_CAP = 10_000
export const FINANCE_LINE_CAP = 50
/** One manual entry, and one invoice line total, at most this many minor units. */
export const FINANCE_AMOUNT_MAX_MINOR = 100_000_000

export function financeError(
  message: string,
  code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT',
  details?: Record<string, unknown>,
) {
  return Object.assign(new Error(message), {code, ...(details ? {details} : {})})
}

/**
 * A BIGINT column or SUM() as a JSON number. Postgres hands BIGINT back
 * as a string; anything outside the safe-integer range is a loud failure,
 * never a silently rounded amount of money (and never a ::int cast).
 */
export function minor(value: string | number | bigint | null | undefined): number {
  if (value === null || value === undefined) return 0
  const parsed = typeof value === 'bigint' ? value : BigInt(String(value).trim())
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER) || parsed < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw financeError('Amount is outside the safe integer range', 'VALIDATION_FAILED')
  }
  return Number(parsed)
}

/** Round-half-up of numerator/denominator for non-negative BigInts. */
function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n)
}

export function lineTotalMinor(quantityThousandths: number, unitPriceMinor: number): number {
  return minor(divideHalfUp(BigInt(quantityThousandths) * BigInt(unitPriceMinor), 1000n))
}

export type InvoiceTotals = {subtotalMinor: number; taxMinor: number; totalMinor: number}

export function invoiceTotals(
  lines: {quantityThousandths: number; unitPriceMinor: number}[],
  discountMinor: number,
  taxRateBps: number,
): InvoiceTotals {
  const subtotalMinor = lines.reduce((sum, line) => sum + lineTotalMinor(line.quantityThousandths, line.unitPriceMinor), 0)
  const taxable = subtotalMinor - discountMinor
  const taxMinor = minor(divideHalfUp(BigInt(taxable) * BigInt(taxRateBps), 10_000n))
  return {subtotalMinor, taxMinor, totalMinor: taxable + taxMinor}
}

/**
 * Derived invoice status. Stored state is only draft|sent|void; paid,
 * partially paid and overdue are facts about payments and today's date.
 * `overdue` wins over `partially_paid` in the status, and `isOverdue`
 * travels beside it so a partially-paid overdue invoice loses nothing.
 * Date-only strings compare correctly as strings.
 */
export function derivedInvoiceStatus(input: {
  state: 'draft' | 'sent' | 'void'
  dueDate: string | null
  totalMinor: number
  paidMinor: number
  today: string
}): {status: FinanceInvoiceStatus; isOverdue: boolean} {
  if (input.state === 'draft') return {status: 'draft', isOverdue: false}
  if (input.state === 'void') return {status: 'void', isOverdue: false}
  if (input.paidMinor >= input.totalMinor) return {status: 'paid', isOverdue: false}
  const isOverdue = input.dueDate !== null && input.dueDate < input.today
  if (isOverdue) return {status: 'overdue', isOverdue}
  if (input.paidMinor > 0) return {status: 'partially_paid', isOverdue}
  return {status: 'sent', isOverdue}
}

/**
 * Each amount's share of the total in basis points (10000 = 100%), by
 * largest remainder in BigInt: floors first, then the leftover points go
 * to the largest remainders (ties: larger amount, then earlier index, so
 * the result is deterministic for a given order). The shares sum to
 * exactly 10000 whenever the total is positive — a segmented bar whose
 * labels add to 99.99% or 100.01% is a lie about money. A zero total is
 * all zeros, never a division by zero. Amounts must be non-negative.
 */
export function shareBasisPoints(amounts: number[]): number[] {
  const total = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n)
  if (total <= 0n) return amounts.map(() => 0)
  const parts = amounts.map((amount, index) => {
    const scaled = BigInt(amount) * 10_000n
    return {index, amount, floor: scaled / total, remainder: scaled % total}
  })
  const shares = parts.map(part => Number(part.floor))
  let leftover = 10_000 - shares.reduce((sum, share) => sum + share, 0)
  const order = [...parts].sort((a, b) =>
    a.remainder !== b.remainder ? (a.remainder > b.remainder ? -1 : 1)
      : b.amount - a.amount || a.index - b.index)
  for (const part of order) {
    if (leftover <= 0) break
    shares[part.index] = shares[part.index]! + 1
    leftover -= 1
  }
  return shares
}

/** Escape a user search string for ILIKE ... ESCAPE '\'. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`)
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar date as YYYY-MM-DD, or a validation error naming the field. */
export function assertDateOnly(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_ONLY.test(value)) {
    throw financeError(`${field} must be a YYYY-MM-DD date`, 'VALIDATION_FAILED')
  }
  const [year, month, day] = value.split('-').map(Number)
  const probe = new Date(Date.UTC(year!, month! - 1, day!))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month! - 1 || probe.getUTCDate() !== day) {
    throw financeError(`${field} must be a real calendar date`, 'VALIDATION_FAILED')
  }
  return value
}

export function assertTimeZone(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'UTC'
  if (typeof value !== 'string' || value.length > 64) {
    throw financeError('timeZone must be an IANA timezone', 'VALIDATION_FAILED')
  }
  try {
    new Intl.DateTimeFormat('en-GB', {timeZone: value})
  } catch {
    throw financeError('timeZone must be an IANA timezone', 'VALIDATION_FAILED')
  }
  return value
}

/** 'YYYY-MM' plus its [start, nextStart) date-only bounds. */
export function monthBounds(value: unknown, today: string): {month: string; start: string; nextStart: string} {
  const month = value === undefined || value === null || value === '' ? today.slice(0, 7) : value
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw financeError('month must be YYYY-MM', 'VALIDATION_FAILED')
  }
  const [year, monthNumber] = month.split('-').map(Number)
  const next = monthNumber === 12 ? `${year! + 1}-01` : `${year}-${String(monthNumber! + 1).padStart(2, '0')}`
  return {month, start: `${month}-01`, nextStart: `${next}-01`}
}

/** Activity cursor: base64url of {ts, id}. Opaque to clients, validated here. */
export function encodeActivityCursor(ts: string, id: string): string {
  return Buffer.from(JSON.stringify({ts, id}), 'utf8').toString('base64url')
}

export function decodeActivityCursor(cursor: string | null): {ts: string; id: string} | null {
  if (!cursor) return null
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
    if (typeof parsed.ts !== 'string' || typeof parsed.id !== 'string' || !parsed.id
      || Number.isNaN(new Date(parsed.ts).getTime())) throw new Error('shape')
    return {ts: parsed.ts, id: parsed.id}
  } catch {
    throw financeError('Invalid cursor', 'VALIDATION_FAILED')
  }
}
