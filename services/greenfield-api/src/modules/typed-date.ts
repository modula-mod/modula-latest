/**
 * Canonical typed date/time representations for module records.
 *
 * `date` is exactly `YYYY-MM-DD` (an all-day calendar date: no time, no
 * zone, never midnight UTC) and `dateTime` is exactly
 * `YYYY-MM-DDTHH:MM:SS.sssZ` (UTC, milliseconds always present). Both are
 * fixed-width, so plain text comparison in Postgres is chronological
 * comparison — that is what makes a range query over JSONB strings correct
 * without a migration. Milliseconds are mandatory for a concrete reason:
 * mixed precision mis-sorts as text (`.` < `Z`), so offsets, naive local
 * times, and missing millis are rejected, never coerced.
 *
 * Validation is by hand (shape + proleptic Gregorian calendar arithmetic),
 * never `new Date()` parsing, which coerces and accepts non-canonical input.
 */

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= daysInMonth[month - 1]!
}

export function isCanonicalDate(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = DATE_PATTERN.exec(value)
  if (!match) return false
  return isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
}

export function isCanonicalDateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = DATE_TIME_PATTERN.exec(value)
  if (!match) return false
  if (!isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) return false
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  // No 24:00 and no leap second: one instant, one spelling.
  return hour <= 23 && minute <= 59 && second <= 59
}
