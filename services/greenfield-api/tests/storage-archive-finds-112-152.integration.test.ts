import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

describeIfDb('finds 112/152: own storage summary and searchable story archive', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let suffix = ''
  let counter = 0

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4041'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4041'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-finds-112-152-${process.pid}`
    process.env.MODULA_STORY_HIGHLIGHTS_ENABLED = 'true'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    suffix = Date.now().toString(36).slice(-6)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  it('reports only own recorded storage, keeping declared and unmeasured bytes separate', async () => {
    const owner = await user('sto')
    const other = await user('stx')
    expect((await app.inject({method: 'GET', url: '/v1/me/storage-summary'})).statusCode).toBe(401)

    await attachment(owner.accountId, {kind: 'image', bytes: 1000, status: 'ready', thumbnail: true, preview: true})
    await attachment(owner.accountId, {kind: 'pdf', bytes: 2500, status: 'ready', attached: true})
    await attachment(owner.accountId, {kind: 'video', bytes: 9999, status: 'created'})
    await attachment(other.accountId, {kind: 'image', bytes: 777777, status: 'ready'})
    const identityFile = await attachment(owner.accountId, {kind: 'document', bytes: 500, status: 'ready', attached: true})
    const profile = await db.selectFrom('profiles').select('id').where('actor_id', '=', owner.actorId).executeTakeFirstOrThrow()
    await db.insertInto('profile_media').values({profile_id: profile.id, kind: 'avatar', attachment_id: identityFile, created_at: new Date(), updated_at: new Date()}).execute()
    const now = new Date()
    await db.insertInto('greenfield_nodus_backup_consents').values({
      account_id: owner.accountId, key_salt: 'a'.repeat(22), key_version: 1, enabled_at: now, created_at: now, updated_at: now,
    } as any).execute()
    await db.insertInto('greenfield_nodus_backup_snapshots').values({
      snapshot_id: randomUUID(), account_id: owner.accountId, kind: 'memory', client_id: 'memory',
      ciphertext: Buffer.from('x'.repeat(40)), nonce: Buffer.from('n'.repeat(12)), key_version: 1,
      ciphertext_sha256: 'a'.repeat(64), byte_size: 40, client_updated_at: now, created_at: now, updated_at: now,
    } as any).execute()

    const res = await authed(owner.accessToken, 'GET', '/v1/me/storage-summary')
    expect(res.statusCode, res.body).toBe(200)
    const data = res.json().data
    expect(data.scope).toBe('own-server-recorded')
    expect(data.knownRecordedBytes).toBe('4040')
    expect(data.attachments.ready).toEqual({count: 3, recordedBytes: '4000'})
    expect(data.attachments.byKind).toEqual([
      {kind: 'document', count: 1, recordedBytes: '500'},
      {kind: 'image', count: 1, recordedBytes: '1000'},
      {kind: 'pdf', count: 1, recordedBytes: '2500'},
    ])
    expect(data.attachments.attached).toEqual({count: 2, recordedBytes: '3000'})
    expect(data.attachments.unattached).toEqual({count: 1, recordedBytes: '1000'})
    expect(data.attachments.orphanCandidates).toMatchObject({
      count: 1, recordedBytes: '1000',
      deletableNow: {count: 1, recordedBytes: '1000', deletion: 'existing-single-attachment-delete-only'},
      blockedByDeadRows: {count: 0, recordedBytes: '0'},
    })
    expect(data.attachments.surfaces).toEqual([{surface: 'identity', count: 1, recordedBytes: '500'}, {surface: 'unclassified', count: 2, recordedBytes: '3500'}])
    expect(data.attachments.surfacesMayOverlap).toBe(true)
    expect(data.attachments.derivatives).toMatchObject({thumbnailCount: 1, previewCount: 1, recordedBytes: null})
    expect(data.attachments.nonReady).toEqual([{status: 'created', count: 1, declaredBytes: '9999'}])
    expect(data.nodusBackups).toEqual({count: 1, recordedBytes: '40'})
    expect(data.unmeasured.inlineStoryFiles).toMatchObject({count: 0, recordedBytes: null})
    expect(data.unavailable.map((entry: any) => entry.key)).toContain('rulesAndEviction')
    expect(data.unavailable.map((entry: any) => entry.key)).toContain('deviceCache')
    expect(data.unavailable.map((entry: any) => entry.key)).toContain('quota')

    // The other account sees only its own file, never the owner's.
    const otherData = (await authed(other.accessToken, 'GET', '/v1/me/storage-summary')).json().data
    expect(otherData.attachments.ready).toEqual({count: 1, recordedBytes: '777777'})
  })

  it('counts only live reservations, and splits deletable now from blocked by dead rows', async () => {
    const owner = await user('res')
    const now = new Date()
    const file = (bytes: number, attached = false) =>
      attachment(owner.accountId, {kind: 'image', bytes, status: 'ready', attached})
    const storyDraft = async (attachmentId: string, input: {state?: string; deleted?: boolean} = {}) => {
      await db.insertInto('greenfield_story_drafts').values({
        draft_id: randomUUID(), owner_actor_id: owner.actorId, idempotency_key: null,
        media_attachment_id: attachmentId, media_kind: 'image', overlay_schema_version: 1,
        overlay_document: {}, visibility: null, state: input.state ?? 'editing',
        published_story_id: input.state === 'published' ? randomUUID() : null,
        created_at: now, updated_at: now, deleted_at: input.deleted ? now : null, version: 1,
      } as any).execute()
    }
    const scheduled = async (attachmentId: string, state: string) => {
      const id = randomUUID()
      await db.insertInto('greenfield_scheduled_posts').values({
        scheduled_post_id: id, owner_actor_id: owner.actorId, idempotency_key: null,
        text: 'scheduled', feed: 'following', audience: 'public', reply_permission: 'everyone',
        publish_to_atproto: false, state, publish_at: now, published_post_id: null,
        failure_reason: state === 'failed' ? 'probe' : null, attempts: 0, background_job_id: null,
        created_at: now, updated_at: now, version: 1,
      } as any).execute()
      await db.insertInto('greenfield_scheduled_post_content').values({
        scheduled_post_id: id, attachment_id: attachmentId, content_type: 'image',
        caption: null, position: 0, created_at: now,
      } as any).execute()
    }
    const postDraft = async (attachmentId: string, deleted: boolean) => {
      const id = randomUUID()
      await db.insertInto('greenfield_post_drafts').values({
        draft_id: id, owner_actor_id: owner.actorId, idempotency_key: null, text: 'draft',
        feed: 'following', audience: 'public', reply_permission: 'everyone',
        publish_to_atproto: false, state: 'editing', published_post_id: null,
        created_at: now, updated_at: now, deleted_at: deleted ? now : null, version: 1,
      } as any).execute()
      await db.insertInto('greenfield_post_draft_content').values({
        draft_id: id, attachment_id: attachmentId, content_type: 'image',
        caption: null, position: 0, created_at: now,
      } as any).execute()
    }
    const inMailDraft = async (attachmentId: string, state: string) => {
      const id = randomUUID()
      await db.insertInto('greenfield_inmail_drafts').values({
        draft_id: id, owner_actor_id: owner.actorId, idempotency_key: null, recipients: [],
        subject: null, body: '', thread_id: null, reply_to_message_id: null, state,
        sent_message_id: state === 'sent' ? randomUUID() : null,
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      } as any).execute()
      await db.insertInto('greenfield_inmail_draft_attachments').values({
        draft_id: id, attachment_id: attachmentId, position: 0, created_at: now,
      } as any).execute()
    }

    // The review probe, byte for byte: plain, deleted story draft and
    // cancelled scheduled are held by nothing live; pending and the live
    // story draft are. But held by nothing live is not deletable: the
    // existing delete refuses any surviving binding row, so only the
    // plain file is recoverable today.
    const plain = await file(100)
    const deletedStory = await file(200)
    await storyDraft(deletedStory, {deleted: true})
    const cancelled = await file(400)
    await scheduled(cancelled, 'cancelled')
    const pending = await file(800)
    await scheduled(pending, 'pending')
    await storyDraft(await file(1600))
    const probe = (await authed(owner.accessToken, 'GET', '/v1/me/storage-summary')).json().data
    expect(probe.attachments.ready).toEqual({count: 5, recordedBytes: '3100'})
    expect(probe.attachments.orphanCandidates).toMatchObject({
      count: 3, recordedBytes: '700',
      deletableNow: {count: 1, recordedBytes: '100'},
      blockedByDeadRows: {count: 2, recordedBytes: '600', reasonsMayOverlap: true},
    })
    expect(probe.attachments.orphanCandidates.definition).toContain('not recoverable storage')
    expect(probe.attachments.orphanCandidates.blockedByDeadRows.definition).toContain('not recoverable')
    expect(probe.attachments.surfaces).toContainEqual(
      {surface: 'draftOrScheduledReservations', count: 2, recordedBytes: '2400'})
    // Explicit choice: publishing is in flight and failed is retryable in
    // place, so both still hold their file and stay out of the split.
    await scheduled(await file(3200), 'publishing')
    await scheduled(await file(6400), 'failed')
    // A deleted post draft, a sent scheduled post and a sent In-Mail
    // draft are blocked too, each under its own reason; one file with
    // two dead binding rows counts once in the blocked total but under
    // both reasons.
    await postDraft(await file(50), true)
    const sent = await file(25)
    await scheduled(sent, 'sent')
    await inMailDraft(await file(10), 'sent')
    const overlapping = await file(7)
    await postDraft(overlapping, true)
    await scheduled(overlapping, 'cancelled')
    // Sent and published rows never inflate reservations, or the split,
    // for an already-attached file.
    await scheduled(await file(12800, true), 'sent')
    await storyDraft(await file(25600, true), {state: 'published'})
    await inMailDraft(await file(51200, true), 'sent')

    const data = (await authed(owner.accessToken, 'GET', '/v1/me/storage-summary')).json().data
    expect(data.attachments.orphanCandidates).toMatchObject({
      count: 7, recordedBytes: '792',
      deletableNow: {count: 1, recordedBytes: '100', deletion: 'existing-single-attachment-delete-only'},
      blockedByDeadRows: {count: 6, recordedBytes: '692', reasonsMayOverlap: true},
    })
    expect(data.attachments.orphanCandidates.blockedByDeadRows.reasons).toEqual([
      {reason: 'postDraftRow', count: 2, recordedBytes: '57'},
      {reason: 'inMailDraftRow', count: 1, recordedBytes: '10'},
      {reason: 'storyDraftRow', count: 1, recordedBytes: '200'},
      {reason: 'scheduledPostRow', count: 3, recordedBytes: '432'},
    ])
    expect(data.attachments.orphanCandidates.definition).toContain('pending, publishing or failed')
    expect(data.attachments.surfaces).toContainEqual(
      {surface: 'draftOrScheduledReservations', count: 4, recordedBytes: '12000'})

    // The split is what the real delete does, not just wording: every
    // blocked file probed is refused, the live reservation is refused
    // and was never in the split, and the one deletable file goes.
    for (const blocked of [cancelled, deletedStory, sent, overlapping, pending]) {
      expect((await authed(owner.accessToken, 'DELETE', `/v1/attachments/${blocked}`)).statusCode).toBe(409)
    }
    expect((await authed(owner.accessToken, 'DELETE', `/v1/attachments/${plain}`)).statusCode).toBe(200)
    const after = (await authed(owner.accessToken, 'GET', '/v1/me/storage-summary')).json().data
    expect(after.attachments.orphanCandidates).toMatchObject({
      count: 6, recordedBytes: '692',
      deletableNow: {count: 0, recordedBytes: '0'},
      blockedByDeadRows: {count: 6, recordedBytes: '692'},
    })
  })

  it('searches only the owner archive by caption, highlight title and strict filters', async () => {
    const owner = await user('aro')
    const stranger = await user('arx')
    const beach = await createStory(owner.accessToken, 'Beach 100% day', 'public')
    const mountain = await createStory(owner.accessToken, 'Mountain 100x walk', 'followers')
    const fresh = await createStory(owner.accessToken, 'Fresh beach note', 'public')
    await createStory(stranger.accessToken, 'Beach secret of another', 'public')

    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    await db.updateTable('greenfield_story_items').set({created_at: old})
      .where('item_id', 'in', [beach.itemId, mountain.itemId]).execute()
    const highlight = await authed(owner.accessToken, 'POST', '/v1/stories/highlights', {title: 'Summer trips', itemIds: [beach.itemId]})
    expect(highlight.statusCode, highlight.body).toBe(201)

    const ids = async (query: string) => {
      const res = await authed(owner.accessToken, 'GET', `/v1/stories/archive?${query}`)
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data.items.map((item: any) => item.itemId) as string[]
    }
    // Caption text, owner-scoped: the stranger's beach story never appears.
    expect((await ids('q=beach')).sort()).toEqual([beach.itemId, fresh.itemId].sort())
    // Wildcards are literal.
    expect(await ids(`q=${encodeURIComponent('100%')}`)).toEqual([beach.itemId])
    // Highlight title finds the held item.
    expect(await ids('q=summer')).toEqual([beach.itemId])
    expect(await ids('state=expired&highlighted=true')).toEqual([beach.itemId])
    expect(await ids('state=expired&highlighted=false')).toEqual([mountain.itemId])
    expect(await ids('state=live')).toEqual([fresh.itemId])
    expect(await ids('visibility=followers')).toEqual([mountain.itemId])
    expect(await ids('mediaKind=video')).toEqual([])
    const from = new Date(old.getTime() - 60_000).toISOString()
    const to = new Date(old.getTime() + 60_000).toISOString()
    expect((await ids(`from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).sort())
      .toEqual([beach.itemId, mountain.itemId].sort())

    const filtered = (await authed(owner.accessToken, 'GET', '/v1/stories/archive?q=beach&state=expired')).json().data
    expect(filtered.filters).toEqual({q: 'beach', state: 'expired'})

    for (const bad of ['state=old', 'mediaKind=audio', 'visibility=everyone', 'highlighted=yes',
      'from=2026-02-31', 'from=not-a-date', 'from=2026-12-02&to=2026-12-01', `q=${'x'.repeat(101)}`, 'statee=live', 'q=beach&bogus=1']) {
      const res = await authed(owner.accessToken, 'GET', `/v1/stories/archive?${bad}`)
      expect(res.statusCode, bad).toBe(400)
    }

    // Expired, unhighlighted inline media: the owner can load their own
    // archive file; a stranger and an anonymous caller still cannot.
    const archive = (await authed(owner.accessToken, 'GET', '/v1/stories/archive?state=expired&highlighted=false')).json().data
    const file = archive.items[0].mediaUrl.split('/').pop()
    expect((await authed(owner.accessToken, 'GET', `/v1/media/stories/${file}`)).statusCode).toBe(200)
    expect((await authed(stranger.accessToken, 'GET', `/v1/media/stories/${file}`)).statusCode).toBe(404)
    expect((await app.inject({method: 'GET', url: `/v1/media/stories/${file}`})).statusCode).toBe(404)

    const capabilities = (await app.inject({method: 'GET', url: '/v1/stories/capabilities'})).json().data
    expect(capabilities.archiveSearch).toMatchObject({enabled: true, textFields: ['caption', 'highlightTitle'], dateOnlyTimezone: 'UTC'})
  })

  async function attachment(accountId: string, input: {kind: string; bytes: number; status: string; attached?: boolean; thumbnail?: boolean; preview?: boolean}) {
    const id = randomUUID()
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: id, owner_account_id: accountId, kind: input.kind, mime_type: 'application/octet-stream',
      original_filename: 'file.bin', byte_size: String(input.bytes), checksum: null,
      storage_key: input.status === 'ready' ? `${id}.bin` : null, storage_provider: 'filesystem',
      status: input.status, width: null, height: null, duration_seconds: null, page_count: null,
      thumbnail_key: input.thumbnail ? `${id}.thumb.jpg` : null, preview_key: input.preview ? `${id}.preview.jpg` : null,
      metadata: {}, attached_at: input.attached ? now : null, created_at: now, updated_at: now,
    } as any).execute()
    return id
  }

  async function createStory(accessToken: string, caption: string, visibility: string) {
    const created = await authed(accessToken, 'POST', '/v1/stories', {
      mediaKind: 'image', contentType: 'image/png', base64: PIXEL, caption, visibility, width: 1, height: 1,
    })
    expect(created.statusCode, created.body).toBe(201)
    const item = created.json().data.items.find((entry: any) => entry.caption === caption)
    expect(item, created.body).toBeTruthy()
    return {groupId: created.json().data.groupId as string, itemId: item.itemId as string}
  }

  async function user(prefix: string) {
    counter += 1
    const handle = `${prefix}${suffix}${counter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accountId = register.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, handle, accessToken: session.json().data.accessToken as string}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`}, ...(payload === undefined ? {} : {payload})})
  }
})
