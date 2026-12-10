/**
 * Closed-shape request validation for objectives and autonomy grants,
 * enforced in code (Fastify AJV strips unknown fields, so the schema alone
 * is not enough — the Kaizen, knowledge and Circuit pattern). Unknown fields
 * are rejected, including any state, permission, credential or scheduling
 * field a client tries to add. Content is data: no field here derives
 * permission or authority, and a grant can only ever name exact capabilities
 * at T0 or T1.
 */
import type {IntelligenceObjectiveStatus} from '@modula/intelligence-contracts'

export type GovernanceErrorCode = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT'

export class GovernanceError extends Error {
  readonly code: GovernanceErrorCode
  readonly reasonCode: string
  readonly details?: Record<string, unknown>
  constructor(code: GovernanceErrorCode, reasonCode: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'GovernanceError'
    this.code = code
    this.reasonCode = reasonCode
    this.details = details
  }
}

function fail(reasonCode: string, message: string): never {
  throw new GovernanceError('VALIDATION_FAILED', reasonCode, message)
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

const STATUSES = ['active', 'paused', 'completed', 'archived'] as const

function status(value: unknown): IntelligenceObjectiveStatus {
  if (typeof value !== 'string' || !(STATUSES as readonly string[]).includes(value)) {
    fail('FIELD_INVALID', 'status is not a known value')
  }
  return value as IntelligenceObjectiveStatus
}

export interface CreateObjectiveInput {
  title: string
  objective: string
  workspaceId: string | null
}

export function parseCreateObjective(value: unknown): CreateObjectiveInput {
  const input = record(value)
  closed(input, ['title', 'objective', 'workspaceId'])
  return {
    title: text(input, 'title', 200)!,
    objective: text(input, 'objective', 8000)!,
    workspaceId: text(input, 'workspaceId', 200, false),
  }
}

export interface PatchObjectiveInput {
  title: string | null
  status: IntelligenceObjectiveStatus | null
}

/** Status and title only. The objective statement itself is not edited. */
export function parsePatchObjective(value: unknown): PatchObjectiveInput {
  const input = record(value)
  closed(input, ['title', 'status'])
  const parsed = {
    title: text(input, 'title', 200, false),
    status: input.status === undefined ? null : status(input.status),
  }
  if (parsed.title === null && parsed.status === null) fail('FIELD_REQUIRED', 'title or status is required')
  return parsed
}

export interface CreateGrantInput {
  capabilities: string[]
  maxTier: 'T0' | 'T1'
  maxSteps: number
  expiresAt: Date
  workspaceId: string | null
}

const CAPABILITY = /^[A-Za-z0-9:._/-]{1,200}$/

export function parseCreateGrant(value: unknown): CreateGrantInput {
  const input = record(value)
  closed(input, ['capabilities', 'maxTier', 'maxSteps', 'expiresAt', 'workspaceId'])
  const capabilities = input.capabilities
  if (
    !Array.isArray(capabilities) || capabilities.length < 1 || capabilities.length > 32 ||
    capabilities.some(item => typeof item !== 'string' || !CAPABILITY.test(item)) ||
    new Set(capabilities).size !== capabilities.length
  ) {
    fail('FIELD_INVALID', 'capabilities must be 1 to 32 distinct exact capability strings, with no wildcards')
  }
  if (input.maxTier === 'T2' || input.maxTier === 'T3' || input.maxTier === 'T4') {
    fail('GRANT_TIER_NOT_AUTHORISABLE', 'An autonomy grant cannot authorise T2 or above; T4 has no authority holder')
  }
  if (input.maxTier !== 'T0' && input.maxTier !== 'T1') fail('FIELD_INVALID', 'maxTier must be T0 or T1')
  if (!Number.isInteger(input.maxSteps) || (input.maxSteps as number) < 1 || (input.maxSteps as number) > 8) {
    fail('FIELD_INVALID', 'maxSteps must be an integer from 1 to 8')
  }
  const expiresAt = typeof input.expiresAt === 'string' ? new Date(input.expiresAt) : new Date(Number.NaN)
  if (!Number.isFinite(expiresAt.getTime())) fail('FIELD_INVALID', 'expiresAt must be an ISO timestamp')
  return {
    capabilities: capabilities as string[],
    maxTier: input.maxTier,
    maxSteps: input.maxSteps as number,
    expiresAt,
    workspaceId: text(input, 'workspaceId', 200, false),
  }
}

/** Lifecycle acts with no body, or an empty object. Anything else is refused. */
export function parseEmptyBody(value: unknown): void {
  if (value === undefined || value === null) return
  closed(record(value), [])
}

export interface ListInput {
  status: IntelligenceObjectiveStatus | null
  limit: number
  offset: number
}

export function parseListQuery(value: Record<string, unknown>, withStatus: boolean): ListInput {
  closed(value, withStatus ? ['status', 'limit', 'cursor'] : ['limit', 'cursor'])
  const limit = value.limit === undefined ? 50 : Number(value.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('FIELD_INVALID', 'limit must be an integer from 1 to 100')
  const offset = value.cursor === undefined ? 0 : Number(value.cursor)
  // Bounded like every other field here: at the maximum page size this is
  // still a thousand pages, and an absurd offset is a validation answer
  // rather than a database error.
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) fail('FIELD_INVALID', 'cursor is not valid')
  return {status: value.status === undefined ? null : status(value.status), limit, offset}
}
