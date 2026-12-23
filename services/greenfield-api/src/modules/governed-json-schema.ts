import type {GreenfieldJsonSchema} from '@modula/greenfield-contracts'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {moduleError} from './module-errors.js'

const MAX_JSON_BYTES = 256_000
const MAX_DEPTH = 24
const MAX_ERRORS = 20
// Structural bounds independent of the declared schema: a declaration may
// leave a property as a bare object (a rich-text document), and schema
// recursion alone never visits what is inside it. Byte size alone would
// still admit tens of thousands of nodes for a handler to walk.
const MAX_NODES = 8_192
const MAX_ARRAY_ENTRIES = 2_048
const MAX_OBJECT_KEYS = 128

export function assertGovernedSchemaValue(schema: GreenfieldJsonSchema, value: unknown, direction: 'input' | 'output'): void {
  let serialized = ''
  try {
    serialized = canonicalJsonStringify(value)
  } catch {
    throw moduleError('VALIDATION_FAILED', `Function ${direction} is not canonical JSON`)
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_JSON_BYTES) throw moduleError('VALIDATION_FAILED', `Function ${direction} exceeds maximum size`)
  const errors: string[] = []
  inspectStructure(value, '$', errors, 0, {nodes: 0})
  if (!errors.length) validate(schema, value, '$', errors, 0)
  if (errors.length) throw moduleError('VALIDATION_FAILED', `Function ${direction} schema validation failed: ${errors[0]}`)
}

function inspectStructure(value: unknown, path: string, errors: string[], depth: number, counter: {nodes: number}): void {
  if (errors.length >= MAX_ERRORS) return
  counter.nodes += 1
  if (counter.nodes > MAX_NODES) {
    errors.push('$ exceeds maximum node count')
    return
  }
  if (depth > MAX_DEPTH) {
    errors.push(`${path} exceeds maximum depth`)
    return
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ENTRIES) {
      errors.push(`${path} exceeds maximum array length`)
      return
    }
    value.forEach((item, index) => inspectStructure(item, `${path}[${index}]`, errors, depth + 1, counter))
    return
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > MAX_OBJECT_KEYS) {
      errors.push(`${path} exceeds maximum key count`)
      return
    }
    for (const [key, child] of entries) inspectStructure(child, `${path}.${key}`, errors, depth + 1, counter)
  }
}

function validate(schema: GreenfieldJsonSchema, value: unknown, path: string, errors: string[], depth: number): void {
  if (errors.length >= MAX_ERRORS) return
  if (depth > MAX_DEPTH) {
    errors.push(`${path} exceeds maximum depth`)
    return
  }
  if (schema.const !== undefined && !sameJson(schema.const, value)) errors.push(`${path} does not match const`)
  if (schema.enum && !schema.enum.some(candidate => sameJson(candidate, value))) errors.push(`${path} is not an allowed value`)
  if (schema.type === 'null') {
    if (value !== null) errors.push(`${path} must be null`)
    return
  }
  if (schema.type === 'object' || schema.type === undefined) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path} must be an object`)
      return
    }
    const object = value as Record<string, unknown>
    const properties = schema.properties ?? {}
    // Own keys only: `in` would let a required "constructor" be satisfied
    // by the prototype chain and an undeclared one slip past
    // additionalProperties.
    for (const key of schema.required ?? []) if (!Object.hasOwn(object, key)) errors.push(`${path}.${key} is required`)
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(object)) if (!Object.hasOwn(properties, key)) errors.push(`${path}.${key} is not permitted`)
    }
    for (const [key, child] of Object.entries(properties)) {
      if (Object.hasOwn(object, key)) validate(child, object[key], `${path}.${key}`, errors, depth + 1)
    }
    return
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) errors.push(`${path} must be an array`)
    else if (schema.items) value.forEach((item, index) => validate(schema.items!, item, `${path}[${index}]`, errors, depth + 1))
    return
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path} must be a string`)
    else {
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path} is too short`)
      if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path} is too long`)
    }
    return
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path} must be a boolean`)
    return
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    const valid = schema.type === 'integer' ? Number.isInteger(value) : typeof value === 'number' && Number.isFinite(value)
    if (!valid) errors.push(`${path} must be ${schema.type}`)
    else {
      const number = value as number
      if (schema.minimum !== undefined && number < schema.minimum) errors.push(`${path} is below minimum`)
      if (schema.maximum !== undefined && number > schema.maximum) errors.push(`${path} is above maximum`)
    }
    return
  }
  // A stored declaration with a type this validator does not know must
  // refuse the value, never wave it through unvalidated.
  errors.push(`${path} has an unsupported schema type`)
}

function sameJson(left: unknown, right: unknown): boolean {
  try {
    return canonicalJsonStringify(left) === canonicalJsonStringify(right)
  } catch {
    return false
  }
}
