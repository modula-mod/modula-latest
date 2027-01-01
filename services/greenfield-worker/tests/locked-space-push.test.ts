import {describe, expect, it} from 'vitest'
import {isSuppressedByLockedSpace, lockedSpaceTags} from '../src/push/locked-space.js'

describe('locked-space push suppression (find 500)', () => {
  it('reads only bounded string tags', () => {
    expect(lockedSpaceTags({moduleId: ' digital.modula.notes ', lockedSpaceId: 'space-1'}))
      .toEqual({moduleId: 'digital.modula.notes', lockedSpaceId: 'space-1'})
    expect(lockedSpaceTags({moduleId: 42, lockedSpaceId: 'x'.repeat(129)}))
      .toEqual({moduleId: null, lockedSpaceId: null})
    expect(lockedSpaceTags(null)).toEqual({moduleId: null, lockedSpaceId: null})
    expect(lockedSpaceTags(['moduleId'])).toEqual({moduleId: null, lockedSpaceId: null})
  })

  it('untagged deliveries never touch the database', async () => {
    const db = new Proxy({}, {get() { throw new Error('database must not be queried') }})
    await expect(isSuppressedByLockedSpace(db as any, 'actor-1', {category: 'likes'})).resolves.toBe(false)
  })
})
