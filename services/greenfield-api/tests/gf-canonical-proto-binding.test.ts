import {describe, expect, it} from 'vitest'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {payloadDigest} from '@modula/greenfield-federation-delivery'

/**
 * A delivery frame's payload_digest is the SHA-256 of the canonical payload
 * JSON (frame.ts, D05-2), and the inbox stores the payload it received once
 * that digest and its signature verify. So the canonicaliser must bind every
 * own key of a parsed JSON payload.
 *
 * JSON.parse makes "__proto__" an ordinary own key, but copying it onto a
 * plain object with `sorted[key] = ...` invokes the Object.prototype setter
 * instead of creating an own property: the key vanished from the canonical
 * JSON. An in-transit payload could therefore gain (or change) a __proto__
 * field, at any depth, without changing the digest the origin node signed.
 */
describe('canonical JSON binds __proto__ payload keys', () => {
  it('keeps a top-level __proto__ key, in sorted position', () => {
    const payload = JSON.parse('{"x":1,"__proto__":{"admin":true}}') as unknown
    expect(canonicalJsonStringify(payload)).toBe('{"__proto__":{"admin":true},"x":1}')
  })

  it('keeps nested and in-array __proto__ keys', () => {
    const payload = JSON.parse('{"a":{"__proto__":1},"b":[{"__proto__":null}]}') as unknown
    expect(canonicalJsonStringify(payload)).toBe('{"a":{"__proto__":1},"b":[{"__proto__":null}]}')
  })

  it('changes the signed payload digest when __proto__ is added or altered', () => {
    const signed = JSON.parse('{"x":1}') as unknown
    const added = JSON.parse('{"x":1,"__proto__":{"admin":true}}') as unknown
    const altered = JSON.parse('{"x":1,"__proto__":{"admin":false}}') as unknown
    expect(payloadDigest(added)).not.toBe(payloadDigest(signed))
    expect(payloadDigest(altered)).not.toBe(payloadDigest(added))
  })

  it('leaves ordinary canonicalisation byte-identical', () => {
    expect(canonicalJsonStringify({b: 2, a: [3, {d: 4, c: 'e'}]})).toBe('{"a":[3,{"c":"e","d":4}],"b":2}')
    expect(canonicalJsonStringify(JSON.parse('{"prototype":1,"constructor":2}') as unknown)).toBe(
      '{"constructor":2,"prototype":1}',
    )
    expect(canonicalJsonStringify(null)).toBe('null')
    expect(canonicalJsonStringify('text')).toBe('"text"')
  })
})
