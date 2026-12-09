import {randomBytes, randomUUID} from 'node:crypto'
import {mkdtemp, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {STANDARD_SESSION_CAPABILITIES} from '@modula/api-contracts'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {AttachmentPolicy} from '../src/domains/attachments/policy.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {SessionService} from '../src/security/session.js'

// P14 audit R2, server enabler (native PR review blocker B1): the native
// client uploads the encrypted voice-note blob as
// application/octet-stream. The attachment allowlist must admit it as a
// pure opaque blob kind: no signature/content inspection, no dimensions,
// no thumbnail/poster derivatives — the bytes are ciphertext.
describe('Opaque blob attachment kind (policy, no database needed)', () => {
  it('admits application/octet-stream as the unknown kind', () => {
    const definition = AttachmentPolicy.definition('application/octet-stream')
    expect(definition.kind).toBe('unknown')
    expect(definition.extension).toBe('bin')
    // Case and parameters normalize like every other type.
    expect(AttachmentPolicy.definition('Application/Octet-Stream; charset=binary').kind).toBe('unknown')
  })

  it('leaves every existing kind mapping and rejection unchanged', () => {
    expect(AttachmentPolicy.definition('image/png').kind).toBe('image')
    expect(AttachmentPolicy.definition('video/mp4').kind).toBe('video')
    expect(AttachmentPolicy.definition('audio/mp4').kind).toBe('audio')
    expect(AttachmentPolicy.definition('application/pdf').kind).toBe('pdf')
    expect(AttachmentPolicy.definition('application/zip').kind).toBe('document')
    expect(() => AttachmentPolicy.definition('application/x-executable')).toThrow(/Unsupported/)
    expect(() => AttachmentPolicy.definition('')).toThrow(/Unsupported/)
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Opaque blob attachment uploads (live Postgres)', () => {
  let db: ModulaDb
  let root: string
  let service: AttachmentService
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let serverDb: Awaited<ReturnType<typeof createServer>>['db']
  let ownerSession: {token: string}
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = {
    accountId: `blob-owner-account-${suffix}`,
    actorId: `blob-owner-actor-${suffix}`,
    profileId: `blob-owner-profile-${suffix}`,
    handle: `blobowner${suffix}`.slice(0, 24),
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  )

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-blob-'))
    const config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4029',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
    })
    service = new AttachmentService(db, config)
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({account_id: owner.accountId, primary_handle: owner.handle, status: 'active', created_at: now, updated_at: now}).execute()
    await db.insertInto('actors').values({id: owner.actorId, account_id: owner.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('profiles').values({
      id: owner.profileId, actor_id: owner.actorId, handle: owner.handle, display_name: owner.handle, kind: 'person', bio: '',
      avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available',
      focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', module_count: 0,
      featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    const createdSession = await new SessionService(db, config).createSession(owner.actorId, STANDARD_SESSION_CAPABILITIES)
    ownerSession = createdSession
    const server = await createServer(config)
    app = server.app
    serverDb = server.db
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await serverDb?.destroy()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  it('(a) an upload session for application/octet-stream succeeds over HTTP and at the service layer', async () => {
    const response = await app.inject({
      method: 'POST', url: '/v1/attachments/uploads',
      headers: {authorization: 'Bearer ' + ownerSession.token},
      payload: {filename: 'voice-note.bin', mimeType: 'application/octet-stream', size: 4096},
    })
    expect(response.statusCode, response.body).toBe(201)
    expect(response.json().data.policy.kind).toBe('unknown')
    expect(response.json().data.attachmentId).toBeTruthy()
    expect(response.json().data.upload.url).toContain('/v1/attachments/uploads/')

    const session = await service.createUpload(owner.accountId, {filename: 'voice-note.bin', mimeType: 'application/octet-stream', size: 128})
    expect(session.policy.kind).toBe('unknown')
  })

  it('(b) uploads arbitrary ciphertext-shaped bytes with no inspection and no derivatives', async () => {
    // Random bytes match no known file signature: any content inspection
    // would reject them. The opaque kind must accept them untouched.
    const blob = randomBytes(4096)
    const session = await service.createUpload(owner.accountId, {filename: 'voice-note.bin', mimeType: 'application/octet-stream', size: blob.length})
    const dto = await service.upload(owner.accountId, session.uploadId, blob)
    expect(dto.status).toBe('ready')
    expect(dto.kind).toBe('unknown')
    expect(dto.mimeType).toBe('application/octet-stream')
    expect(dto.width).toBeUndefined()
    expect(dto.height).toBeUndefined()
    // No derivatives: no thumbnail/preview URLs on the DTO, no keys in the
    // row, and the only file on disk is the stored blob itself.
    expect(dto.thumbnailURL).toBeUndefined()
    expect(dto.previewURL).toBeUndefined()
    const row = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', session.attachmentId).executeTakeFirstOrThrow()
    expect(row.thumbnail_key).toBeNull()
    expect(row.preview_key).toBeNull()
    expect(row.storage_key).toBe(`${session.attachmentId}.bin`)
    const files = await readdir(join(root, 'attachments'))
    expect(files).toEqual([`${session.attachmentId}.bin`])
  })

  it('(c) existing kinds keep their inspection and metadata behaviour', async () => {
    // A real PNG still uploads with server-inspected dimensions.
    const pngSession = await service.createUpload(owner.accountId, {filename: 'pixel.png', mimeType: 'image/png', size: png.length})
    const pngDto = await service.upload(owner.accountId, pngSession.uploadId, png)
    expect(pngDto.kind).toBe('image')
    expect(pngDto.width).toBe(1)
    expect(pngDto.height).toBe(1)
    // Bytes that do not match the declared media type are still rejected:
    // the opaque kind is the only inspection-free path.
    const fakeSession = await service.createUpload(owner.accountId, {filename: 'fake.png', mimeType: 'image/png', size: 8})
    await expect(service.upload(owner.accountId, fakeSession.uploadId, Buffer.from('not-a-pn'))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    const fakePdf = await service.createUpload(owner.accountId, {filename: 'fake.pdf', mimeType: 'application/pdf', size: 8})
    await expect(service.upload(owner.accountId, fakePdf.uploadId, Buffer.from('not-pdf!'))).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })
})
