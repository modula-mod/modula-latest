import {describe, expect, it} from 'vitest'
import type {GreenfieldRecordVisibility} from '@modula/greenfield-contracts'
import {isPublicBridgeEligible, mustExcludeFromPublicStreams} from '@modula/greenfield-protocol'

/**
 * The public-stream privacy gate must be an allowlist, not a denylist.
 *
 * Typed callers can only pass the five known visibilities, but values also
 * arrive at runtime from JavaScript callers, database rows and nodes
 * speaking a newer vocabulary. A denylist of private/system lets every
 * unrecognised value into a public stream; an unrecognised classification
 * has not been shown to be safe to publish, so it must be excluded.
 */
describe('greenfield protocol visibility privacy gate', () => {
  it('preserves the known vocabulary exactly', () => {
    expect(mustExcludeFromPublicStreams('private')).toBe(true)
    expect(mustExcludeFromPublicStreams('system')).toBe(true)
    expect(mustExcludeFromPublicStreams('public')).toBe(false)
    expect(mustExcludeFromPublicStreams('followers')).toBe(false)
    expect(mustExcludeFromPublicStreams('teams')).toBe(false)
  })

  it('excludes unrecognised runtime classifications instead of failing open', () => {
    const unrecognised: unknown[] = [
      'contacts',
      'PRIVATE',
      ' private',
      'private ',
      '',
      null,
      undefined,
      0,
      {},
      ['public'],
    ]
    for (const value of unrecognised) {
      expect(mustExcludeFromPublicStreams(value as GreenfieldRecordVisibility)).toBe(true)
      expect(isPublicBridgeEligible(value as GreenfieldRecordVisibility)).toBe(false)
    }
  })
})
