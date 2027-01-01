import {randomUUID} from 'node:crypto'
import {mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {ReviewLinkService} from '../src/domains/review-links/service.js'
import {GubicListProgressService} from '../src/gubic/list-progress-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
const owner = `review-owner-${suffix}`
const reviewer = `review-guest-${suffix}`
const mediaRoot = `/tmp/modula-review-${suffix}`
const config = {mediaRoot, publicApiUrl: 'https://api.example.test'} as any

describeIfDb('review links and list progress (database)', () => {
  let db: ModulaDb
  let reviews: ReviewLinkService
  let progress: GubicListProgressService
  const video1 = randomUUID()
  const video2 = randomUUID()
  const game = `test.review-${suffix}`

  const seedVideo = async (id: string) => {
    const now = new Date()
    await mkdir(join(mediaRoot, 'attachments'), {recursive: true})
    await writeFile(join(mediaRoot, 'attachments', `${id}.mp4`), Buffer.from('fake-video-bytes'))
    await db.insertInto('attachments').values({
      attachment_id: id, owner_account_id: owner, kind: 'video', mime_type: 'video/mp4',
      original_filename: 'cut.mp4', byte_size: '16', checksum: null, storage_key: `${id}.mp4`,
      storage_provider: 'filesystem', status: 'ready', width: null, height: null,
      duration_seconds: 60, page_count: null, thumbnail_key: null, preview_key: null,
      metadata: {}, attached_at: null, created_at: now, updated_at: now,
    } as any).execute()
  }

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    reviews = new ReviewLinkService(db, config)
    progress = new GubicListProgressService(db)
    const now = new Date()
    await db.insertInto('greenfield_accounts').values([
      {account_id: owner, primary_handle: `rvo${suffix}`, status: 'active', created_at: now, updated_at: now},
      {account_id: reviewer, primary_handle: `rvg${suffix}`, status: 'active', created_at: now, updated_at: now},
    ]).execute()
    await seedVideo(video1)
    await seedVideo(video2)
    await db.insertInto('greenfield_publishers').values({publisher_id: `pub-${suffix}`, display_name: 'Review Test', website: null, status: 'verified', trust_level: 'verifiedPublisher', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null} as any).execute()
    await db.insertInto('greenfield_game_catalogue_entries').values({game_id: game, publisher_id: `pub-${suffix}`, origin_type: 'independent-publisher', genre: 'Arcade', runtime_category: 'html5-javascript', availability: 'available', publication_status: 'published'} as any).execute()
    await db.insertInto('greenfield_gubic_library_items').values({account_id: owner, game_id: game, added_at: now, hidden: false, favourite: false, last_played_at: null, play_count: 0, total_play_seconds: 0, updated_at: now}).execute()
  })
  afterAll(async () => db?.destroy())

  it('versions notes, gates permissions, and re-checks unpublished at playback', async () => {
    const room = await reviews.createRoom(owner, {title: 'Trailer cut', attachmentId: video1})
    const link = await reviews.createLink(owner, room.roomId, {name: 'Editor', canApprove: true})
    expect(link.canDownload).toBe(false)
    const stored = await db.selectFrom('greenfield_review_links').selectAll()
      .where('link_id', '=', link.linkId).executeTakeFirstOrThrow()
    expect(stored.token_sha256).not.toBe(link.token)
    await reviews.addNote(reviewer, {token: link.token, version: 1, atSeconds: 12, body: 'Tighten this'})
    await expect(reviews.playback({token: link.token, version: 1, download: true}))
      .rejects.toMatchObject({code: 'FORBIDDEN'})
    expect((await reviews.playback({token: link.token, version: 1})).file.size).toBeGreaterThan(0)

    await reviews.addVersion(owner, room.roomId, {attachmentId: video2})
    // Earlier versions are off for this link: v1 note stays on v1, unseen here.
    const access = await reviews.access(link.token)
    expect(access.versions.map(item => item.version)).toEqual([2])
    expect(access.notes).toEqual([])
    const approval = await reviews.approve(reviewer, {token: link.token, version: 2})
    expect(approval).toMatchObject({version: 2, approverAccountId: reviewer})

    // Publishing the attachment later closes playback on the next request.
    await db.updateTable('attachments').set({attached_at: new Date()})
      .where('attachment_id', '=', video2).execute()
    await expect(reviews.playback({token: link.token, version: 2}))
      .rejects.toMatchObject({code: 'NOT_FOUND'})
    expect((await reviews.access(link.token)).versions).toEqual([])

    await reviews.revokeLink(owner, room.roomId, link.linkId)
    await expect(reviews.access(link.token)).rejects.toMatchObject({code: 'NOT_FOUND'})
    await expect(reviews.createRoom(reviewer, {title: 'Not mine', attachmentId: video1}))
      .rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  it('keeps played marks separate from dated sessions', async () => {
    expect((await progress.libraryProgress(owner, false)).progress).toMatchObject({total: 1, done: 0})
    await progress.setPlayed(owner, game, true)
    expect((await progress.libraryProgress(owner, true)).items).toEqual([])
    const now = new Date()
    await db.insertInto('greenfield_gubic_play_sessions').values({
      session_id: `session-${suffix}`, account_id: owner, game_id: game, release_version: null,
      lobby_id: null, client_platform: 'ios', status: 'ended', started_at: now,
      last_heartbeat_at: now, ended_at: now, duration_seconds: 60,
    }).execute()
    // Clearing the mark cannot erase the session, so it stays done once.
    expect(await progress.setPlayed(owner, game, false)).toMatchObject({done: true, sessionCount: 1})
    expect((await progress.libraryProgress(owner, false)).progress.label).toBe('1 of 1')
  })
})
