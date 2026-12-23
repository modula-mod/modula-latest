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

  it('refuses the remaining gen-delims in every segment, in both directions', () => {
    // A URI consumer reads acct@other as userinfo plus a different
    // authority, and [acct] as an IP-literal host; neither may be absorbed
    // into a plain id. Colon stays the one deliberate exception.
    for (const uri of [
      'modula://acct@other/c.d/rec',
      'modula://[acct]/c.d/rec',
      'modula://acct/c.d/rec[1]',
    ]) {
      expect(isGreenfieldRecordUri(uri)).toBe(false)
      expect(() => parseGreenfieldRecordUri(uri)).toThrow()
    }
    for (const bad of ['acct@other', '[acct]', 'rec[1]', 'rec]', '@', '[', ']']) {
      for (const uri of [
        `modula://${bad}/modula.social.post/rec`,
        `modula://acct/${bad}/rec`,
        `modula://acct/modula.social.post/${bad}`,
      ]) {
        expect(isGreenfieldRecordUri(uri)).toBe(false)
        expect(() => parseGreenfieldRecordUri(uri)).toThrow()
      }
      expect(() => formatGreenfieldRecordUri(bad, 'modula.social.post', 'rec')).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', bad, 'rec')).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', 'modula.social.post', bad)).toThrow()
    }
  })

  it('refuses invisible and bidi Unicode format controls in every segment', () => {
    // Zero-width, joiner, bidi override/isolate, soft hyphen and BOM would
    // each make a visually identical alternate id.
    for (const bad of [
      'rec\u200bx',
      'rec\u200dx',
      'rec\u202ex',
      'rec\u2066x',
      'rec\u00adx',
      'rec\ufeffx',
      '\u200b',
      '\u202e',
    ]) {
      for (const uri of [
        `modula://${bad}/modula.social.post/rec`,
        `modula://acct/${bad}/rec`,
        `modula://acct/modula.social.post/${bad}`,
      ]) {
        expect(isGreenfieldRecordUri(uri)).toBe(false)
        expect(() => parseGreenfieldRecordUri(uri)).toThrow()
      }
      expect(() => formatGreenfieldRecordUri(bad, 'modula.social.post', 'rec')).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', bad, 'rec')).toThrow()
      expect(() => formatGreenfieldRecordUri('acct', 'modula.social.post', bad)).toThrow()
    }
  })

  it('still round-trips plain ids: UUIDv7, dotted, colon, hyphen, underscore, tilde', () => {
    const uri = formatGreenfieldRecordUri(
      '0190aabb-ccdd-7eee-8fff-000011112222',
      'modula.social.post',
      'gf-node:record-1_2.3~4',
    )
    expect(parseGreenfieldRecordUri(uri)).toEqual({
      accountId: '0190aabb-ccdd-7eee-8fff-000011112222',
      collection: 'modula.social.post',
      recordId: 'gf-node:record-1_2.3~4',
    })
  })
})
