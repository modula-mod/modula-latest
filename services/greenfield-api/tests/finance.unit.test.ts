import {describe, expect, it} from 'vitest'
import {
  assertDateOnly,
  assertTimeZone,
  decodeActivityCursor,
  derivedInvoiceStatus,
  encodeActivityCursor,
  escapeLike,
  invoiceTotals,
  lineTotalMinor,
  minor,
  monthBounds,
  shareBasisPoints,
} from '../src/domains/finance/money.js'

/** Finance money maths (migration 180): pure, no database. */
describe('Finance money maths', () => {
  it('rounds line totals half-up in BigInt, never floats', () => {
    expect(lineTotalMinor(1500, 10_000)).toBe(15_000)
    expect(lineTotalMinor(1005, 1000)).toBe(1005)
    expect(lineTotalMinor(1, 500)).toBe(1) // exactly 0.5 rounds up
    expect(lineTotalMinor(1, 499)).toBe(0)
    expect(lineTotalMinor(333, 999)).toBe(333) // 332.667
    expect(lineTotalMinor(1_000_000, 100_000_000)).toBe(100_000_000_000)
  })

  it('derives subtotal, discount, tax and total', () => {
    expect(invoiceTotals([{quantityThousandths: 1500, unitPriceMinor: 10_000}], 0, 2000))
      .toEqual({subtotalMinor: 15_000, taxMinor: 3000, totalMinor: 18_000})
    // Tax applies after the discount; 12.5% of 999 = 124.875 -> 125.
    expect(invoiceTotals([{quantityThousandths: 1000, unitPriceMinor: 1099}], 100, 1250))
      .toEqual({subtotalMinor: 1099, taxMinor: 125, totalMinor: 1124})
    expect(invoiceTotals([{quantityThousandths: 1000, unitPriceMinor: 500}], 500, 2000))
      .toEqual({subtotalMinor: 500, taxMinor: 0, totalMinor: 0})
    expect(invoiceTotals([], 0, 2000)).toEqual({subtotalMinor: 0, taxMinor: 0, totalMinor: 0})
  })

  it('derives every invoice status, overdue winning over partially paid', () => {
    const base = {dueDate: '2026-12-24', totalMinor: 18_000, today: '2026-12-10'}
    expect(derivedInvoiceStatus({...base, state: 'draft', paidMinor: 0})).toEqual({status: 'draft', isOverdue: false})
    expect(derivedInvoiceStatus({...base, state: 'void', paidMinor: 0})).toEqual({status: 'void', isOverdue: false})
    expect(derivedInvoiceStatus({...base, state: 'sent', paidMinor: 0})).toEqual({status: 'sent', isOverdue: false})
    expect(derivedInvoiceStatus({...base, state: 'sent', paidMinor: 5000})).toEqual({status: 'partially_paid', isOverdue: false})
    expect(derivedInvoiceStatus({...base, state: 'sent', paidMinor: 18_000})).toEqual({status: 'paid', isOverdue: false})
    expect(derivedInvoiceStatus({...base, state: 'sent', paidMinor: 5000, today: '2026-12-25'}))
      .toEqual({status: 'overdue', isOverdue: true})
    // Due today is not overdue; paid late is paid, not overdue.
    expect(derivedInvoiceStatus({...base, state: 'sent', paidMinor: 0, today: '2026-12-24'}).status).toBe('sent')
    expect(derivedInvoiceStatus({...base, state: 'sent', paidMinor: 18_000, today: '2027-01-01'}))
      .toEqual({status: 'paid', isOverdue: false})
  })

  it('refuses amounts outside the safe integer range instead of rounding money', () => {
    expect(minor('12345')).toBe(12_345)
    expect(minor(null)).toBe(0)
    expect(minor(-500)).toBe(-500)
    expect(() => minor('9007199254740993')).toThrow()
    expect(() => minor('-9007199254740993')).toThrow()
  })

  it('validates dates, timezones, months, cursors and LIKE escapes', () => {
    expect(assertDateOnly('2026-12-10', 'occurredOn')).toBe('2026-12-10')
    expect(() => assertDateOnly('2026-02-30', 'occurredOn')).toThrow()
    expect(() => assertDateOnly('10/12/2026', 'occurredOn')).toThrow()
    expect(assertTimeZone(undefined)).toBe('UTC')
    expect(assertTimeZone('Europe/London')).toBe('Europe/London')
    expect(() => assertTimeZone('Mars/Olympus')).toThrow()
    expect(monthBounds('2026-12', '2026-12-10')).toEqual({month: '2026-12', start: '2026-12-01', nextStart: '2027-01-01'})
    expect(monthBounds(null, '2026-12-10').month).toBe('2026-12')
    expect(() => monthBounds('2026-13', '2026-12-10')).toThrow()
    const cursor = encodeActivityCursor('2026-12-10T00:00:00.000Z', 'fin_1')
    expect(decodeActivityCursor(cursor)).toEqual({ts: '2026-12-10T00:00:00.000Z', id: 'fin_1'})
    expect(decodeActivityCursor(null)).toBeNull()
    expect(() => decodeActivityCursor('not-a-cursor')).toThrow()
    expect(escapeLike('50%_off\\today')).toBe('50\\%\\_off\\\\today')
  })

  it('find 359: segment shares reconcile to exactly 10000 basis points', () => {
    expect(shareBasisPoints([])).toEqual([])
    expect(shareBasisPoints([0, 0])).toEqual([0, 0])
    expect(shareBasisPoints([500])).toEqual([10_000])
    // Thirds: the leftover point goes to the earliest tied segment.
    expect(shareBasisPoints([100, 100, 100])).toEqual([3334, 3333, 3333])
    expect(shareBasisPoints([1, 2])).toEqual([3333, 6667])
    for (const amounts of [[1, 1, 1, 1, 1, 1, 1], [999_999, 1], [3, 5, 7, 11, 13], [100_000_000, 100_000_000, 1]]) {
      const shares = shareBasisPoints(amounts)
      expect(shares.reduce((sum, share) => sum + share, 0)).toBe(10_000)
      expect(shares.every(share => Number.isInteger(share) && share >= 0)).toBe(true)
    }
    // A segment too small for one basis point honestly reads 0 bps while
    // its real amount still travels beside it.
    expect(shareBasisPoints([1_000_000, 1])).toEqual([10_000, 0])
  })
})
