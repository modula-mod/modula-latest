import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {uuidv7} from '../src/lib/uuidv7.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

describeIfDb('Account data export', () => {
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

  async function seedModuleInstallation(accountId: string) {
    const moduleId = `export-test-module-${randomUUID().slice(0, 8)}`
    const publisherId = `export-test-publisher-${randomUUID().slice(0, 8)}`
    const extensionId = uuidv7()
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId,
      display_name: 'Export Test Publisher',
      status: 'verified',
      trust_level: 'verifiedPublisher',
    }).execute()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId,
      slug: moduleId,
      publisher_account_id: null,
      status: 'published',
    }).execute()
    const extensionVersionId = uuidv7()
    const moduleVersionId = uuidv7()
    await db.insertInto('greenfield_extension_versions').values({
      extension_version_id: extensionVersionId,
      extension_id: extensionId,
      version: '1.0.0',
      manifest: jsonb({moduleId, version: '1.0.0'}),
      status: 'published',
    }).execute()
    await db.insertInto('greenfield_module_versions').values({
      module_version_id: moduleVersionId,
      extension_version_id: extensionVersionId,
      module_id: moduleId,
      version: '1.0.0',
      publisher_id: publisherId,
      manifest: jsonb({moduleId, version: '1.0.0'}),
      status: 'published',
    }).execute()
    await db.insertInto('greenfield_module_releases').values({
      release_id: uuidv7(),
      module_version_id: moduleVersionId,
      extension_id: extensionId,
      extension_version_id: extensionVersionId,
      module_id: moduleId,
      version: '1.0.0',
      publisher_id: publisherId,
      release_state: 'published',
      source_repository: 'https://example.com/export-test',
      source_commit: 'a'.repeat(40),
      manifest_path: 'modula.json',
      manifest_sha256: 'b'.repeat(64),
      compatibility: jsonb({}),
      license_status: 'verified',
      trust_level: 'verifiedPublisher',
      published_at: new Date(),
    }).execute()
    const installationId = uuidv7()
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: installationId,
      extension_version_id: extensionVersionId,
      account_id: accountId,
      status: 'active',
      config: jsonb({someSecret: 'must-never-appear-in-export'}),
    }).execute()
    // A module setting with a secret ref: values are exported, secret_refs are not.
    await db.insertInto('greenfield_module_installation_settings').values({
      settings_id: uuidv7(),
      installation_id: installationId,
      module_id: moduleId,
      scope: 'installation',
      schema_version: 1,
      values: jsonb({theme: 'dark'}),
      secret_refs: jsonb({apiKey: 'secret-ref-must-never-appear'}),
      version: 1,
      updated_by: null,
    }).execute()
    return {moduleId, installationId}
  }

  async function seedConversation(ownerActorId: string, otherActorId: string) {
    const conversationId = uuidv7()
    const now = new Date()
    await db.insertInto('greenfield_conversations').values({
      conversation_id: conversationId,
      kind: 'direct',
      subject: null,
      title: null,
      description: null,
      created_by_actor_id: ownerActorId,
      created_at: now,
      updated_at: now,
      last_message_at: now,
    }).execute()
    for (const actorId of [ownerActorId, otherActorId]) {
      await db.insertInto('greenfield_conversation_members').values({
        conversation_id: conversationId,
        actor_id: actorId,
        state: 'active',
        last_read_at: null,
        joined_at: now,
        updated_at: now,
        muted_until: null,
        archived_at: null,
        typing_at: null,
      }).execute()
    }
    const messageId = uuidv7()
    await db.insertInto('greenfield_conversation_messages').values({
      message_id: messageId,
      conversation_id: conversationId,
      sender_actor_id: ownerActorId,
      subject: 'Secret subject must not leak',
      body: 'Secret body text must never appear in an export',
      created_at: now,
      reply_to_message_id: null,
      edited_at: null,
      deleted_at: null,
    }).execute()
    return {conversationId, messageId}
  }

  async function getExport(accessToken: string | undefined) {
    return app.inject({
      method: 'GET',
      url: '/v1/me/export',
      headers: accessToken ? {authorization: `Bearer ${accessToken}`} : {},
    })
  }

  let owner: Awaited<ReturnType<typeof createVerifiedAccount>>
  let other: Awaited<ReturnType<typeof createVerifiedAccount>>
  let stranger: Awaited<ReturnType<typeof createVerifiedAccount>>
  let ownerPostId: string
  let otherPostId: string
  let moduleFixture: {moduleId: string; installationId: string}
  let conversation: {conversationId: string; messageId: string}

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4025'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4025'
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

    owner = await createVerifiedAccount('export-owner-')
    other = await createVerifiedAccount('export-other-')
    stranger = await createVerifiedAccount('export-stranger-')

    ownerPostId = await createPost(owner.actorId, 'Owner export post')
    otherPostId = await createPost(other.actorId, 'Other export post')
    await db.insertInto('greenfield_comments').values({
      comment_id: uuidv7(),
      post_id: otherPostId,
      author_actor_id: owner.actorId,
      parent_comment_id: null,
      root_comment_id: null,
      text: 'Owner comment on other post',
      depth: 0,
    }).execute()
    await db.insertInto('post_likes').values({
      id: uuidv7(),
      actor_id: owner.actorId,
      post_id: otherPostId,
    }).execute()
    await db.insertInto('post_saves').values({
      id: uuidv7(),
      actor_id: owner.actorId,
      post_id: otherPostId,
    }).execute()
    await db.insertInto('follows').values({
      id: uuidv7(),
      follower_actor_id: owner.actorId,
      followed_actor_id: other.actorId,
    }).execute()
    await db.insertInto('greenfield_mentions').values({
      mention_id: randomUUID(),
      source_type: 'post',
      source_id: otherPostId,
      mentioned_account_id: owner.accountId,
      mentioned_actor_id: owner.actorId,
      handle_at_mention: owner.handle,
      created_at: new Date(),
    }).execute()

    moduleFixture = await seedModuleInstallation(owner.accountId)
    conversation = await seedConversation(owner.actorId, other.actorId)
    await stepUpAccount(owner.accountId)
    await stepUpAccount(other.accountId)
    await stepUpAccount(stranger.accountId)
  }, 180_000)

  // M3: the export route now requires the account_export step-up policy
  // (strong + recent authentication). The seeded accounts step up by marking
  // their sessions strong/recent, the same pattern greenfield.accounts.test.ts
  // uses for the mail-forwarding step-up gate.
  async function stepUpAccount(accountId: string) {
    await db.updateTable('greenfield_sessions')
      .set({authentication_strength: 'strong', recent_authentication_at: new Date()})
      .where('account_id', '=', accountId)
      .execute()
  }

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('returns the owner export: profile, post, comment, engagement, follow, module, Moliboo, message metadata', async () => {
    const res = await getExport(owner.accessToken)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="modula-export-/)
    const data = res.json().data
    expect(data.format).toBe('modula.account-export.v1')
    expect(data.accountId).toBe(owner.accountId)
    expect(data.account.primaryHandle).toBe(owner.handle)
    expect(data.account.emailIdentities).toHaveLength(1)
    expect(data.account.emailIdentities[0].identifier).toBe(owner.email)
    expect(data.profiles).toHaveLength(1)
    expect(data.profiles[0].handle).toBe(owner.handle)
    expect(data.posts).toHaveLength(1)
    expect(data.posts[0].id).toBe(ownerPostId)
    expect(data.posts[0].text).toBe('Owner export post')
    expect(data.comments).toHaveLength(1)
    expect(data.comments[0].text).toBe('Owner comment on other post')
    expect(data.likes).toHaveLength(1)
    expect(data.likes[0].postId).toBe(otherPostId)
    expect(data.postSaves).toHaveLength(1)
    expect(data.postSaves[0].postId).toBe(otherPostId)
    expect(data.mentionsReceived).toHaveLength(1)
    expect(data.mentionsReceived[0].sourceId).toBe(otherPostId)
    expect(data.following).toHaveLength(1)
    expect(data.following[0].followedHandle).toBe(other.handle)
    expect(data.followers).toHaveLength(0)
    expect(data.installations).toHaveLength(1)
    expect(data.installations[0].moduleId).toBe(moduleFixture.moduleId)
    expect(data.installations[0].installedVersion).toBe('1.0.0')
    expect(data.moduleInstallationSettings).toHaveLength(1)
    expect(data.moduleInstallationSettings[0].values).toEqual({theme: 'dark'})
    expect(data.moliboo).not.toBeNull()
    expect(data.moliboo.registryId).toMatch(/^MLB-GEN-/)
    expect(data.moliboo.certificates).toHaveLength(1)
    expect(data.conversations).toHaveLength(1)
    expect(data.conversations[0].conversationId).toBe(conversation.conversationId)
    expect(data.messages).toHaveLength(1)
    expect(data.messages[0].messageId).toBe(conversation.messageId)
    expect(data.messages[0].senderActorId).toBe(owner.actorId)
    expect(data.counts.posts).toBe(1)
    expect(data.counts.installations).toBe(1)
    expect(data.counts.messages).toBe(1)
    expect(data.truncated.posts).toBe(false)
  })

  it('keeps another account data invisible (account scoping)', async () => {
    const res = await getExport(other.accessToken)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.accountId).toBe(other.accountId)
    expect(data.posts.map((post: any) => post.id)).not.toContain(ownerPostId)
    expect(data.posts).toHaveLength(1)
    expect(data.posts[0].id).toBe(otherPostId)
    expect(data.installations).toEqual([])
    expect(data.moliboo.registryId).not.toBe((await getExport(owner.accessToken)).json().data.moliboo.registryId)
    // The other account is a participant in the shared conversation, so its
    // metadata is theirs too — but nothing else of the owner's is.
    expect(data.conversations).toHaveLength(1)
    expect(data.following).toEqual([])
    expect(data.followers).toHaveLength(1)
    expect(data.followers[0].followerHandle).toBe(owner.handle)

    const strangerRes = await getExport(stranger.accessToken)
    expect(strangerRes.statusCode).toBe(200)
    const strangerData = strangerRes.json().data
    expect(strangerData.posts).toEqual([])
    expect(strangerData.conversations).toEqual([])
    expect(strangerData.messages).toEqual([])
    expect(strangerData.installations).toEqual([])
    expect(strangerData.counts.posts).toBe(0)
    expect(strangerData.counts.messages).toBe(0)
  })

  it('requires step-up authentication: a plain password session gets STEP_UP_REQUIRED, a stepped-up session succeeds', async () => {
    const fresh = await createVerifiedAccount('export-stepup-')
    const denied = await getExport(fresh.accessToken)
    expect(denied.statusCode).toBe(401)
    expect(denied.json().error.code).toBe('STEP_UP_REQUIRED')
    await stepUpAccount(fresh.accountId)
    const allowed = await getExport(fresh.accessToken)
    expect(allowed.statusCode).toBe(200)
    expect(allowed.json().data.format).toBe('modula.account-export.v1')
  })

  it('rejects unauthenticated requests', async () => {
    const res = await getExport(undefined)
    expect(res.statusCode).toBe(401)
  })

  it('never includes secrets, password material or message bodies', async () => {
    const res = await getExport(owner.accessToken)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    const serialized = JSON.stringify(data)
    expect(serialized).not.toContain('secure-pass-word-1')
    expect(serialized).not.toContain('Secret body text must never appear in an export')
    expect(serialized).not.toContain('Secret subject must not leak')
    expect(serialized).not.toContain('must-never-appear-in-export')
    expect(serialized).not.toContain('secret-ref-must-never-appear')
    expect(data.account).not.toHaveProperty('passwordHash')
    expect(data.moliboo.dna).not.toHaveProperty('dnaSeed')
    expect(data.moliboo.certificates[0]).not.toHaveProperty('signature')
    expect(data.installations[0]).not.toHaveProperty('config')
    expect(data.moduleInstallationSettings[0]).not.toHaveProperty('secretRefs')
    expect(data.messages[0]).not.toHaveProperty('body')
    expect(data.messages[0]).not.toHaveProperty('subject')
  })

  it('returns an export with empty sections for an account with no activity', async () => {
    const res = await getExport(stranger.accessToken)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.format).toBe('modula.account-export.v1')
    expect(data.account.primaryHandle).toBe(stranger.handle)
    expect(data.profiles).toHaveLength(1)
    expect(data.posts).toEqual([])
    expect(data.comments).toEqual([])
    expect(data.following).toEqual([])
    expect(data.conversations).toEqual([])
    // Registration births a companion, so the Moliboo section is present.
    expect(data.moliboo.registryId).toMatch(/^MLB-GEN-/)
    expect(data.counts.posts).toBe(0)
    expect(data.counts.messages).toBe(0)
  })
})
