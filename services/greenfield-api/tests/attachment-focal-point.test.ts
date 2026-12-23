import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {STANDARD_SESSION_CAPABILITIES} from '@modula/api-contracts'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {focalPointFromMetadata, parseFocalPointInput} from '../src/domains/attachments/focal-point.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {SessionService} from '../src/security/session.js'

describe('find 856 focal point parsing', () => {
  it('accepts the corners and quantises to four decimals', () => {
    expect(parseFocalPointInput({x: 0, y: 1})).toEqual({x: 0, y: 1})
    expect(parseFocalPointInput({x: 0.123456, y: 0.75})).toEqual({x: 0.1235, y: 0.75})
  })

  it('rejects out-of-range, non-number, missing and extra fields', () => {
    for (const input of [{x: 1.1, y: 0}, {x: 0, y: -0.1}, {x: '0.5', y: 0}, {x: 0.5}, {x: 0, y: 0, z: 0}, {x: Number.NaN, y: 0}, null, [0, 0]]) {
      expect(() => parseFocalPointInput(input)).toThrow(/focal point/)
    }
  })

  it('reads a malformed stored value as no focal point', () => {
    expect(focalPointFromMetadata({focalPoint: {x: 0.25, y: 0.75}})).toEqual({x: 0.25, y: 0.75})
    expect(focalPointFromMetadata({focalPoint: {x: 2, y: 0}})).toBeUndefined()
    expect(focalPointFromMetadata({focalPoint: 'centre'})).toBeUndefined()
    expect(focalPointFromMetadata({})).toBeUndefined()
    expect(focalPointFromMetadata(null)).toBeUndefined()
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('find 856 focal point integration', () => {
  let db: ModulaDb
  let root: string
  let service: AttachmentService
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let serverDb: Awaited<ReturnType<typeof createServer>>['db']
  let bearer: string
  let otherBearer: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = identity('owner', suffix)
  const other = identity('other', suffix)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-f856-'))
    const config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4028',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
    })
    service = new AttachmentService(db, config)
    await seedIdentity(db, owner)
    await seedIdentity(db, other)
    bearer = (await new SessionService(db, config).createSession(owner.actorId, STANDARD_SESSION_CAPABILITIES)).token
    otherBearer = (await new SessionService(db, config).createSession(other.actorId, STANDARD_SESSION_CAPABILITIES)).token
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

  async function uploadPng(metadata?: Record<string, unknown>) {
    const upload = await service.createUpload(owner.accountId, {filename: 'frame.png', mimeType: 'image/png', size: png.length, metadata})
    await service.upload(owner.accountId, upload.uploadId, png)
    return upload.attachmentId
  }

  const put = (id: string, payload: unknown, token = bearer) => app.inject({
    method: 'PUT', url: `/v1/attachments/${id}/focal-point`,
    headers: {authorization: `Bearer ${token}`}, payload: payload as any,
  })

  it('only the owner can set one, only on a ready image, and upload hints cannot smuggle one in', async () => {
    const id = await uploadPng({width: 999, focalPoint: {x: 0, y: 0}})
    const before = await app.inject({method: 'GET', url: `/v1/attachments/${id}`, headers: {authorization: `Bearer ${bearer}`}})
    expect(before.statusCode, before.body).toBe(200)
    expect(before.json().data.attachment.focalPoint).toBeUndefined()

    expect((await put(id, {x: 0.5, y: 0.5}, otherBearer)).statusCode).toBe(404)
    expect((await put(randomUUID(), {x: 0.5, y: 0.5})).statusCode).toBe(404)
    expect((await put(id, {x: 1.5, y: 0.5})).statusCode).toBe(400)
    expect((await put(id, {x: 0.5, y: 0.5, note: 'face'})).statusCode).toBe(400)

    const pdf = await service.createUpload(owner.accountId, {filename: 'a.pdf', mimeType: 'application/pdf', size: 7})
    await service.upload(owner.accountId, pdf.uploadId, Buffer.from('%PDF-1\n'))
    expect((await put(pdf.attachmentId, {x: 0.5, y: 0.5})).statusCode).toBe(400)

    const unready = await service.createUpload(owner.accountId, {filename: 'later.png', mimeType: 'image/png', size: png.length})
    expect((await put(unready.attachmentId, {x: 0.5, y: 0.5})).statusCode).toBe(409)

    const set = await put(id, {x: 0.123456, y: 0.75})
    expect(set.statusCode, set.body).toBe(200)
    expect(set.json().data).toEqual({attachmentId: id, focalPoint: {x: 0.1235, y: 0.75}})

    // The upload-time hint beside it is preserved, not overwritten.
    const row = await db.selectFrom('attachments').select('metadata').where('attachment_id', '=', id).executeTakeFirstOrThrow()
    expect(row.metadata).toEqual({width: 999, focalPoint: {x: 0.1235, y: 0.75}})

    // Unpublished: the point is as private as the bytes.
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${id}/focal-point`})).statusCode).toBe(403)
    expect((await app.inject({
      method: 'GET', url: `/v1/attachments/${id}/focal-point`, headers: {authorization: `Bearer ${otherBearer}`},
    })).statusCode).toBe(403)
    const own = await app.inject({method: 'GET', url: `/v1/attachments/${id}/focal-point`, headers: {authorization: `Bearer ${bearer}`}})
    expect(own.json().data.focalPoint).toEqual({x: 0.1235, y: 0.75})
  })

  it('rides inline on the post attachment, follows the post audience live, and clears idempotently', async () => {
    const id = await uploadPng()
    expect((await put(id, {x: 0.25, y: 0.75})).statusCode).toBe(200)
    const published = await app.inject({
      method: 'POST', url: '/v1/posts', headers: {authorization: `Bearer ${bearer}`},
      payload: {text: 'Keep this in frame', audience: 'public', idempotencyKey: `f856-${suffix}`, content: [{type: 'image', attachmentId: id}]},
    })
    expect(published.statusCode, published.body).toBe(201)
    const postId = published.json().data.id
    expect(published.json().data.content[0].attachment.focalPoint).toEqual({x: 0.25, y: 0.75})

    const fetched = await app.inject({method: 'GET', url: `/v1/posts/${postId}`})
    expect(fetched.statusCode, fetched.body).toBe(200)
    expect(fetched.json().data.content[0].attachment.focalPoint).toEqual({x: 0.25, y: 0.75})
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${id}/focal-point`})).statusCode).toBe(200)

    // Audience tightened after publishing: the next read is re-authorised.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', postId).execute()
    expect((await app.inject({method: 'GET', url: `/v1/attachments/${id}/focal-point`})).statusCode).toBe(403)

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cleared = await app.inject({
        method: 'DELETE', url: `/v1/attachments/${id}/focal-point`, headers: {authorization: `Bearer ${bearer}`},
      })
      expect(cleared.statusCode, cleared.body).toBe(200)
      expect(cleared.json().data).toEqual({attachmentId: id, focalPoint: null})
    }
    const own = await app.inject({method: 'GET', url: `/v1/attachments/${id}/focal-point`, headers: {authorization: `Bearer ${bearer}`}})
    expect(own.json().data.focalPoint).toBeNull()
  })
})

function identity(kind: string, suffix: string) {
  return {accountId: `f856-${kind}-account-${suffix}`, actorId: `f856-${kind}-actor-${suffix}`, profileId: `f856-${kind}-profile-${suffix}`, handle: `f856${kind}${suffix}`.slice(0, 24)}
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
