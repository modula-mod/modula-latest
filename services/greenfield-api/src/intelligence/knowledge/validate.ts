/**
 * Closed-shape request validation for the knowledge API, enforced in code
 * (Fastify AJV strips unknown fields, so the schema alone is not enough —
 * the Kaizen pattern). Unknown fields are rejected, including any
 * client-supplied confidence, state, normalised key or hash. Content is
 * data: no field here derives permission, scope beyond the declared and
 * membership-checked workspace, state or authority.
 */
import type {
  KnowledgeEvidenceRelation,
  KnowledgeEvidenceSourceKind,
  KnowledgeKind,
  KnowledgePolarity,
  KnowledgeState,
} from '@modula/intelligence-contracts'

export type KnowledgeErrorCode = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN'

export class KnowledgeError extends Error {
  readonly code: KnowledgeErrorCode
  readonly reasonCode: string
  readonly details?: Record<string, unknown>
  constructor(code: KnowledgeErrorCode, reasonCode: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'KnowledgeError'
    this.code = code
    this.reasonCode = reasonCode
    this.details = details
  }
}

function fail(reasonCode: string, message: string): never {
  throw new KnowledgeError('VALIDATION_FAILED', reasonCode, message)
}

export function record(value: unknown): Record<string, unknown> {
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

function oneOf<T extends string>(input: Record<string, unknown>, key: string, values: readonly T[]): T {
  const value = input[key]
  if (typeof value !== 'string' || !values.includes(value as T)) fail('FIELD_INVALID', `${key} is not a known value`)
  return value as T
}

function isoDate(input: Record<string, unknown>, key: string): Date | null {
  const value = input[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') fail('FIELD_INVALID', `${key} must be an ISO date string`)
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) fail('FIELD_INVALID', `${key} must be an ISO date string`)
  return date
}

export interface EvidenceInput {
  relation: KnowledgeEvidenceRelation
  sourceKind: KnowledgeEvidenceSourceKind
  sourceId: string | null
  uri: string | null
  contentHash: string | null
  capturedAt: Date | null
  note: string | null
}

const SOURCE_KINDS = ['user_input', 'record', 'document', 'api', 'system', 'derived', 'third_party'] as const

export function parseEvidence(value: unknown, forcedRelation?: KnowledgeEvidenceRelation): EvidenceInput {
  const input = record(value)
  closed(input, ['relation', 'sourceKind', 'sourceId', 'uri', 'contentHash', 'capturedAt', 'note'])
  const relation = input.relation === undefined && forcedRelation
    ? forcedRelation
    : oneOf(input, 'relation', ['supports', 'contradicts'] as const)
  if (forcedRelation && relation !== forcedRelation) fail('FIELD_INVALID', `relation must be ${forcedRelation} here`)
  const sourceKind = oneOf(input, 'sourceKind', SOURCE_KINDS)
  // Clients never claim system capture; the server writes intake provenance.
  if (sourceKind === 'system') fail('SOURCE_KIND_NOT_AVAILABLE', 'system evidence is server-written only')
  const sourceId = text(input, 'sourceId', 500, false)
  const contentHash = text(input, 'contentHash', 64, false)
  if (contentHash && !/^[0-9a-f]{64}$/.test(contentHash)) fail('FIELD_INVALID', 'contentHash must be a SHA-256 hex digest')
  if (sourceKind === 'derived' && !sourceId && !contentHash) {
    fail('DERIVED_EVIDENCE_UNIDENTIFIED', 'derived evidence requires sourceId or contentHash')
  }
  const note = input.note === undefined || input.note === null ? null : text(input, 'note', 500)
  return {
    relation,
    sourceKind,
    sourceId,
    uri: text(input, 'uri', 2000, false),
    contentHash,
    capturedAt: isoDate(input, 'capturedAt'),
    note,
  }
}

export interface CreateClaimInput {
  scope: 'personal' | 'workspace'
  workspaceId: string | null
  kind: Exclude<KnowledgeKind, 'permission_delegation'>
  subject: string
  predicate: string
  value: string
  polarity: KnowledgePolarity
  statement: string
  expiresAt: Date | null
  evidence: EvidenceInput[]
}

const BUILT_KINDS = ['user_preference', 'user_instruction', 'personal_memory', 'model_inference', 'third_party_claim', 'public_factual'] as const

export function parseCreateClaim(value: unknown): CreateClaimInput {
  const input = record(value)
  closed(input, ['scope', 'workspaceId', 'kind', 'subject', 'predicate', 'value', 'polarity', 'statement', 'privacyClass', 'expiresAt', 'evidence'])
  const scope = oneOf(input, 'scope', ['personal', 'workspace', 'platform', 'public'] as const)
  if (scope === 'platform' || scope === 'public') {
    fail('SCOPE_NOT_AVAILABLE', 'Platform and public knowledge have no authority model yet')
  }
  if (input.kind === 'permission_delegation') {
    fail('AUTHORITY_RECORD_NOT_KNOWLEDGE', 'Permission delegations are authority records, not knowledge')
  }
  const kind = oneOf(input, 'kind', BUILT_KINDS)
  if (input.privacyClass !== undefined) {
    if (input.privacyClass === 'local_only') fail('LOCAL_ONLY_NOT_ACCEPTED', 'Local-only knowledge never reaches the server')
    const expected = scope === 'personal' ? 'private' : 'workspace'
    if (input.privacyClass !== expected) fail('PRIVACY_CLASS_MISMATCH', `privacyClass must be ${expected} for ${scope} scope`)
  }
  const workspaceId = text(input, 'workspaceId', 200, false)
  if (scope === 'workspace' && !workspaceId) fail('FIELD_REQUIRED', 'workspaceId is required for workspace scope')
  if (scope === 'personal' && workspaceId) fail('FIELD_INVALID', 'workspaceId is not accepted for personal scope')
  let evidence: EvidenceInput[] = []
  if (input.evidence !== undefined) {
    if (!Array.isArray(input.evidence) || input.evidence.length > 10) fail('FIELD_INVALID', 'evidence must be an array of at most 10 rows')
    evidence = input.evidence.map(row => parseEvidence(row))
  }
  return {
    scope,
    workspaceId,
    kind,
    subject: text(input, 'subject', 200)!,
    predicate: text(input, 'predicate', 200)!,
    value: text(input, 'value', 500)!,
    polarity: oneOf(input, 'polarity', ['affirm', 'deny'] as const),
    statement: text(input, 'statement', 2000)!,
    expiresAt: isoDate(input, 'expiresAt'),
    evidence,
  }
}

/** Lifecycle acts with no body, or an empty object. Anything else is refused. */
export function parseEmptyBody(value: unknown): void {
  if (value === undefined || value === null) return
  const input = record(value)
  closed(input, [])
}

export function parseChallenge(value: unknown): {evidence: EvidenceInput | null} {
  if (value === undefined || value === null) return {evidence: null}
  const input = record(value)
  closed(input, ['evidence'])
  return {evidence: input.evidence === undefined ? null : parseEvidence(input.evidence, 'contradicts')}
}

export function parseSupersede(value: unknown): {supersedingClaimId: string} {
  const input = record(value)
  closed(input, ['supersedingClaimId'])
  return {supersedingClaimId: text(input, 'supersedingClaimId', 200)!}
}

export interface ListClaimsInput {
  scope: 'personal' | 'workspace' | null
  state: KnowledgeState | null
  kind: Exclude<KnowledgeKind, 'permission_delegation'> | null
  limit: number
  offset: number
}

const STATES = ['observed', 'hypothesised', 'incubating', 'validated', 'canonical', 'quarantined', 'rejected', 'superseded', 'expired'] as const

export function parseListQuery(value: Record<string, unknown>): ListClaimsInput {
  closed(value, ['scope', 'state', 'kind', 'limit', 'cursor'])
  const scope = value.scope === undefined ? null : oneOf(value, 'scope', ['personal', 'workspace'] as const)
  const state = value.state === undefined ? null : oneOf(value, 'state', STATES)
  const kind = value.kind === undefined ? null : oneOf(value, 'kind', BUILT_KINDS)
  const limit = value.limit === undefined ? 50 : Number(value.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('FIELD_INVALID', 'limit must be an integer from 1 to 100')
  const offset = value.cursor === undefined ? 0 : Number(value.cursor)
  if (!Number.isInteger(offset) || offset < 0) fail('FIELD_INVALID', 'cursor is not valid')
  return {scope, state, kind, limit, offset}
}
