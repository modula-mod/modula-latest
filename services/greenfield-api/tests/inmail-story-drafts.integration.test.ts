import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {runDraftRetentionSweeps} from '../src/domains/drafts/sweeps.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('GreenField In-Mail and Story drafts (Drafts Sync S1+S2)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-inmail-story-drafts-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4036'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4036'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = mediaRoot
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  it('In-Mail drafts: CRUD, idempotent create, version conflicts carrying the current DTO, cross-account denial', async () => {
    const owner = await createVerifiedUser(`im${runSuffix}`.slice(0, 20), 'InMail Owner')
    const outsider = await createVerifiedUser(`io${runSuffix}`.slice(0, 20), 'InMail Outsider')
    const key = `imail-create-${runSuffix}`
    const payload = {idempotencyKey: key, recipients: ['someone'], subject: 'Hello there', body: 'Draft body'}
    const created = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', payload)
    expect(created.statusCode, created.body).toBe(201)
    const draft = created.json().data.draft
    expect(draft).toMatchObject({recipients: ['someone'], subject: 'Hello there', body: 'Draft body', state: 'editing', version: 1, sentMessageId: null})

    const replay = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', payload)
    expect(replay.statusCode, replay.body).toBe(200)
    expect(replay.json().data.draft.id).toBe(draft.id)
    expect(await db.selectFrom('greenfield_inmail_drafts').selectAll()
      .where('owner_actor_id', '=', owner.actorId).where('deleted_at', 'is', null).execute()).toHaveLength(1)
    const mismatched = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {...payload, body: 'Different'})
    expect(mismatched.statusCode).toBe(409)

    // Another actor's draft id is indistinguishable from nonexistent.
    expect((await authed(outsider.accessToken, 'GET', `/v1/me/inmail/drafts/${draft.id}`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'PATCH', `/v1/me/inmail/drafts/${draft.id}`, {expectedVersion: 1, body: 'Hijack'})).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'DELETE', `/v1/me/inmail/drafts/${draft.id}?expectedVersion=1`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/me/inmail/drafts/${draft.id}/send`, {expectedVersion: 1})).statusCode).toBe(404)

    const stalePatch = await authed(owner.accessToken, 'PATCH', `/v1/me/inmail/drafts/${draft.id}`, {expectedVersion: 7, body: 'Stale'})
    expect(stalePatch.statusCode, stalePatch.body).toBe(409)
    expect(stalePatch.json().error.code).toBe('CONFLICT')
    expect(stalePatch.json().error.details.draft).toMatchObject({id: draft.id, version: 1, body: 'Draft body'})

    const updated = await authed(owner.accessToken, 'PATCH', `/v1/me/inmail/drafts/${draft.id}`, {expectedVersion: 1, body: 'Edited body', recipients: ['someone', 'other']})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.draft).toMatchObject({version: 2, body: 'Edited body', recipients: ['someone', 'other']})

    const staleDelete = await authed(owner.accessToken, 'DELETE', `/v1/me/inmail/drafts/${draft.id}?expectedVersion=1`)
    expect(staleDelete.statusCode, staleDelete.body).toBe(409)
    expect(staleDelete.json().error.details.draft.version).toBe(2)
    const removed = await authed(owner.accessToken, 'DELETE', `/v1/me/inmail/drafts/${draft.id}?expectedVersion=2`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect((await authed(owner.accessToken, 'GET', `/v1/me/inmail/drafts/${draft.id}`)).statusCode).toBe(404)
    const tombstone = await db.selectFrom('greenfield_inmail_drafts').selectAll().where('draft_id', '=', draft.id).executeTakeFirstOrThrow()
    expect(tombstone.deleted_at).not.toBeNull()
  })

  it('In-Mail drafts: list pagination walks every draft exactly once', async () => {
    const owner = await createVerifiedUser(`ip${runSuffix}`.slice(0, 20), 'InMail Pager')
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const created = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {body: `Page draft ${i}`})
      expect(created.statusCode, created.body).toBe(201)
      ids.push(created.json().data.draft.id)
    }
    const page1 = await authed(owner.accessToken, 'GET', '/v1/me/inmail/drafts?limit=2')
    expect(page1.statusCode, page1.body).toBe(200)
    expect(page1.json().data.items).toHaveLength(2)
    expect(page1.json().data.hasMore).toBe(true)
    const page2 = await authed(owner.accessToken, 'GET', `/v1/me/inmail/drafts?limit=2&cursor=${encodeURIComponent(page1.json().data.nextCursor)}`)
    expect(page2.json().data.items).toHaveLength(1)
    const seen = [...page1.json().data.items, ...page2.json().data.items].map((item: any) => item.id)
    expect(new Set(seen)).toEqual(new Set(ids))
  })

  it('In-Mail drafts: attachment binding is owner-scoped and send claims the attachments', async () => {
    const owner = await createVerifiedUser(`ia${runSuffix}`.slice(0, 20), 'InMail Attach Owner')
    const recipient = await createVerifiedUser(`ir${runSuffix}`.slice(0, 20), 'InMail Attach Recipient')
    const outsider = await createVerifiedUser(`ix${runSuffix}`.slice(0, 20), 'InMail Attach Outsider')
    const attachmentId = await createReadyImage(owner.accessToken, `imail-${runSuffix}.png`)
    const crossAccount = await authed(outsider.accessToken, 'POST', '/v1/me/inmail/drafts', {
      body: 'Steal', attachments: [{attachmentId}],
    })
    expect(crossAccount.statusCode, crossAccount.body).toBe(403)

    const created = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {
      recipients: [recipient.handle], subject: 'With file', body: 'See attached',
      attachments: [{attachmentId}],
    })
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draft.id as string
    expect(created.json().data.draft.attachments).toEqual([{attachmentId, position: 0}])

    const sent = await authed(owner.accessToken, 'POST', `/v1/me/inmail/drafts/${draftId}/send`, {expectedVersion: 1})
    expect(sent.statusCode, sent.body).toBe(201)
    const messageId = sent.json().data.messageId as string
    expect(sent.json().data.draft).toMatchObject({state: 'sent', sentMessageId: messageId, version: 2})
    const bindings = await db.selectFrom('greenfield_message_attachments').selectAll().where('message_id', '=', messageId).execute()
    expect(bindings.map(row => row.attachment_id)).toEqual([attachmentId])
    const attachment = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', attachmentId).executeTakeFirstOrThrow()
    expect(attachment.attached_at).not.toBeNull()
  })

  it('In-Mail send: stale version conflicts, concurrent sends produce exactly one message, re-send replays', async () => {
    const owner = await createVerifiedUser(`is${runSuffix}`.slice(0, 20), 'InMail Sender')
    const recipient = await createVerifiedUser(`it${runSuffix}`.slice(0, 20), 'InMail Recipient')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {
      recipients: [recipient.handle], subject: 'Race subject', body: 'Race body',
    })
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draft.id as string

    const stale = await authed(owner.accessToken, 'POST', `/v1/me/inmail/drafts/${draftId}/send`, {expectedVersion: 9})
    expect(stale.statusCode, stale.body).toBe(409)
    expect(stale.json().error.details.draft).toMatchObject({id: draftId, version: 1, state: 'editing'})

    const sends = await Promise.all(Array.from({length: 10}, () => authed(
      owner.accessToken, 'POST', `/v1/me/inmail/drafts/${draftId}/send`, {expectedVersion: 1},
    )))
    expect(sends.every(response => [200, 201].includes(response.statusCode))).toBe(true)
    const messageIds = new Set(sends.map(response => response.json().data.messageId))
    expect(messageIds.size).toBe(1)
    const messageId = [...messageIds][0] as string
    expect(await db.selectFrom('greenfield_conversation_messages').selectAll()
      .where('sender_actor_id', '=', owner.actorId).where('subject', '=', 'Race subject').execute()).toHaveLength(1)
    const draft = await authed(owner.accessToken, 'GET', `/v1/me/inmail/drafts/${draftId}`)
    expect(draft.json().data.draft).toMatchObject({state: 'sent', sentMessageId: messageId, version: 2})
    const again = await authed(owner.accessToken, 'POST', `/v1/me/inmail/drafts/${draftId}/send`, {expectedVersion: 2})
    expect(again.statusCode).toBe(200)
    expect(again.json().data).toMatchObject({messageId, created: false})
  })

  it('In-Mail drafts: the 201st live draft fails naming the 200 cap', async () => {
    const owner = await createVerifiedUser(`ic${runSuffix}`.slice(0, 20), 'InMail Capped')
    for (let i = 0; i < 200; i++) {
      const created = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {body: `Cap draft ${i}`})
      expect(created.statusCode, created.body).toBe(201)
    }
    const over = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {body: 'One too many'})
    expect(over.statusCode, over.body).toBe(409)
    expect(over.json().error.code).toBe('CONFLICT')
    expect(over.json().error.message).toContain('200')
  })

  it('Story drafts: CRUD, overlay cap, idempotent create, cross-account denial', async () => {
    const owner = await createVerifiedUser(`so${runSuffix}`.slice(0, 20), 'Story Owner')
    const outsider = await createVerifiedUser(`sx${runSuffix}`.slice(0, 20), 'Story Outsider')
    const attachmentId = await insertReadyAttachment(owner.accountId, 'image', 'image/png')
    const key = `story-create-${runSuffix}`
    const payload = {
      idempotencyKey: key,
      media: {attachmentId, mediaKind: 'image'},
      overlay: {schemaVersion: 1, document: {texts: [{text: 'hi', x: 0.5, y: 0.5}]}},
      visibility: 'followers',
    }
    const created = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', payload)
    expect(created.statusCode, created.body).toBe(201)
    const draft = created.json().data.draft
    expect(draft).toMatchObject({state: 'editing', version: 1, publishedStoryId: null, visibility: 'followers'})
    expect(draft.media).toEqual({attachmentId, mediaKind: 'image'})
    expect(draft.overlay.document.texts[0].text).toBe('hi')

    const replay = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', payload)
    expect(replay.statusCode, replay.body).toBe(200)
    expect(replay.json().data.draft.id).toBe(draft.id)
    const mismatched = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      ...payload, media: {attachmentId: await insertReadyAttachment(owner.accountId, 'image', 'image/png'), mediaKind: 'image'},
    })
    expect(mismatched.statusCode).toBe(409)

    // Overlay over the 32 KiB cap is rejected; exactly-at-cap passes the size gate.
    const oversized = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId: await insertReadyAttachment(owner.accountId, 'image', 'image/png'), mediaKind: 'image'},
      overlay: {schemaVersion: 1, document: {blob: 'x'.repeat(33 * 1024)}},
    })
    expect(oversized.statusCode, oversized.body).toBe(400)
    expect(oversized.json().error.code).toBe('VALIDATION_FAILED')
    const badSchema = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId: await insertReadyAttachment(owner.accountId, 'image', 'image/png'), mediaKind: 'image'},
      overlay: {schemaVersion: 0, document: {}},
    })
    expect(badSchema.statusCode).toBe(400)

    // Cross-account: binding another account's attachment is denied, and
    // the draft id itself is invisible to the outsider.
    const stolen = await authed(outsider.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId: await insertReadyAttachment(owner.accountId, 'image', 'image/png'), mediaKind: 'image'},
    })
    expect(stolen.statusCode, stolen.body).toBe(403)
    expect((await authed(outsider.accessToken, 'GET', `/v1/me/story-drafts/${draft.id}`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'PATCH', `/v1/me/story-drafts/${draft.id}`, {expectedVersion: 1, visibility: 'public'})).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'DELETE', `/v1/me/story-drafts/${draft.id}?expectedVersion=1`)).statusCode).toBe(404)
    expect((await authed(outsider.accessToken, 'POST', `/v1/me/story-drafts/${draft.id}/publish`, {expectedVersion: 1})).statusCode).toBe(404)

    const stalePatch = await authed(owner.accessToken, 'PATCH', `/v1/me/story-drafts/${draft.id}`, {expectedVersion: 5, visibility: 'public'})
    expect(stalePatch.statusCode, stalePatch.body).toBe(409)
    expect(stalePatch.json().error.details.draft).toMatchObject({id: draft.id, version: 1})
    const updated = await authed(owner.accessToken, 'PATCH', `/v1/me/story-drafts/${draft.id}`, {expectedVersion: 1, visibility: 'public'})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.draft).toMatchObject({version: 2, visibility: 'public'})
    const staleDelete = await authed(owner.accessToken, 'DELETE', `/v1/me/story-drafts/${draft.id}?expectedVersion=1`)
    expect(staleDelete.statusCode).toBe(409)
    expect((await authed(owner.accessToken, 'DELETE', `/v1/me/story-drafts/${draft.id}?expectedVersion=2`)).statusCode).toBe(200)
    expect((await authed(owner.accessToken, 'GET', `/v1/me/story-drafts/${draft.id}`)).statusCode).toBe(404)
  })

  it('Story publish: stale version conflicts, concurrent publishes produce exactly one story, re-publish replays', async () => {
    const owner = await createVerifiedUser(`sp${runSuffix}`.slice(0, 20), 'Story Publisher')
    const attachmentId = await createReadyImage(owner.accessToken, `story-${runSuffix}.png`)
    const created = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId, mediaKind: 'image'},
      overlay: {schemaVersion: 2, document: {stickers: []}},
      visibility: 'followers',
    })
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draft.id as string

    const stale = await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${draftId}/publish`, {expectedVersion: 4})
    expect(stale.statusCode, stale.body).toBe(409)
    expect(stale.json().error.details.draft).toMatchObject({id: draftId, version: 1, state: 'editing'})

    const publishes = await Promise.all(Array.from({length: 8}, () => authed(
      owner.accessToken, 'POST', `/v1/me/story-drafts/${draftId}/publish`, {expectedVersion: 1},
    )))
    expect(publishes.every(response => [200, 201].includes(response.statusCode))).toBe(true)
    const storyIds = new Set(publishes.map(response => response.json().data.storyId))
    expect(storyIds.size).toBe(1)
    const storyId = [...storyIds][0] as string
    expect(await db.selectFrom('greenfield_story_items').selectAll()
      .where('idempotency_key', '=', `story-draft-publish:${draftId}`).execute()).toHaveLength(1)
    const draft = await authed(owner.accessToken, 'GET', `/v1/me/story-drafts/${draftId}`)
    expect(draft.json().data.draft).toMatchObject({state: 'published', publishedStoryId: storyId, version: 2})
    const again = await authed(owner.accessToken, 'POST', `/v1/me/story-drafts/${draftId}/publish`, {expectedVersion: 2})
    expect(again.statusCode).toBe(200)
    expect(again.json().data).toMatchObject({storyId, created: false})
  })

  it('Story drafts: the 101st live draft fails naming the 100 cap', async () => {
    const owner = await createVerifiedUser(`sc${runSuffix}`.slice(0, 20), 'Story Capped')
    for (let i = 0; i < 100; i++) {
      const attachmentId = await insertReadyAttachment(owner.accountId, 'image', 'image/png')
      const created = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
        media: {attachmentId, mediaKind: 'image'},
      })
      expect(created.statusCode, created.body).toBe(201)
    }
    const attachmentId = await insertReadyAttachment(owner.accountId, 'image', 'image/png')
    const over = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId, mediaKind: 'image'},
    })
    expect(over.statusCode, over.body).toBe(409)
    expect(over.json().error.code).toBe('CONFLICT')
    expect(over.json().error.message).toContain('100')
  })

  it('attachment delete: draft-referenced attachments conflict (409) in all three families; unreferenced delete cleanly', async () => {
    const owner = await createVerifiedUser(`ad${runSuffix}`.slice(0, 20), 'Attachment Delete Owner')

    // Unreferenced attachment deletes cleanly.
    const freeId = await createReadyImage(owner.accessToken, `free-${runSuffix}.png`)
    const freeDelete = await authed(owner.accessToken, 'DELETE', `/v1/attachments/${freeId}`)
    expect(freeDelete.statusCode, freeDelete.body).toBe(200)
    expect(freeDelete.json().data.deleted).toBe(true)
    expect(await db.selectFrom('attachments').selectAll().where('attachment_id', '=', freeId).execute()).toHaveLength(0)

    // Post draft reservation -> 409 CONFLICT (pre-existing guard, pinned here).
    const postAttachmentId = await createReadyImage(owner.accessToken, `postref-${runSuffix}.png`)
    const postDraft = await authed(owner.accessToken, 'POST', '/v1/me/drafts', {
      text: 'Post draft holding media', content: [{type: 'image', attachmentId: postAttachmentId}],
    })
    expect(postDraft.statusCode, postDraft.body).toBe(201)
    const postBlocked = await authed(owner.accessToken, 'DELETE', `/v1/attachments/${postAttachmentId}`)
    expect(postBlocked.statusCode, postBlocked.body).toBe(409)
    expect(postBlocked.json().error.code).toBe('CONFLICT')

    // In-Mail draft reservation -> 409 CONFLICT (regression: was 500 via FK violation).
    const inmailAttachmentId = await createReadyImage(owner.accessToken, `imailref-${runSuffix}.png`)
    const inmailDraft = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {
      recipients: ['someone'], subject: 'Holding media', body: 'See attached',
      attachments: [{attachmentId: inmailAttachmentId}],
    })
    expect(inmailDraft.statusCode, inmailDraft.body).toBe(201)
    const inmailDraftId = inmailDraft.json().data.draft.id as string
    const inmailBlocked = await authed(owner.accessToken, 'DELETE', `/v1/attachments/${inmailAttachmentId}`)
    expect(inmailBlocked.statusCode, inmailBlocked.body).toBe(409)
    expect(inmailBlocked.json().error.code).toBe('CONFLICT')
    // Deleting the draft removes its binding rows, and the attachment delete then succeeds.
    const inmailDraftDelete = await authed(owner.accessToken, 'DELETE', `/v1/me/inmail/drafts/${inmailDraftId}?expectedVersion=1`)
    expect(inmailDraftDelete.statusCode, inmailDraftDelete.body).toBe(200)
    const inmailFreed = await authed(owner.accessToken, 'DELETE', `/v1/attachments/${inmailAttachmentId}`)
    expect(inmailFreed.statusCode, inmailFreed.body).toBe(200)
    expect(await db.selectFrom('attachments').selectAll().where('attachment_id', '=', inmailAttachmentId).execute()).toHaveLength(0)

    // Story draft reservation -> 409 CONFLICT (regression: was 500 via FK violation).
    const storyAttachmentId = await createReadyImage(owner.accessToken, `storyref-${runSuffix}.png`)
    const storyDraft = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId: storyAttachmentId, mediaKind: 'image'},
      overlay: {schemaVersion: 1, document: {texts: []}},
    })
    expect(storyDraft.statusCode, storyDraft.body).toBe(201)
    const storyBlocked = await authed(owner.accessToken, 'DELETE', `/v1/attachments/${storyAttachmentId}`)
    expect(storyBlocked.statusCode, storyBlocked.body).toBe(409)
    expect(storyBlocked.json().error.code).toBe('CONFLICT')
    // The attachment row survives the blocked delete untouched.
    expect(await db.selectFrom('attachments').selectAll().where('attachment_id', '=', storyAttachmentId).execute()).toHaveLength(1)
  })

  it('retention sweeps: 30-day tombstone purge removes rows; 180-day expiry soft-deletes stale drafts in all three families only', async () => {
    const owner = await createVerifiedUser(`sw${runSuffix}`.slice(0, 20), 'Sweep Owner')
    const now = new Date()
    const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000)

    const staleInMail = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {body: 'Stale mail draft'})
    const staleInMailId = staleInMail.json().data.draft.id as string
    const freshInMail = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {body: 'Fresh mail draft'})
    const freshInMailId = freshInMail.json().data.draft.id as string
    const staleStory = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId: await insertReadyAttachment(owner.accountId, 'image', 'image/png'), mediaKind: 'image'},
    })
    const staleStoryId = staleStory.json().data.draft.id as string
    const stalePost = await authed(owner.accessToken, 'POST', '/v1/me/drafts', {text: 'Stale post draft'})
    const stalePostId = stalePost.json().data.draft.id as string

    const deadInMail = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {body: 'Doomed mail draft'})
    const deadInMailId = deadInMail.json().data.draft.id as string
    await authed(owner.accessToken, 'DELETE', `/v1/me/inmail/drafts/${deadInMailId}?expectedVersion=1`)
    const deadStory = await authed(owner.accessToken, 'POST', '/v1/me/story-drafts', {
      media: {attachmentId: await insertReadyAttachment(owner.accountId, 'image', 'image/png'), mediaKind: 'image'},
    })
    const deadStoryId = deadStory.json().data.draft.id as string
    await authed(owner.accessToken, 'DELETE', `/v1/me/story-drafts/${deadStoryId}?expectedVersion=1`)

    await db.updateTable('greenfield_inmail_drafts').set({updated_at: daysAgo(181)}).where('draft_id', '=', staleInMailId).execute()
    await db.updateTable('greenfield_story_drafts').set({updated_at: daysAgo(181)}).where('draft_id', '=', staleStoryId).execute()
    await db.updateTable('greenfield_post_drafts').set({updated_at: daysAgo(181)}).where('draft_id', '=', stalePostId).execute()
    await db.updateTable('greenfield_inmail_drafts').set({deleted_at: daysAgo(31)}).where('draft_id', '=', deadInMailId).execute()
    await db.updateTable('greenfield_story_drafts').set({deleted_at: daysAgo(31)}).where('draft_id', '=', deadStoryId).execute()

    const result = await runDraftRetentionSweeps(db, now)
    expect(result.purgedInMailDrafts).toBeGreaterThanOrEqual(1)
    expect(result.purgedStoryDrafts).toBeGreaterThanOrEqual(1)
    expect(result.expiredInMailDrafts).toBeGreaterThanOrEqual(1)
    expect(result.expiredStoryDrafts).toBeGreaterThanOrEqual(1)
    expect(result.expiredPostDrafts).toBeGreaterThanOrEqual(1)

    expect(await db.selectFrom('greenfield_inmail_drafts').selectAll().where('draft_id', '=', deadInMailId).execute()).toHaveLength(0)
    expect(await db.selectFrom('greenfield_story_drafts').selectAll().where('draft_id', '=', deadStoryId).execute()).toHaveLength(0)
    const expiredInMail = await db.selectFrom('greenfield_inmail_drafts').selectAll().where('draft_id', '=', staleInMailId).executeTakeFirstOrThrow()
    expect(expiredInMail.deleted_at).not.toBeNull()
    const expiredStory = await db.selectFrom('greenfield_story_drafts').selectAll().where('draft_id', '=', staleStoryId).executeTakeFirstOrThrow()
    expect(expiredStory.deleted_at).not.toBeNull()
    const expiredPost = await db.selectFrom('greenfield_post_drafts').selectAll().where('draft_id', '=', stalePostId).executeTakeFirstOrThrow()
    expect(expiredPost.deleted_at).not.toBeNull()
    const fresh = await db.selectFrom('greenfield_inmail_drafts').selectAll().where('draft_id', '=', freshInMailId).executeTakeFirstOrThrow()
    expect(fresh.deleted_at).toBeNull()
    expect(fresh.state).toBe('editing')
  })

  it('rejects unauthenticated access and unknown ownership fields', async () => {
    expect((await app.inject({method: 'GET', url: '/v1/me/inmail/drafts'})).statusCode).toBe(401)
    expect((await app.inject({method: 'GET', url: '/v1/me/story-drafts'})).statusCode).toBe(401)
    const owner = await createVerifiedUser(`sf${runSuffix}`.slice(0, 20), 'Draft Security')
    const forged = await authed(owner.accessToken, 'POST', '/v1/me/inmail/drafts', {
      body: 'Forged', ownerActorId: owner.actorId, state: 'sent', sentMessageId: 'forged',
    })
    expect(forged.statusCode).toBe(400)
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    const accountId = account.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken, handle}
  }

  async function createReadyImage(accessToken: string, filename: string): Promise<string> {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
    const created = await authed(accessToken, 'POST', '/v1/attachments/uploads', {
      filename, mimeType: 'image/png', size: png.length,
    })
    expect(created.statusCode, created.body).toBe(201)
    const session = created.json().data
    const uploaded = await app.inject({method: 'PUT', url: `/v1/attachments/uploads/${session.uploadId}/content`,
      headers: {authorization: `Bearer ${accessToken}`, 'content-type': 'application/octet-stream'}, payload: png})
    expect(uploaded.statusCode, uploaded.body).toBe(200)
    return session.attachmentId
  }

  /** Direct fixture row for cap/binding tests: a ready, unbound attachment owned by the account. */
  async function insertReadyAttachment(accountId: string, kind: 'image' | 'video', mimeType: string): Promise<string> {
    const attachmentId = randomUUID()
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: accountId, kind, mime_type: mimeType,
      original_filename: `fixture-${attachmentId}.bin`, byte_size: '68', checksum: null,
      storage_key: `fixtures/${attachmentId}`, storage_provider: 'local', status: 'ready',
      width: 1, height: 1, duration_seconds: null, page_count: null,
      thumbnail_key: null, preview_key: null, attached_at: null,
      created_at: now, updated_at: now,
    }).execute()
    return attachmentId
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
