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

  it('does not pollute Object.prototype while binding __proto__', () => {
    // Distinct markers and an exact canonical string, not a substring
    // check: either occurrence vanishing (or moving) must fail this test,
    // and neither marker may reach Object.prototype.
    const top = 'modulaCanonicalPollutionProbeTop'
    const nested = 'modulaCanonicalPollutionProbeNested'
    expect(Object.prototype).not.toHaveProperty(top)
    expect(Object.prototype).not.toHaveProperty(nested)
    const payload = JSON.parse(
      '{"__proto__":{"' + top + '":true},"nested":{"__proto__":{"' + nested + '":true}}}',
    ) as unknown
    expect(canonicalJsonStringify(payload)).toBe(
      '{"__proto__":{"' + top + '":true},"nested":{"__proto__":{"' + nested + '":true}}}',
    )
    for (const marker of [top, nested]) {
      expect(Object.prototype).not.toHaveProperty(marker)
      expect({}).not.toHaveProperty(marker)
      expect(({} as Record<string, unknown>)[marker]).toBeUndefined()
    }
  })

  it('pins integer-like key order alongside __proto__', () => {
    // JS spec order, pre-existing and unchanged by the null-prototype fix:
    // array-index keys ascend numerically first (4294967295 is not an
    // array index), then the remaining string keys in sorted insertion
    // order. Pinning it here stops a future canonicaliser change from
    // silently reordering signed payloads that mix these key shapes.
    const payload = JSON.parse(
      '{"a":1,"__proto__":2,"4294967295":3,"4294967294":4,"10":5,"2":6}',
    ) as unknown
    expect(canonicalJsonStringify(payload)).toBe(
      '{"2":6,"10":5,"4294967294":4,"4294967295":3,"__proto__":2,"a":1}',
    )
  })
})
