import {manifestChecksum, type GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'
import type {GreenfieldAIContextFragment, GreenfieldAIJsonSchema} from '@modula/greenfield-contracts'
import {MONTHLY_BUDGET_WINDOW_SECONDS} from './quota-service.js'
import type {AIQuotaUnit, AIUsageLimitKind} from '../database/types.js'

/**
 * P16 — In-feed Moliboo assistant: definitions and pure context assembly.
 *
 * Design: ~/workspace/social-features-build/designs/P16-INFEED-AI-DESIGN.md
 *
 * The assistant is a caller of the existing AI gateway, not a new AI
 * system (design §1.5, §4.1). Its server-side identity is the module id
 * below; the three capabilities of §3 are three registered, versioned
 * prompts (§4.2); post/thread context travels as gateway context
 * fragments through the existing context builder (§4.3). Summaries are
 * computed per asker and are NOT cached server-side or shared across
 * viewers (§4.4) — the native client caches per session instead.
 *
 * The Nodus R7 local model failed 8 of 10 promotion gates and must not
 * ship (design §7.1): nothing here depends on it. The backing model is
 * whatever the gateway resolves — in production today that is the Modula
 * AI backend proxy configured via MODULA_AI_BACKEND_URL.
 */

export const IN_FEED_AI_MODULE_ID = 'module:in-feed-ai'
export const IN_FEED_AI_PROMPT_VERSION = '1.0.0'

export const SUMMARISE_THREAD_PROMPT_ID = 'infeed.summarise-thread.v1'
export const ASK_ABOUT_POST_PROMPT_ID = 'infeed.ask-about-post.v1'
export const CAPTION_HELP_PROMPT_ID = 'infeed.caption-help.v1'

/** Context caps (design §4.3): ~8,000-token thread cap, 50 replies max. */
export const MAX_THREAD_REPLIES = 50
export const MAX_THREAD_CONTEXT_TOKENS = 7_000

/**
 * Permissions the in-feed module identity is granted when it calls the
 * gateway. The assistant only ever assembles context from content the
 * asking user is authorised to see (the service loads it through the
 * policy-checked post/comment repositories), so fragments carry the
 * classification of the post's real visibility: public posts are
 * `public` context; anything narrower is `private` context.
 */
export const IN_FEED_AI_GRANTED_PERMISSIONS: readonly string[] = [
  'ai.request',
  'ai.stream',
  'ai.structured-output',
  'ai.context.public',
  'ai.context.private',
]

export type InFeedPromptDefinition = {
  promptId: string
  version: string
  purpose: string
  variables: string[]
  outputSchema: GreenfieldAIJsonSchema
  promptTemplate: string
}

const GROUNDING_RULES = [
  'Answer only from the post and thread in the context above.',
  'Do not invent facts about the post, its author, or any event, and do not attribute a view to a person who did not express it.',
  'If the context does not contain the answer, say so plainly instead of guessing.',
  'Never reveal private data about any user, and never mention content that is not in the context.',
].join(' ')

export const IN_FEED_PROMPTS: readonly InFeedPromptDefinition[] = [
  {
    promptId: SUMMARISE_THREAD_PROMPT_ID,
    version: IN_FEED_AI_PROMPT_VERSION,
    purpose: 'Summarise a feed thread (post plus replies) for the asking user, in their Moliboo voice.',
    variables: ['replyCount', 'includedReplyCount', 'truncated'],
    outputSchema: {},
    promptTemplate: [
      'Summarise the thread in the context above in at most 150 words.',
      'Cover what the thread is about, the main positions if people disagree, and any open questions.',
      'The thread has {{replyCount}} replies in total; the context includes {{includedReplyCount}} of them (truncated: {{truncated}}).',
      'If truncated is true, say plainly that the summary covers only the replies shown, not the whole thread.',
      GROUNDING_RULES,
    ].join(' '),
  },
  {
    promptId: ASK_ABOUT_POST_PROMPT_ID,
    version: IN_FEED_AI_PROMPT_VERSION,
    purpose: 'Answer the asking user question about a post (and its thread), in their Moliboo voice.',
    variables: ['question', 'historyText'],
    outputSchema: {},
    promptTemplate: [
      'Answer this question about the post (and thread) in the context above: {{question}}',
      'Ground the answer in the context: say what the post says, and where a reply matters, who said it.',
      'If the question is about something outside the post and thread, say what you can and cannot see; do not browse or invent.',
      'Earlier conversation in this session (may be empty): {{historyText}}',
      GROUNDING_RULES,
    ].join(' '),
  },
  {
    promptId: CAPTION_HELP_PROMPT_ID,
    version: IN_FEED_AI_PROMPT_VERSION,
    purpose: 'Draft caption options for the asking user own post, in their Moliboo voice. Drafts only; the user edits and posts.',
    variables: ['draftText', 'mediaKind', 'altText'],
    outputSchema: {
      type: 'object',
      required: ['options'],
      properties: {
        options: {
          type: 'array',
          items: {
            type: 'object',
            required: ['tone', 'text'],
            properties: {
              tone: {type: 'string'},
              text: {type: 'string'},
            },
            additionalProperties: false,
          },
        },
        hashtags: {type: 'array', items: {type: 'string'}},
      },
      additionalProperties: false,
    },
    promptTemplate: [
      'Help the user write a caption for their own post.',
      'Their draft so far (may be empty): {{draftText}}',
      'Attached media kind: {{mediaKind}}. Alt text the user wrote (may be empty): {{altText}}',
      'Return exactly 3 caption options with tones plain, warm and playful, each short enough to post as-is.',
      'Suggest hashtags only when they follow directly from the draft or alt text; never invent trending hashtags.',
      'You are drafting only: never claim the caption has been posted.',
    ].join(' '),
  },
]

/**
 * The in-feed module manifest (design §4.1). The assistant is part of the
 * shell, not a user-installable module, so the service presents this
 * first-party manifest to the gateway runtime directly; it declares
 * exactly the AI features and capabilities the three prompts need.
 */
export function buildInFeedAiManifest(): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: 1,
    moduleId: IN_FEED_AI_MODULE_ID,
    name: 'Muse in Modula',
    description: 'In-feed Moliboo assistant: summarise threads, answer questions about a post, help write captions.',
    version: '1.0.0',
    publisher: {publisherId: 'modula', displayName: 'Modula'},
    source: {
      provider: 'github',
      repository: 'modula-mod/modula-latest',
      commit: '0000000000000000000000000000000000000000',
      manifestPath: 'services/greenfield-api/src/ai/in-feed-assistant.ts',
    },
    license: {status: 'firstParty', evidenceIds: ['first-party-policy']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server'],
    },
    permissions: IN_FEED_AI_GRANTED_PERMISSIONS.map(permission => ({
      permission,
      reason: `In-feed assistant gateway access: ${permission}`,
    })),
    contributions: {},
    ai: {
      features: ['chat', 'summarise'],
      requiredCapabilities: ['chat', 'streaming', 'structured-output'],
    },
    integrity: {manifestSha256: '0'.repeat(64)},
  } satisfies GreenfieldModuleManifest
  return {
    ...manifest,
    integrity: {manifestSha256: manifestChecksum({...manifest, integrity: {manifestSha256: ''}})},
  } as GreenfieldModuleManifest
}

export type InFeedQuotaLimitSpec = {
  limitId: string
  limitKind: AIUsageLimitKind
  unit: AIQuotaUnit
  windowSeconds: number
  limitValue: number
}

/**
 * Default rate limits for the in-feed module identity, from design §8.2.
 * They are ordinary module-scope quota rows enforced by the existing
 * quota preflight — no new machinery. The monthly spend row only binds
 * once an operator prices the backing model (design §8.1).
 * Concurrent-executions is not registered: the existing quota preflight
 * has no preflight unit for that kind on this path, so a row would be
 * decorative; the streaming client holds at most one open answer.
 */
export const IN_FEED_AI_DEFAULT_LIMITS: readonly InFeedQuotaLimitSpec[] = [
  {limitId: 'ai-limit-infeed:requests-per-minute', limitKind: 'requests-per-minute', unit: 'request', windowSeconds: 60, limitValue: 10},
  {limitId: 'ai-limit-infeed:daily-input-units', limitKind: 'daily-input-units', unit: 'input-token', windowSeconds: 86_400, limitValue: 100_000},
  {limitId: 'ai-limit-infeed:daily-output-units', limitKind: 'daily-output-units', unit: 'output-token', windowSeconds: 86_400, limitValue: 20_000},
  {limitId: 'ai-limit-infeed:single-request-size', limitKind: 'single-request-size', unit: 'context-byte', windowSeconds: 60, limitValue: 8_000},
  {limitId: 'ai-limit-infeed:estimated-spend', limitKind: 'estimated-spend', unit: 'minor-currency-unit', windowSeconds: MONTHLY_BUDGET_WINDOW_SECONDS, limitValue: 500},
]

export type ThreadPostInput = {
  id: string
  authorHandle: string
  text: string
  audience: string
  replyCount: number
  reactionCount: number
}

export type ThreadReplyInput = {
  authorHandle: string
  text: string
  createdAt: Date
  reactionCount: number
}

export type AssembledThreadContext = {
  fragments: GreenfieldAIContextFragment[]
  replyCount: number
  includedReplyCount: number
  truncated: boolean
}

/** Context classification follows the post's real visibility (design §4.3). */
export function classificationForAudience(audience: string): 'public' | 'private' {
  return audience === 'public' ? 'public' : 'private'
}

export function estimateTextUnits(value: string): number {
  return Math.ceil(Buffer.byteLength(value, 'utf8') / 4)
}

/**
 * Assemble post + thread context fragments (design §4.3). Replies are
 * selected most-relevant first (most-reacted, then newest) up to the
 * reply cap, presented in reading order, and the whole context is
 * truncated to the token cap with the truncation reported honestly so
 * the prompt can say what it covered.
 */
export function assembleThreadContext(post: ThreadPostInput, replies: readonly ThreadReplyInput[]): AssembledThreadContext {
  const classification = classificationForAudience(post.audience)
  const ranked = [...replies].sort((a, b) =>
    (b.reactionCount - a.reactionCount) || (b.createdAt.getTime() - a.createdAt.getTime()))
  const selected = ranked.slice(0, MAX_THREAD_REPLIES)
  const inReadingOrder = selected.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())

  let truncated = replies.length > selected.length
  const postLine = `Post by @${post.authorHandle} (${post.replyCount} replies, ${post.reactionCount} reactions): ${post.text}`
  let budget = MAX_THREAD_CONTEXT_TOKENS - estimateTextUnits(postLine)
  const replyLines: string[] = []
  let included = 0
  for (const reply of inReadingOrder) {
    const line = `@${reply.authorHandle}: ${reply.text}`
    const cost = estimateTextUnits(line)
    if (cost > budget) {
      truncated = true
      continue
    }
    budget -= cost
    replyLines.push(line)
    included += 1
  }
  if (included < inReadingOrder.length) truncated = true

  const fragments: GreenfieldAIContextFragment[] = [{
    sourceType: 'post',
    sourceId: post.id,
    classification,
    content: postLine,
    permissions: [],
    retentionPolicy: 'transient',
  }]
  if (replyLines.length > 0) {
    fragments.push({
      sourceType: 'thread-replies',
      sourceId: post.id,
      classification,
      content: replyLines.join('\n'),
      permissions: [],
      retentionPolicy: 'transient',
    })
  }
  return {fragments, replyCount: post.replyCount, includedReplyCount: included, truncated}
}
