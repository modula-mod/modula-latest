import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig, type AppConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {MolibooGenesisService} from '../src/domains/moliboo-genesis/service.js'
import {AIAccountPreferencesService} from '../src/ai/account-preferences.js'
import {
  CAPTION_HELP_PROMPT_ID,
  IN_FEED_AI_DEFAULT_LIMITS,
  IN_FEED_PROMPTS,
  SUMMARISE_THREAD_PROMPT_ID,
  ASK_ABOUT_POST_PROMPT_ID,
  assembleThreadContext,
  buildInFeedAiManifest,
  classificationForAudience,
} from '../src/ai/in-feed-assistant.js'
import {InFeedAssistantService} from '../src/ai/in-feed-assistant-service.js'
import {GreenfieldAIRepository} from '../src/ai/repository.js'
import {GreenfieldAIQuotaService} from '../src/ai/quota-service.js'
import {GreenfieldAIProviderAdapterRegistry} from '../src/ai/providers/registry.js'
import type {GreenfieldAIProviderAdapter, ProviderExecutionResult} from '../src/ai/providers/contract.js'

class CaptionStubAdapter implements GreenfieldAIProviderAdapter {
  readonly providerId = 'provider:development-mock'

  async discoverModels() {
    return [{
      modelId: 'greenfield.mock.deterministic',
      providerModelId: 'mock-deterministic-v1',
      displayName: 'Deterministic Mock Model',
      capabilities: ['chat', 'streaming', 'structured-output'] as never,
      supportsStreaming: true,
      supportsStructuredOutputs: true,
      enabledByDefault: true,
    }]
  }

  async execute(): Promise<ProviderExecutionResult> {
    const structured = {
      options: [
        {tone: 'plain', text: 'Sunset over the harbour tonight.'},
        {tone: 'warm', text: 'Golden hour over the harbour with my favourite people.'},
        {tone: 'playful', text: 'The harbour called; it wants its sunset back.'},
      ],
      hashtags: ['harbour'],
    }
    return {
      providerRequestId: 'stub-caption-1',
      outputText: JSON.stringify(structured),
      structuredOutput: structured,
      usage: {inputTokens: 10, outputTokens: 20, providerCostMinorUnits: 0, currency: 'USD'},
      responseMetadata: {providerMode: 'test-stub'},
    }
  }

  async *stream(): AsyncIterable<never> {
    return
  }
}

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('P16 in-feed assistant definitions', () => {
  it('registers exactly the three v1 prompts, versioned, with their design variables', () => {
    expect(IN_FEED_PROMPTS.map(prompt => prompt.promptId)).toEqual([
      SUMMARISE_THREAD_PROMPT_ID,
      ASK_ABOUT_POST_PROMPT_ID,
      CAPTION_HELP_PROMPT_ID,
    ])
    for (const prompt of IN_FEED_PROMPTS) {
      expect(prompt.version).toBe('1.0.0')
      for (const variable of prompt.variables) {
        expect(prompt.promptTemplate).toContain('{{' + variable + '}}')
      }
    }
    const caption = IN_FEED_PROMPTS.find(prompt => prompt.promptId === CAPTION_HELP_PROMPT_ID)!
    expect(caption.outputSchema.required).toContain('options')
  })

  it('seeds the design §8.2 default limits for the in-feed module', () => {
    const byKind = new Map(IN_FEED_AI_DEFAULT_LIMITS.map(limit => [limit.limitKind, limit]))
    expect(byKind.get('requests-per-minute')?.limitValue).toBe(10)
    expect(byKind.get('daily-input-units')?.limitValue).toBe(100_000)
    expect(byKind.get('daily-output-units')?.limitValue).toBe(20_000)
    expect(byKind.get('single-request-size')?.limitValue).toBe(8_000)
    expect(byKind.get('estimated-spend')?.limitValue).toBe(500)
  })

  it('builds a manifest declaring the gateway features and capabilities it uses', () => {
    const manifest = buildInFeedAiManifest()
    expect(manifest.moduleId).toBe('module:in-feed-ai')
    expect(manifest.ai?.features).toContain('chat')
    expect(manifest.ai?.requiredCapabilities).toEqual(expect.arrayContaining(['chat', 'streaming', 'structured-output']))
    expect(manifest.integrity.manifestSha256).toHaveLength(64)
  })

  it('maps context classification from the post audience', () => {
    expect(classificationForAudience('public')).toBe('public')
    expect(classificationForAudience('followers')).toBe('private')
    expect(classificationForAudience('private')).toBe('private')
  })

  it('caps thread context at 50 replies and reports truncation honestly', () => {
    const replies = Array.from({length: 80}, (_, index) => ({
      authorHandle: 'user' + index,
      text: 'reply number ' + index,
      createdAt: new Date(1_700_000_000_000 + index * 1_000),
      reactionCount: index,
    }))
    const assembled = assembleThreadContext(
      {id: 'post-1', authorHandle: 'author', text: 'a post about testing', audience: 'public', replyCount: 80, reactionCount: 3},
      replies,
    )
    expect(assembled.includedReplyCount).toBeLessThanOrEqual(50)
    expect(assembled.truncated).toBe(true)
    expect(assembled.replyCount).toBe(80)
    expect(assembled.fragments[0]?.classification).toBe('public')
    // Most-reacted replies win the cap: reply 79 must be present, reply 0 need not be.
    expect(assembled.fragments[1]?.content).toContain('reply number 79')
  })

  it('does not truncate a short thread', () => {
    const assembled = assembleThreadContext(
      {id: 'post-2', authorHandle: 'author', text: 'short post', audience: 'followers', replyCount: 1, reactionCount: 0},
      [{authorHandle: 'friend', text: 'one reply', createdAt: new Date(), reactionCount: 0}],
    )
    expect(assembled.truncated).toBe(false)
    expect(assembled.includedReplyCount).toBe(1)
    expect(assembled.fragments[0]?.classification).toBe('private')
  })
})

describeIfDb('P16 in-feed assistant service', () => {
  let db: ModulaDb
  let config: AppConfig
  let service: InFeedAssistantService
  let genesis: MolibooGenesisService
  let preferences: AIAccountPreferencesService
  const suffix = randomUUID().slice(0, 8)
  const askerAccount = 'p16-asker-' + suffix
  const askerActor = 'actor-' + askerAccount
  const authorAccount = 'p16-author-' + suffix
  const authorActor = 'actor-' + authorAccount
  const noCompanionAccount = 'p16-noborn-' + suffix
  const noCompanionActor = 'actor-' + noCompanionAccount
  const limitedAccount = 'p16-limited-' + suffix
  const limitedActor = 'actor-' + limitedAccount
  const publicPostId = 'p16-post-public-' + suffix
  const followersPostId = 'p16-post-followers-' + suffix

  beforeAll(async () => {
    configureTestEnv()
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    config = loadConfig()
    service = new InFeedAssistantService(db, config)
    genesis = new MolibooGenesisService(db)
    preferences = new AIAccountPreferencesService(db)
    const repository = new GreenfieldAIRepository(db)
    await seedAccount(db, askerAccount, askerActor, 'p16ask' + suffix)
    await seedAccount(db, authorAccount, authorActor, 'p16auth' + suffix)
    await seedAccount(db, noCompanionAccount, noCompanionActor, 'p16nb' + suffix)
    await seedAccount(db, limitedAccount, limitedActor, 'p16lim' + suffix)
    await repository.upsertProvider({
      providerId: 'provider:development-mock',
      kind: 'local',
      displayName: 'Development mock',
      status: 'available',
      configurationMode: 'development-mock',
      capabilities: ['chat', 'streaming', 'structured-output'],
    })
    await repository.upsertModel({
      modelId: 'greenfield.mock.deterministic',
      providerId: 'provider:development-mock',
      providerKind: 'local',
      providerModelId: 'mock-deterministic-v1',
      displayName: 'Deterministic Mock Model',
      capabilities: ['chat', 'streaming', 'structured-output'],
      availability: 'available',
      lifecycleStatus: 'active',
      enabled: true,
      limits: {inputPricePerMillionMinorUnits: 500, outputPricePerMillionMinorUnits: 1500, currency: 'USD'},
    })
    await genesis.ensureGenesisForAccount(askerAccount)
    await genesis.ensureGenesisForAccount(limitedAccount)
    await seedPost(db, publicPostId, authorActor, 'public', 'A public thread about modular software design and why small pieces compose better.')
    await seedPost(db, followersPostId, authorActor, 'followers', 'A followers-only note that the asker must not be able to summarise.')
    await seedComment(db, 'p16-comment-1-' + suffix, publicPostId, authorActor, 'I agree, composition beats monoliths every time.')
    await seedComment(db, 'p16-comment-2-' + suffix, publicPostId, askerActor, 'Counterpoint: sometimes a monolith ships faster.')
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('reports not-born capability honestly for an account with no companion', async () => {
    const capability = await service.capability(noCompanionAccount)
    expect(capability.available).toBe(false)
    expect(capability.state).toBe('not-born')
    expect(capability.molibooName).toBeNull()
  })

  it('refuses to answer for an account with no companion instead of fabricating', async () => {
    await expect(service.summariseThread({
      accountId: noCompanionAccount,
      postId: publicPostId,
      requestId: 'p16-req-noborn-' + suffix,
      correlationId: 'p16-req-noborn-' + suffix,
    })).rejects.toMatchObject({code: 'CAPABILITY_DISABLED'})
  })

  it('reports ready capability with the Moliboo name once born and a local model resolves', async () => {
    const capability = await service.capability(askerAccount)
    expect(capability.available).toBe(true)
    expect(capability.state).toBe('ready')
    expect(capability.molibooName).toBe('Moliboo')
    expect(capability.modelId).toBe('greenfield.mock.deterministic')
  })

  it('summarises a public thread through the real gateway path', async () => {
    const result = await service.summariseThread({
      accountId: askerAccount,
      postId: publicPostId,
      requestId: 'p16-req-sum-' + suffix,
      correlationId: 'p16-req-sum-' + suffix,
    })
    expect(result.status).toBe('answered')
    expect(result.summary).toContain('mock:module:in-feed-ai')
    expect(result.includedReplyCount).toBe(2)
    expect(result.truncated).toBe(false)
    expect(result.executionId).toBeTruthy()
  })

  it('does not share summaries across users: each asker gets their own execution (§4.4)', async () => {
    const first = await service.summariseThread({
      accountId: askerAccount,
      postId: publicPostId,
      requestId: 'p16-req-sum-a-' + suffix,
      correlationId: 'p16-req-sum-a-' + suffix,
    })
    const second = await service.summariseThread({
      accountId: limitedAccount,
      postId: publicPostId,
      requestId: 'p16-req-sum-b-' + suffix,
      correlationId: 'p16-req-sum-b-' + suffix,
    })
    expect(first.executionId).toBeTruthy()
    expect(second.executionId).toBeTruthy()
    expect(first.executionId).not.toBe(second.executionId)
  })

  it('cannot summarise a followers-only post the asker cannot see', async () => {
    await expect(service.summariseThread({
      accountId: askerAccount,
      postId: followersPostId,
      requestId: 'p16-req-hidden-' + suffix,
      correlationId: 'p16-req-hidden-' + suffix,
    })).rejects.toMatchObject({code: 'NOT_FOUND'})
  })

  it('answers a question about a post through the gateway', async () => {
    const result = await service.askAboutPost({
      accountId: askerAccount,
      postId: publicPostId,
      question: 'What is this thread about?',
      requestId: 'p16-req-ask-' + suffix,
      correlationId: 'p16-req-ask-' + suffix,
    })
    expect(result.answer).toContain('mock:module:in-feed-ai')
    expect(result.executionId).toBeTruthy()
  })

  it('drafts caption options as structured output and never posts them', async () => {
    // The deterministic mock generates an empty options array for any
    // schema, so the positive path uses a stub adapter that returns a
    // real structured payload through the same gateway runtime.
    const registry = new GreenfieldAIProviderAdapterRegistry()
    registry.register(new CaptionStubAdapter())
    const captionService = new InFeedAssistantService(db, config, {adapterRegistry: registry})
    const result = await captionService.captionHelp({
      accountId: askerAccount,
      draftText: 'Sunset over the harbour tonight',
      mediaKind: 'photo',
      requestId: 'p16-req-cap-' + suffix,
      correlationId: 'p16-req-cap-' + suffix,
    })
    expect(result.options).toHaveLength(3)
    expect(result.options[0]?.text.length).toBeGreaterThan(0)
    expect(result.hashtags).toEqual(['harbour'])
  })

  it('refuses to fabricate caption options when the model returns none', async () => {
    await expect(service.captionHelp({
      accountId: askerAccount,
      draftText: 'Sunset over the harbour tonight',
      mediaKind: 'photo',
      requestId: 'p16-req-cap-empty-' + suffix,
      correlationId: 'p16-req-cap-empty-' + suffix,
    })).rejects.toMatchObject({code: 'SERVER_ERROR'})
  })

  it('enforces the per-account rate limit through the existing quota preflight', async () => {
    const quotas = new GreenfieldAIQuotaService(db)
    await quotas.setLimit({
      limitId: 'ai-limit-p16-test:' + limitedAccount,
      scopeType: 'account',
      scopeId: limitedAccount,
      limitKind: 'requests-per-minute',
      unit: 'request',
      windowSeconds: 60,
      limitValue: 1,
      enabled: true,
      metadata: {source: 'p16-test'},
    })
    // Limit is 1 request per minute: the first call passes, the second
    // call in the same minute must be refused by the quota preflight.
    const first = await service.summariseThread({
      accountId: limitedAccount,
      postId: publicPostId,
      requestId: 'p16-req-limited-1-' + suffix,
      correlationId: 'p16-req-limited-1-' + suffix,
    })
    expect(first.status).toBe('answered')
    await expect(service.summariseThread({
      accountId: limitedAccount,
      postId: publicPostId,
      requestId: 'p16-req-limited-2-' + suffix,
      correlationId: 'p16-req-limited-2-' + suffix,
    })).rejects.toMatchObject({code: 'AI_QUOTA_EXCEEDED'})
  })

  it('reports cloud-opt-in-required when only a cloud model could answer and the account has not opted in', async () => {
    const repository = new GreenfieldAIRepository(db)
    await repository.upsertProvider({
      providerId: 'provider:p16-cloud-' + suffix,
      kind: 'openai',
      displayName: 'P16 cloud test provider',
      status: 'available',
      configurationMode: 'server-managed',
      capabilities: ['chat'],
    })
    await preferences.setPreferences({
      accountId: limitedAccount,
      allowRemoteCloud: false,
      preferredProviderId: 'provider:p16-cloud-' + suffix,
      requestId: 'p16-pref-' + suffix,
    })
    const capability = await service.capability(limitedAccount)
    expect(capability.available).toBe(false)
    expect(capability.state).toBe('cloud-opt-in-required')
  })

  it('reports no-model-available for an enabled, available but unpriced model and refuses execution', async () => {
    const repository = new GreenfieldAIRepository(db)
    const unpricedAccount = 'p16-unpriced-' + suffix
    const unpricedActor = 'actor-' + unpricedAccount
    await seedAccount(db, unpricedAccount, unpricedActor, 'p16unp' + suffix)
    await genesis.ensureGenesisForAccount(unpricedAccount)
    await repository.upsertProvider({
      providerId: 'provider:p16-unpriced-' + suffix,
      kind: 'local',
      displayName: 'P16 unpriced test provider',
      status: 'available',
      configurationMode: 'local',
      capabilities: ['chat', 'streaming', 'structured-output'],
    })
    await repository.upsertModel({
      modelId: 'greenfield.mock.unpriced-' + suffix,
      providerId: 'provider:p16-unpriced-' + suffix,
      providerKind: 'local',
      providerModelId: 'mock-unpriced-v1',
      displayName: 'Unpriced Mock Model',
      capabilities: ['chat', 'streaming', 'structured-output'],
      availability: 'available',
      lifecycleStatus: 'active',
      enabled: true,
    })
    await preferences.setPreferences({
      accountId: unpricedAccount,
      allowRemoteCloud: true,
      preferredProviderId: 'provider:p16-unpriced-' + suffix,
      requestId: 'p16-pref-unpriced-' + suffix,
    })
    const capability = await service.capability(unpricedAccount)
    expect(capability.available).toBe(false)
    expect(capability.state).toBe('no-model-available')
    expect(capability.modelId).toBeNull()
    await expect(service.summariseThread({
      accountId: unpricedAccount,
      postId: publicPostId,
      requestId: 'p16-req-unpriced-' + suffix,
      correlationId: 'p16-req-unpriced-' + suffix,
    })).rejects.toMatchObject({code: 'CAPABILITY_DISABLED'})
  })
})

function configureTestEnv(): void {
  process.env.NODE_ENV = 'test'
  process.env.MODULA_ENVIRONMENT = 'development'
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4031'
  process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4031'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.GREENFIELD_AI_GATEWAY_ENABLED = 'true'
}

async function seedAccount(db: ModulaDb, accountId: string, actorId: string, handle: string): Promise<void> {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({
    account_id: accountId,
    primary_handle: handle,
    status: 'active',
    created_at: now,
    updated_at: now,
  }).execute()
  await db.insertInto('actors').values({
    id: actorId,
    account_id: accountId,
    kind: 'person',
    created_at: now,
    updated_at: now,
    deleted_at: null,
    version: 1,
  }).execute()
  await db.insertInto('profiles').values({
    id: 'profile-' + actorId,
    actor_id: actorId,
    handle,
    display_name: 'P16 Test',
    kind: 'person',
    bio: '',
    avatar_url: null,
    cover_url: null,
    cover_colour: null,
    pronouns: null,
    location_label: null,
    location_visibility: null,
    website_label: null,
    website_url: null,
    website_domain: null,
    website_visibility: null,
    focus_status_id: 'available',
    focus_status_label: 'Available',
    focus_status_message: '',
    focus_status_updated_at: now,
    visibility: 'public',
    module_count: 0,
    featured_module_ids: [],
    identity_claims: {},
    joined_at: now,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    version: 1,
  } as never).execute()
}

async function seedPost(db: ModulaDb, postId: string, authorActorId: string, audience: 'public' | 'followers', text: string): Promise<void> {
  const now = new Date()
  await db.insertInto('posts').values({
    id: postId,
    author_actor_id: authorActorId,
    kind: 'text',
    text,
    feed: 'forYou',
    audience,
    reply_permission: 'everyone',
    idempotency_key: null,
    link_domain: null,
    link_title: null,
    link_description: null,
    link_image: null,
    module_name: null,
    module_action_label: null,
    module_status: null,
    glow_colour: null,
    like_count: 0,
    reaction_count: 0,
    quote_count: 0,
    reply_count: 0,
    repost_count: 0,
    community_id: null,
    community_moderation_state: null,
    community_featured_at: null,
    edited_at: null,
    edit_count: 0,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    version: 1,
  } as never).execute()
}

async function seedComment(db: ModulaDb, commentId: string, postId: string, authorActorId: string, text: string): Promise<void> {
  const now = new Date()
  await db.insertInto('greenfield_comments').values({
    comment_id: commentId,
    post_id: postId,
    author_actor_id: authorActorId,
    parent_comment_id: null,
    root_comment_id: null,
    text,
    depth: 0,
    reply_count: 0,
    version: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    deletion_kind: null,
  } as never).execute()
}
