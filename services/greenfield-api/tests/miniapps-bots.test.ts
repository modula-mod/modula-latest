import {createHash, randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {
  bridgeMethodAllowed,
  parseMiniAppManifest,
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
// declared-permission enforcement (migration 165).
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

    // Drive the same manifest through Forge: an approved draft with a
    // pinned package hash unlocks publish (signature recorded, never made here).
    const draftId = randomUUID()
    await db.insertInto('forge_drafts').values({
      draft_id: draftId, owner_account_id: publisher.accountId, module_id: 'acme.booktable',
      version: '1.0.0', title: 'Book Table', draft_json: JSON.stringify({}), status: 'approved',
      package_sha256: 'a'.repeat(64),
    } as never).execute()
    const v2 = {...manifest, version: '1.0.1'}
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
      version: '1.0.1', signature: 'external-signature', signatureKeyId: 'key-1',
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
    const draftId = randomUUID()
    await db.insertInto('forge_drafts').values({
      draft_id: draftId, owner_account_id: publisher.accountId, module_id: 'acme.quiet',
      version: '1.0.0', title: 'Quiet', draft_json: JSON.stringify({}), status: 'approved',
      package_sha256: 'b'.repeat(64),
    } as never).execute()
    await authed(publisher, 'POST', '/v1/miniapps', {title: 'Quiet', manifest, forgeDraftId: draftId})
    await authed(publisher, 'POST', '/v1/miniapps/acme.quiet/publish', {version: '1.0.0', signature: 'sig', signatureKeyId: 'k'})
    await authed(user, 'POST', '/v1/miniapps/acme.quiet/install', {})
    const sent = await authed(user, 'POST', '/v1/miniapps/acme.quiet/send-data', {payloadName: 'ping', data: {value: 1}})
    expect(sent.statusCode).toBe(403)
  })
})
