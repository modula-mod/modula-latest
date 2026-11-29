import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {uuidv7} from '../src/lib/uuidv7.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4024',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4024',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  }
}

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

describeIfDb('Daily digest', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']

  async function latestMailCode(accountId: string, templateId: string): Promise<string> {
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(['text_body'])
      .where('recipient_account_id', '=', accountId)
      .where('template_id', '=', templateId)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    const match = String(row.text_body).match(/\b\d{6,8}\b/)
    if (!match) throw new Error(`No OTP code found for ${templateId}`)
    return match[0]
  }

  async function createVerifiedAccount(prefix: string) {
    const suffix = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20)
    const email = `${suffix}@example.com`
    const handle = (`g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`).slice(0, 20)
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: `${prefix} User`, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const accountId = register.json().data.accountId
    const verificationCode = await latestMailCode(accountId, 'verification-code')
    const verify = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {challengeId: register.json().data.verificationChallengeId, code: verificationCode},
    })
    expect(verify.statusCode).toBe(200)
    const login = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(login.statusCode).toBe(200)
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    return {accountId, email, handle, accessToken: login.json().data.accessToken as string, actorId: actor.id}
  }

  async function createPost(authorActorId: string, text: string) {
    const id = uuidv7()
    await db.insertInto('posts').values({
      id,
      author_actor_id: authorActorId,
      kind: 'text',
      text,
      feed: 'following',
      audience: 'public',
      reply_permission: 'everyone',
    }).execute()
    return id
  }

  async function seedModuleUpdate(accountId: string) {
    const moduleId = `digest-test-module-${randomUUID().slice(0, 8)}`
    const publisherId = `digest-test-publisher-${randomUUID().slice(0, 8)}`
    const extensionId = uuidv7()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId,
      display_name: 'Digest Test Publisher',
      status: 'verified',
      trust_level: 'verifiedPublisher',
    }).execute()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId,
      slug: moduleId,
      publisher_account_id: null,
      status: 'published',
    }).execute()
    const versions: Array<{extensionVersionId: string; moduleVersionId: string; releaseId: string; version: string; publishedAt: Date}> = []
    for (const [version, publishedAt] of [['1.0.0', new Date(Date.now() - 48 * 60 * 60 * 1000)], ['1.1.0', new Date()]] as Array<[string, Date]>) {
      const extensionVersionId = uuidv7()
      const moduleVersionId = uuidv7()
      const releaseId = uuidv7()
      await db.insertInto('greenfield_extension_versions').values({
        extension_version_id: extensionVersionId,
        extension_id: extensionId,
        version,
        manifest: jsonb({moduleId, version}),
        status: 'published',
      }).execute()
      await db.insertInto('greenfield_module_versions').values({
        module_version_id: moduleVersionId,
        extension_version_id: extensionVersionId,
        module_id: moduleId,
        version,
        publisher_id: publisherId,
        manifest: jsonb({moduleId, version}),
        status: 'published',
      }).execute()
      await db.insertInto('greenfield_module_releases').values({
        release_id: releaseId,
        module_version_id: moduleVersionId,
        extension_id: extensionId,
        extension_version_id: extensionVersionId,
        module_id: moduleId,
        version,
        publisher_id: publisherId,
        release_state: 'published',
        source_repository: 'https://example.com/digest-test',
        source_commit: 'a'.repeat(40),
        manifest_path: 'modula.json',
        manifest_sha256: 'b'.repeat(64),
        compatibility: jsonb({}),
        license_status: 'verified',
        trust_level: 'verifiedPublisher',
        published_at: publishedAt,
      }).execute()
      versions.push({extensionVersionId, moduleVersionId, releaseId, version, publishedAt})
    }
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: uuidv7(),
      extension_version_id: versions[0]!.extensionVersionId,
      account_id: accountId,
      status: 'active',
      config: jsonb({}),
    }).execute()
    return {moduleId, installedVersion: '1.0.0', newVersion: '1.1.0'}
  }

  async function getDigest(accessToken: string | undefined, query = '') {
    return app.inject({
      method: 'GET',
      url: `/v1/me/digest/daily${query}`,
      headers: accessToken ? {authorization: `Bearer ${accessToken}`} : {},
    })
  }

  let owner: Awaited<ReturnType<typeof createVerifiedAccount>>
  let other: Awaited<ReturnType<typeof createVerifiedAccount>>
  let moduleFixture: {moduleId: string; installedVersion: string; newVersion: string}

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4024'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4024'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()

    owner = await createVerifiedAccount('digest-owner-')
    other = await createVerifiedAccount('digest-other-')

    // The other account posts mentioning the owner, and replies to the
    // owner's post. Both are the owner's digest items — and nobody else's.
    const ownerPostId = await createPost(owner.actorId, 'Morning notes from the owner')
    const mentionPostId = await createPost(other.actorId, `Hello @${owner.handle}, good morning`)
    await db.insertInto('greenfield_mentions').values({
      mention_id: randomUUID(),
      source_type: 'post',
      source_id: mentionPostId,
      mentioned_account_id: owner.accountId,
      mentioned_actor_id: owner.actorId,
      handle_at_mention: owner.handle,
      created_at: new Date(),
    }).execute()
    await db.insertInto('greenfield_comments').values({
      comment_id: uuidv7(),
      post_id: ownerPostId,
      author_actor_id: other.actorId,
      parent_comment_id: null,
      root_comment_id: null,
      text: 'Great notes, thanks for sharing',
      depth: 0,
    }).execute()

    moduleFixture = await seedModuleUpdate(owner.accountId)
  }, 180_000)

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('returns the owner day so far: mention, reply, module update, Moliboo birth', async () => {
    const res = await getDigest(owner.accessToken)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.date).toBe(new Date().toISOString().slice(0, 10))
    expect(data.counts).toEqual({mentions: 1, replies: 1, moduleUpdates: 1, molibooEvents: 2})
    expect(data.mentions).toHaveLength(1)
    expect(data.mentions[0].sourceType).toBe('post')
    expect(data.mentions[0].authorHandle).toBe(other.handle)
    expect(data.mentions[0].excerpt).toContain(`@${owner.handle}`)
    expect(data.replies).toHaveLength(1)
    expect(data.replies[0].replyTo).toBe('post')
    expect(data.replies[0].authorHandle).toBe(other.handle)
    expect(data.replies[0].excerpt).toBe('Great notes, thanks for sharing')
    expect(data.moduleUpdates).toHaveLength(1)
    expect(data.moduleUpdates[0].moduleId).toBe(moduleFixture.moduleId)
    expect(data.moduleUpdates[0].installedVersion).toBe('1.0.0')
    expect(data.moduleUpdates[0].version).toBe('1.1.0')
    // The owner's companion was born at registration today, and its
    // certificate was issued at the same moment.
    expect(data.molibooEvents.map((event: any) => event.type).sort()).toEqual(['born', 'certificateIssued'])
    for (const event of data.molibooEvents) expect(event.registryId).toMatch(/^MLB-GEN-/)
  })

  it('keeps another account activity invisible (account scoping)', async () => {
    const res = await getDigest(other.accessToken)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.mentions).toEqual([])
    expect(data.replies).toEqual([])
    expect(data.moduleUpdates).toEqual([])
    expect(data.counts.mentions).toBe(0)
    expect(data.counts.replies).toBe(0)
    expect(data.counts.moduleUpdates).toBe(0)
    // The other account's own Moliboo birth is its own data, and is visible.
    expect(data.molibooEvents.map((event: any) => event.type).sort()).toEqual(['born', 'certificateIssued'])
    const ownerDigest = (await getDigest(owner.accessToken)).json().data
    const ownerRegistryIds = new Set(ownerDigest.molibooEvents.map((event: any) => event.registryId))
    for (const event of data.molibooEvents) expect(ownerRegistryIds.has(event.registryId)).toBe(false)
  })

  it('returns an empty day for a past date', async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const res = await getDigest(owner.accessToken, `?date=${yesterday}`)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.date).toBe(yesterday)
    expect(data.counts).toEqual({mentions: 0, replies: 0, moduleUpdates: 0, molibooEvents: 0})
    expect(data.mentions).toEqual([])
    expect(data.replies).toEqual([])
    expect(data.moduleUpdates).toEqual([])
    expect(data.molibooEvents).toEqual([])
  })

  it('rejects unauthenticated requests', async () => {
    const res = await getDigest(undefined)
    expect(res.statusCode).toBe(401)
  })

  it('rejects a malformed or future date', async () => {
    const malformed = await getDigest(owner.accessToken, '?date=not-a-date')
    expect(malformed.statusCode).toBe(400)
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const future = await getDigest(owner.accessToken, `?date=${tomorrow}`)
    expect(future.statusCode).toBe(400)
  })
})
