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
import {AttachmentService} from '../src/domains/attachments/service.js'
import {PostWriteService} from '../src/domains/posts/writes.js'
import {SessionService} from '../src/security/session.js'

// P7 Reels completion (migration 151): ungated GET /v1/reels/:id,
// Duet / Stitch / Remix links + creator opt-outs, Series, templates,
// Trial Reels (non-followers only while trialling), retention metrics.
const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('P7 Reels completion', () => {
  let db: ModulaDb
  let root: string
  let server: Awaited<ReturnType<typeof createServer>>
  let attachments: AttachmentService
  let posts: PostWriteService
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const owner = identity('owner', suffix)
  const viewer = identity('viewer', suffix)
  const follower = identity('follower', suffix)
  const stranger = identity('stranger', suffix)
  const tokens: Record<string, string> = {}
  const savedReelsFlag = process.env.MODULA_REELS_BY_ID_ENABLED

  beforeAll(async () => {
    delete process.env.MODULA_REELS_BY_ID_ENABLED
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    root = await mkdtemp(join(tmpdir(), 'modula-p7-reels-'))
    const config = configFor(root)
    attachments = new AttachmentService(db, config)
    posts = new PostWriteService(db, config)
    const sessions = new SessionService(db, config)
    for (const who of [owner, viewer, follower, stranger]) {
      await seedIdentity(db, who)
      tokens[who.kind] = (await sessions.createSession(who.actorId, STANDARD_SESSION_CAPABILITIES)).token
    }
    const now = new Date()
    await db.insertInto('follows').values({
      id: `p7-f-${suffix}`, follower_actor_id: follower.actorId, followed_actor_id: owner.actorId,
      created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
    server = await createServer(config)
    await server.app.ready()
  }, 180_000)

  afterAll(async () => {
    if (savedReelsFlag === undefined) delete process.env.MODULA_REELS_BY_ID_ENABLED
    else process.env.MODULA_REELS_BY_ID_ENABLED = savedReelsFlag
    await server?.app.close()
    await server?.db.destroy()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  async function videoPost(who: ReturnType<typeof identity>, text: string, audience: 'public' | 'private' = 'public', durationSeconds: number | null = 60) {
    const video = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
    const upload = await attachments.createUpload(who.accountId, {filename: 'reel.mp4', mimeType: 'video/mp4', size: video.length})
    await attachments.upload(who.accountId, upload.uploadId, video)
    // The fixture bytes are not a probeable movie; stand in for the upload
    // probe result explicitly (null keeps the unprobed state, find 427).
    if (durationSeconds !== null) {
      await db.updateTable('attachments').set({duration_seconds: durationSeconds})
        .where('attachment_id', '=', upload.attachmentId).execute()
    }
    return posts.create(who.actorId, {text, audience, content: [{type: 'video', attachmentId: upload.attachmentId}]})
  }

  const call = (method: string, url: string, token?: string, payload?: unknown) =>
    server.app.inject({
      method: method as never, url,
      headers: token ? {authorization: `Bearer ${token}`} : {},
      ...(payload === undefined ? {} : {payload}),
    })

  it('serves GET /v1/reels/:id with no env flag set (P7 ungate)', async () => {
    const post = await videoPost(owner, 'Ungated reel')
    expect((await call('GET', `/v1/reels/${post.id}`)).statusCode).toBe(401)
    const res = await call('GET', `/v1/reels/${post.id}`, tokens.viewer)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().data).toMatchObject({id: post.id, source: 'video-post'})
  })

  it('remix settings default to allowed; only the author can opt out', async () => {
    const post = await videoPost(owner, 'Settings reel')
    const defaults = await call('GET', `/v1/reels/${post.id}/remix-settings`, tokens.viewer)
    expect(defaults.statusCode).toBe(200)
    expect(defaults.json().data).toMatchObject({reelId: post.id, allowDuet: true, allowStitch: true, allowRemix: true, updatedAt: null})
    expect((await call('PATCH', `/v1/reels/${post.id}/remix-settings`, tokens.viewer, {allowDuet: false})).statusCode).toBe(403)
    const updated = await call('PATCH', `/v1/reels/${post.id}/remix-settings`, tokens.owner, {allowDuet: false})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data).toMatchObject({allowDuet: false, allowStitch: true, allowRemix: true})
    expect((await call('GET', `/v1/reels/${randomUUID()}/remix-settings`, tokens.viewer)).statusCode).toBe(404)
  })

  it('partial PATCH to remix settings keeps omitted flags', async () => {
    const post = await videoPost(owner, 'Partial settings reel')
    const optedOut = await call('PATCH', `/v1/reels/${post.id}/remix-settings`, tokens.owner, {allowDuet: false})
    expect(optedOut.json().data).toMatchObject({allowDuet: false, allowStitch: true, allowRemix: true})
    const stitched = await call('PATCH', `/v1/reels/${post.id}/remix-settings`, tokens.owner, {allowStitch: false})
    expect(stitched.statusCode, stitched.body).toBe(200)
    expect(stitched.json().data).toMatchObject({allowDuet: false, allowStitch: false, allowRemix: true})
    const untouched = await call('PATCH', `/v1/reels/${post.id}/remix-settings`, tokens.owner, {})
    expect(untouched.statusCode, untouched.body).toBe(200)
    expect(untouched.json().data).toMatchObject({allowDuet: false, allowStitch: false, allowRemix: true})
  })

  it('links Duet and Stitch remixes, enforces opt-outs, and lists them', async () => {
    const source = await videoPost(owner, 'Source reel')
    const duetReel = await videoPost(owner, 'My duet')
    const stitchReel = await videoPost(owner, 'My stitch')
    const otherReel = await videoPost(viewer, 'Not mine')
    const textPost = await posts.create(owner.actorId, {text: 'plain text', audience: 'public'})

    const duet = await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: duetReel.id, kind: 'duet'})
    expect(duet.statusCode, duet.body).toBe(201)
    expect(duet.json().data).toMatchObject({sourceReelId: source.id, remixReelId: duetReel.id, kind: 'duet', layout: 'side-by-side'})

    // The remix reel carries its lineage in the by-id payload.
    const byId = await call('GET', `/v1/reels/${duetReel.id}`, tokens.viewer)
    expect(byId.json().data.remixOf).toEqual({sourceReelId: source.id, kind: 'duet'})

    // Stitch needs a clip window; duet rejects one.
    expect((await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: stitchReel.id, kind: 'stitch'})).statusCode).toBe(400)
    expect((await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: stitchReel.id, kind: 'duet', clipStartMs: 0, clipEndMs: 5000})).statusCode).toBe(400)
    const stitch = await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: stitchReel.id, kind: 'stitch', clipStartMs: 1000, clipEndMs: 9000})
    expect(stitch.statusCode, stitch.body).toBe(201)
    expect(stitch.json().data).toMatchObject({kind: 'stitch', layout: 'full', clipStartMs: 1000, clipEndMs: 9000})

    // Guards: someone else's reel, a non-video post, a second link, opt-outs.
    const thirdReel = await videoPost(owner, 'Third take')
    expect((await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: otherReel.id, kind: 'remix'})).statusCode).toBe(403)
    expect((await call('POST', `/v1/reels/${textPost.id}/remixes`, tokens.owner, {reelId: thirdReel.id, kind: 'remix'})).statusCode).toBe(404)
    expect((await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: duetReel.id, kind: 'remix'})).statusCode).toBe(409)
    await call('PATCH', `/v1/reels/${source.id}/remix-settings`, tokens.owner, {allowStitch: false})
    expect((await call('POST', `/v1/reels/${source.id}/remixes`, tokens.owner, {reelId: thirdReel.id, kind: 'stitch', clipStartMs: 0, clipEndMs: 5000})).statusCode).toBe(403)

    const list = await call('GET', `/v1/reels/${source.id}/remixes`, tokens.viewer)
    expect(list.statusCode).toBe(200)
    expect(list.json().data.items).toHaveLength(2)
    const duetId = duet.json().data.id as string
    expect((await call('DELETE', `/v1/reels/${source.id}/remixes/${duetId}`, tokens.viewer)).statusCode).toBe(403)
    expect((await call('DELETE', `/v1/reels/${source.id}/remixes/${duetId}`, tokens.owner)).statusCode).toBe(200)
    expect((await call('GET', `/v1/reels/${source.id}/remixes`, tokens.viewer)).json().data.items).toHaveLength(1)
  })

  it('find 427: stitch fits the probed source, provenance carries the window, withdrawal cascades', async () => {
    const source = await videoPost(owner, 'Ten second source', 'public', 10)
    const take = await videoPost(viewer, 'Viewer stitch')
    // Past the end of the footage the server probed: refused, not clamped.
    expect((await call('POST', `/v1/reels/${source.id}/remixes`, tokens.viewer,
      {reelId: take.id, kind: 'stitch', clipStartMs: 8000, clipEndMs: 11000})).statusCode).toBe(400)
    const ok = await call('POST', `/v1/reels/${source.id}/remixes`, tokens.viewer,
      {reelId: take.id, kind: 'stitch', clipStartMs: 2000, clipEndMs: 10000})
    expect(ok.statusCode, ok.body).toBe(201)
    // Provenance names the original and the exact window, for a timestamp link.
    const byId = await call('GET', `/v1/reels/${take.id}`, tokens.stranger)
    expect(byId.json().data.remixOf).toEqual(
      {sourceReelId: source.id, kind: 'stitch', clipStartMs: 2000, clipEndMs: 10000})

    // An unprobed source fails closed instead of inventing a duration.
    const unprobed = await videoPost(owner, 'Unprobed source', 'public', null)
    const otherTake = await videoPost(viewer, 'Another take')
    expect((await call('POST', `/v1/reels/${unprobed.id}/remixes`, tokens.viewer,
      {reelId: otherTake.id, kind: 'stitch', clipStartMs: 0, clipEndMs: 5000})).statusCode).toBe(409)

    // A remix withdrawn from public view is not listed, id and window included.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', take.id).execute()
    expect((await call('GET', `/v1/reels/${source.id}/remixes`, tokens.stranger)).json().data.items).toHaveLength(0)
    await db.updateTable('posts').set({audience: 'public'}).where('id', '=', take.id).execute()

    // Source no longer public: the remix stops naming it.
    await db.updateTable('posts').set({audience: 'private'}).where('id', '=', source.id).execute()
    expect((await call('GET', `/v1/reels/${take.id}`, tokens.stranger)).json().data.remixOf).toBeUndefined()
    // Source deleted: same cascade, and its remix list is gone.
    await db.updateTable('posts').set({audience: 'public', deleted_at: new Date()}).where('id', '=', source.id).execute()
    expect((await call('GET', `/v1/reels/${take.id}`, tokens.stranger)).json().data.remixOf).toBeUndefined()
    expect((await call('GET', `/v1/reels/${source.id}/remixes`, tokens.stranger)).statusCode).toBe(404)
  })

  it('groups a creator’s own reels into an ordered Series', async () => {
    const first = await videoPost(owner, 'Episode one')
    const second = await videoPost(owner, 'Episode two')
    const foreign = await videoPost(viewer, 'Foreign reel')
    const created = await call('POST', '/v1/reels/series', tokens.owner, {title: 'My series', description: 'Episodic'})
    expect(created.statusCode, created.body).toBe(201)
    const seriesId = created.json().data.id as string
    expect((await call('POST', `/v1/reels/series/${seriesId}/items`, tokens.owner, {reelId: foreign.id})).statusCode).toBe(403)
    expect((await call('POST', `/v1/reels/series/${seriesId}/items`, tokens.viewer, {reelId: first.id})).statusCode).toBe(403)
    const withFirst = await call('POST', `/v1/reels/series/${seriesId}/items`, tokens.owner, {reelId: first.id})
    expect(withFirst.statusCode).toBe(201)
    expect(withFirst.json().data.reelIds).toEqual([first.id])
    expect((await call('POST', `/v1/reels/series/${seriesId}/items`, tokens.owner, {reelId: first.id})).statusCode).toBe(409)
    const withBoth = await call('POST', `/v1/reels/series/${seriesId}/items`, tokens.owner, {reelId: second.id})
    expect(withBoth.json().data.reelIds).toEqual([first.id, second.id])
    expect(withBoth.json().data.items.map((item: any) => item.id)).toEqual([first.id, second.id])

    const reordered = await call('PATCH', `/v1/reels/series/${seriesId}`, tokens.owner, {reelIds: [second.id, first.id]})
    expect(reordered.statusCode, reordered.body).toBe(200)
    expect(reordered.json().data.reelIds).toEqual([second.id, first.id])
    const mine = await call('GET', '/v1/reels/series', tokens.owner)
    expect(mine.json().data.items.map((item: any) => item.id)).toContain(seriesId)
    const removed = await call('DELETE', `/v1/reels/series/${seriesId}/items/${second.id}`, tokens.owner)
    expect(removed.json().data.reelIds).toEqual([first.id])
    expect((await call('DELETE', `/v1/reels/series/${seriesId}`, tokens.viewer)).statusCode).toBe(403)
    expect((await call('DELETE', `/v1/reels/series/${seriesId}`, tokens.owner)).statusCode).toBe(200)
    expect((await call('GET', `/v1/reels/series/${seriesId}`, tokens.viewer)).statusCode).toBe(404)
  })

  it('creates, lists, uses and hides templates', async () => {
    expect((await call('POST', '/v1/reels/templates', tokens.owner, {title: 'Bad', clipCount: 2, clipDurationsMs: [3000]})).statusCode).toBe(400)
    const created = await call('POST', '/v1/reels/templates', tokens.owner, {
      title: 'Three beat', description: 'Intro, middle, outro', clipCount: 3,
      clipDurationsMs: [2000, 3000, 5000], aspectRatio: '9:16', isPublic: true,
    })
    expect(created.statusCode, created.body).toBe(201)
    const templateId = created.json().data.id as string
    expect(created.json().data).toMatchObject({clipCount: 3, useCount: 0, isPublic: true})
    const used = await call('POST', `/v1/reels/templates/${templateId}/use`, tokens.viewer)
    expect(used.json().data.useCount).toBe(1)
    expect((await call('POST', `/v1/reels/templates/${templateId}/use`, tokens.viewer)).json().data.useCount).toBe(2)
    const listed = await call('GET', '/v1/reels/templates', tokens.viewer)
    expect(listed.json().data.items.map((item: any) => item.id)).toContain(templateId)

    const priv = await call('POST', '/v1/reels/templates', tokens.owner, {title: 'Private', clipCount: 1, clipDurationsMs: [5000], isPublic: false})
    const privId = priv.json().data.id as string
    expect((await call('GET', `/v1/reels/templates/${privId}`, tokens.viewer)).statusCode).toBe(404)
    expect((await call('GET', `/v1/reels/templates/${privId}`, tokens.owner)).statusCode).toBe(200)
    expect((await call('GET', '/v1/reels/templates', tokens.viewer)).json().data.items.map((item: any) => item.id)).not.toContain(privId)
    expect((await call('PATCH', `/v1/reels/templates/${privId}`, tokens.viewer, {isPublic: true})).statusCode).toBe(403)
    expect((await call('DELETE', `/v1/reels/templates/${privId}`, tokens.owner)).statusCode).toBe(200)
    expect((await call('GET', `/v1/reels/templates/${privId}`, tokens.owner)).statusCode).toBe(404)
  })

  it('accepts the native client contract: singular remix path, series reels path, template slot fields', async () => {
    const source = await videoPost(owner, 'Alias source')
    const duetReel = await videoPost(owner, 'Alias duet')
    const linked = await call('POST', `/v1/reels/${source.id}/remix`, tokens.owner, {postId: duetReel.id, kind: 'duet'})
    expect(linked.statusCode, linked.body).toBe(201)
    expect(linked.json().data).toMatchObject({sourceReelId: source.id, remixReelId: duetReel.id, kind: 'duet'})
    const listed = await call('GET', `/v1/reels/${source.id}/remixes`, tokens.viewer)
    expect(listed.json().data.items.map((item: any) => item.remixReelId)).toContain(duetReel.id)

    const episode = await videoPost(owner, 'Alias episode')
    const created = await call('POST', '/v1/reels/series', tokens.owner, {title: 'Alias series'})
    const seriesId = created.json().data.id as string
    const added = await call('POST', `/v1/reels/series/${seriesId}/reels`, tokens.owner, {reelId: episode.id})
    expect(added.statusCode, added.body).toBe(201)
    expect(added.json().data.reelIds).toEqual([episode.id])

    const template = await call('POST', '/v1/reels/templates', tokens.owner, {
      title: 'Alias template', clipCount: 3, clipDurationsMs: [2000, 3000, 5000], aspectRatio: '9:16', isPublic: true,
    })
    expect(template.json().data).toMatchObject({clipCount: 3, slotCount: 3, suggestedDurationSeconds: 10})
  })

  it('trial reels hide from followers until promoted or discarded', async () => {
    const reel = await videoPost(owner, 'Trial reel')
    expect((await call('POST', `/v1/reels/${reel.id}/trial`, tokens.viewer, {durationHours: 24})).statusCode).toBe(403)
    const started = await call('POST', `/v1/reels/${reel.id}/trial`, tokens.owner, {durationHours: 24})
    expect(started.statusCode, started.body).toBe(201)
    expect(started.json().data).toMatchObject({reelId: reel.id, status: 'trial'})
    expect((await call('POST', `/v1/reels/${reel.id}/trial`, tokens.owner, {durationHours: 24})).statusCode).toBe(409)

    // Follower: 404 by id and absent from the list. Stranger and author: visible, with trial state.
    expect((await call('GET', `/v1/reels/${reel.id}`, tokens.follower)).statusCode).toBe(404)
    const strangerRes = await call('GET', `/v1/reels/${reel.id}`, tokens.stranger)
    expect(strangerRes.statusCode).toBe(200)
    expect(strangerRes.json().data.trial.status).toBe('trial')
    expect((await call('GET', `/v1/reels/${reel.id}`, tokens.owner)).statusCode).toBe(200)
    const followerList = await call('GET', '/v1/reels', tokens.follower)
    expect(followerList.json().data.map((item: any) => item.id)).not.toContain(reel.id)
    const strangerList = await call('GET', '/v1/reels', tokens.stranger)
    expect(strangerList.json().data.map((item: any) => item.id)).toContain(reel.id)

    const mine = await call('GET', '/v1/reels/trials', tokens.owner)
    expect(mine.json().data.items.map((item: any) => item.reelId)).toContain(reel.id)
    const promoted = await call('POST', `/v1/reels/${reel.id}/trial/promote`, tokens.owner)
    expect(promoted.json().data.status).toBe('promoted')
    expect((await call('GET', `/v1/reels/${reel.id}`, tokens.follower)).statusCode).toBe(200)
    expect((await call('POST', `/v1/reels/${reel.id}/trial/promote`, tokens.owner)).statusCode).toBe(409)

    const second = await videoPost(owner, 'Trial reel two')
    await call('POST', `/v1/reels/${second.id}/trial`, tokens.owner, {})
    expect((await call('GET', `/v1/reels/${second.id}`, tokens.follower)).statusCode).toBe(404)
    const discarded = await call('POST', `/v1/reels/${second.id}/trial/discard`, tokens.owner)
    expect(discarded.json().data.status).toBe('discarded')
    expect((await call('GET', `/v1/reels/${second.id}`, tokens.follower)).statusCode).toBe(200)
  })

  it('trial hides only the trial reel, not the author’s other reels', async () => {
    const trialReel = await videoPost(owner, 'Trial reel only')
    const plainReel = await videoPost(owner, 'Plain reel same author')
    await call('POST', `/v1/reels/${trialReel.id}/trial`, tokens.owner, {durationHours: 24})
    // Follower: the trial reel 404s, the plain reel stays visible by id and in the list.
    expect((await call('GET', `/v1/reels/${trialReel.id}`, tokens.follower)).statusCode).toBe(404)
    expect((await call('GET', `/v1/reels/${plainReel.id}`, tokens.follower)).statusCode).toBe(200)
    const list = await call('GET', '/v1/reels', tokens.follower)
    expect(list.json().data.map((item: any) => item.id)).not.toContain(trialReel.id)
    expect(list.json().data.map((item: any) => item.id)).toContain(plainReel.id)
    // Recording a view on the plain reel still works for the follower.
    expect((await call('POST', `/v1/reels/${plainReel.id}/views`, tokens.follower, {watchMs: 5000, durationMs: 10000})).statusCode).toBe(201)
  })

  it('following scope includes reels from followed authors only', async () => {
    const reel = await videoPost(owner, 'Following scope reel')
    // (a) The follower follows the owner (seeded in beforeAll), so the
    // owner's reel appears in the follower's Following scope.
    const followerRes = await call('GET', '/v1/reels?scope=following', tokens.follower)
    expect(followerRes.statusCode, followerRes.body).toBe(200)
    expect(followerRes.json().data.map((item: any) => item.id)).toContain(reel.id)
    // (b) The stranger follows nobody, so the owner's reel is excluded.
    const strangerRes = await call('GET', '/v1/reels?scope=following', tokens.stranger)
    expect(strangerRes.statusCode, strangerRes.body).toBe(200)
    expect(strangerRes.json().data.map((item: any) => item.id)).not.toContain(reel.id)
    expect(strangerRes.json().data).toEqual([])
  })

  it('default and forYou scopes are unchanged by the following scope', async () => {
    const reel = await videoPost(owner, 'ForYou scope reel')
    // (c) No scope and scope=forYou both keep the historical list shape:
    // the owner's reel is visible even to a viewer who does not follow them.
    const defaultRes = await call('GET', '/v1/reels', tokens.stranger)
    expect(defaultRes.statusCode, defaultRes.body).toBe(200)
    expect(defaultRes.json().data.map((item: any) => item.id)).toContain(reel.id)
    const forYouRes = await call('GET', '/v1/reels?scope=forYou', tokens.stranger)
    expect(forYouRes.statusCode, forYouRes.body).toBe(200)
    expect(forYouRes.json().data.map((item: any) => item.id)).toContain(reel.id)
  })

  it('rejects an unknown reels scope', async () => {
    const res = await call('GET', '/v1/reels?scope=banana', tokens.viewer)
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error?.code ?? res.json().code).toBe('VALIDATION_FAILED')
  })

  it('records views and reports retention only to the author', async () => {
    const reel = await videoPost(owner, 'Retention reel')
    expect((await call('POST', `/v1/reels/${reel.id}/views`, tokens.owner, {watchMs: 9000, durationMs: 10000})).statusCode).toBe(201)
    expect((await call('POST', `/v1/reels/${reel.id}/views`, tokens.viewer, {watchMs: 5000, durationMs: 10000})).statusCode).toBe(201)
    expect((await call('POST', `/v1/reels/${reel.id}/views`, undefined, {watchMs: 10000, durationMs: 10000})).statusCode).toBe(201)
    expect((await call('POST', `/v1/reels/${reel.id}/views`, tokens.viewer, {watchMs: 10001, durationMs: 10000})).statusCode).toBe(400)
    expect((await call('GET', `/v1/reels/${reel.id}/retention`, tokens.viewer)).statusCode).toBe(403)
    const retention = await call('GET', `/v1/reels/${reel.id}/retention`, tokens.owner)
    expect(retention.statusCode, retention.body).toBe(200)
    expect(retention.json().data).toMatchObject({reelId: reel.id, views: 3, uniqueViewers: 2, avgWatchMs: 8000, completionRate: 0.333})
    expect(retention.json().data.retentionCurve).toEqual([
      {fromPct: 0, toPct: 25, retainedPct: 1},
      {fromPct: 25, toPct: 50, retainedPct: 1},
      {fromPct: 50, toPct: 75, retainedPct: 1},
      {fromPct: 75, toPct: 100, retainedPct: 0.667},
    ])
  })
})

function identity(kind: string, suffix: string) {
  return {kind, accountId: `p7-${kind}-account-${suffix}`, actorId: `p7-${kind}-actor-${suffix}`, profileId: `p7-${kind}-profile-${suffix}`, handle: `p7${kind}${suffix}`.slice(0, 24)}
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
  return loadConfig({
    NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4029',
    MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
    MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
  })
}
