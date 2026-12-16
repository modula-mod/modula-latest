import {randomUUID} from 'node:crypto'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {STANDARD_SESSION_CAPABILITIES} from '@modula/api-contracts'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {AttachmentPolicy} from '../src/domains/attachments/policy.js'
import {AttachmentService, inspectImageDimensions, verifyAttachmentSignature} from '../src/domains/attachments/service.js'
import {assertIdentityMediaAttachment, identityMediaStillUrl} from '../src/domains/profiles/identity-media.js'
import {SessionService} from '../src/security/session.js'

// Identity media (188): dedicated picture/cover history with reactions,
// flat comments and saves, GIF and short video, and a still url on the
// profile for old clients. The migration backfill (one item per existing
// profile_media row) is exercised against a pre-188 database in the PR
// verification; here the file itself is pinned so it cannot drift away.

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

describe('identity media policy (unit)', () => {
  it('accepts GIF bytes by signature and reads the canvas dimensions', () => {
    expect(AttachmentPolicy.definition('image/gif')).toMatchObject({kind: 'image', extension: 'gif', maxBytes: 10 * 1024 * 1024})
    expect(() => verifyAttachmentSignature('image/gif', gif)).not.toThrow()
    expect(() => verifyAttachmentSignature('image/gif', Buffer.from('GIF99a-not-a-gif'))).toThrow(/do not match/)
    expect(inspectImageDimensions('image/gif', gif)).toEqual({width: 1, height: 1})
  })

  it('gates GIF and video binding and always writes a still url', () => {
    const base: any = {
      attachment_id: randomUUID(), owner_account_id: 'a', kind: 'image', mime_type: 'image/gif',
      original_filename: 'a.gif', byte_size: '100', checksum: null, storage_key: 'x.gif',
      storage_provider: 'filesystem', status: 'ready', width: 1, height: 1, duration_seconds: null,
      page_count: null, thumbnail_key: 't', preview_key: 'p', metadata: {}, attached_at: null,
      created_at: new Date(), updated_at: new Date(),
    }
    expect(() => assertIdentityMediaAttachment(base)).not.toThrow()
    expect(identityMediaStillUrl('https://api.example.test', base)).toContain('/preview')
    expect(() => assertIdentityMediaAttachment({...base, byte_size: String(10 * 1024 * 1024 + 1)}))
      .toThrow(expect.objectContaining({code: 'VALIDATION_FAILED'}))
    expect(() => assertIdentityMediaAttachment({...base, preview_key: null}))
      .toThrow(expect.objectContaining({code: 'CONFLICT'}))
    const video = {...base, kind: 'video', mime_type: 'video/mp4', duration_seconds: 15}
    expect(() => assertIdentityMediaAttachment(video)).not.toThrow()
    expect(identityMediaStillUrl('https://api.example.test', video)).toContain('/preview')
    expect(() => assertIdentityMediaAttachment({...video, duration_seconds: 15.1}))
      .toThrow(expect.objectContaining({code: 'VALIDATION_FAILED'}))
    expect(() => assertIdentityMediaAttachment({...video, duration_seconds: null}))
      .toThrow(expect.objectContaining({code: 'CONFLICT'}))
    expect(() => assertIdentityMediaAttachment({...video, byte_size: String(25 * 1024 * 1024 + 1)}))
      .toThrow(expect.objectContaining({code: 'VALIDATION_FAILED'}))
    expect(() => assertIdentityMediaAttachment({...base, kind: 'pdf', mime_type: 'application/pdf'}))
      .toThrow(expect.objectContaining({code: 'CONFLICT'}))
    const still = {...base, mime_type: 'image/png'}
    expect(identityMediaStillUrl('https://api.example.test/', still)).toContain('/content')
  })

  it('migration backfills one item per binding and widens saved, reports and tabs', async () => {
    const sql = await readFile(new URL('../migrations/188_identity_media.sql', import.meta.url), 'utf8')
    expect(sql).toContain('FROM profile_media')
    expect(sql).toContain('updated_at, NULL')
    expect(sql).toContain("'profile_media'")
    expect(sql).toContain("'pictures'")
    expect(sql).toContain('PROVISIONAL')
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('identity media integration', () => {
  let db: ModulaDb
  let root: string
  let service: AttachmentService
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let serverDb: Awaited<ReturnType<typeof createServer>>['db']
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = identity('owner', suffix)
  const viewer = identity('viewer', suffix)
  const outsider = identity('outsider', suffix)
  const tokens = new Map<string, string>()
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )
  let firstAvatar = ''
  let secondAvatar = ''
  let firstItem = ''

  const call = (method: string, url: string, who?: {actorId: string}, payload?: unknown) => app.inject({
    method: method as any, url,
    headers: who ? {authorization: `Bearer ${tokens.get(who.actorId)}`} : {},
    ...(payload === undefined ? {} : {payload: payload as any}),
  })
  const upload = async (filename: string, mimeType: string, bytes: Buffer) => {
    const created = await service.createUpload(owner.accountId, {filename, mimeType, size: bytes.length})
    await service.upload(owner.accountId, created.uploadId, bytes)
    return created.attachmentId
  }
  const list = async (who?: {actorId: string}, query = '') => {
    const res = await call('GET', `/v1/profiles/${owner.profileId}/identity-media${query}`, who)
    expect(res.statusCode, res.body).toBe(200)
    return res.json().data as {items: any[]; nextCursor: string | null}
  }

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-identity-media-'))
    const config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4041',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
    })
    service = new AttachmentService(db, config)
    for (const person of [owner, viewer, outsider]) {
      await seedIdentity(db, person)
      tokens.set(person.actorId, (await new SessionService(db, config)
        .createSession(person.actorId, STANDARD_SESSION_CAPABILITIES)).token)
    }
    const server = await createServer(config)
    app = server.app
    serverDb = server.db
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await serverDb?.destroy()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  it('advertises the capability and the Pictures tab', async () => {
    const meta = await call('GET', '/v1/meta')
    expect(meta.statusCode, meta.body).toBe(200)
    expect(meta.json().data.capabilities.identityMedia).toEqual({enabled: true, maxVideoSeconds: 15})
    const profile = await call('GET', `/v1/profiles/${owner.handle}`)
    expect(profile.statusCode, profile.body).toBe(200)
    expect(profile.json().data.tabs.map((tab: any) => tab.builtinKey))
      .toEqual(['posts', 'media', 'pictures', 'video', 'modules', 'saved'])
    expect(profile.json().data.tabs.find((tab: any) => tab.builtinKey === 'pictures').title).toBe('Pictures')
    // An identity with no bound picture has an empty history, not an error.
    expect(await list()).toEqual({items: [], nextCursor: null})
  })

  it('keeps history on replace, cleanup-safe, with cursor pages and kind filter', async () => {
    firstAvatar = await upload('one.png', 'image/png', png)
    const bound = await call('POST', '/v1/profiles/me/avatar', owner,
      {attachmentId: firstAvatar, altText: '  First picture  '})
    expect(bound.statusCode, bound.body).toBe(200)
    expect(bound.json().data.avatarUri).toBe(`https://api.example.test/v1/attachments/${firstAvatar}/content`)

    secondAvatar = await upload('two.png', 'image/png', png)
    expect((await call('POST', '/v1/profiles/me/avatar', owner, {attachmentId: secondAvatar})).statusCode).toBe(200)

    const page = await list()
    expect(page.items).toHaveLength(2)
    const first = page.items.find(item => item.attachmentId === firstAvatar)
    const second = page.items.find(item => item.attachmentId === secondAvatar)
    firstItem = first.id
    expect(first).toMatchObject({
      profileId: owner.profileId, kind: 'avatar', mediaKind: 'image', mimeType: 'image/png',
      altText: 'First picture', isCurrent: false, reactionCount: 0, commentCount: 0,
      viewerReaction: null, viewerSaved: false, canComment: false,
    })
    expect(first.url).toContain(`/v1/attachments/${firstAvatar}/content`)
    expect(second.isCurrent).toBe(true)
    // The replaced picture keeps attached_at, so orphan cleanup cannot
    // take it, and its bytes still answer where the profile is visible.
    const row = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', firstAvatar).executeTakeFirstOrThrow()
    expect(row.attached_at).not.toBeNull()
    expect((await call('GET', `/v1/attachments/${firstAvatar}/content`)).statusCode).toBe(200)

    expect((await list(undefined, '?kind=cover')).items).toEqual([])
    expect((await call('GET', `/v1/profiles/${owner.profileId}/identity-media?kind=poster`)).statusCode).toBe(400)
    const one = await list(undefined, '?limit=1')
    expect(one.items).toHaveLength(1)
    expect(one.nextCursor).toBeTruthy()
    const rest = await list(undefined, `?limit=1&cursor=${encodeURIComponent(one.nextCursor!)}`)
    expect(rest.items).toHaveLength(1)
    expect(rest.nextCursor).toBeNull()
    expect(new Set([one.items[0].id, rest.items[0].id]).size).toBe(2)
    expect((await call('GET', `/v1/profiles/${owner.profileId}/identity-media?cursor=nope`)).statusCode).toBe(400)
  })

  it('binds a GIF and a probed short video behind a still url, and refuses the rest', async () => {
    const gifId = await upload('moving.gif', 'image/gif', gif)
    const gifRow = await db.selectFrom('attachments').selectAll()
      .where('attachment_id', '=', gifId).executeTakeFirstOrThrow()
    expect(gifRow).toMatchObject({kind: 'image', mime_type: 'image/gif', width: 1, height: 1})
    expect(gifRow.preview_key, 'sharp still derivative for the GIF').toBeTruthy()
    const bound = await call('POST', '/v1/profiles/me/cover', owner, {attachmentId: gifId, altText: 'Moving cover'})
    expect(bound.statusCode, bound.body).toBe(200)
    // Old clients get the still preview, never the animation.
    expect(bound.json().data.coverUri).toBe(`https://api.example.test/v1/attachments/${gifId}/preview`)
    const gifItem = (await list(undefined, '?kind=cover')).items[0]
    expect(gifItem).toMatchObject({mediaKind: 'image', mimeType: 'image/gif', isCurrent: true})
    expect(gifItem.url).toContain('/content')
    expect(gifItem.previewUrl).toContain('/preview')
    expect((await call('GET', `/v1/attachments/${gifId}/content`)).statusCode).toBe(200)
    expect((await call('GET', `/v1/attachments/${gifId}/preview`)).statusCode).toBe(200)

    // A container-signature clip the probe cannot read: unprobed is refused,
    // then the probed facts a real ffprobe + poster would write are seeded.
    const clip = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
    const videoId = await upload('clip.mp4', 'video/mp4', clip)
    expect((await call('POST', '/v1/profiles/me/cover', owner, {attachmentId: videoId})).statusCode).toBe(409)
    await db.updateTable('attachments')
      .set({duration_seconds: 16, width: 720, height: 1280, preview_key: `${videoId}.preview.jpg`, thumbnail_key: `${videoId}.thumb.jpg`})
      .where('attachment_id', '=', videoId).execute()
    expect((await call('POST', '/v1/profiles/me/cover', owner, {attachmentId: videoId})).statusCode).toBe(400)
    await db.updateTable('attachments').set({duration_seconds: 10})
      .where('attachment_id', '=', videoId).execute()
    const videoBound = await call('POST', '/v1/profiles/me/cover', owner, {attachmentId: videoId})
    expect(videoBound.statusCode, videoBound.body).toBe(200)
    expect(videoBound.json().data.coverUri).toBe(`https://api.example.test/v1/attachments/${videoId}/preview`)
    const videoItem = (await list(undefined, '?kind=cover')).items.find(item => item.attachmentId === videoId)
    expect(videoItem).toMatchObject({mediaKind: 'video', mimeType: 'video/mp4', durationSeconds: 10, width: 720, height: 1280, isCurrent: true})
  })

  it('reactions, saves and flat comments carry viewer state', async () => {
    expect((await call('PUT', `/v1/identity-media/${firstItem}/reaction`, viewer, {type: 'love'})).json().data)
      .toEqual({viewerReaction: 'love', reactionCount: 1})
    // PUT is idempotent, not a toggle.
    expect((await call('PUT', `/v1/identity-media/${firstItem}/reaction`, viewer, {type: 'love'})).json().data)
      .toEqual({viewerReaction: 'love', reactionCount: 1})
    expect((await call('PUT', `/v1/identity-media/${firstItem}/reaction`, viewer, {type: 'like'})).json().data)
      .toEqual({viewerReaction: 'like', reactionCount: 1})
    expect((await call('PUT', `/v1/identity-media/${firstItem}/reaction`, viewer, {type: 'shrug'})).statusCode).toBe(400)
    expect((await call('PUT', `/v1/identity-media/${firstItem}/reaction`, undefined, {type: 'like'})).statusCode).toBe(401)

    expect((await call('POST', `/v1/identity-media/${firstItem}/save`, viewer)).json().data).toEqual({saved: true})
    expect((await call('POST', `/v1/identity-media/${firstItem}/save`, viewer)).statusCode).toBe(200)
    const saved = await call('GET', '/v1/me/saved-items?type=profile_media', viewer)
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().data.items.map((item: any) => item.itemId)).toContain(firstItem)

    const comment = await call('POST', `/v1/identity-media/${firstItem}/comments`, viewer, {text: '  Lovely picture  '})
    expect(comment.statusCode, comment.body).toBe(201)
    expect(comment.json().data).toMatchObject({
      itemId: firstItem, text: 'Lovely picture', canDelete: true,
      author: {id: viewer.profileId, handle: viewer.handle},
    })
    const commentId = comment.json().data.id
    expect((await call('POST', `/v1/identity-media/${firstItem}/comments`, viewer, {text: 'x'.repeat(1001)})).statusCode).toBe(400)
    expect((await call('POST', `/v1/identity-media/${firstItem}/comments`, viewer, {text: '   '})).statusCode).toBe(400)

    const seen = (await list(viewer)).items.find(item => item.id === firstItem)
    expect(seen).toMatchObject({reactionCount: 1, commentCount: 1, viewerReaction: 'like', viewerSaved: true, canComment: true})
    const comments = await call('GET', `/v1/identity-media/${firstItem}/comments`, outsider)
    expect(comments.json().data.items).toHaveLength(1)
    expect(comments.json().data.items[0].canDelete).toBe(false)
    expect(comments.json().data.nextCursor).toBeNull()
    expect((await call('DELETE', `/v1/identity-media/comments/${commentId}`, outsider)).statusCode).toBe(403)
    // The identity whose picture it is may remove it.
    expect((await call('DELETE', `/v1/identity-media/comments/${commentId}`, owner)).statusCode).toBe(200)
    expect((await call('GET', `/v1/identity-media/${firstItem}/comments`)).json().data.items).toEqual([])

    expect((await call('DELETE', `/v1/identity-media/${firstItem}/reaction`, viewer)).json().data)
      .toEqual({viewerReaction: null, reactionCount: 0})
    // Saved again for the delete-item proof below.
    expect((await call('POST', `/v1/identity-media/${firstItem}/save`, viewer)).statusCode).toBe(200)
  })

  it('inherits profile visibility and blocks, with no existence leak', async () => {
    await db.updateTable('profiles').set({visibility: 'private'}).where('id', '=', owner.profileId).execute()
    expect((await call('GET', `/v1/profiles/${owner.profileId}/identity-media`)).statusCode).toBe(404)
    expect((await call('GET', `/v1/profiles/${owner.profileId}/identity-media`, viewer)).statusCode).toBe(404)
    expect((await call('PUT', `/v1/identity-media/${firstItem}/reaction`, viewer, {type: 'like'})).statusCode).toBe(404)
    expect((await call('POST', `/v1/identity-media/${firstItem}/comments`, viewer, {text: 'hello'})).statusCode).toBe(404)
    expect((await call('GET', `/v1/attachments/${firstAvatar}/content`, viewer)).statusCode).toBe(403)
    expect((await list(owner)).items.length).toBeGreaterThan(0)
    // Own saved pointer can still be removed while the picture is private.
    expect((await call('DELETE', `/v1/identity-media/${firstItem}/save`, viewer)).json().data).toEqual({saved: false})
    await db.updateTable('profiles').set({visibility: 'public'}).where('id', '=', owner.profileId).execute()
    expect((await call('POST', `/v1/identity-media/${firstItem}/save`, viewer)).statusCode).toBe(200)

    expect((await call('POST', `/v1/profiles/${viewer.profileId}/block`, owner)).statusCode).toBe(200)
    expect((await call('GET', `/v1/profiles/${owner.profileId}/identity-media`, viewer)).statusCode).toBe(404)
    expect((await call('GET', `/v1/attachments/${firstAvatar}/content`, viewer)).statusCode).toBe(403)
    expect((await call('DELETE', `/v1/profiles/${viewer.profileId}/block`, owner)).statusCode).toBe(200)
    expect((await call('GET', `/v1/profiles/${owner.profileId}/identity-media`, viewer)).statusCode).toBe(200)
    expect((await call('GET', `/v1/identity-media/${randomUUID()}/comments`, viewer)).statusCode).toBe(404)
    expect((await call('GET', '/v1/identity-media/not-a-uuid/comments', viewer)).statusCode).toBe(400)
  })

  it('reports through the existing store', async () => {
    const report = await call('POST', '/v1/reports', viewer,
      {targetType: 'profile_media', targetId: firstItem, category: 'spam'})
    expect(report.statusCode, report.body).toBe(201)
    expect(report.json().data).toMatchObject({targetType: 'profile_media', targetId: firstItem, status: 'open'})
    expect((await call('POST', '/v1/reports', viewer,
      {targetType: 'profile_media', targetId: randomUUID(), category: 'spam'})).statusCode).toBe(404)
    expect((await call('POST', '/v1/reports', viewer,
      {targetType: 'profile_media', targetId: 'not-a-uuid', category: 'spam'})).statusCode).toBe(404)
  })

  it('unset keeps history, make-current restores, delete-item is separate', async () => {
    const unset = await call('DELETE', '/v1/profiles/me/avatar', owner)
    expect(unset.statusCode, unset.body).toBe(200)
    expect(unset.json().data.avatarUri).toBeUndefined()
    const avatars = (await list(owner, '?kind=avatar')).items
    expect(avatars).toHaveLength(2)
    expect(avatars.every(item => !item.isCurrent)).toBe(true)

    // Only the owner may make an item current or delete it.
    expect((await call('POST', `/v1/profiles/me/identity-media/${firstItem}/current`, viewer)).statusCode).toBe(404)
    expect((await call('DELETE', `/v1/profiles/me/identity-media/${firstItem}`, viewer)).statusCode).toBe(404)

    const current = await call('POST', `/v1/profiles/me/identity-media/${firstItem}/current`, owner)
    expect(current.statusCode, current.body).toBe(200)
    expect(current.json().data).toMatchObject({id: firstItem, isCurrent: true})
    const profile = await call('GET', `/v1/profiles/${owner.handle}`)
    expect(profile.json().data.avatarUri).toContain(firstAvatar)

    const deleted = await call('DELETE', `/v1/profiles/me/identity-media/${firstItem}`, owner)
    expect(deleted.statusCode, deleted.body).toBe(200)
    expect(deleted.json().data).toEqual({deleted: true, wasCurrent: true})
    expect((await list(owner, '?kind=avatar')).items.map(item => item.id)).not.toContain(firstItem)
    expect((await call('GET', `/v1/profiles/${owner.handle}`)).json().data.avatarUri).toBeUndefined()
    // Expired bytes answer nobody, the owner included; the saved pointer went too.
    expect((await call('GET', `/v1/attachments/${firstAvatar}/content`, owner)).statusCode).toBe(404)
    const saved = await call('GET', '/v1/me/saved-items?type=profile_media', viewer)
    expect(saved.json().data.items.map((item: any) => item.itemId)).not.toContain(firstItem)
    expect((await call('DELETE', `/v1/profiles/me/identity-media/${firstItem}`, owner)).statusCode).toBe(404)
  })

  it('an external URL change unsets the pointer and invents no item', async () => {
    const second = (await list(owner, '?kind=avatar')).items.find(item => item.attachmentId === secondAvatar)
    expect((await call('POST', `/v1/profiles/me/identity-media/${second.id}/current`, owner)).statusCode).toBe(200)
    const patched = await call('PATCH', '/v1/profiles/me', owner, {avatarUri: 'https://example.com/elsewhere.jpg'})
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.avatarUri).toBe('https://example.com/elsewhere.jpg')
    const avatars = (await list(owner, '?kind=avatar')).items
    expect(avatars).toHaveLength(1)
    expect(avatars[0].isCurrent).toBe(false)
  })
})

function identity(kind: string, suffix: string) {
  return {
    accountId: `im188-${kind}-account-${suffix}`,
    actorId: `im188-${kind}-actor-${suffix}`,
    profileId: `im188-${kind}-profile-${suffix}`,
    handle: `im${kind}${suffix}`.slice(0, 24),
  }
}

async function seedIdentity(db: ModulaDb, value: ReturnType<typeof identity>) {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: value.accountId, primary_handle: value.handle, status: 'active', created_at: now, updated_at: now}).execute()
  await db.insertInto('actors').values({id: value.actorId, account_id: value.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
  await db.insertInto('profiles').values({
    id: value.profileId, actor_id: value.actorId, handle: value.handle, display_name: value.handle, kind: 'person', bio: '',
    avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
    website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available',
    focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', module_count: 0,
    featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
  }).execute()
}
