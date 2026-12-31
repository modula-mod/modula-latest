import {randomUUID} from 'node:crypto'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import sharp from 'sharp'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {generatePlaceholder, storedPlaceholder} from '../src/domains/attachments/placeholder.js'
import {backfillAttachmentPlaceholders} from '../src/domains/attachments/placeholder-backfill.js'
import {AttachmentService, toDto} from '../src/domains/attachments/service.js'
import {PostWriteService} from '../src/domains/posts/writes.js'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

function decode(pixels: string) {
  const words = Buffer.from(pixels, 'base64')
  return Array.from({length: words.length / 2}, (_, index) => {
    const word = words.readUInt16BE(index * 2)
    return [12, 8, 4, 0].map(shift => ((word >> shift) & 0xf) * 17)
  })
}

describe('find 992 placeholder (pure)', () => {
  it('keeps shape, alpha and a real average colour, and refuses malformed stored values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'modula-placeholder-unit-'))
    try {
      const wide = join(root, 'wide.png')
      await sharp({create: {width: 800, height: 200, channels: 4, background: {r: 255, g: 0, b: 0, alpha: 0.5}}}).png().toFile(wide)
      const placeholder = await generatePlaceholder(wide)
      expect(placeholder).toMatchObject({version: 1, width: 8, height: 2, averageColor: '#FF0000'})
      expect(Buffer.from(placeholder!.pixels, 'base64').length).toBe(32)
      expect(decode(placeholder!.pixels).every(([r, g, b, a]) => r === 255 && g === 0 && b === 0 && a! >= 119 && a! <= 136)).toBe(true)
      expect(storedPlaceholder({placeholder})).toEqual(placeholder)

      const clear = join(root, 'clear.png')
      await sharp({create: {width: 40, height: 40, channels: 4, background: {r: 10, g: 200, b: 90, alpha: 0}}}).png().toFile(clear)
      expect((await generatePlaceholder(clear))?.averageColor).toBeNull()

      const broken = join(root, 'broken.jpg')
      await writeFile(broken, Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
      await expect(generatePlaceholder(broken)).resolves.toBeNull()

      for (const bad of [
        null, {}, {placeholder: 'x'},
        {placeholder: {...placeholder, version: 2}},
        {placeholder: {...placeholder, width: 9}},
        {placeholder: {...placeholder, width: 7}},
        {placeholder: {...placeholder, averageColor: 'red'}},
        {placeholder: {...placeholder, pixels: '!!!'}},
        {placeholder: {...placeholder, pixels: `${placeholder!.pixels} `}},
      ]) expect(storedPlaceholder(bad)).toBeNull()
    } finally {
      await rm(root, {recursive: true, force: true})
    }
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('find 992 placeholder integration', () => {
  let db: ModulaDb
  let root: string
  let service: AttachmentService
  let posts: PostWriteService
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = identity('owner', suffix)
  const attacker = identity('attacker', suffix)

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-placeholder-'))
    const config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4029',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
      MODULA_MEDIA_UPLOAD_MAX_BYTES: '1024', MODULA_REQUEST_BODY_LIMIT_BYTES: '4096',
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
    })
    service = new AttachmentService(db, config)
    posts = new PostWriteService(db, config)
    await seedIdentity(db, owner)
    await seedIdentity(db, attacker)
  })

  afterAll(async () => {
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  async function uploadPng() {
    const png = await sharp({create: {width: 400, height: 100, channels: 3, background: {r: 0, g: 0, b: 255}}}).png().toBuffer()
    const created = await service.createUpload(owner.accountId, {
      filename: 'blue.png', mimeType: 'image/png', size: png.length,
      // A smuggled placeholder and a real client hint: only the hint may
      // survive, and the placeholder must be the server's own reading.
      metadata: {width: 400, placeholder: {version: 1, width: 1, height: 1, averageColor: '#FF0000', pixels: '/wA='}},
    })
    return {attachmentId: created.attachmentId, dto: await service.upload(owner.accountId, created.uploadId, png)}
  }

  it('generates at upload, rides the post DTO inline, and stays owner-only while unpublished', async () => {
    const {attachmentId, dto} = await uploadPng()
    expect(dto.placeholder).toMatchObject({version: 1, width: 8, height: 2, averageColor: '#0000FF'})
    const row = await db.selectFrom('attachments').select('metadata').where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect((row.metadata as any).width).toBe(400)
    await expect(service.status(attacker.accountId, attachmentId)).rejects.toMatchObject({code: 'FORBIDDEN'})

    const post = await posts.create(owner.actorId, {
      text: 'blue', audience: 'public', idempotencyKey: `placeholder-${suffix}`,
      content: [{type: 'image', attachmentId}],
    })
    expect(post.content?.[0]?.attachment.placeholder).toEqual(dto.placeholder)
  })

  it('never placeholders an opaque blob or a PDF, and omits a malformed stored value', async () => {
    const blob = Buffer.from('ciphertext-bytes-the-server-must-not-read')
    const created = await service.createUpload(owner.accountId, {filename: 'x.bin', mimeType: 'application/octet-stream', size: blob.length})
    expect((await service.upload(owner.accountId, created.uploadId, blob)).placeholder).toBeUndefined()
    const pdf = Buffer.from('%PDF-1.4\n')
    const pdfUpload = await service.createUpload(owner.accountId, {filename: 'x.pdf', mimeType: 'application/pdf', size: pdf.length})
    expect((await service.upload(owner.accountId, pdfUpload.uploadId, pdf)).placeholder).toBeUndefined()

    const {attachmentId} = await uploadPng()
    await db.updateTable('attachments')
      .set({metadata: sql<unknown>`${JSON.stringify({placeholder: {version: 1, width: 8, height: 2, averageColor: '#0000FF', pixels: 'AAAA'}})}::jsonb`})
      .where('attachment_id', '=', attachmentId).execute()
    expect((await service.status(owner.accountId, attachmentId)).placeholder).toBeUndefined()
    // Not ready reads as no placeholder even with a valid stored value.
    const valid = await uploadPng()
    const row = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', valid.attachmentId).executeTakeFirstOrThrow()
    expect(toDto({...row, status: 'uploading'}, 'https://api.example.test').placeholder).toBeUndefined()
  })

  it('backfills a missing placeholder dry-run first, then idempotently', async () => {
    const {attachmentId, dto} = await uploadPng()
    await db.updateTable('attachments')
      .set({metadata: sql<unknown>`metadata - 'placeholder'`})
      .where('attachment_id', '=', attachmentId).execute()
    expect((await service.status(owner.accountId, attachmentId)).placeholder).toBeUndefined()

    const dry = await backfillAttachmentPlaceholders(db, root, {apply: false, attachmentIds: [attachmentId]})
    expect(dry).toMatchObject({mode: 'dry-run', candidates: 1, updated: 0, outcomes: [{attachmentId, action: 'would-update'}]})
    expect((await service.status(owner.accountId, attachmentId)).placeholder).toBeUndefined()

    const applied = await backfillAttachmentPlaceholders(db, root, {apply: true, attachmentIds: [attachmentId]})
    expect(applied).toMatchObject({candidates: 1, updated: 1})
    expect((await service.status(owner.accountId, attachmentId)).placeholder).toEqual(dto.placeholder)
    const again = await backfillAttachmentPlaceholders(db, root, {apply: true, attachmentIds: [attachmentId]})
    expect(again).toMatchObject({candidates: 0, updated: 0})
  })

  it('placeholders a real video from its poster frame when ffmpeg is present', async () => {
    const mp4 = await readFile(join(fixturesDir, 'sample.mp4'))
    const created = await service.createUpload(owner.accountId, {filename: 'sample.mp4', mimeType: 'video/mp4', size: mp4.length})
    const dto = await service.upload(owner.accountId, created.uploadId, mp4)
    // Derivatives are best-effort by design: a poster and its placeholder
    // arrive together, or neither does and the upload is still ready.
    expect(dto.status).toBe('ready')
    expect(Boolean(dto.placeholder)).toBe(Boolean(dto.thumbnailURL))
    if (dto.placeholder) {
      expect(dto.placeholder.version).toBe(1)
      expect(Math.max(dto.placeholder.width, dto.placeholder.height)).toBeLessThanOrEqual(8)
    }
  })
})

function identity(kind: string, suffix: string) {
  return {accountId: `ph-${kind}-account-${suffix}`, actorId: `ph-${kind}-actor-${suffix}`, profileId: `ph-${kind}-profile-${suffix}`, handle: `ph${kind}${suffix}`.slice(0, 24)}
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
