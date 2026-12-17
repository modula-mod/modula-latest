import {describe, expect, it} from 'vitest'
import {DIRECTORY_ERROR_HTTP_STATUS, DirectoryError} from '@modula/greenfield-directory'

/**
 * The registration path guards an unexpected manifest-verification reason
 * with a membership test on DIRECTORY_ERROR_HTTP_STATUS, on the stated
 * basis that an unexpected reason can never produce an unmapped HTTP
 * status. That only holds if the map contains exactly the directory
 * reasons: inherited Object.prototype keys must not pass the guard, and
 * no caller may rewrite a mapping for the rest of the process.
 */
describe('directory error HTTP status map', () => {
  it('does not treat inherited Object.prototype keys as directory reasons', () => {
    for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(key in DIRECTORY_ERROR_HTTP_STATUS).toBe(false)
    }
  })

  it('cannot be rewritten by a caller', () => {
    expect(Object.isFrozen(DIRECTORY_ERROR_HTTP_STATUS)).toBe(true)
    expect(() => {
      ;(DIRECTORY_ERROR_HTTP_STATUS as Record<string, number>).RATE_LIMITED = 200
    }).toThrow()
    expect(DIRECTORY_ERROR_HTTP_STATUS.RATE_LIMITED).toBe(429)
  })

  it('still maps every known reason to a numeric status used by DirectoryError', () => {
    for (const [reason, status] of Object.entries(DIRECTORY_ERROR_HTTP_STATUS)) {
      expect(typeof status).toBe('number')
      const error = new DirectoryError(reason as DirectoryError['reason'], 'detail')
      expect(error.status).toBe(status)
      expect(error.reason).toBe(reason)
      expect(error.detail).toBe('detail')
    }
    expect(DIRECTORY_ERROR_HTTP_STATUS.MALFORMED).toBe(400)
    expect(DIRECTORY_ERROR_HTTP_STATUS.NODE_NOT_FOUND).toBe(404)
    expect(DIRECTORY_ERROR_HTTP_STATUS.NODE_REVOKED).toBe(410)
    expect(DIRECTORY_ERROR_HTTP_STATUS.PENDING_CAP_REACHED).toBe(503)
  })
})
