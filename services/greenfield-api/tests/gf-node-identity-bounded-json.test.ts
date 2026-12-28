import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {readBoundedJsonFile} from '@modula/greenfield-federation-delivery'

const dir = mkdtempSync(join(tmpdir(), 'gf-bounded-json-'))
const path = join(dir, 'node.json')
writeFileSync(path, '{"node_id":"node-a"}')
afterAll(() => rmSync(dir, {recursive: true, force: true}))

describe('readBoundedJsonFile bound', () => {
  it('refuses a cap that cannot bound anything', () => {
    for (const cap of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => readBoundedJsonFile(path, 'node identity file', cap), String(cap)).toThrow(RangeError)
    }
  })

  it('reads a file at the cap and refuses one byte over it', () => {
    const size = Buffer.byteLength('{"node_id":"node-a"}')
    expect(readBoundedJsonFile(path, 'node identity file', size)).toEqual({node_id: 'node-a'})
    expect(() => readBoundedJsonFile(path, 'node identity file', size - 1)).toThrow(/maximum/)
  })
})
