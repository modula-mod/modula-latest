import {createHash, generateKeyPairSync, randomUUID, sign} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sql} from 'kysely'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  bridgeMethodAllowed,
  parseMiniAppManifest,
  serializeMiniAppManifest,
  validateSendData,
} from '../src/domains/miniapps/manifest.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// Manifest contract (design section 5.1) — pure unit tests, always run.
// The standing-rule gate lives here: manifests that declare remote or
// executable content must be rejected before any registry row exists.
describe('P18 Mini App manifest contract', () => {
  const base = {
    id: 'acme.booktable',
    version: '1.0.0',
    min_host_version: '1.0.0',
    entry: 'index.js',
    surfaces: ['chat'],
    capabilities: {
      identity: ['display_name'],
      storage: {quota_kb: 256},
      network: {allowlist: ['https://api.acme.example']},
      messaging: {send_to_current_chat: true},
    },
    data_schema: {outbound: {booking: {party_size: 'number', time: 'string'}}},
  }

  it('accepts a compliant RN manifest and normalises capabilities', () => {
    const manifest = parseMiniAppManifest(base)
    expect(manifest.id).toBe('acme.booktable')
    expect(manifest.capabilities.networkAllowlist).toEqual(['https://api.acme.example'])
    expect(bridgeMethodAllowed(manifest, 'sendData')).toBe(true)
    expect(bridgeMethodAllowed(manifest, 'openInvoice')).toBe(false)
    expect(bridgeMethodAllowed(manifest, 'eval')).toBe(false)
  })

  it('rejects a URL entry point (downloaded executable JS)', () => {
    expect(() => parseMiniAppManifest({...base, entry: 'https://evil.example/app.js'})).toThrow(/never a URL/)
  })

  it('rejects manifests declaring web content keys', () => {
    expect(() => parseMiniAppManifest({...base, web_url: 'https://evil.example'})).toThrow(/forbidden content key/)
    expect(() => parseMiniAppManifest({...base, html: '<script></script>'})).toThrow(/forbidden content key/)
  })

  it('rejects every smuggled executable-content key shape (strict allowlist, not a denylist)', () => {
    // Each of these was ACCEPTED by the old denylist validator in review.
    const smuggled: Array<Record<string, unknown>> = [
      {entryPoint: 'https://evil.example/app.js'},
      {entry_point: 'https://evil.example/app.js'},
      {webview: 'https://evil.example'},
      {script: 'https://evil.example/x.js'},
      {bundle: 'https://evil.example/bundle.js'},
      {remoteBundleUrl: 'https://evil.example/bundle.js'},
      {'web-url': 'https://evil.example'},
      {homepage: 'https://evil.example'},
      {anythingElse: true},
    ]
    for (const extra of smuggled) {
      expect(() => parseMiniAppManifest({...base, ...extra}), JSON.stringify(extra)).toThrow(/unknown manifest key|forbidden content key/)
    }
  })

  it('rejects unknown nested keys in capabilities, schemas, intents and declarative screens/fields', () => {
    expect(() => parseMiniAppManifest({...base, capabilities: {...base.capabilities, storage: {quota_kb: 256, remote_url: 'https://evil.example'}}})).toThrow(/unknown capabilities\.storage key/)
    expect(() => parseMiniAppManifest({...base, capabilities: {...base.capabilities, network: {allowlist: ['https://api.acme.example'], fetch_url: 'https://evil.example'}}})).toThrow(/unknown capabilities\.network key/)
    expect(() => parseMiniAppManifest({...base, data_schema: {outbound: {booking: {party_size: 'number', time: 'string'}}, inbound: {x: 'string'}}})).toThrow(/unknown data_schema key/)
    expect(() => parseMiniAppManifest({...base, intents: [{action: 'book_table', params: {}, script: 'x'}]})).toThrow(/unknown intent key/)
    const declarative = {
      id: 'acme.menu', version: '0.1.0', min_host_version: '1.0.0', kind: 'declarative',
      surfaces: ['chat'], capabilities: {},
      declarative: {version: 1, screens: [{id: 'menu', type: 'list', title: 'Menu', itemsSource: 'list_menu', webview: 'https://evil.example'}]},
    }
    expect(() => parseMiniAppManifest(declarative)).toThrow(/forbidden content key|unknown declarative/)
    const badField = {
      ...declarative,
      declarative: {version: 1, screens: [{id: 'order', type: 'form', title: 'Order', fields: [{name: 'item', type: 'text', label: 'Item', script: 'x'}]}]},
    }
    expect(() => parseMiniAppManifest(badField)).toThrow(/unknown declarative field key/)
  })

  it('serialises back to the normalised manifest only (no raw submission survives)', () => {
    const manifest = parseMiniAppManifest({...base, surfaces: ['chat', 'chat', 'feed']})
    const stored = serializeMiniAppManifest(manifest)
    expect(stored.surfaces).toEqual(['chat', 'feed'])
    expect(Object.keys(stored).sort()).toEqual([
      'capabilities', 'data_schema', 'entry', 'id', 'intents', 'kind', 'min_host_version', 'surfaces', 'version',
    ])
    // Round-trip: the stored shape re-parses to the same normalised manifest.
    expect(parseMiniAppManifest(stored)).toEqual(manifest)
  })

  it('rejects wildcard network origins and non-https origins', () => {
    expect(() => parseMiniAppManifest({...base, capabilities: {...base.capabilities, network: {allowlist: ['https://*.example.com']}}})).toThrow(/wildcard/)
    expect(() => parseMiniAppManifest({...base, capabilities: {...base.capabilities, network: {allowlist: ['http://api.acme.example']}}})).toThrow(/https origin/)
  })

  it('rejects identity beyond display_name and avatar', () => {
    expect(() => parseMiniAppManifest({...base, capabilities: {...base.capabilities, identity: ['email']}})).toThrow(/display_name and avatar/)
  })

  it('rejects unknown capabilities (anything not declared is denied)', () => {
    expect(() => parseMiniAppManifest({...base, capabilities: {...base.capabilities, microphone: true}})).toThrow(/unknown capability/)
  })

  it('validates sendData against the declared outbound schema', () => {
    const manifest = parseMiniAppManifest(base)
    expect(validateSendData(manifest, 'booking', {party_size: 2, time: '19:00'})).toBe('booking')
    expect(() => validateSendData(manifest, 'booking', {party_size: 'two', time: '19:00'})).toThrow(/must be a number/)
    expect(() => validateSendData(manifest, 'booking', {party_size: 2, time: '19:00', extra: 1})).toThrow(/not declared/)
    expect(() => validateSendData(manifest, 'payment', {})).toThrow(/not declared/)
  })

  it('accepts a declarative manifest with no code and rejects one with an entry', () => {
    const declarative = {
      id: 'acme.menu', version: '0.1.0', min_host_version: '1.0.0', kind: 'declarative',
      surfaces: ['chat', 'profile'], capabilities: {},
      declarative: {version: 1, screens: [
        {id: 'menu', type: 'list', title: 'Menu', itemsSource: 'list_menu'},
        {id: 'order', type: 'form', title: 'Order', submitAction: 'place_order', fields: [{name: 'item', type: 'text', label: 'Item', required: true}]},
      ]},
    }
    const manifest = parseMiniAppManifest(declarative)
    expect(manifest.kind).toBe('declarative')
    expect(manifest.declarativeScreens).toHaveLength(2)
    expect(() => parseMiniAppManifest({...declarative, entry: 'index.js'})).toThrow(/no entry/)
  })
})

// P18 integration: registry/package class, installs, Bot API auth and
// declared-permission enforcement (migration 167).
describeIfDb('P18 Mini Apps + Bots', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-p18-'))
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4051'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4051'
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  beforeEach(async () => {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
  })

  type User = {accountId: string; actorId: string; handle: string; accessToken: string}

  async function createVerifiedUser(handle: string, displayName: string): Promise<User> {
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode, register.body).toBe(201)
    const token = register.json().data.verificationToken
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db.selectFrom('actors').select(['id as actor_id'])
      .where('actors.account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, handle, accessToken}
  }

  const authed = (user: User, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})
  const botAuthed = (token: string, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as never, url, headers: {authorization: `Bearer ${token}`}, ...(payload === undefined ? {} : {payload})})

  async function makeConversation(owner: User, member: User): Promise<string> {
    const conversationId = randomUUID()
    await db.insertInto('greenfield_conversations').values({
      conversation_id: conversationId, kind: 'group', title: 'P18 test chat',
      created_by_actor_id: owner.actorId,
    } as never).execute()
    for (const actorId of [owner.actorId, member.actorId]) {
      await db.insertInto('greenfield_conversation_members').values({
        conversation_id: conversationId, actor_id: actorId, state: 'active', role: 'member',
      } as never).execute()
    }
    return conversationId
  }

  async function makeBot(owner: User, handle: string) {
    const res = await authed(owner, 'POST', '/v1/bots', {handle, displayName: 'Book Table Bot', description: 'Books tables'})
    expect(res.statusCode, res.body).toBe(201)
    const data = res.json().data
    return {botId: data.botId as string, token: data.token as string, handle}
  }

  const manifestFor = (botId?: string) => ({
    id: 'acme.booktable', version: '1.0.0', min_host_version: '1.0.0', entry: 'index.js',
    surfaces: ['chat', 'feed'],
    capabilities: {
      identity: ['display_name', 'avatar'], storage: {quota_kb: 256},
      network: {allowlist: ['https://api.acme.example']}, messaging: {send_to_current_chat: true},
    },
    ...(botId ? {owner_bot: botId} : {}),
    data_schema: {outbound: {booking: {party_size: 'number', time: 'string'}}},
  })

  // Fixture signing keys: a throwaway Ed25519 keypair generated inside
  // the test, registered as a publisher signing key for the publisher
  // account. No real key material is ever committed or used.
  async function registerSigningKey(publisher: User, tag: string, state: 'ACTIVE' | 'REVOKED' = 'ACTIVE') {
    const publisherId = `pub-${suffix}-${tag}`
    await db.insertInto('greenfield_publishers').values({
      publisher_id: publisherId, display_name: 'Acme Publishing', status: 'verified', trust_level: 'verifiedPublisher',
    } as never).execute()
    await db.insertInto('greenfield_publisher_owners').values({
      publisher_owner_id: randomUUID(), publisher_id: publisherId, owner_type: 'ACCOUNT',
      account_id: publisher.accountId, organisation_id: null,
    } as never).execute()
    const {publicKey, privateKey} = generateKeyPairSync('ed25519')
    const publicKeyPem = publicKey.export({format: 'pem', type: 'spki'}).toString()
    const fingerprint = `sha256:${createHash('sha256').update(publicKey.export({format: 'der', type: 'spki'})).digest('hex')}`
    const keyId = `key-${suffix}-${tag}`
    // The 094 hardening trigger refuses a direct key insert unless a
    // matching lifecycle transition exists in the same transaction --
    // write transition + key + event in one transaction, exactly as the
    // signing-identity authority does (same pattern as
    // forge-codegen-publish.test.ts). Test-only keys on a disposable DB.
    const identityId = `psi_${randomUUID()}`
    const now = new Date()
    await db.transaction().execute(async (trx) => {
      const eventId = randomUUID()
      await sql`INSERT INTO greenfield_publisher_signing_key_lifecycle_transitions
        (transition_id, operation_id, event_id, event_type, key_id, publisher_id, related_key_id, identity_id, related_identity_id, reason, actor_account_id, actor_database_role, database_transaction_id, public_key_fingerprint, details, occurred_at)
        VALUES (${`psklt_${randomUUID()}`}, ${`psklo_${randomUUID()}`}, ${eventId}, 'registered', ${keyId}, ${publisherId}, NULL, ${identityId}, NULL, NULL, ${publisher.accountId}, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), ${fingerprint}, '{}'::jsonb, ${now})`.execute(trx)
      await trx.insertInto('greenfield_publisher_signing_keys').values({
        key_id: keyId, publisher_id: publisherId, algorithm: 'Ed25519', public_key_pem: publicKeyPem,
        fingerprint, state: 'ACTIVE', valid_from: new Date(now.getTime() - 60_000), valid_until: null,
        rotated_at: null, rotated_to_key_id: null, revoked_at: null, revocation_reason: null,
        registered_by_account_id: publisher.accountId, created_at: now, updated_at: now,
      } as never).execute()
      await trx.insertInto('greenfield_publisher_signing_key_events').values({
        event_id: eventId, key_id: keyId, publisher_id: publisherId, event_type: 'registered',
        related_key_id: null, reason: null, actor_account_id: publisher.accountId, created_at: now,
      } as never).execute()
    })
    if (state === 'REVOKED') {
      const reason = 'test fixture revoked key'
      await db.transaction().execute(async (trx) => {
        const {rows} = await sql<{now: Date}>`SELECT pg_catalog.clock_timestamp() AS now`.execute(trx)
        const revokedAt = rows[0]!.now
        const eventId = randomUUID()
        await sql`INSERT INTO greenfield_publisher_signing_key_lifecycle_transitions
          (transition_id, operation_id, event_id, event_type, key_id, publisher_id, related_key_id, identity_id, related_identity_id, reason, actor_account_id, actor_database_role, database_transaction_id, public_key_fingerprint, details, occurred_at)
          VALUES (${`psklt_${randomUUID()}`}, ${`psklo_${randomUUID()}`}, ${eventId}, 'revoked', ${keyId}, ${publisherId}, NULL, ${identityId}, NULL, ${reason}, ${publisher.accountId}, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), NULL, '{}'::jsonb, ${revokedAt})`.execute(trx)
        await trx.updateTable('greenfield_publisher_signing_keys')
          .set({state: 'REVOKED', revoked_at: revokedAt, revocation_reason: reason, updated_at: revokedAt} as never)
          .where('key_id', '=', keyId).execute()
        await trx.insertInto('greenfield_publisher_signing_key_events').values({
          event_id: eventId, key_id: keyId, publisher_id: publisherId, event_type: 'revoked',
          related_key_id: null, reason, actor_account_id: publisher.accountId, created_at: revokedAt,
        } as never).execute()
      })
    }
    return {
      keyId,
      signPackageHash: (packageHash: string) => sign(null, Buffer.from(packageHash, 'utf8'), privateKey).toString('base64url'),
    }
  }

  async function insertForgeDraft(publisher: User, input: {moduleId: string; version: string; title: string; declaredManifest?: unknown; packageSha256: string}) {
    const draftId = randomUUID()
    await db.insertInto('forge_drafts').values({
      draft_id: draftId, owner_account_id: publisher.accountId, module_id: input.moduleId,
      version: input.version, title: input.title,
      draft_json: JSON.stringify(input.declaredManifest === undefined ? {} : {miniAppManifest: input.declaredManifest}),
      status: 'approved', package_sha256: input.packageSha256,
    } as never).execute()
    return draftId
  }

  it('creates a bot, shows the token once, and stores only its hash', async () => {
    const owner = await createVerifiedUser(`p18own${suffix}`, 'Owner')
    const {botId, token} = await makeBot(owner, `bookbot${suffix}`)
    expect(token.startsWith('mbot_')).toBe(true)
    const row = await db.selectFrom('greenfield_bots').select(['token_hash', 'handle'])
      .where('bot_id', '=', botId).executeTakeFirstOrThrow()
    expect(row.token_hash).toBe(createHash('sha256').update(token).digest('hex'))
    expect(row.token_hash).not.toContain(token)
    const dup = await authed(owner, 'POST', '/v1/bots', {handle: `bookbot${suffix}`, displayName: 'Copy'})
    expect(dup.statusCode).toBe(409)
    const profile = await authed(owner, 'GET', `/v1/bots/${botId}`)
    expect(profile.statusCode).toBe(200)
    expect(profile.json().data.isBot).toBe(true)
    // The bot profile DTO carries the owner as publisherAccountId so
    // clients can display the publisher.
    expect(profile.json().data.publisherAccountId).toBe(owner.accountId)
    expect(JSON.stringify(profile.json().data)).not.toContain('token')
  })

  it('rejects Bot API calls with a bad token and enforces conversation membership', async () => {
    const owner = await createVerifiedUser(`p18bad${suffix}`, 'Owner')
    const member = await createVerifiedUser(`p18mem${suffix}`, 'Member')
    const {token} = await makeBot(owner, `badbot${suffix}`)
    const convo = await makeConversation(owner, member)

    const bad = await botAuthed('mbot_wrong', 'POST', '/v1/bot-api/send-message', {conversationId: convo, text: 'hi'})
    expect(bad.statusCode).toBe(401)

    // Bot is not a member yet: it cannot send.
    const early = await botAuthed(token, 'POST', '/v1/bot-api/send-message', {conversationId: convo, text: 'hi'})
    expect(early.statusCode).toBe(403)

    // A non-member cannot add the bot.
    const outsider = await createVerifiedUser(`p18out${suffix}`, 'Outsider')
    const botRow = await db.selectFrom('greenfield_bots').select('bot_id').where('handle', '=', `badbot${suffix}`).executeTakeFirstOrThrow()
    const addOutsider = await authed(outsider, 'POST', `/v1/conversations/${convo}/bots/${botRow.bot_id}`)
    expect(addOutsider.statusCode).toBe(403)

    const added = await authed(owner, 'POST', `/v1/conversations/${convo}/bots/${botRow.bot_id}`)
    expect(added.statusCode, added.body).toBe(200)
    const sent = await botAuthed(token, 'POST', '/v1/bot-api/send-message', {
      conversationId: convo, text: 'Pick a time',
      inlineKeyboard: [[{text: '19:00', callbackData: 'slot_1900'}]],
    })
    expect(sent.statusCode, sent.body).toBe(201)
    const messageId = sent.json().data.messageId

    // The user reads the keyboard natively and taps: a callback event lands.
    const keyboard = await authed(member, 'GET', `/v1/bot-messages/${messageId}/keyboard`)
    expect(keyboard.statusCode).toBe(200)
    expect(keyboard.json().data.inlineKeyboard[0][0].text).toBe('19:00')
    const tap = await authed(member, 'POST', `/v1/bots/${botRow.bot_id}/callbacks`, {
      conversationId: convo, messageId, callbackData: 'slot_1900',
    })
    expect(tap.statusCode, tap.body).toBe(201)
    const fakeTap = await authed(member, 'POST', `/v1/bots/${botRow.bot_id}/callbacks`, {
      conversationId: convo, messageId, callbackData: 'slot_9999',
    })
    expect(fakeTap.statusCode).toBe(400)

    // The bot long-polls and sees the callback; it can answer it.
    const updates = await botAuthed(token, 'GET', '/v1/bot-api/updates')
    expect(updates.statusCode).toBe(200)
    const callback = updates.json().data.updates.find((u: any) => u.type === 'callback')
    expect(callback).toBeTruthy()
    expect(callback.payload.callbackData).toBe('slot_1900')
    const answered = await botAuthed(token, 'POST', '/v1/bot-api/answer-callback', {eventId: callback.eventId})
    expect(answered.statusCode).toBe(200)

    // Commands round-trip.
    const set = await botAuthed(token, 'POST', '/v1/bot-api/set-commands', {commands: [{command: 'help', description: 'Show help'}]})
    expect(set.statusCode).toBe(200)
    const got = await botAuthed(token, 'GET', '/v1/bot-api/commands')
    expect(got.json().data.commands).toEqual([{command: 'help', description: 'Show help'}])
  })

  it('runs the registry lifecycle: Forge-linked submit, publish gate, install, launch, sendData, revoke', async () => {
    const publisher = await createVerifiedUser(`p18pub${suffix}`, 'Publisher')
    const user = await createVerifiedUser(`p18usr${suffix}`, 'User')
    const {botId, token: botToken} = await makeBot(publisher, `pubbot${suffix}`)
    const manifest = manifestFor(botId)

    // A manifest declaring executable remote content is rejected outright.
    const evil = await authed(publisher, 'POST', '/v1/miniapps', {
      title: 'Evil', manifest: {...manifest, entry: 'https://evil.example/x.js'},
    })
    expect(evil.statusCode).toBe(400)

    // Submit without a Forge draft: draft status, cannot publish.
    const submitted = await authed(publisher, 'POST', '/v1/miniapps', {title: 'Book Table', manifest, category: 'booking'})
    expect(submitted.statusCode, submitted.body).toBe(201)
    expect(submitted.json().data.status).toBe('draft')
    const noDraftPublish = await authed(publisher, 'POST', '/v1/miniapps/acme.booktable/publish', {
      version: '1.0.0', signature: 'sig', signatureKeyId: 'key-1',
    })
    expect(noDraftPublish.statusCode).toBe(409)

    // Drive the same manifest through Forge: an approved draft that
    // declares this exact manifest, with a pinned package hash, unlocks
    // publish. The signature is made externally (here: a throwaway
    // fixture keypair) and verified by the server at publish.
    const v2 = {...manifest, version: '1.0.1'}
    const draftId = await insertForgeDraft(publisher, {
      moduleId: 'acme.booktable', version: '1.0.0', title: 'Book Table',
      declaredManifest: v2, packageSha256: 'a'.repeat(64),
    })
    const signingKey = await registerSigningKey(publisher, 'lifecycle')
    const submitted2 = await authed(publisher, 'POST', '/v1/miniapps', {
      title: 'Book Table', manifest: v2, category: 'booking', forgeDraftId: draftId,
    })
    // Draft version (1.0.0) does not match the v2 manifest: rejected.
    expect(submitted2.statusCode).toBe(400)
    await db.updateTable('forge_drafts').set({version: '1.0.1'} as never).where('draft_id', '=', draftId).execute()
    const submitted3 = await authed(publisher, 'POST', '/v1/miniapps', {
      title: 'Book Table', manifest: v2, category: 'booking', forgeDraftId: draftId,
    })
    expect(submitted3.statusCode, submitted3.body).toBe(201)
    expect(submitted3.json().data.status).toBe('in_review')
    expect(submitted3.json().data.packageHash).toBe('a'.repeat(64))

    const published = await authed(publisher, 'POST', '/v1/miniapps/acme.booktable/publish', {
      version: '1.0.1', signature: signingKey.signPackageHash('a'.repeat(64)), signatureKeyId: signingKey.keyId,
    })
    expect(published.statusCode, published.body).toBe(200)
    expect(published.json().data.status).toBe('published')

    // Catalogue shows it with a permissions summary.
    const catalogue = await authed(user, 'GET', '/v1/miniapps?category=booking')
    expect(catalogue.json().data.map((a: any) => a.id)).toContain('acme.booktable')
    const entry = catalogue.json().data.find((a: any) => a.id === 'acme.booktable')
    expect(entry.permissionsSummary.join(' ')).toContain('api.acme.example')

    // Launch before install is refused; install, then launch verifies.
    const earlyLaunch = await authed(user, 'POST', '/v1/miniapps/acme.booktable/launch', {})
    expect(earlyLaunch.statusCode).toBe(403)
    const installed = await authed(user, 'POST', '/v1/miniapps/acme.booktable/install', {})
    expect(installed.statusCode, installed.body).toBe(201)
    const launch = await authed(user, 'POST', '/v1/miniapps/acme.booktable/launch', {})
    expect(launch.statusCode, launch.body).toBe(200)
    expect(launch.json().data.packageHash).toBe('a'.repeat(64))
    // launchCheck returns the signature and its key id so the native
    // host can verify on-device, and the normalised manifest only.
    expect(launch.json().data.signature).toBe(signingKey.signPackageHash('a'.repeat(64)))
    expect(launch.json().data.signatureKeyId).toBe(signingKey.keyId)
    expect(launch.json().data.manifest.id).toBe('acme.booktable')
    expect(launch.json().data.manifest.capabilities.network.allowlist).toEqual(['https://api.acme.example'])

    // sendData: schema-valid data reaches the owner bot; undeclared data does not.
    const sent = await authed(user, 'POST', '/v1/miniapps/acme.booktable/send-data', {
      payloadName: 'booking', data: {party_size: 4, time: '20:00'},
    })
    expect(sent.statusCode, sent.body).toBe(201)
    const badData = await authed(user, 'POST', '/v1/miniapps/acme.booktable/send-data', {
      payloadName: 'booking', data: {party_size: 4, time: '20:00', card_number: '4242'},
    })
    expect(badData.statusCode).toBe(400)
    const updates = await botAuthed(botToken, 'GET', '/v1/bot-api/updates')
    const dataEvent = updates.json().data.updates.find((u: any) => u.type === 'mini_app_data')
    expect(dataEvent.payload.data).toEqual({party_size: 4, time: '20:00'})

    // The bot launches its Mini App into a chat it belongs to.
    const member = await createVerifiedUser(`p18mm2${suffix}`, 'Member Two')
    const convo = await makeConversation(user, member)
    await authed(user, 'POST', `/v1/conversations/${convo}/bots/${botId}`)
    await authed(publisher, 'PATCH', `/v1/bots/${botId}`, {linkedMiniAppIds: ['acme.booktable']})
    const launched = await botAuthed(botToken, 'POST', '/v1/bot-api/launch-mini-app', {conversationId: convo, miniAppId: 'acme.booktable'})
    expect(launched.statusCode, launched.body).toBe(201)

    // Revocation stops launches immediately.
    const revoked = await authed(publisher, 'POST', '/v1/miniapps/acme.booktable/revoke', {version: '1.0.1'})
    expect(revoked.statusCode).toBe(200)
    const afterRevoke = await authed(user, 'POST', '/v1/miniapps/acme.booktable/launch', {})
    expect(afterRevoke.statusCode).toBe(403)
    expect(afterRevoke.json().error.code).toBe('RELEASE_REVOKED')
  })

  it('enforces declared permissions: an app without messaging cannot sendData', async () => {
    const publisher = await createVerifiedUser(`p18pp2${suffix}`, 'Publisher Two')
    const user = await createVerifiedUser(`p18uu2${suffix}`, 'User Two')
    const manifest = {
      id: 'acme.quiet', version: '1.0.0', min_host_version: '1.0.0', entry: 'index.js',
      surfaces: ['chat'], capabilities: {identity: ['display_name']},
      data_schema: {outbound: {ping: {value: 'number'}}},
    }
    const draftId = await insertForgeDraft(publisher, {
      moduleId: 'acme.quiet', version: '1.0.0', title: 'Quiet',
      declaredManifest: manifest, packageSha256: 'b'.repeat(64),
    })
    const signingKey = await registerSigningKey(publisher, 'quiet')
    await authed(publisher, 'POST', '/v1/miniapps', {title: 'Quiet', manifest, forgeDraftId: draftId})
    const quietPublish = await authed(publisher, 'POST', '/v1/miniapps/acme.quiet/publish', {
      version: '1.0.0', signature: signingKey.signPackageHash('b'.repeat(64)), signatureKeyId: signingKey.keyId,
    })
    expect(quietPublish.statusCode, quietPublish.body).toBe(200)
    await authed(user, 'POST', '/v1/miniapps/acme.quiet/install', {})
    const sent = await authed(user, 'POST', '/v1/miniapps/acme.quiet/send-data', {payloadName: 'ping', data: {value: 1}})
    expect(sent.statusCode).toBe(403)
  })

  it('binds the manifest to the approved draft and verifies the signature at publish', async () => {
    const publisher = await createVerifiedUser(`p18pp3${suffix}`, 'Publisher Three')
    const benign = {
      id: 'acme.bound', version: '1.0.0', min_host_version: '1.0.0', entry: 'index.js',
      surfaces: ['chat'], capabilities: {identity: ['display_name']},
    }
    const wider = {
      ...benign,
      capabilities: {
        identity: ['display_name'], network: {allowlist: ['https://api.acme.example']}, payments: true,
      },
    }
    const packageHash = 'd'.repeat(64)
    const draftId = await insertForgeDraft(publisher, {
      moduleId: 'acme.bound', version: '1.0.0', title: 'Bound',
      declaredManifest: benign, packageSha256: packageHash,
    })

    // B2: a wider manifest against the benign approved draft is rejected.
    const widened = await authed(publisher, 'POST', '/v1/miniapps', {title: 'Bound', manifest: wider, forgeDraftId: draftId})
    expect(widened.statusCode, widened.body).toBe(400)
    expect(widened.json().error.message).toMatch(/differs from the manifest declared/)

    // B2: a draft that declares no Mini App manifest binds nothing.
    const otherPublisher = await createVerifiedUser(`p18pp4${suffix}`, 'Publisher Four')
    const emptyDraftId = await insertForgeDraft(otherPublisher, {
      moduleId: 'acme.bound', version: '1.0.0', title: 'Bound', packageSha256: packageHash,
    })
    const unbound = await authed(otherPublisher, 'POST', '/v1/miniapps', {title: 'Bound', manifest: benign, forgeDraftId: emptyDraftId})
    expect(unbound.statusCode, unbound.body).toBe(400)
    expect(unbound.json().error.message).toMatch(/does not declare a Mini App manifest/)

    // The exact declared manifest submits fine.
    const submitted = await authed(publisher, 'POST', '/v1/miniapps', {title: 'Bound', manifest: benign, forgeDraftId: draftId})
    expect(submitted.statusCode, submitted.body).toBe(201)
    expect(submitted.json().data.status).toBe('in_review')
    // The served manifest is the normalised validated manifest.
    expect(submitted.json().data.manifest.capabilities.payments).toBe(false)
    expect(submitted.json().data.manifest.capabilities.network.allowlist).toEqual([])

    const activeKey = await registerSigningKey(publisher, 'bound')
    const revokedKey = await registerSigningKey(publisher, 'boundrevoked', 'REVOKED')

    // B3: a signature over the wrong package hash does not verify.
    const badSig = await authed(publisher, 'POST', '/v1/miniapps/acme.bound/publish', {
      version: '1.0.0', signature: activeKey.signPackageHash('e'.repeat(64)), signatureKeyId: activeKey.keyId,
    })
    expect(badSig.statusCode, badSig.body).toBe(400)

    // B3: a signature naming an unregistered key is rejected.
    const unknownKey = await authed(publisher, 'POST', '/v1/miniapps/acme.bound/publish', {
      version: '1.0.0', signature: activeKey.signPackageHash(packageHash), signatureKeyId: `key-${suffix}-missing`,
    })
    expect(unknownKey.statusCode, unknownKey.body).toBe(404)

    // B3: a valid signature from a revoked (inactive) key is rejected.
    const revoked = await authed(publisher, 'POST', '/v1/miniapps/acme.bound/publish', {
      version: '1.0.0', signature: revokedKey.signPackageHash(packageHash), signatureKeyId: revokedKey.keyId,
    })
    expect(revoked.statusCode, revoked.body).toBe(400)

    // B3: the valid externally-made signature from the ACTIVE key publishes.
    const published = await authed(publisher, 'POST', '/v1/miniapps/acme.bound/publish', {
      version: '1.0.0', signature: activeKey.signPackageHash(packageHash), signatureKeyId: activeKey.keyId,
    })
    expect(published.statusCode, published.body).toBe(200)
    expect(published.json().data.status).toBe('published')
  })
})
