import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {CommentService} from '../domains/comments/service.js'
import {MolibooGenesisService, type GenesisCompanionIdentity} from '../domains/moliboo-genesis/service.js'
import {PostRepository} from '../domains/posts/repository.js'
import {moduleError} from '../modules/module-errors.js'
import {AIAccountPreferencesService} from './account-preferences.js'
import {
  ASK_ABOUT_POST_PROMPT_ID,
  CAPTION_HELP_PROMPT_ID,
  IN_FEED_AI_DEFAULT_LIMITS,
  IN_FEED_AI_GRANTED_PERMISSIONS,
  IN_FEED_AI_MODULE_ID,
  IN_FEED_PROMPTS,
  SUMMARISE_THREAD_PROMPT_ID,
  assembleThreadContext,
  buildInFeedAiManifest,
  type ThreadReplyInput,
} from './in-feed-assistant.js'
import {molibooIdentityForCompanion} from './moliboo-companion-loader.js'
import {GreenfieldAIProviderRuntimeService, type AIProviderRuntimeOptions} from './provider-runtime-service.js'
import {isLocalProvider} from './providers/resolver.js'
import {GreenfieldAIQuotaService} from './quota-service.js'
import {parseModelPricing} from './pricing.js'
import {GreenfieldAIRepository, type AIModelResolution} from './repository.js'

export type InFeedCapabilityState =
  | 'ready'
  | 'gateway-disabled'
  | 'not-born'
  | 'cloud-opt-in-required'
  | 'no-model-available'

export type InFeedCapability = {
  available: boolean
  state: InFeedCapabilityState
  molibooName: string | null
  allowRemoteCloud: boolean
  providerId: string | null
  modelId: string | null
  capabilities: string[]
}

export type InFeedSummaryResult = {
  status: 'answered' | 'empty'
  summary: string | null
  replyCount: number
  includedReplyCount: number
  truncated: boolean
  executionId: string | null
  modelId: string | null
}

export type InFeedAnswerResult = {
  answer: string
  executionId: string
  modelId: string | null
  truncated: boolean
}

export type InFeedCaptionResult = {
  options: Array<{tone: string; text: string}>
  hashtags: string[]
  executionId: string
  modelId: string | null
}

const CAPTION_MEDIA_KINDS = new Set(['text', 'photo', 'video', 'reel', 'story'])

/**
 * P16 in-feed assistant service (design §4). A thin caller of the
 * existing AI gateway runtime: it registers the three versioned prompts,
 * seeds the §8.2 module-scope quota defaults, assembles post/thread
 * context from data the asker is authorised to see (loaded through the
 * policy-checked post and comment repositories — never from client-sent
 * text), and executes through GreenfieldAIProviderRuntimeService, which
 * attaches the Moliboo identity fragment server-side.
 *
 * Honest failure is a feature (§4.6): no companion, no resolvable model,
 * cloud opt-in off, quota exceeded or a provider error all surface as
 * errors or an explicit capability state — never a fabricated answer.
 */
export class InFeedAssistantService {
  private readonly repository: GreenfieldAIRepository
  private readonly preferences: AIAccountPreferencesService
  private readonly runtime: GreenfieldAIProviderRuntimeService
  private readonly genesis: MolibooGenesisService
  private readonly posts: PostRepository
  private readonly comments: CommentService
  private readonly quotas: GreenfieldAIQuotaService
  private registered = false

  constructor(
    private readonly db: ModulaDb,
    private readonly config: AppConfig,
    runtimeOptions: AIProviderRuntimeOptions = {},
  ) {
    this.repository = new GreenfieldAIRepository(db)
    this.preferences = new AIAccountPreferencesService(db)
    this.runtime = new GreenfieldAIProviderRuntimeService(db, config, runtimeOptions)
    this.genesis = new MolibooGenesisService(db)
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.comments = new CommentService(db, config.publicApiUrl)
    this.quotas = new GreenfieldAIQuotaService(db)
  }

  /**
   * Register the three prompts (immutable, if-absent — a prompt change
   * is a version bump, design §4.2) and the §8.2 default limits (only
   * when the module has no limits yet, so operator-set values win).
   * Idempotent; safe to call on every request.
   */
  async ensureRegistered(): Promise<void> {
    if (this.registered) return
    for (const prompt of IN_FEED_PROMPTS) {
      await this.repository.registerPromptIfAbsent({
        promptId: prompt.promptId,
        version: prompt.version,
        owner: IN_FEED_AI_MODULE_ID,
        moduleId: IN_FEED_AI_MODULE_ID,
        purpose: prompt.purpose,
        variables: prompt.variables,
        outputSchema: prompt.outputSchema,
        safetyPolicy: {policyMode: 'account-consent', contextIsUntrustedData: true, providerSelection: 'greenfield-only'},
        lifecycleStatus: 'active',
        promptTemplate: prompt.promptTemplate,
      })
    }
    const existing = await this.db
      .selectFrom('ai_usage_limits')
      .select('limit_id')
      .where('scope_type', '=', 'module')
      .where('scope_id', '=', IN_FEED_AI_MODULE_ID)
      .executeTakeFirst()
    if (!existing) {
      for (const limit of IN_FEED_AI_DEFAULT_LIMITS) {
        await this.quotas.setLimit({
          limitId: limit.limitId,
          scopeType: 'module',
          scopeId: IN_FEED_AI_MODULE_ID,
          limitKind: limit.limitKind,
          unit: limit.unit,
          windowSeconds: limit.windowSeconds,
          limitValue: limit.limitValue,
          enabled: true,
          metadata: {source: 'p16-in-feed-defaults', design: 'P16 §8.2'},
        })
      }
    }
    this.registered = true
  }

  /**
   * The capability check the client runs before rendering any entry
   * point (design §5.3). Reports the honest state: the assistant is
   * available only when the gateway is enabled, the account has a born
   * Moliboo, and a priced model actually resolves under the account's
   * cloud opt-in. It never claims availability it cannot back.
   */
  async capability(accountId: string): Promise<InFeedCapability> {
    const base: InFeedCapability = {
      available: false,
      state: 'gateway-disabled',
      molibooName: null,
      allowRemoteCloud: false,
      providerId: null,
      modelId: null,
      capabilities: [],
    }
    if (!this.config.aiGatewayEnabled) return base
    const identity = await this.genesis.getCompanionIdentityForAccount(accountId).catch(() => null)
    if (!identity) return {...base, state: 'not-born'}
    const molibooName = molibooIdentityForCompanion(identity).name
    base.molibooName = molibooName
    const {preferences, resolved} = await this.resolvePricedModel(accountId)
    base.allowRemoteCloud = preferences.allowRemoteCloud
    if (!resolved) {
      return {
        ...base,
        state: preferences.allowRemoteCloud ? 'no-model-available' : 'cloud-opt-in-required',
      }
    }
    return {
      available: true,
      state: 'ready',
      molibooName,
      allowRemoteCloud: preferences.allowRemoteCloud,
      providerId: resolved.provider.providerId,
      modelId: resolved.model.modelId,
      capabilities: ['summarise-thread', 'ask-about-post', 'caption-help'],
    }
  }

  /**
   * Resolve a model for this account AND require operator pricing on it
   * (design §8.1). Without pricing in the registry row limits, cost is
   * never accrued and the monthly estimated-spend budget cannot bind, so
   * an enabled-but-unpriced model is no model at all on this path: it
   * must never report ready and never execute unmetered. Returns the
   * account preferences alongside so callers can pick the truthful
   * no-model state (no-model-available vs cloud-opt-in-required).
   */
  private async resolvePricedModel(
    accountId: string,
  ): Promise<{preferences: Awaited<ReturnType<AIAccountPreferencesService['getPreferences']>>; resolved: AIModelResolution | null}> {
    const preferences = await this.preferences.getPreferences(accountId)
    let permittedProviderIds: string[] | undefined
    if (!preferences.allowRemoteCloud) {
      permittedProviderIds = (await this.repository.listProviders())
        .filter(provider => isLocalProvider(provider))
        .map(provider => provider.providerId)
    }
    if (preferences.preferredProviderId) {
      permittedProviderIds = permittedProviderIds
        ? permittedProviderIds.filter(id => id === preferences.preferredProviderId)
        : [preferences.preferredProviderId]
    }
    let resolved: AIModelResolution
    try {
      resolved = await this.repository.resolveModel({requiredCapabilities: ['chat'], permittedProviderIds})
    } catch {
      return {preferences, resolved: null}
    }
    if (!parseModelPricing(resolved.model.limits)) return {preferences, resolved: null}
    return {preferences, resolved}
  }

  /**
   * Execution gate matching capability(): a request may only execute
   * when a priced model resolves for the account. Refuses with the same
   * CAPABILITY_DISABLED vocabulary resolveModel and requireCompanion
   * already use, so an unpriced model can never run unmetered.
   */
  private async requirePricedModel(accountId: string): Promise<void> {
    if (!this.config.aiGatewayEnabled) throw moduleError('CAPABILITY_DISABLED', 'Greenfield AI gateway is disabled')
    const {resolved} = await this.resolvePricedModel(accountId)
    if (!resolved) {
      throw moduleError('CAPABILITY_DISABLED', 'No priced AI model is available for the in-feed assistant')
    }
  }

  async summariseThread(input: {accountId: string; postId: string; requestId: string; correlationId: string}): Promise<InFeedSummaryResult> {
    await this.ensureRegistered()
    await this.requireCompanion(input.accountId)
    const {post, replies} = await this.loadVisibleThread(input.accountId, input.postId)
    const context = assembleThreadContext(post, replies)
    if (!post.text.trim() && context.includedReplyCount === 0) {
      // Nothing to summarise yet: refuse gracefully, never invent (§4.6).
      return {status: 'empty', summary: null, replyCount: post.replyCount, includedReplyCount: 0, truncated: false, executionId: null, modelId: null}
    }
    await this.requirePricedModel(input.accountId)
    const result = await this.runtime.executeModuleRequest({
      accountId: input.accountId,
      requestingModuleId: IN_FEED_AI_MODULE_ID,
      requestId: input.requestId,
      correlationId: input.correlationId,
      prompt: {
        promptId: SUMMARISE_THREAD_PROMPT_ID,
        version: '1.0.0',
        variables: {
          replyCount: context.replyCount,
          includedReplyCount: context.includedReplyCount,
          truncated: context.truncated,
        },
      },
      context: {fragments: context.fragments},
      requiredCapabilities: ['chat'],
      manifest: buildInFeedAiManifest(),
      grantedPermissions: [...IN_FEED_AI_GRANTED_PERMISSIONS],
      policyContext: {currentState: 'user-triggered-in-feed-summarise', maxOutputUnits: 400},
      safetyRequirements: {source: 'in-feed-assistant'},
      stream: false,
    })
    if (result.status !== 'completed' || !result.output?.trim()) {
      throw moduleError('SERVER_ERROR', 'The assistant could not produce a summary for this thread')
    }
    return {
      status: 'answered',
      summary: result.output,
      replyCount: context.replyCount,
      includedReplyCount: context.includedReplyCount,
      truncated: context.truncated,
      executionId: result.executionId,
      modelId: result.modelId ?? null,
    }
  }

  async askAboutPost(input: {
    accountId: string
    postId: string
    question: string
    history?: Array<{role: string; content: string}>
    conversationId?: string
    requestId: string
    correlationId: string
  }): Promise<InFeedAnswerResult> {
    await this.ensureRegistered()
    await this.requireCompanion(input.accountId)
    const question = input.question.trim()
    if (!question || question.length > 1_000) throw moduleError('VALIDATION_FAILED', 'A question of at most 1000 characters is required')
    const {post, replies} = await this.loadVisibleThread(input.accountId, input.postId)
    const context = assembleThreadContext(post, replies)
    const historyText = (input.history ?? [])
      .slice(-10)
      .map(turn => `${turn.role === 'assistant' ? 'Moliboo' : 'User'}: ${String(turn.content ?? '').slice(0, 1_000)}`)
      .join('\n')
    await this.requirePricedModel(input.accountId)
    const result = await this.runtime.executeModuleRequest({
      accountId: input.accountId,
      requestingModuleId: IN_FEED_AI_MODULE_ID,
      requestId: input.requestId,
      correlationId: input.correlationId,
      conversationId: input.conversationId,
      prompt: {
        promptId: ASK_ABOUT_POST_PROMPT_ID,
        version: '1.0.0',
        variables: {question, historyText},
      },
      context: {fragments: context.fragments},
      requiredCapabilities: ['chat'],
      manifest: buildInFeedAiManifest(),
      grantedPermissions: [...IN_FEED_AI_GRANTED_PERMISSIONS],
      policyContext: {currentState: 'user-triggered-in-feed-ask', maxOutputUnits: 600},
      safetyRequirements: {source: 'in-feed-assistant'},
      stream: false,
    })
    if (result.status !== 'completed' || !result.output?.trim()) {
      throw moduleError('SERVER_ERROR', 'The assistant could not answer that question')
    }
    return {answer: result.output, executionId: result.executionId, modelId: result.modelId ?? null, truncated: context.truncated}
  }

  async captionHelp(input: {
    accountId: string
    draftText?: string
    mediaKind: string
    altText?: string
    requestId: string
    correlationId: string
  }): Promise<InFeedCaptionResult> {
    await this.ensureRegistered()
    await this.requireCompanion(input.accountId)
    if (!CAPTION_MEDIA_KINDS.has(input.mediaKind)) {
      throw moduleError('VALIDATION_FAILED', 'mediaKind must be one of text, photo, video, reel, story')
    }
    const captionPrompt = IN_FEED_PROMPTS.find(prompt => prompt.promptId === CAPTION_HELP_PROMPT_ID)!
    await this.requirePricedModel(input.accountId)
    const result = await this.runtime.executeModuleRequest({
      accountId: input.accountId,
      requestingModuleId: IN_FEED_AI_MODULE_ID,
      requestId: input.requestId,
      correlationId: input.correlationId,
      prompt: {
        promptId: CAPTION_HELP_PROMPT_ID,
        version: '1.0.0',
        variables: {
          draftText: (input.draftText ?? '').slice(0, 2_000),
          mediaKind: input.mediaKind,
          altText: (input.altText ?? '').slice(0, 500),
        },
      },
      requiredCapabilities: ['chat'],
      responseSchema: captionPrompt.outputSchema,
      manifest: buildInFeedAiManifest(),
      grantedPermissions: [...IN_FEED_AI_GRANTED_PERMISSIONS],
      policyContext: {currentState: 'user-triggered-in-feed-caption-help', maxOutputUnits: 600},
      safetyRequirements: {source: 'in-feed-assistant'},
      stream: false,
    })
    const options = Array.isArray(result.structured?.options)
      ? (result.structured!.options as Array<Record<string, unknown>>)
        .filter(option => typeof option?.text === 'string' && (option.text as string).trim().length > 0)
        .map(option => ({tone: typeof option.tone === 'string' ? option.tone : 'plain', text: option.text as string}))
      : []
    if (result.status !== 'completed' || options.length === 0) {
      throw moduleError('SERVER_ERROR', 'The assistant could not draft caption options')
    }
    const hashtags = Array.isArray(result.structured?.hashtags)
      ? (result.structured!.hashtags as unknown[]).filter((tag): tag is string => typeof tag === 'string')
      : []
    return {options, hashtags, executionId: result.executionId, modelId: result.modelId ?? null}
  }

  /**
   * The assistant IS the user's Moliboo (design §0, §4.5.7): with no
   * born companion there is no assistant, and the surface must show the
   * Genesis entry instead of a generic answer.
   */
  private async requireCompanion(accountId: string): Promise<GenesisCompanionIdentity> {
    const identity = await this.genesis.getCompanionIdentityForAccount(accountId).catch(() => null)
    if (!identity) {
      throw moduleError('CAPABILITY_DISABLED', 'No Moliboo has been born for this account yet (notBorn)')
    }
    return identity
  }

  /**
   * Load a post and its replies strictly through the policy-checked
   * repositories: PostRepository.getById returns null when the post is
   * missing OR the viewer may not read it, and CommentService applies
   * the comment.list policy. A user can therefore never summarise or
   * ask about content they cannot already see (design §3, §6.1).
   */
  private async loadVisibleThread(accountId: string, postId: string) {
    const actorId = await this.actorIdForAccount(accountId)
    const post = actorId ? await this.posts.getById(postId, actorId) : null
    if (!post) throw moduleError('NOT_FOUND', 'Post not found or not visible to you')
    let replies: ThreadReplyInput[] = []
    try {
      const comments = await this.comments.listComments(actorId, postId)
      replies = comments.map(comment => {
        const row = comment as {
          author?: {handle?: string} | null
          text?: string
          created_at?: Date
          reactions?: Array<{count: number}>
        }
        return {
          authorHandle: row.author?.handle ?? 'unknown',
          text: row.text ?? '',
          createdAt: row.created_at ? new Date(row.created_at) : new Date(),
          reactionCount: (row.reactions ?? []).reduce((sum, reaction) => sum + (reaction.count ?? 0), 0),
        }
      })
    } catch {
      // Comments not listable for this viewer: summarise the post alone
      // rather than failing a request the post itself allows.
      replies = []
    }
    return {
      post: {
        id: post.id,
        authorHandle: post.author.handle,
        text: post.text ?? '',
        audience: post.audience ?? 'public',
        replyCount: post.replyCount,
        reactionCount: post.reactionCount ?? post.likeCount ?? 0,
      },
      replies,
    }
  }

  private async actorIdForAccount(accountId: string): Promise<string | null> {
    const row = await this.db.selectFrom('actors').select('id').where('account_id', '=', accountId).orderBy('created_at', 'asc').executeTakeFirst()
    return row?.id ?? null
  }
}
