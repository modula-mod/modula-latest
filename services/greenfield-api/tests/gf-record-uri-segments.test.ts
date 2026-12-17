import {describe, expect, it} from 'vitest'
import {
  formatGreenfieldRecordUri,
  isGreenfieldRecordUri,
  parseGreenfieldRecordUri,
} from '@modula/greenfield-protocol'

/**
 * A record URI is exactly three segments and nothing else. URI structure
 * characters (query, fragment, backslash), whitespace/controls and dot
 * segments must never be absorbed into an account, collection or record
 * id: a peer could otherwise spell one record several ways, or smuggle a
 * query/fragment past a consumer that trusts the parsed ids.
 */
describe('greenfield record URI segments', () => {
  it('round-trips ordinary ids, including dotted collections and colons', () => {
    const uri = formatGreenfieldRecordUri(
      'gf-node:0190aabb',
      'modula.social.post',
      'record-1_2.3',
    )
    expect(uri).toBe('modula://gf-node:0190aabb/modula.social.post/record-1_2.3')
    expect(parseGreenfieldRecordUri(uri)).toEqual({
      accountId: 'gf-node:0190aabb',
      collection: 'modula.social.post',
      recordId: 'record-1_2.3',
    })
    expect(isGreenfieldRecordUri(uri)).toBe(true)
  })

  it('refuses query, fragment, backslash, whitespace and control characters when parsing', () => {
    for (const uri of [
      'modula://acct/modula.social.post/rec?draft=1',
      'modula://acct/modula.social.post/rec#section',
      'modula://acct/modula.social.post/rec\\other',
      'modula://acct /modula.social.post/rec',
      'modula://acct/modula.social.post/rec\n',
      'modula://acct/modula.social.post/rec\u0000x',
      'modula://acct?x/modula.social.post/rec',
    ]) {
      expect(isGreenfieldRecordUri(uri)).toBe(false)
      expect(() => parseGreenfieldRecordUri(uri)).toThrow()
    }
  })

  it('refuses dot segments and the same characters when formatting', () => {
    expect(isGreenfieldRecordUri('modula://../modula.social.post/rec')).toBe(false)
    expect(isGreenfieldRecordUri('modula://acct/./rec')).toBe(false)
    expect(isGreenfieldRecordUri('modula://acct/modula.social.post/..')).toBe(false)
    for (const bad of ['rec?x', 'rec#x', 'rec\\x', ' rec', '..', '.']) {
      expect(() => formatGreenfieldRecordUri('acct', 'modula.social.post', bad)).toThrow()
      expect(() => formatGreenfieldRecordUri(bad, 'modula.social.post', 'rec')).toThrow()
    }
  })

  it('still refuses wrong schemes, segment counts and slashes', () => {
    for (const uri of ['https://a/b/c', 'modula://a/b', 'modula://a/b/c/d', 'modula://a//c']) {
      expect(isGreenfieldRecordUri(uri)).toBe(false)
    }
    expect(() => formatGreenfieldRecordUri('a/b', 'c.d', 'e')).toThrow()
  })

  it('refuses percent spellings and a bare percent in both directions', () => {
    // Percent is refused outright rather than decoded: ids here are plain
    // ids, so any percent spelling is either an alternate spelling of an
    // ordinary id or an encoded structure character, and a normalising
    // consumer would see a different structure from this parser.
    for (const bad of ['r%65c', '%2e%2e', 'rec%2Fother', 'rec%3Fx', 'rec%', '%']) {
      expect(isGreenfieldRecordUri(`modula://acct/modula.social.post/${bad}`)).toBe(false)
      expect(() => parseGreenfieldRecordUri(`modula://acct/modula.social.post/${bad}`)).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', 'modula.social.post', bad)).toThrow()
      expect(() => formatGreenfieldRecordUri(bad, 'modula.social.post', 'rec')).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', bad, 'rec')).toThrow()
    }
    expect(isGreenfieldRecordUri('modula://%2e%2e/modula.social.post/rec')).toBe(false)
  })

  it('refuses C1 controls U+0080 to U+009F in both directions', () => {
    for (const bad of ['rec\u0080x', 'rec\u0085x', 'rec\u009fx', '\u0080', '\u009f']) {
      expect(isGreenfieldRecordUri(`modula://acct/modula.social.post/${bad}`)).toBe(false)
      expect(() => parseGreenfieldRecordUri(`modula://acct/modula.social.post/${bad}`)).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', 'modula.social.post', bad)).toThrow()
      expect(() => formatGreenfieldRecordUri(bad, 'modula.social.post', 'rec')).toThrow()
    }
  })
})
