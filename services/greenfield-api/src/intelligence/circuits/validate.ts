/**
 * Closed-shape request validation for the Circuit API, enforced in code
 * (Fastify AJV strips unknown fields, so the schema alone is not enough —
 * the Kaizen and knowledge pattern). Unknown fields are rejected, including
 * any state, permission, capability grant, input or credential a client
 * tries to retain. The definition itself is parsed by the pure validator in
 * @modula/intelligence-governance. Content is data: no field here derives
 * permission, state or authority.
 */
import type {CircuitDefinition, CircuitState} from '@modula/intelligence-contracts'
import {parseCircuitDefinition} from '@modula/intelligence-governance'

export type CircuitErrorCode = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN'

export class CircuitError extends Error {
  readonly code: CircuitErrorCode
  readonly reasonCode: string
  readonly details?: Record<string, unknown>
  constructor(code: CircuitErrorCode, reasonCode: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'CircuitError'
    this.code = code
    this.reasonCode = reasonCode
    this.details = details
  }
}

function fail(reasonCode: string, message: string): never {
  throw new CircuitError('VALIDATION_FAILED', reasonCode, message)
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('BODY_NOT_OBJECT', 'Request body must be an object')
  return value as Record<string, unknown>
}

function closed(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) fail('UNKNOWN_FIELD', `Unknown field: ${key}`)
  }
}

function text(input: Record<string, unknown>, key: string, max: number, required = true): string | null {
  const value = input[key]
  if (value === undefined || value === null) {
    if (required) fail('FIELD_REQUIRED', `${key} is required`)
    return null
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    fail('FIELD_INVALID', `${key} must be a string of 1 to ${max} characters`)
  }
  return value
}

function idList(input: Record<string, unknown>, key: string, max: number): string[] {
  const value = input[key]
  if (value === undefined) return []
  if (
    !Array.isArray(value) || value.length > max ||
    value.some(item => typeof item !== 'string' || item.trim().length < 1 || item.length > 200) ||
    new Set(value).size !== value.length
  ) {
    fail('FIELD_INVALID', `${key} must be an array of at most ${max} distinct ids`)
  }
  return value as string[]
}

function definition(input: Record<string, unknown>): CircuitDefinition {
  const parsed = parseCircuitDefinition(input.definition)
  if (!parsed.definition) {
    throw new CircuitError('VALIDATION_FAILED', parsed.reasonCodes[0] ?? 'DEFINITION_INVALID',
      'Circuit definition is not a retained objective template', {reasonCodes: parsed.reasonCodes})
  }
  return parsed.definition
}

export interface CreateCircuitInput {
  name: string
  workspaceId: string | null
  definition: CircuitDefinition
  missionIds: string[]
  note: string | null
}

export function parseCreateCircuit(value: unknown): CreateCircuitInput {
  const input = record(value)
  closed(input, ['name', 'workspaceId', 'definition', 'missionIds', 'note'])
  return {
    name: text(input, 'name', 200)!,
    workspaceId: text(input, 'workspaceId', 200, false),
    definition: definition(input),
    missionIds: idList(input, 'missionIds', 20),
    note: text(input, 'note', 500, false),
  }
}

export interface AddRevisionInput {
  definition: CircuitDefinition
  missionIds: string[]
  note: string | null
}

export function parseAddRevision(value: unknown): AddRevisionInput {
  const input = record(value)
  closed(input, ['definition', 'missionIds', 'note'])
  return {definition: definition(input), missionIds: idList(input, 'missionIds', 20), note: text(input, 'note', 500, false)}
}

/** Validation names a revision, or defaults to the latest revision. */
export function parseValidateCircuit(value: unknown): {revisionId: string | null} {
  if (value === undefined || value === null) return {revisionId: null}
  const input = record(value)
  closed(input, ['revisionId'])
  return {revisionId: text(input, 'revisionId', 200, false)}
}

/** Activation always names the exact revision. There is no default. */
export function parseActivateCircuit(value: unknown): {revisionId: string} {
  const input = record(value)
  closed(input, ['revisionId'])
  return {revisionId: text(input, 'revisionId', 200)!}
}

/** Lifecycle acts with no body, or an empty object. Anything else is refused. */
export function parseEmptyBody(value: unknown): void {
  if (value === undefined || value === null) return
  closed(record(value), [])
}

export interface ListCircuitsInput {
  state: CircuitState | null
  limit: number
  offset: number
}

const STATES = ['draft', 'validating', 'active', 'deprecated', 'quarantined'] as const

export function parseListQuery(value: Record<string, unknown>): ListCircuitsInput {
  closed(value, ['state', 'limit', 'cursor'])
  let state: CircuitState | null = null
  if (value.state !== undefined) {
    if (typeof value.state !== 'string' || !(STATES as readonly string[]).includes(value.state)) {
      fail('FIELD_INVALID', 'state is not a known value')
    }
    state = value.state as CircuitState
  }
  const limit = value.limit === undefined ? 50 : Number(value.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('FIELD_INVALID', 'limit must be an integer from 1 to 100')
  const offset = value.cursor === undefined ? 0 : Number(value.cursor)
  if (!Number.isInteger(offset) || offset < 0) fail('FIELD_INVALID', 'cursor is not valid')
  return {state, limit, offset}
}
