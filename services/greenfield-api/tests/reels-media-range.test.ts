import {execSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {STANDARD_SESSION_CAPABILITIES} from '@modula/api-contracts'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import sharp from 'sharp'
import {createServer} from '../src/app/create-server.js'
import {MEDIA_CONTENT_RATE_LIMIT, parseByteRange} from '../src/app/media-response.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {derivativeKey} from '../src/domains/attachments/derivatives.js'
import {AttachmentService} from '../src/domains/attachments/service.js'
import {parseFfprobeOutput} from '../src/domains/attachments/video-probe.js'
import {backfillVideoAttachmentMetadata} from '../src/domains/attachments/video-metadata-backfill.js'
import {DiscoveryRepository} from '../src/domains/discovery/repository.js'
import {PostRepository} from '../src/domains/posts/repository.js'
import {PostWriteService} from '../src/domains/posts/writes.js'
import {SessionService} from '../src/security/session.js'

// Reels P0 (2026-12-14): attachment content ignored Range and answered 200
// chunked with no Content-Length, so AVPlayer could not read the moov atom
// at the end of a phone MP4 and every reel was "Couldn't play this video".
// Canonical video metadata was never probed, media bytes shared the
// 60/minute feed limiter, and test accounts were in Reels.

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

function binaryPresent(name: string): boolean {
  try {
    execSync(`command -v ${name}`, {stdio: 'ignore'})
    return true
  } catch {
    return false
  }
}
const hasFfprobe = binaryPresent('ffprobe')
const hasFfmpeg = binaryPresent('ffmpeg')

describe('byte range parsing (pure)', () => {
  it('serves the full body for no range, an unknown unit and a multi-range set', () => {
    expect(parseByteRange(undefined, 1000)).toEqual({kind: 'full'})
    expect(parseByteRange('items=0-1', 1000)).toEqual({kind: 'full'})
    expect(parseByteRange('bytes=0-1,4-5', 1000)).toEqual({kind: 'full'})
    expect(parseByteRange(['bytes=0-1', 'bytes=4-5'], 1000)).toEqual({kind: 'full'})
  })

  it('parses closed, open-ended, suffix and clamped ranges', () => {
    expect(parseByteRange('bytes=0-1', 1000)).toEqual({kind: 'range', range: {start: 0, end: 1}})
    expect(parseByteRange('bytes=990-', 1000)).toEqual({kind: 'range', range: {start: 990, end: 999}})
    expect(parseByteRange('bytes=-10', 1000)).toEqual({kind: 'range', range: {start: 990, end: 999}})
    expect(parseByteRange('bytes=900-999999', 1000)).toEqual({kind: 'range', range: {start: 900, end: 999}})
    // A suffix longer than the file is the whole file, still a range.
    expect(parseByteRange('bytes=-5000', 1000)).toEqual({kind: 'range', range: {start: 0, end: 999}})
    expect(parseByteRange('bytes=999-999', 1000)).toEqual({kind: 'range', range: {start: 999, end: 999}})
  })

  it('marks unsatisfiable single ranges', () => {
    for (const header of ['bytes=1000-', 'bytes=1000-1001', 'bytes=-0', 'bytes=5-4', 'bytes=-', 'bytes=abc']) {
      expect(parseByteRange(header, 1000), header).toEqual({kind: 'unsatisfiable'})
    }
    expect(parseByteRange('bytes=0-1', 0)).toEqual({kind: 'unsatisfiable'})
  })

  it('keeps the playback limiter well above the feed limiter', () => {
    expect(MEDIA_CONTENT_RATE_LIMIT.max).toBeGreaterThan(60 * 5)
  })
})

describe('ffprobe output parsing (pure)', () => {
  const probe = (stream: Record<string, unknown>, format: Record<string, unknown> = {duration: '8.250000'}) =>
    parseFfprobeOutput({streams: [{codec_type: 'video', width: 2868, height: 1320, ...stream}], format})

  it('reports portrait display dimensions for a rotated phone clip', () => {
    // ffprobe reports a portrait iPhone clip as landscape pixels, rotation -90.
    expect(probe({side_data_list: [{rotation: -90}]}))
      .toEqual({ok: true, metadata: {durationSeconds: 8.25, width: 1320, height: 2868}})
    expect(probe({tags: {rotate: '90'}}))
      .toEqual({ok: true, metadata: {durationSeconds: 8.25, width: 1320, height: 2868}})
    expect(probe({side_data_list: [{rotation: 180}]}))
      .toEqual({ok: true, metadata: {durationSeconds: 8.25, width: 2868, height: 1320}})
    expect(probe({})).toEqual({ok: true, metadata: {durationSeconds: 8.25, width: 2868, height: 1320}})
  })

  it('applies sample aspect ratio and skips attached pictures', () => {
    expect(probe({width: 720, height: 576, sample_aspect_ratio: '64:45'}))
      .toEqual({ok: true, metadata: {durationSeconds: 8.25, width: 1024, height: 576}})
    expect(parseFfprobeOutput({
      streams: [
        {codec_type: 'video', width: 500, height: 500, disposition: {attached_pic: 1}},
        {codec_type: 'audio'},
        {codec_type: 'video', width: 640, height: 360, duration: '2.000000'},
      ],
      format: {},
    })).toEqual({ok: true, metadata: {durationSeconds: 2, width: 640, height: 360}})
  })

  it('refuses output with no real video stream or impossible values', () => {
    expect(parseFfprobeOutput(null)).toEqual({ok: false, reason: 'invalid_output'})
    expect(parseFfprobeOutput({streams: [{codec_type: 'audio'}], format: {duration: '3'}}))
      .toEqual({ok: false, reason: 'no_video_stream'})
    expect(probe({width: 0})).toEqual({ok: false, reason: 'invalid_metadata'})
    expect(probe({}, {duration: 'N/A'})).toEqual({ok: false, reason: 'invalid_metadata'})
    expect(probe({}, {duration: '999999999'})).toEqual({ok: false, reason: 'invalid_metadata'})
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('reels media ranges, metadata and test accounts', () => {
  let db: ModulaDb
  let root: string
  let server: Awaited<ReturnType<typeof createServer>>
  let attachments: AttachmentService
  let posts: PostWriteService
  let discovery: DiscoveryRepository
  let ownerToken: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = identity('owner', suffix)
  const fixture = identity('fixture', suffix)
  const createdPostIds: string[] = []

  // A signature-valid MP4-shaped file with known bytes and the moov marker
  // in its last bytes, like a phone recording. ffprobe cannot decode it,
  // which also proves a failed probe never fails the upload.
  const videoBytes = (() => {
    const bytes = Buffer.alloc(1000)
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251
    Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex').copy(bytes)
    bytes.write('moov', 992, 'ascii')
    return bytes
  })()

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-reels-range-'))
    const config = configFor(root)
    attachments = new AttachmentService(db, config)
    posts = new PostWriteService(db, config)
    discovery = new DiscoveryRepository(db, config.publicApiUrl)
    await seedIdentity(db, owner, false)
    await seedIdentity(db, fixture, true)
    ownerToken = (await new SessionService(db, config)
      .createSession(owner.actorId, STANDARD_SESSION_CAPABILITIES)).token
    server = await createServer(config)
    await server.app.ready()
  }, 180_000)

  afterAll(async () => {
    // The exclusion posts are dated far in the future so page boundaries are
    // deterministic in a shared database; retire them for later suites.
    if (db && createdPostIds.length) {
      await db.updateTable('posts').set({deleted_at: new Date()}).where('id', 'in', createdPostIds).execute()
    }
    await server?.app.close()
    await server?.db.destroy()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  async function uploadVideo(who: ReturnType<typeof identity>, bytes = videoBytes, metadata?: Record<string, unknown>) {
    const created = await attachments.createUpload(who.accountId, {
      filename: 'reel.mp4', mimeType: 'video/mp4', size: bytes.length, ...(metadata ? {metadata} : {}),
    })
    const dto = await attachments.upload(who.accountId, created.uploadId, bytes)
    return {attachmentId: created.attachmentId, dto}
  }

  async function videoPost(who: ReturnType<typeof identity>, text: string, audience: 'public' | 'private' = 'public') {
    const {attachmentId} = await uploadVideo(who)
    const post = await posts.create(who.actorId, {text, audience, content: [{type: 'video', attachmentId}]})
    createdPostIds.push(post.id)
    return {post, attachmentId}
  }

  const get = (url: string, headers: Record<string, string> = {}, method = 'GET') =>
    server.app.inject({method: method as never, url, headers})

  it('answers full, ranged, tail, suffix and clamped media requests exactly', async () => {
    const {attachmentId} = await videoPost(owner, 'Range reel')
    const url = `/v1/attachments/${attachmentId}/content`
    const etag = `"sha256-${createHash('sha256').update(videoBytes).digest('hex')}"`

    const full = await get(url)
    expect(full.statusCode).toBe(200)
    expect(full.headers['accept-ranges']).toBe('bytes')
    expect(full.headers['content-length']).toBe('1000')
    expect(full.headers['content-type']).toContain('video/mp4')
    expect(full.headers.etag).toBe(etag)
    expect(full.headers['cache-control']).toBe('private, no-store')
    expect(full.rawPayload).toEqual(videoBytes)

    // AVPlayer's first probe, then the tail read that finds the moov atom.
    const probe = await get(url, {range: 'bytes=0-1'})
    expect(probe.statusCode).toBe(206)
    expect(probe.headers['content-range']).toBe('bytes 0-1/1000')
    expect(probe.headers['content-length']).toBe('2')
    expect(probe.headers['accept-ranges']).toBe('bytes')
    expect(probe.headers.etag).toBe(etag)
    expect(probe.rawPayload).toEqual(videoBytes.subarray(0, 2))

    const tail = await get(url, {range: 'bytes=990-999'})
    expect(tail.statusCode).toBe(206)
    expect(tail.headers['content-range']).toBe('bytes 990-999/1000')
    expect(tail.rawPayload).toEqual(videoBytes.subarray(990))
    expect(tail.rawPayload.toString('ascii')).toContain('moov')

    for (const [range, start, end] of [
      ['bytes=990-', 990, 999],
      ['bytes=-10', 990, 999],
      ['bytes=900-999999', 900, 999],
      ['bytes=-5000', 0, 999],
    ] as const) {
      const res = await get(url, {range})
      expect(res.statusCode, range).toBe(206)
      expect(res.headers['content-range'], range).toBe(`bytes ${start}-${end}/1000`)
      expect(res.headers['content-length'], range).toBe(String(end - start + 1))
      expect(res.rawPayload, range).toEqual(videoBytes.subarray(start, end + 1))
    }

    // Multi-range is deliberately the full body, never a player-facing error.
    const multi = await get(url, {range: 'bytes=0-1,4-5'})
    expect(multi.statusCode).toBe(200)
    expect(multi.rawPayload).toEqual(videoBytes)

    // If-Range pins ranges to one version of the bytes.
    expect((await get(url, {range: 'bytes=0-1', 'if-range': etag})).statusCode).toBe(206)
    const stale = await get(url, {range: 'bytes=0-1', 'if-range': '"sha256-deadbeef"'})
    expect(stale.statusCode).toBe(200)
    expect(stale.rawPayload).toEqual(videoBytes)
    expect((await get(url, {'if-none-match': etag})).statusCode).toBe(304)
  })

  it('answers 416 and HEAD with exact headers and no body', async () => {
    const {attachmentId} = await videoPost(owner, 'Head reel')
    const url = `/v1/attachments/${attachmentId}/content`
    for (const range of ['bytes=1000-', 'bytes=-0', 'bytes=5-4']) {
      const res = await get(url, {range})
      expect(res.statusCode, range).toBe(416)
      expect(res.headers['content-range'], range).toBe('bytes */1000')
      expect(res.headers['accept-ranges'], range).toBe('bytes')
      expect(res.rawPayload.length, range).toBe(0)
    }
    const head = await get(url, {}, 'HEAD')
    expect(head.statusCode).toBe(200)
    expect(head.headers['content-length']).toBe('1000')
    expect(head.headers['accept-ranges']).toBe('bytes')
    expect(head.headers.etag).toBeDefined()
    expect(head.rawPayload.length).toBe(0)
    const headRange = await get(url, {range: 'bytes=990-999'}, 'HEAD')
    expect(headRange.statusCode).toBe(206)
    expect(headRange.headers['content-range']).toBe('bytes 990-999/1000')
    expect(headRange.headers['content-length']).toBe('10')
    expect(headRange.rawPayload.length).toBe(0)
  })

  it('authorises before size: private and missing media leak no range answers', async () => {
    const {attachmentId} = await videoPost(owner, 'Private reel', 'private')
    const url = `/v1/attachments/${attachmentId}/content`
    // Even an unsatisfiable range is a 403, never a 416 revealing the size.
    for (const headers of [{}, {range: 'bytes=0-1'}, {range: 'bytes=999999-'}]) {
      const res = await get(url, headers)
      expect(res.statusCode).toBe(403)
      expect(res.headers['accept-ranges']).toBeUndefined()
      expect(res.headers['content-range']).toBeUndefined()
      expect(res.headers.etag).toBeUndefined()
      expect(res.rawPayload).not.toEqual(videoBytes)
    }
    // The owner still gets ranges on their own private video.
    const mine = await get(url, {range: 'bytes=0-1', authorization: `Bearer ${ownerToken}`})
    expect(mine.statusCode).toBe(206)

    const missing = await get(`/v1/attachments/${randomUUID()}/content`, {range: 'bytes=0-1'})
    expect(missing.statusCode).toBe(404)
    expect(missing.headers['content-range']).toBeUndefined()
  })

  it('serves derivatives with ranges too', async () => {
    const jpeg = await sharp({create: {width: 800, height: 600, channels: 3, background: {r: 20, g: 90, b: 160}}})
      .jpeg({quality: 90}).toBuffer()
    const created = await attachments.createUpload(owner.accountId, {filename: 'photo.jpg', mimeType: 'image/jpeg', size: jpeg.length})
    const dto = await attachments.upload(owner.accountId, created.uploadId, jpeg)
    expect(dto.thumbnailURL).toBeDefined()
    const thumb = await readFile(join(root, 'attachments', derivativeKey(created.attachmentId, 'thumbnail')))
    const res = await get(
      `/v1/attachments/${created.attachmentId}/thumbnail`,
      {range: 'bytes=0-9', authorization: `Bearer ${ownerToken}`},
    )
    expect(res.statusCode).toBe(206)
    expect(res.headers['content-range']).toBe(`bytes 0-9/${thumb.length}`)
    expect(res.headers['content-type']).toContain('image/jpeg')
    expect(res.rawPayload).toEqual(thumb.subarray(0, 10))
  })

  it('does not 429 playback at the feed limit, and lets browser players seek', async () => {
    const {attachmentId} = await videoPost(owner, 'Limiter reel')
    const url = `/v1/attachments/${attachmentId}/content`
    // Rate limiting is ON in this suite. Seventy range requests in a minute
    // is ordinary playback and was a 429 under the shared 60/minute limiter.
    for (let index = 0; index < 70; index += 1) {
      const res = await get(url, {range: `bytes=${index}-${index + 1}`})
      expect(res.statusCode, `range request ${index}`).toBe(206)
    }
    const preflight = await server.app.inject({
      method: 'OPTIONS', url,
      headers: {
        origin: 'https://modula.digital',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'range,if-range',
      },
    })
    expect(String(preflight.headers['access-control-allow-headers']).toLowerCase()).toContain('range')
  })

  it('probes canonical video metadata from the bytes, ignoring client hints', async () => {
    const mp4 = await readFile(join(fixturesDir, 'sample.mp4'))
    const {dto} = await uploadVideo(owner, mp4, {width: 999, height: 111, duration: 99})
    expect(dto.status).toBe('ready')
    if (hasFfprobe) {
      expect(dto.width).toBe(640)
      expect(dto.height).toBe(360)
      expect(dto.duration).toBeCloseTo(2, 3)
    } else {
      expect(dto.width).toBeUndefined()
      expect(dto.duration).toBeUndefined()
    }
    if (hasFfmpeg) {
      expect(dto.thumbnailURL).toBeDefined()
      expect(dto.previewURL).toBeDefined()
    }
    // An undecodable container still uploads, with no invented metadata.
    const broken = await uploadVideo(owner, videoBytes, {width: 999, height: 111, duration: 99})
    expect(broken.dto.status).toBe('ready')
    expect(broken.dto.width).toBeUndefined()
    expect(broken.dto.height).toBeUndefined()
    expect(broken.dto.duration).toBeUndefined()
  })

  it('backfills legacy videos idempotently, dry-run first', async () => {
    if (!hasFfprobe || !hasFfmpeg) return
    const mp4 = await readFile(join(fixturesDir, 'sample.mp4'))
    const {attachmentId} = await uploadVideo(owner, mp4)
    // Simulate a pre-probe, pre-poster production row.
    await db.updateTable('attachments')
      .set({width: null, height: null, duration_seconds: null, thumbnail_key: null, preview_key: null})
      .where('attachment_id', '=', attachmentId).execute()
    await rm(join(root, 'attachments', derivativeKey(attachmentId, 'thumbnail')), {force: true})
    await rm(join(root, 'attachments', derivativeKey(attachmentId, 'preview')), {force: true})

    const dry = await backfillVideoAttachmentMetadata(db, root, {apply: false, attachmentIds: [attachmentId]})
    expect(dry).toMatchObject({mode: 'dry-run', candidates: 1, updated: 0})
    expect(dry.outcomes[0]).toMatchObject({action: 'would-attempt', metadata: 'probed', poster: 'missing'})
    let row = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect(row.duration_seconds).toBeNull()
    expect(row.thumbnail_key).toBeNull()

    const applied = await backfillVideoAttachmentMetadata(db, root, {apply: true, attachmentIds: [attachmentId]})
    expect(applied).toMatchObject({mode: 'apply', candidates: 1, updated: 1})
    row = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect(row.width).toBe(640)
    expect(row.height).toBe(360)
    expect(Number(row.duration_seconds)).toBeCloseTo(2, 3)
    expect(row.thumbnail_key).toBe(derivativeKey(attachmentId, 'thumbnail'))
    expect(row.preview_key).toBe(derivativeKey(attachmentId, 'preview'))

    const again = await backfillVideoAttachmentMetadata(db, root, {apply: true, attachmentIds: [attachmentId]})
    expect(again).toMatchObject({candidates: 0, updated: 0})
  })

  it('excludes test accounts from Reels, reel-by-id, Explore and Discover media, cursor-safely', async () => {
    const base = Date.UTC(2100, 0, 1)
    const realA = await videoPost(owner, 'Real A')
    const fixtureReel = await videoPost(fixture, 'Fixture reel')
    const realB = await videoPost(owner, 'Real B')
    const realC = await videoPost(owner, 'Real C')
    // The fixture reel sits between A and B: if it were filtered after the
    // limit instead of in the candidate SQL, the first page would come back
    // short and the cursor would skip a real reel.
    for (const [item, offset] of [[realA, 4000], [fixtureReel, 3000], [realB, 2000], [realC, 1000]] as const) {
      await db.updateTable('posts').set({created_at: new Date(base + offset)})
        .where('id', '=', item.post.id).execute()
    }

    const firstPage = await discovery.listReels(null, [], {
      limit: 2, cursor: `${new Date(base + 10_000).toISOString()}|zzzz`,
    })
    expect(firstPage.map(reel => reel.id)).toEqual([realA.post.id, realB.post.id, realC.post.id])
    const secondPage = await discovery.listReels(null, [], {
      limit: 2, cursor: `${new Date(base + 2000).toISOString()}|${realB.post.id}`,
    })
    expect(secondPage[0]?.id).toBe(realC.post.id)
    expect(secondPage.map(reel => reel.id)).not.toContain(fixtureReel.post.id)

    expect(await discovery.getReel(fixtureReel.post.id, null)).toBeNull()
    expect((await discovery.getReel(realA.post.id, null))?.id).toBe(realA.post.id)
    const listed = await get('/v1/reels?scope=forYou')
    expect(listed.statusCode).toBe(200)
    expect(listed.json().data.map((reel: any) => reel.id)).not.toContain(fixtureReel.post.id)

    const explore = await new PostRepository(db, 'https://api.example.test').listExplore(10, null, [], null)
    expect(explore.map(post => post.id)).toContain(realA.post.id)
    expect(explore.map(post => post.id)).not.toContain(fixtureReel.post.id)

    const now = new Date()
    for (const [item, label] of [[realA, 'real'], [fixtureReel, 'fixture']] as const) {
      await db.insertInto('post_media').values({
        id: `range-${label}-${suffix}`, post_id: item.post.id, kind: 'image',
        url: `https://api.example.test/${label}.jpg`, title: label, colour: null,
        aspect_ratio: null, alt_text: null, sort_order: 0,
        created_at: now, updated_at: now, deleted_at: null, version: 1,
      }).execute()
    }
    const discover = await discovery.getDiscover(null)
    expect(discover.media.map(item => item.id)).toContain(`range-real-${suffix}`)
    expect(discover.media.map(item => item.id)).not.toContain(`range-fixture-${suffix}`)
    expect(discover.reels.map(reel => reel.id)).not.toContain(fixtureReel.post.id)
  })
})

function identity(kind: string, suffix: string) {
  return {
    kind,
    accountId: `range-${kind}-account-${suffix}`,
    actorId: `range-${kind}-actor-${suffix}`,
    profileId: `range-${kind}-profile-${suffix}`,
    handle: `range${kind}${suffix}`.slice(0, 24),
  }
}

async function seedIdentity(db: ModulaDb, value: ReturnType<typeof identity>, isTestAccount: boolean) {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({
    account_id: value.accountId, primary_handle: value.handle, status: 'active',
    is_test_account: isTestAccount, created_at: now, updated_at: now,
  }).execute()
  await db.insertInto('actors').values({
    id: value.actorId, account_id: value.accountId, kind: 'person',
    created_at: now, updated_at: now, deleted_at: null, version: 1,
  }).execute()
  await db.insertInto('profiles').values({
    id: value.profileId, actor_id: value.actorId, handle: value.handle, display_name: value.handle,
    kind: 'person', bio: '', avatar_url: null, cover_url: null, cover_colour: null, pronouns: null,
    location_label: null, location_visibility: null, website_label: null, website_url: null,
    website_domain: null, website_visibility: null, focus_status_id: 'available',
    focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now,
    visibility: 'public', module_count: 0, featured_module_ids: [], identity_claims: [],
    joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
  }).execute()
}

function configFor(root: string) {
  return loadConfig({
    NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4029',
    MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
    MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_LOG_LEVEL: 'silent',
    // Rate limiting stays ON: the playback limiter is part of what is tested.
    MODULA_RATE_LIMIT_ENABLED: 'true',
  })
}
