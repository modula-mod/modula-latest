import {describe, expect, it} from 'vitest'

import {GREENFIELD_INITIAL_COLLECTIONS, isGreenfieldCollectionId} from '@modula/greenfield-protocol'

describe('isGreenfieldCollectionId', () => {
  it('accepts every initial collection and other dotted identifiers', () => {
    for (const collection of GREENFIELD_INITIAL_COLLECTIONS) {
      expect(isGreenfieldCollectionId(collection), collection).toBe(true)
    }
    expect(isGreenfieldCollectionId('plugin.hello-world.invocations')).toBe(true)
    expect(isGreenfieldCollectionId('modula.modules.installation_v2')).toBe(true)
  })

  it('rejects identifiers without at least two non-empty dotted segments', () => {
    for (const value of ['', 'note', '.', '.modula.post', 'modula..post', 'modula.post.']) {
      expect(isGreenfieldCollectionId(value), JSON.stringify(value)).toBe(false)
    }
  })

  it('rejects path, whitespace and control characters that cannot be one record-URI segment', () => {
    for (const value of [
      'modula.social/post',
      'modula.social\\post',
      ' modula.post',
      'modula. post',
      'modula.post\n',
      'modula.post\u0000',
      'modula.post\u007f',
      'modula.post\u0080',
      'modula.post\u0085',
      'modula.post\u009f',
      'modula://account/modula.post/record',
    ]) {
      expect(isGreenfieldCollectionId(value), JSON.stringify(value)).toBe(false)
    }
  })
})
