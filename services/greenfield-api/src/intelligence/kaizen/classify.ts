/**
 * NODUS-KAIZEN-01 — deterministic friction classification.
 *
 * Pure functions only: no imports from the server runtime, no database, no
 * model call, no network. The classifier maps one stored friction event (plus
 * the account's current applied state, supplied by the service) to zero or
 * more proposal drafts. Proposal summaries are deterministic template text,
 * never model-generated copy.
 *
 * Hard lines this file upholds:
 * - A correction only becomes a proposal when the user approved the text
 *   (detail.correctedText / detail.candidateText). A hash alone never
 *   becomes a memory — the server will not invent memory text.
 * - A dataset candidate is filed only with per-item shareForTraining AND an
 *   eligible privacy class (public_data / internal_non_secret). Personal or
 *   private corrections are never eligible, mirroring the on-device learning
 *   pipeline (personal/private default to globally ineligible).
 * - Retrieval tuning moves in single bounded steps (memory_top_k +1 to a cap
 *   of 10, then prefer_global_memory) and only after a measured pattern:
 *   every 3rd abstention in a trailing 7 days.
 */
import {createHash} from 'node:crypto'

export const KAIZEN_FRICTION_KINDS = ['wrong_answer', 'correction', 'repeated_question', 'abstention', 'rating', 'guidance_request'] as const
export type KaizenFrictionKind = (typeof KAIZEN_FRICTION_KINDS)[number]

export const KAIZEN_RATINGS = ['good', 'wrong', 'unsure', 'outdated', 'hallucinated'] as const
export type KaizenRating = (typeof KAIZEN_RATINGS)[number]

export const KAIZEN_MEMORY_KINDS = ['personReference', 'project', 'preference', 'generalFact', 'instruction'] as const
export type KaizenMemoryKind = (typeof KAIZEN_MEMORY_KINDS)[number]

export const KAIZEN_MEMORY_SCOPES = ['global', 'conversation'] as const
export type KaizenMemoryScope = (typeof KAIZEN_MEMORY_SCOPES)[number]

export const KAIZEN_PRIVACY_CLASSES = ['public_data', 'internal_non_secret', 'personal', 'private'] as const
export type KaizenPrivacyClass = (typeof KAIZEN_PRIVACY_CLASSES)[number]

export const KAIZEN_PROPOSAL_KINDS = ['memory_add', 'memory_correct', 'persona_guidance', 'retrieval_tuning', 'dataset_candidate'] as const
export type KaizenProposalKind = (typeof KAIZEN_PROPOSAL_KINDS)[number]

export const KAIZEN_TUNING_KEYS = ['memory_top_k', 'prefer_global_memory', 'freshness_weight'] as const
export type KaizenTuningKey = (typeof KAIZEN_TUNING_KEYS)[number]

/** Native default: NodusMemoryStore.retrieve(..., topK: 5). Tuning steps +1. */
export const KAIZEN_DEFAULT_MEMORY_TOP_K = 5
export const KAIZEN_MAX_MEMORY_TOP_K = 10
/** Abstentions in a trailing 7 days that trigger a tuning proposal (then every 3rd). */
export const KAIZEN_ABSTENTION_THRESHOLD = 3
export const KAIZEN_ABSTENTION_WINDOW_DAYS = 7

export const KAIZEN_MEMORY_TEXT_MIN = 8
export const KAIZEN_MEMORY_TEXT_MAX = 200
export const KAIZEN_PERSONA_TEXT_MAX = 400
export const KAIZEN_NOTE_MAX = 500

const DETAIL_KEYS = new Set([
  'correctedText', 'candidateText', 'text', 'kind', 'scope', 'correctsMemoryId',
  'conversationId', 'shareForTraining', 'privacyClass', 'note', 'originalAnswerHash',
  'verifiedAnswerHash', 'sourceVerificationId',
])

export interface KaizenFrictionDetail {
  correctedText?: string
  candidateText?: string
  text?: string
  kind?: KaizenMemoryKind
  scope?: KaizenMemoryScope
  correctsMemoryId?: string
  /** Device conversation UUID — required when scope is conversation. */
  conversationId?: string
  shareForTraining?: boolean
  privacyClass?: KaizenPrivacyClass
  note?: string
  originalAnswerHash?: string
  verifiedAnswerHash?: string
  sourceVerificationId?: string
}

export interface KaizenFrictionInput {
  kind: KaizenFrictionKind
  occurredAt: string
  interactionId?: string
  questionHash?: string
  confidenceBand?: 'low' | 'medium' | 'high'
  rating?: KaizenRating
  missionId?: string
  detail?: KaizenFrictionDetail
}

/** State the service supplies so classification stays pure. */
export interface KaizenAccountState {
  /** IDs of the account's currently active server-mirror memories. */
  activeMemoryIds: ReadonlySet<string>
  /** Active memory_top_k tuning value, or null when the native default applies. */
  memoryTopK: number | null
  /** Active prefer_global_memory tuning value, or null when unset. */
  preferGlobalMemory: boolean | null
  /** True when a pending retrieval_tuning proposal already exists. */
  hasOpenTuningProposal: boolean
  /** Abstention events in the trailing window, including the new event. */
  abstentionCount7d: number
  /** Whether the account opted into dataset sharing (master switch). */
  datasetSharing: boolean
}

export interface KaizenProposalDraft {
  kind: KaizenProposalKind
  signalKey: string
  supersedeScope: string
  title: string
  summary: string
  payload: Record<string, unknown>
  evidence: Record<string, unknown>
}

export class KaizenValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KaizenValidationError'
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Collapse whitespace and trim — the canonical form for signal keys. */
export function normalizeMemoryText(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asUuid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : undefined
}

function asHash(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^[0-9a-f]{64}$/.test(value) ? value : undefined
}

/**
 * Validate one friction event. Throws KaizenValidationError on any bad
 * shape. Unknown keys are rejected here — Fastify's AJV silently strips
 * unknown body properties, so the schema alone cannot be trusted to
 * enforce the closed detail shape.
 */
export function validateFrictionEvent(input: unknown): KaizenFrictionInput {
  if (!isRecord(input)) throw new KaizenValidationError('Friction event must be an object')
  for (const key of Object.keys(input)) {
    if (!['kind', 'occurredAt', 'interactionId', 'questionHash', 'confidenceBand', 'rating', 'missionId', 'detail'].includes(key)) {
      throw new KaizenValidationError(`Unknown friction event field: ${key}`)
    }
  }
  const kind = input.kind
  if (typeof kind !== 'string' || !(KAIZEN_FRICTION_KINDS as readonly string[]).includes(kind)) {
    throw new KaizenValidationError('Friction kind is not supported')
  }
  const occurredAt = input.occurredAt
  if (typeof occurredAt !== 'string' || Number.isNaN(Date.parse(occurredAt))) {
    throw new KaizenValidationError('occurredAt must be an ISO timestamp')
  }
  const event: KaizenFrictionInput = {kind: kind as KaizenFrictionKind, occurredAt}
  if (input.interactionId !== undefined) {
    if (typeof input.interactionId !== 'string' || !input.interactionId || input.interactionId.length > 128) {
      throw new KaizenValidationError('interactionId must be a non-empty string of at most 128 characters')
    }
    event.interactionId = input.interactionId
  }
  if (input.questionHash !== undefined) {
    const hash = asHash(input.questionHash)
    if (!hash) throw new KaizenValidationError('questionHash must be 64 lowercase hex characters')
    event.questionHash = hash
  }
  if (input.confidenceBand !== undefined) {
    if (input.confidenceBand !== 'low' && input.confidenceBand !== 'medium' && input.confidenceBand !== 'high') {
      throw new KaizenValidationError('confidenceBand must be low, medium or high')
    }
    event.confidenceBand = input.confidenceBand
  }
  if (input.rating !== undefined) {
    if (typeof input.rating !== 'string' || !(KAIZEN_RATINGS as readonly string[]).includes(input.rating)) {
      throw new KaizenValidationError('rating is not supported')
    }
    event.rating = input.rating as KaizenRating
  }
  if (input.missionId !== undefined) {
    const missionId = asUuid(input.missionId)
    if (!missionId) throw new KaizenValidationError('missionId must be a UUID')
    event.missionId = missionId
  }
  if (input.detail !== undefined) {
    if (!isRecord(input.detail)) throw new KaizenValidationError('detail must be an object')
    for (const key of Object.keys(input.detail)) {
      if (!DETAIL_KEYS.has(key)) throw new KaizenValidationError(`Unknown friction detail field: ${key}`)
    }
    event.detail = validateFrictionDetail(input.detail)
  }
  return event
}

function validateFrictionDetail(detail: Record<string, unknown>): KaizenFrictionDetail {
  const out: KaizenFrictionDetail = {}
  const textField = (key: 'correctedText' | 'candidateText'): string | undefined => {
    const value = detail[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new KaizenValidationError(`${key} must be a string`)
    const clean = normalizeMemoryText(value)
    if (clean.length < KAIZEN_MEMORY_TEXT_MIN || clean.length > KAIZEN_MEMORY_TEXT_MAX) {
      throw new KaizenValidationError(`${key} must contain ${KAIZEN_MEMORY_TEXT_MIN} to ${KAIZEN_MEMORY_TEXT_MAX} characters`)
    }
    return clean
  }
  out.correctedText = textField('correctedText')
  out.candidateText = textField('candidateText')
  if (detail.text !== undefined) {
    if (typeof detail.text !== 'string') throw new KaizenValidationError('text must be a string')
    const clean = normalizeMemoryText(detail.text)
    if (clean.length < 1 || clean.length > KAIZEN_PERSONA_TEXT_MAX) {
      throw new KaizenValidationError(`text must contain 1 to ${KAIZEN_PERSONA_TEXT_MAX} characters`)
    }
    out.text = clean
  }
  if (detail.kind !== undefined) {
    if (typeof detail.kind !== 'string' || !(KAIZEN_MEMORY_KINDS as readonly string[]).includes(detail.kind)) {
      throw new KaizenValidationError('kind is not a supported memory kind')
    }
    out.kind = detail.kind as KaizenMemoryKind
  }
  if (detail.scope !== undefined) {
    if (detail.scope !== 'global' && detail.scope !== 'conversation') {
      throw new KaizenValidationError('scope must be global or conversation')
    }
    out.scope = detail.scope
  }
  if (detail.correctsMemoryId !== undefined) {
    const id = asUuid(detail.correctsMemoryId)
    if (!id) throw new KaizenValidationError('correctsMemoryId must be a UUID')
    out.correctsMemoryId = id
  }
  if (detail.conversationId !== undefined) {
    const id = asUuid(detail.conversationId)
    if (!id) throw new KaizenValidationError('conversationId must be a UUID')
    out.conversationId = id
  }
  // A conversation-scoped memory cannot be mirrored without knowing which
  // conversation it belongs to; the device always knows it.
  if (out.scope === 'conversation' && !out.conversationId) {
    throw new KaizenValidationError('conversation-scoped memory requires conversationId')
  }
  if (detail.shareForTraining !== undefined) {
    if (typeof detail.shareForTraining !== 'boolean') throw new KaizenValidationError('shareForTraining must be a boolean')
    out.shareForTraining = detail.shareForTraining
  }
  if (detail.privacyClass !== undefined) {
    if (typeof detail.privacyClass !== 'string' || !(KAIZEN_PRIVACY_CLASSES as readonly string[]).includes(detail.privacyClass)) {
      throw new KaizenValidationError('privacyClass is not supported')
    }
    out.privacyClass = detail.privacyClass as KaizenPrivacyClass
  }
  if (detail.note !== undefined) {
    if (typeof detail.note !== 'string') throw new KaizenValidationError('note must be a string')
    const clean = normalizeMemoryText(detail.note)
    if (clean.length > KAIZEN_NOTE_MAX) throw new KaizenValidationError(`note must contain at most ${KAIZEN_NOTE_MAX} characters`)
    out.note = clean
  }
  if (detail.originalAnswerHash !== undefined) {
    const hash = asHash(detail.originalAnswerHash)
    if (!hash) throw new KaizenValidationError('originalAnswerHash must be 64 lowercase hex characters')
    out.originalAnswerHash = hash
  }
  if (detail.verifiedAnswerHash !== undefined) {
    const hash = asHash(detail.verifiedAnswerHash)
    if (!hash) throw new KaizenValidationError('verifiedAnswerHash must be 64 lowercase hex characters')
    out.verifiedAnswerHash = hash
  }
  if (detail.sourceVerificationId !== undefined) {
    const id = asUuid(detail.sourceVerificationId)
    if (!id) throw new KaizenValidationError('sourceVerificationId must be a UUID')
    out.sourceVerificationId = id
  }
  return out
}

/**
 * The grouping key for one stored event, used for the friction-events
 * index and for counting clusters. Corrections and guidance group by
 * their payload hash; abstentions group per account (one cluster);
 * repeated questions group by question hash.
 */
export function signalKeyForEvent(event: KaizenFrictionInput): string | null {
  const detail = event.detail ?? {}
  if (event.kind === 'correction' && detail.correctedText) return `memory:${sha256Hex(normalizeMemoryText(detail.correctedText).toLowerCase())}`
  if (event.kind === 'guidance_request' && detail.text) return `persona:${sha256Hex(normalizeMemoryText(detail.text).toLowerCase())}`
  if (event.kind === 'abstention') return 'abstention-cluster'
  if (event.kind === 'repeated_question' && event.questionHash) return `question:${event.questionHash}`
  if (event.kind === 'repeated_question' && detail.candidateText) return `memory:${sha256Hex(normalizeMemoryText(detail.candidateText).toLowerCase())}`
  return null
}

/**
 * Classify one stored friction event into proposal drafts. Returns [] when
 * the event is stored and counted but proposes nothing (the honest case
 * for bare wrong answers, bare ratings, and repeated questions without an
 * approved payload).
 */
export function classifyFriction(
  event: KaizenFrictionInput,
  state: KaizenAccountState,
  now: Date = new Date(),
): KaizenProposalDraft[] {
  const drafts: KaizenProposalDraft[] = []
  const detail = event.detail ?? {}
  const evidenceBase: Record<string, unknown> = {
    frictionKind: event.kind,
    interactionId: event.interactionId ?? null,
    questionHash: event.questionHash ?? null,
    missionId: event.missionId ?? null,
    classifiedAt: now.toISOString(),
  }

  if (event.kind === 'correction' && detail.correctedText) {
    const text = normalizeMemoryText(detail.correctedText)
    const kind = detail.kind ?? 'generalFact'
    const scope = detail.scope ?? 'global'
    const signalKey = `memory:${sha256Hex(text.toLowerCase())}`
    if (detail.correctsMemoryId && state.activeMemoryIds.has(detail.correctsMemoryId)) {
      drafts.push({
        kind: 'memory_correct',
        signalKey,
        supersedeScope: `memory:${detail.correctsMemoryId}`,
        title: 'Correct a memory Nodus holds?',
        summary: `You corrected Nodus. Approving replaces the stored memory with: “${text}” (${kind}, ${scope}). The old wording is kept as superseded, never deleted silently.`,
        payload: {memoryId: detail.correctsMemoryId, text, kind, scope, conversationId: detail.conversationId ?? null},
        evidence: {...evidenceBase, correctsMemoryId: detail.correctsMemoryId},
      })
    } else {
      drafts.push({
        kind: 'memory_add',
        signalKey,
        supersedeScope: `memory-text:${signalKey}`,
        title: 'Remember the correction?',
        summary: `You corrected Nodus. Approving remembers: “${text}” (${kind}, ${scope}). Nodus will use it when answering, on this device and anywhere your approved memories sync.`,
        payload: {text, kind, scope, conversationId: detail.conversationId ?? null},
        evidence: {...evidenceBase},
      })
    }
    // A correction the user explicitly shares for training, with an
    // eligible privacy class, is ALSO filed as a dataset candidate. The
    // filing is hash-only and stays pending_review: no training path.
    if (detail.shareForTraining === true && state.datasetSharing) {
      const privacyClass = detail.privacyClass
      if (privacyClass === 'public_data' || privacyClass === 'internal_non_secret') {
        drafts.push({
          kind: 'dataset_candidate',
          signalKey: `dataset:${event.questionHash ?? signalKey}`,
          supersedeScope: `dataset:${event.questionHash ?? signalKey}`,
          title: 'File this correction for dataset review?',
          summary: `You shared this correction for training review (${privacyClass}). Approving files only hashes of the question and answers — never the text — as pending_review for a future Foundry review. It does not train Nodus.`,
          payload: {
            questionHash: event.questionHash ?? null,
            originalAnswerHash: detail.originalAnswerHash ?? null,
            verifiedAnswerHash: detail.verifiedAnswerHash ?? null,
            sourceVerificationId: detail.sourceVerificationId ?? null,
            privacyClass,
          },
          evidence: {...evidenceBase, privacyClass, sharedForTraining: true},
        })
      } else {
        // Ineligible: recorded on the memory proposal's evidence so the
        // refusal is visible, never silently filed.
        const memoryDraft = drafts[0]
        if (memoryDraft) memoryDraft.evidence.datasetIneligibleReason = privacyClass ? `privacy class ${privacyClass} is not eligible for training review` : 'no privacy class was supplied'
      }
    }
    return drafts
  }

  if (event.kind === 'repeated_question' && detail.candidateText) {
    const text = normalizeMemoryText(detail.candidateText)
    const kind = detail.kind ?? 'generalFact'
    const scope = detail.scope ?? 'global'
    drafts.push({
      kind: 'memory_add',
      signalKey: `memory:${sha256Hex(text.toLowerCase())}`,
      supersedeScope: `memory-text:memory:${sha256Hex(text.toLowerCase())}`,
      title: 'Remember this? You keep asking about it.',
      summary: `You asked about this more than once. Approving remembers: “${text}” (${kind}, ${scope}).`,
      payload: {text, kind, scope, conversationId: detail.conversationId ?? null},
      evidence: {...evidenceBase, repeatedQuestion: true},
    })
    return drafts
  }

  if (event.kind === 'guidance_request' && detail.text) {
    const text = normalizeMemoryText(detail.text)
    drafts.push({
      kind: 'persona_guidance',
      signalKey: `persona:${sha256Hex(text.toLowerCase())}`,
      supersedeScope: 'persona',
      title: 'Use this as Nodus guidance?',
      summary: `Approving sets this as Nodus guidance in every conversation: “${text}”. It replaces the current guidance and is at most 400 characters. It does not change the base system prompt.`,
      payload: {text},
      evidence: {...evidenceBase},
    })
    return drafts
  }

  if (event.kind === 'abstention') {
    // Every 3rd abstention in the window, and only when no tuning proposal
    // is already open: one bounded step, never a jump.
    if (state.abstentionCount7d >= KAIZEN_ABSTENTION_THRESHOLD && state.abstentionCount7d % KAIZEN_ABSTENTION_THRESHOLD === 0 && !state.hasOpenTuningProposal) {
      const currentTopK = state.memoryTopK ?? KAIZEN_DEFAULT_MEMORY_TOP_K
      if (currentTopK < KAIZEN_MAX_MEMORY_TOP_K) {
        const value = currentTopK + 1
        drafts.push({
          kind: 'retrieval_tuning',
          signalKey: `tuning:memory_top_k:${value}`,
          supersedeScope: 'tuning:memory_top_k',
          title: 'Nodus keeps getting stuck — widen its memory a little?',
          summary: `Nodus said it didn't know ${state.abstentionCount7d} times in the last 7 days. Approving raises memory_top_k from ${currentTopK} to ${value} (at most ${KAIZEN_MAX_MEMORY_TOP_K}), so it considers one more memory when answering. Reversible.`,
          payload: {hintKey: 'memory_top_k', hintValue: value},
          evidence: {...evidenceBase, abstentionCount7d: state.abstentionCount7d, currentTopK},
        })
      } else if (state.preferGlobalMemory !== true) {
        drafts.push({
          kind: 'retrieval_tuning',
          signalKey: 'tuning:prefer_global_memory:true',
          supersedeScope: 'tuning:prefer_global_memory',
          title: 'Nodus keeps getting stuck — lean on your global memories?',
          summary: `Nodus said it didn't know ${state.abstentionCount7d} times in the last 7 days, and memory_top_k is already at its cap (${KAIZEN_MAX_MEMORY_TOP_K}). Approving turns on prefer_global_memory, so global memories rank above conversation-scoped ones. Reversible.`,
          payload: {hintKey: 'prefer_global_memory', hintValue: true},
          evidence: {...evidenceBase, abstentionCount7d: state.abstentionCount7d, currentTopK},
        })
      }
      // Both bounds reached: the cluster keeps counting, no proposal.
    }
    return drafts
  }

  // wrong_answer, rating, repeated_question without an approved payload:
  // stored and counted, no proposal. The server does not invent a fix.
  return drafts
}

/** Defense-in-depth redaction for JSONB payloads (mirrors the GAI-01 sanitize). */
export function sanitizeKaizenJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeKaizenJson)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      /(?:secret|token|password|credential|apiKey|privateKey|seedPhrase)/i.test(key) ? '[redacted]' : sanitizeKaizenJson(item),
    ]),
  )
}
