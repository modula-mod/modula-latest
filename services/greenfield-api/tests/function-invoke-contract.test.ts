import {describe, expect, it} from 'vitest'
import {assertGovernedSchemaValue} from '../src/modules/governed-json-schema.js'
import {
  VAULT_NOTES_GOVERNED_FUNCTION_VERSION,
  VAULT_NOTES_MODULE_ID,
  vaultNotesServerFunctionHandler,
} from '../src/modules/vault-notes-functions.js'

// Governed function.invoke contract v1, server enforcement units. The
// end-to-end ledger/capability/release behaviour lives in
// module-platform-02b/02d; these pin the gaps v1 closed.

describe('governed function schema bounds', () => {
  const daily = {
    type: 'object' as const,
    additionalProperties: false,
    required: ['idempotencyKey'],
    properties: {
      date: {type: 'string' as const},
      templateId: {type: 'string' as const, minLength: 1, maxLength: 180},
      idempotencyKey: {type: 'string' as const, minLength: 1, maxLength: 180},
    },
  }

  it('accepts the exact daily-note input and rejects the wrong legacy fields', () => {
    expect(() => assertGovernedSchemaValue(daily, {date: '2026-12-15', idempotencyKey: 'tap-1'}, 'input')).not.toThrow()
    expect(() => assertGovernedSchemaValue(daily, {title: 'Today', document: {}, idempotencyKey: 'tap-1'}, 'input'))
      .toThrow(/not permitted/)
    expect(() => assertGovernedSchemaValue(daily, {date: '2026-12-15'}, 'input')).toThrow(/is required/)
  })

  it('never lets the prototype chain satisfy or smuggle a property', () => {
    const schema = {type: 'object' as const, additionalProperties: false, required: ['constructor'], properties: {}}
    expect(() => assertGovernedSchemaValue(schema, {}, 'input')).toThrow(/is required/)
    expect(() => assertGovernedSchemaValue(daily, {idempotencyKey: 'tap-1', constructor: 'x'}, 'input'))
      .toThrow(/not permitted/)
  })

  it('bounds what a bare-object property can hide', () => {
    const document = {type: 'object' as const, properties: {document: {type: 'object' as const}}}
    let deep: Record<string, unknown> = {leaf: true}
    for (let i = 0; i < 30; i += 1) deep = {next: deep}
    expect(() => assertGovernedSchemaValue(document, {document: deep}, 'input')).toThrow(/maximum depth/)
    expect(() => assertGovernedSchemaValue(document, {document: {blocks: Array.from({length: 2_049}, () => 1)}}, 'input'))
      .toThrow(/maximum array length/)
    expect(() => assertGovernedSchemaValue(document, {
      document: Object.fromEntries(Array.from({length: 129}, (_, i) => [`k${i}`, 1])),
    }, 'input')).toThrow(/maximum key count/)
    expect(() => assertGovernedSchemaValue(document, {
      document: {rows: Array.from({length: 100}, () => Array.from({length: 100}, () => 1))},
    }, 'input')).toThrow(/maximum node count/)
    // A real note document stays comfortably inside every bound.
    expect(() => assertGovernedSchemaValue(document, {
      document: {schemaVersion: '1.0.0', blocks: [{id: 'block-1', type: 'paragraph', text: 'Hello'}]},
    }, 'input')).not.toThrow()
  })

  it('fails closed on a schema type it does not know', () => {
    const schema = {type: 'function'} as never
    expect(() => assertGovernedSchemaValue(schema, {anything: true}, 'input')).toThrow(/unsupported schema type/)
  })
})

describe('built-in Vault Notes handler binding', () => {
  const dailyId = `${VAULT_NOTES_MODULE_ID}.function.note.create-daily`

  it('serves only Vault Notes itself, at the exact governed version', () => {
    expect(vaultNotesServerFunctionHandler(VAULT_NOTES_MODULE_ID, dailyId, VAULT_NOTES_GOVERNED_FUNCTION_VERSION))
      .toBeTypeOf('function')
    // Another module declaring the same id must go through implementation
    // review, not inherit a first-party handler.
    expect(vaultNotesServerFunctionHandler('digital.modula.impostor', dailyId, VAULT_NOTES_GOVERNED_FUNCTION_VERSION))
      .toBeUndefined()
    // A later Vault version is a new declaration, not the v1 handler.
    expect(vaultNotesServerFunctionHandler(VAULT_NOTES_MODULE_ID, dailyId, '2.0.0')).toBeUndefined()
    expect(vaultNotesServerFunctionHandler(VAULT_NOTES_MODULE_ID, `${VAULT_NOTES_MODULE_ID}.function.note.delete`, '1.0.0'))
      .toBeUndefined()
  })
})
