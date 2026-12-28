import {execSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {access, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {STANDARD_SESSION_CAPABILITIES} from '@modula/api-contracts'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import sharp from 'sharp'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {
  derivativeKey,
  derivativeUrl,
  generateImageDerivatives,
  generateVideoPoster,
} from '../src/domains/attachments/derivatives.js'
import {MessagingService} from '../src/domains/messaging/service.js'
import {PostWriteService} from '../src/domains/posts/writes.js'
import {SessionService} from '../src/security/session.js'
import {StoryService} from '../src/domains/stories/service.js'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

function binaryPresent(name: string): boolean {
  try {
    execSync(`command -v ${name}`, {stdio: 'ignore'})
    return true
  } catch {
    return false
  }
}

// The derivative tools are optional at runtime, so the suite adapts: where a
// tool is present the derivatives must exist; where it is absent the upload
// must still succeed with the URLs omitted. The VPS test host has both.
const hasFfmpeg = binaryPresent('ffmpeg')
const hasHeifConvert = binaryPresent('heif-convert')

describe('media derivatives (pure)', () => {
  it('builds stable derivative keys and URLs', () => {
    const id = randomUUID()
    expect(derivativeKey(id, 'thumbnail')).toBe(`${id}.thumb.jpg`)
    expect(derivativeKey(id, 'preview')).toBe(`${id}.preview.jpg`)
    expect(derivativeUrl('https://api.example.test/', id, 'thumbnail'))
      .toBe(`https://api.example.test/v1/attachments/${id}/thumbnail`)
  })

  it('returns null instead of throwing when a tool or the pixels are missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'modula-derivatives-unit-'))
    try {
      const truncated = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
      const sourcePath = join(root, 'broken.jpg')
      await writeFile(sourcePath, truncated)
      const id = randomUUID()
      await expect(generateImageDerivatives({attachmentsDir: root, attachmentId: id, sourcePath, mimeType: 'image/jpeg'}))
        .resolves.toBeNull()
      await expect(access(join(root, derivativeKey(id, 'thumbnail')))).rejects.toThrow()
      const video = await generateVideoPoster({
        attachmentsDir: root, attachmentId: randomUUID(), sourcePath, mimeType: 'video/mp4',
        ffmpegPath: '/nonexistent/ffmpeg',
      })
      expect(video).toBeNull()
      const heic = await generateImageDerivatives({
        attachmentsDir: root, attachmentId: randomUUID(), sourcePath, mimeType: 'image/heic',
        heifConvertPath: '/nonexistent/heif-convert',
      })
      expect(heic).toBeNull()
    } finally {
      await rm(root, {recursive: true, force: true})
    }
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('media derivatives integration', () => {
  let db: ModulaDb
  let root: string
  let service: AttachmentService
  let posts: PostWriteService
  let messaging: MessagingService
  let stories: StoryService
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let serverDb: Awaited<ReturnType<typeof createServer>>['db']
  let bearer: string
  let attackerBearer: string
  let listenUrl: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = identity('owner', suffix)
  const attacker = identity('attacker', suffix)
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-media-deriv-'))
    const config = configFor(root)
    service = new AttachmentService(db, config)
    posts = new PostWriteService(db, config)
    messaging = new MessagingService(db, {publicApiUrl: 'https://api.example.test'})
    stories = new StoryService(db, config)
    await seedIdentity(db, owner)
    await seedIdentity(db, attacker)
    bearer = (await new SessionService(db, config).createSession(owner.actorId, STANDARD_SESSION_CAPABILITIES)).token
    attackerBearer = (await new SessionService(db, config).createSession(attacker.actorId, STANDARD_SESSION_CAPABILITIES)).token
    const server = await createServer(config)
    app = server.app
    serverDb = server.db
    await app.ready()
    await app.listen({port: 0, host: '127.0.0.1'})
    const address = app.server.address()
    listenUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  })

  afterAll(async () => {
    await app?.close()
    await serverDb?.destroy()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  async function uploadImage(width = 1200, height = 800) {
    const jpeg = await sharp({create: {width, height, channels: 3, background: {r: 200, g: 90, b: 40}}})
      .jpeg({quality: 90}).toBuffer()
    const checksum = createHash('sha256').update(jpeg).digest('hex')
    const created = await service.createUpload(owner.accountId, {filename: 'photo.jpg', mimeType: 'image/jpeg', size: jpeg.length, checksum})
    const dto = await service.upload(owner.accountId, created.uploadId, jpeg)
    return {jpeg, dto, attachmentId: created.attachmentId}
  }

  it('generates a 480px thumbnail and a capped preview for a JPEG upload', async () => {
    const {jpeg, dto, attachmentId} = await uploadImage()
    expect(dto.status).toBe('ready')
    expect(dto.thumbnailURL).toBe(`https://api.example.test/v1/attachments/${attachmentId}/thumbnail`)
    expect(dto.previewURL).toBe(`https://api.example.test/v1/attachments/${attachmentId}/preview`)
    const thumbPath = join(root, 'attachments', derivativeKey(attachmentId, 'thumbnail'))
    const previewPath = join(root, 'attachments', derivativeKey(attachmentId, 'preview'))
    const thumb = await sharp(thumbPath).metadata()
    const preview = await sharp(previewPath).metadata()
    expect(thumb).toMatchObject({format: 'jpeg', width: 480, height: 320})
    // 1200px wide is below the 1280px preview cap, so the preview is the
    // original size; only the thumbnail is downscaled here.
    expect(preview).toMatchObject({format: 'jpeg', width: 1200, height: 800})
    expect((await readFile(thumbPath)).subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    expect(jpeg.length).toBeGreaterThan(4096)

    const thumbnail = await app.inject({method: 'GET', url: `/v1/attachments/${attachmentId}/thumbnail`, headers: {authorization: `Bearer ${bearer}`}})
    expect(thumbnail.statusCode, thumbnail.body).toBe(200)
    expect(thumbnail.headers['content-type']).toContain('image/jpeg')
    const previewRes = await app.inject({method: 'GET', url: `/v1/attachments/${attachmentId}/preview`, headers: {authorization: `Bearer ${bearer}`}})
    expect(previewRes.statusCode, previewRes.body).toBe(200)
    expect(previewRes.headers['content-type']).toContain('image/jpeg')
    const forbidden = await app.inject({method: 'GET', url: `/v1/attachments/${attachmentId}/thumbnail`, headers: {authorization: `Bearer ${attackerBearer}`}})
    expect(forbidden.statusCode).toBe(403)
    const anonymous = await app.inject({method: 'GET', url: `/v1/attachments/${attachmentId}/preview`})
    expect(anonymous.statusCode).toBe(403)
    const leftover = (await readdir(join(root, 'attachments'))).filter(name => name.includes('.tmp'))
    expect(leftover).toEqual([])
  })

  it('serves derivatives to anyone who can view the bound public post', async () => {
    const {attachmentId} = await uploadImage()
    const post = await posts.create(owner.actorId, {
      text: 'public photo', audience: 'public', idempotencyKey: `media-public-${suffix}`,
      content: [{type: 'image', attachmentId}],
    })
    expect(post.content?.[0]?.attachment.thumbnailURL).toContain(`/v1/attachments/${attachmentId}/thumbnail`)
    expect(post.content?.[0]?.attachment.previewURL).toContain(`/v1/attachments/${attachmentId}/preview`)
    const viewer = await app.inject({method: 'GET', url: `/v1/attachments/${attachmentId}/thumbnail`, headers: {authorization: `Bearer ${attackerBearer}`}})
    expect(viewer.statusCode, viewer.body).toBe(200)
  })

  it('generates derivatives for a tiny PNG without upscaling it', async () => {
    const small = await sharp({create: {width: 2, height: 2, channels: 4, background: {r: 10, g: 20, b: 30, alpha: 1}}})
      .png().toBuffer()
    const checksum = createHash('sha256').update(small).digest('hex')
    const created = await service.createUpload(owner.accountId, {filename: 'dot.png', mimeType: 'image/png', size: small.length, checksum})
    const dto = await service.upload(owner.accountId, created.uploadId, small)
    expect(dto.thumbnailURL).toBeDefined()
    expect(dto.previewURL).toBeDefined()
    const thumb = await sharp(join(root, 'attachments', derivativeKey(created.attachmentId, 'thumbnail'))).metadata()
    expect(thumb).toMatchObject({format: 'jpeg', width: 2, height: 2})
  })

  it('keeps the upload ready when the pixels cannot be decoded', async () => {
    // The long-standing post04 1x1 PNG fixture passes the service's
    // header-only inspection but carries a bad IDAT CRC, which libpng
    // rejects. The upload must stay `ready` with the URLs omitted, and the
    // derivative routes must 404 — the same graceful path as a missing tool.
    const checksum = createHash('sha256').update(png).digest('hex')
    const created = await service.createUpload(owner.accountId, {filename: 'dot.png', mimeType: 'image/png', size: png.length, checksum})
    const dto = await service.upload(owner.accountId, created.uploadId, png)
    expect(dto.status).toBe('ready')
    expect(dto.width).toBe(1)
    expect(dto.height).toBe(1)
    expect(dto.thumbnailURL).toBeUndefined()
    expect(dto.previewURL).toBeUndefined()
    const res = await app.inject({method: 'GET', url: `/v1/attachments/${created.attachmentId}/thumbnail`, headers: {authorization: `Bearer ${bearer}`}})
    expect(res.statusCode).toBe(404)
  })

  it('generates JPEG derivatives for HEIC, or skips them without failing the upload', async () => {
    const heic = await readFile(join(fixturesDir, 'sample.heic'))
    const created = await service.createUpload(owner.accountId, {filename: 'photo.heic', mimeType: 'image/heic', size: heic.length})
    const dto = await service.upload(owner.accountId, created.uploadId, heic)
    expect(dto.status).toBe('ready')
    if (hasHeifConvert) {
      expect(dto.thumbnailURL).toBeDefined()
      expect(dto.previewURL).toBeDefined()
      const thumb = await sharp(join(root, 'attachments', derivativeKey(created.attachmentId, 'thumbnail'))).metadata()
      expect(thumb).toMatchObject({format: 'jpeg', width: 480, height: 315})
    } else {
      expect(dto.thumbnailURL).toBeUndefined()
      expect(dto.previewURL).toBeUndefined()
    }
  })

  it('generates a poster thumbnail and preview for video, or skips them without failing the upload', async () => {
    const mp4 = await readFile(join(fixturesDir, 'sample.mp4'))
    const created = await service.createUpload(owner.accountId, {filename: 'clip.mp4', mimeType: 'video/mp4', size: mp4.length})
    const dto = await service.upload(owner.accountId, created.uploadId, mp4)
    expect(dto.status).toBe('ready')
    if (hasFfmpeg) {
      expect(dto.thumbnailURL).toBeDefined()
      expect(dto.previewURL).toBeDefined()
      const thumb = await sharp(join(root, 'attachments', derivativeKey(created.attachmentId, 'thumbnail'))).metadata()
      expect(thumb).toMatchObject({format: 'jpeg', width: 480, height: 270})
      const preview = await sharp(join(root, 'attachments', derivativeKey(created.attachmentId, 'preview'))).metadata()
      expect(preview).toMatchObject({format: 'jpeg', width: 640, height: 360})
    } else {
      expect(dto.thumbnailURL).toBeUndefined()
      expect(dto.previewURL).toBeUndefined()
    }
  })

  it('leaves PDFs without derivatives and answers 404 for their routes', async () => {
    const pdf = Buffer.from('%PDF-1\n')
    const created = await service.createUpload(owner.accountId, {filename: 'doc.pdf', mimeType: 'application/pdf', size: pdf.length})
    const dto = await service.upload(owner.accountId, created.uploadId, pdf)
    expect(dto.status).toBe('ready')
    expect(dto.thumbnailURL).toBeUndefined()
    expect(dto.previewURL).toBeUndefined()
    for (const kind of ['thumbnail', 'preview'] as const) {
      const res = await app.inject({method: 'GET', url: `/v1/attachments/${created.attachmentId}/${kind}`, headers: {authorization: `Bearer ${bearer}`}})
      expect(res.statusCode).toBe(404)
    }
    const unknown = await app.inject({method: 'GET', url: `/v1/attachments/${randomUUID()}/thumbnail`, headers: {authorization: `Bearer ${bearer}`}})
    expect(unknown.statusCode).toBe(404)
  })

  it('removes derivative files when an orphan attachment is removed', async () => {
    const {attachmentId} = await uploadImage()
    for (const kind of ['thumbnail', 'preview'] as const) {
      await access(join(root, 'attachments', derivativeKey(attachmentId, kind)))
    }
    await service.removeOrphan(owner.accountId, attachmentId)
    for (const key of [`${attachmentId}.jpg`, derivativeKey(attachmentId, 'thumbnail'), derivativeKey(attachmentId, 'preview')]) {
      await expect(access(join(root, 'attachments', key))).rejects.toThrow()
    }
  })

  it('carries derivative URLs on message attachments', async () => {
    const {attachmentId} = await uploadImage()
    const started = await messaging.startDirectConversation(owner.actorId, attacker.actorId)
    const message = await messaging.send(owner.actorId, started.conversation.id, {
      kind: 'media', attachments: [{attachmentId}],
    }, {accountId: owner.accountId, mediaEnabled: true})
    expect(message.attachments?.[0]?.id).toBe(attachmentId)
    expect(message.attachments?.[0]?.thumbnailUrl).toBe(`https://api.example.test/v1/attachments/${attachmentId}/thumbnail`)
    expect(message.attachments?.[0]?.previewUrl).toBe(`https://api.example.test/v1/attachments/${attachmentId}/preview`)
  })

  it('carries derivative URLs on story rail items', async () => {
    const {attachmentId} = await uploadImage()
    const group = await stories.create(owner.actorId, {mediaKind: 'image', attachmentId, visibility: 'public'})
    expect(group.items).toHaveLength(1)
    expect(group.items[0]?.thumbnailUrl).toBe(`https://api.example.test/v1/attachments/${attachmentId}/thumbnail`)
    expect(group.items[0]?.previewUrl).toBe(`https://api.example.test/v1/attachments/${attachmentId}/preview`)
  })

  it('stores display dimensions for a portrait EXIF JPEG and carries them on the story item', async () => {
    // Landscape pixels, EXIF orientation 6: the derivatives are rotated
    // to portrait, so the canonical size must be portrait too, whatever
    // dimensions the client hinted at session creation.
    const jpeg = await sharp({create: {width: 1200, height: 800, channels: 3, background: {r: 30, g: 60, b: 90}}})
      .withMetadata({orientation: 6}).jpeg({quality: 90}).toBuffer()
    const created = await service.createUpload(owner.accountId, {
      filename: 'portrait.jpg', mimeType: 'image/jpeg', size: jpeg.length,
      metadata: {width: 1200, height: 800},
    })
    const dto = await service.upload(owner.accountId, created.uploadId, jpeg)
    expect(dto.status).toBe('ready')
    expect(dto.width).toBe(800)
    expect(dto.height).toBe(1200)
    const thumb = await sharp(join(root, 'attachments', derivativeKey(created.attachmentId, 'thumbnail'))).metadata()
    expect(thumb.width).toBeLessThan(thumb.height!)

    const group = await stories.create(owner.actorId, {mediaKind: 'image', attachmentId: created.attachmentId, visibility: 'public'})
    const item = group.items.find(entry => entry.mediaUrl?.includes(created.attachmentId))
    expect(item?.width).toBe(800)
    expect(item?.height).toBe(1200)
    // A viewer who may not see the group gets nothing at all, dimensions included.
    const hidden = await stories.create(owner.actorId, {mediaKind: 'image', attachmentId: (await uploadImage()).attachmentId, visibility: 'close'})
    await expect(stories.getGroup(hidden.groupId, attacker.actorId)).resolves.toBeNull()
  })

  it('stores HEIC dimensions even when no pixel decoder is present', async () => {
    const heic = await readFile(join(fixturesDir, 'sample.heic'))
    const created = await service.createUpload(owner.accountId, {filename: 'sized.heic', mimeType: 'image/heic', size: heic.length})
    const dto = await service.upload(owner.accountId, created.uploadId, heic)
    expect(dto.status).toBe('ready')
    expect(dto.width).toBe(640)
    expect(dto.height).toBe(420)
  })

  it('accepts an attachment PUT larger than the global body limit (audit: per-route 100 MiB override)', async () => {
    // Real HTTP, not inject: the global limit (4096 bytes in this config)
    // must reject an oversized JSON post, while the same server accepts a
    // much larger octet-stream PUT on the attachment route.
    const bigText = await fetch(`${listenUrl}/v1/posts`, {
      method: 'POST',
      headers: {authorization: `Bearer ${bearer}`, 'content-type': 'application/json'},
      body: JSON.stringify({text: 'x'.repeat(4500), idempotencyKey: `media-big-${suffix}`}),
    })
    expect(bigText.status).toBe(413)

    const jpeg = await sharp({create: {width: 1600, height: 1200, channels: 3, background: {r: 20, g: 140, b: 90}}})
      .jpeg({quality: 90}).toBuffer()
    expect(jpeg.length).toBeGreaterThan(4096)
    const created = await fetch(`${listenUrl}/v1/attachments/uploads`, {
      method: 'POST',
      headers: {authorization: `Bearer ${bearer}`, 'content-type': 'application/json'},
      body: JSON.stringify({filename: 'big.jpg', mimeType: 'image/jpeg', size: jpeg.length}),
    })
    const createdText = await created.text()
    expect(created.status, createdText).toBe(201)
    const session = JSON.parse(createdText).data
    const uploaded = await fetch(`${listenUrl}/v1/attachments/uploads/${session.uploadId}/content`, {
      method: 'PUT',
      headers: {authorization: `Bearer ${bearer}`, 'content-type': 'application/octet-stream'},
      body: jpeg as unknown as BodyInit,
    })
    const uploadedText = await uploaded.text()
    expect(uploaded.status, uploadedText).toBe(200)
    const body = JSON.parse(uploadedText)
    expect(body.data.attachment.status).toBe('ready')
    expect(body.data.attachment.thumbnailURL).toContain('/thumbnail')
  })

  it('accepts 10 post content items and rejects 11 (audit: client maxMediaCount)', async () => {
    const ids: string[] = []
    for (let i = 0; i < 11; i += 1) {
      const created = await service.createUpload(owner.accountId, {filename: `n${i}.png`, mimeType: 'image/png', size: png.length})
      await service.upload(owner.accountId, created.uploadId, png)
      ids.push(created.attachmentId)
    }
    const ten = await posts.create(owner.actorId, {
      text: 'ten', idempotencyKey: `media-ten-${suffix}`,
      content: ids.slice(0, 10).map(attachmentId => ({type: 'image' as const, attachmentId})),
    })
    expect(ten.content).toHaveLength(10)
    await expect(posts.create(owner.actorId, {
      text: 'eleven', idempotencyKey: `media-eleven-${suffix}`,
      content: ids.map(attachmentId => ({type: 'image' as const, attachmentId})),
    })).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })
})

function identity(kind: string, suffix: string) {
  return {accountId: `media-${kind}-account-${suffix}`, actorId: `media-${kind}-actor-${suffix}`, profileId: `media-${kind}-profile-${suffix}`, handle: `med${kind}${suffix}`.slice(0, 24)}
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

function configFor(root: string) {
  // Deliberately tiny global body limit: the legacy media cap (1024) must
  // stay below it for boot, while the attachment PUT must still accept
  // multi-megabyte bodies through its per-route 100 MiB override.
  return loadConfig({
    NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4028',
    MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
    MODULA_MEDIA_UPLOAD_MAX_BYTES: '1024', MODULA_REQUEST_BODY_LIMIT_BYTES: '4096',
    MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
  })
}
