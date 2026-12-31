import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {mkdtemp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {loadConfig} from '../src/config/env.js'
import {CollectService, hashCollectToken, parseCreateCollectLink} from '../src/domains/collect/service.js'
import {expireUnreferencedCommentAttachments, normalizeCommentMedia} from '../src/domains/comments/media.js'
import {ScheduledPostService} from '../src/domains/posts/scheduling.js'
import {PostWriteService} from '../src/domains/posts/writes.js'
import {StoryService} from '../src/domains/stories/service.js'

describe('collect link validation (find 498)', () => {
  it('refuses archives, opaque blobs, Office and unknown fields', () => {
    for (const t of ['application/zip', 'application/octet-stream', 'application/msword']) {
      expect(() => parseCreateCollectLink({title: 'x', allowedMimeTypes: [t]})).toThrow()
    }
    expect(() => parseCreateCollectLink({title: 'x', allowedMimeTypes: ['image/png'], anonymous: true})).toThrow(/Unknown/)
    expect(() => parseCreateCollectLink({title: 'x', allowedMimeTypes: ['image/png'], expiresInHours: 99999})).toThrow()
    expect(parseCreateCollectLink({title: 'Photos', allowedMimeTypes: ['image/png']}).expiresInHours).toBe(168)
  })
})

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('collect links DB (find 498)', () => {
  let db: ModulaDb
  let collect: CollectService
  const suffix = randomUUID().slice(0, 8)
  const owner = `collect-owner-${suffix}`, guest = `collect-guest-${suffix}`, other = `collect-other-${suffix}`

  async function attachment(accountId: string, mime = 'image/png', bytes = 100, attached = false) {
    const id = randomUUID()
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: id, owner_account_id: accountId, kind: 'image', mime_type: mime,
      original_filename: 'a.png', byte_size: String(bytes), checksum: 'a'.repeat(64),
      storage_key: `${id}.png`, storage_provider: 'filesystem', status: 'ready',
      width: 1, height: 1, duration_seconds: null, page_count: null, thumbnail_key: null,
      preview_key: null, metadata: {}, attached_at: attached ? now : null, created_at: now, updated_at: now,
    }).execute()
    return id
  }

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    collect = new CollectService(db)
    const now = new Date()
    for (const [id, handle] of [[owner, `co${suffix}`], [guest, `cg${suffix}`], [other, `cx${suffix}`]]) {
      await db.insertInto('greenfield_accounts').values({
        account_id: id, primary_handle: handle, status: 'active', date_of_birth: null,
        created_at: now, updated_at: now,
      }).execute()
    }
  })
  afterAll(async () => { await db?.destroy() })

  it('hashes the token, quarantines, enforces quotas/revocation and ownership', async () => {
    const link = await collect.createLink(owner, {
      title: 'Send photos', allowedMimeTypes: ['image/png'], maxFiles: 1, maxFileBytes: 1000, maxTotalBytes: 1000,
    })
    const stored = await db.selectFrom('greenfield_collect_links').selectAll().where('link_id', '=', link.linkId).executeTakeFirstOrThrow()
    expect(stored.token_hash).toBe(hashCollectToken(link.token))
    expect(JSON.stringify(stored)).not.toContain(link.token)
    expect(link.anonymousUpload).toBe('not_enabled')

    const resolved = await collect.resolveToken({token: link.token})
    expect(resolved.requestedByHandle).toBe(`co${suffix}`)
    expect(resolved).not.toHaveProperty('linkId')

    // Wrong type, published file, someone else's file
    await expect(collect.submit(guest, {token: link.token, attachmentId: await attachment(guest, 'application/pdf')})).rejects.toThrow(/not accepted/)
    await expect(collect.submit(guest, {token: link.token, attachmentId: await attachment(guest, 'image/png', 100, true)})).rejects.toThrow(/published/)
    await expect(collect.submit(other, {token: link.token, attachmentId: await attachment(guest)})).rejects.toThrow(/not found/)

    const sub = await collect.submit(guest, {token: link.token, attachmentId: await attachment(guest)})
    expect(sub.status).toBe('quarantined')
    // Full (maxFiles 1), and quarantined is not downloadable
    await expect(collect.submit(guest, {token: link.token, attachmentId: await attachment(guest)})).rejects.toThrow(/full/)
    await expect(collect.acceptedAttachment(owner, sub.submissionId)).rejects.toThrow(/cannot be downloaded/)
    await expect(collect.listSubmissions(other, link.linkId)).rejects.toThrow(/not found/)
    const inbox = await collect.listSubmissions(owner, link.linkId)
    expect(inbox.submissions).toHaveLength(1)
    expect(inbox.submissions[0]).not.toHaveProperty('url')
    expect((await collect.mySubmissions(other)).submissions).toHaveLength(0)

    const accepted = await collect.decide(owner, sub.submissionId, 'accepted')
    expect(accepted.warning).toMatch(/not malware-scanned/)
    expect((await collect.acceptedAttachment(owner, sub.submissionId)).filename).toBe('a.png')
    await expect(collect.decide(owner, sub.submissionId, 'rejected')).rejects.toThrow(/already decided/)

    await collect.revokeLink(owner, link.linkId)
    await expect(collect.resolveToken({token: link.token})).rejects.toThrow(/not found/)
    await expect(collect.submit(guest, {token: link.token, attachmentId: await attachment(guest)})).rejects.toThrow(/not found/)
    await expect(collect.resolveToken({token: 'x'.repeat(43)})).rejects.toThrow(/not found/)
  })

  it('reserves the submitted file, refuses reserved files, and serialises the link cap', async () => {
    const now = new Date()
    const actorId = `collect-actor-${suffix}`
    await db.insertInto('actors').values({id: actorId, account_id: guest, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    const root = await mkdtemp(join(tmpdir(), 'modula-collect-'))
    const config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4031',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: databaseUrl!,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
    })
    const link = await collect.createLink(owner, {title: 'Reserve', allowedMimeTypes: ['image/png']})

    // Files already reserved by a draft, a scheduled post, an in-mail draft
    // or a story draft cannot be submitted.
    const draftId = randomUUID(), schedId = randomUUID(), inmailId = randomUUID(), storyDraftId = randomUUID()
    const draftFile = await attachment(guest)
    await db.insertInto('greenfield_post_drafts').values({draft_id: draftId, owner_actor_id: actorId, idempotency_key: null,
      text: 'draft', feed: 'following', audience: 'public', reply_permission: 'everyone', publish_to_atproto: false,
      state: 'editing', published_post_id: null, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('greenfield_post_draft_content').values({draft_id: draftId, attachment_id: draftFile,
      content_type: 'image', caption: null, position: 0, created_at: now}).execute()
    const scheduledFile = await attachment(guest)
    await db.insertInto('greenfield_scheduled_posts').values({scheduled_post_id: schedId, owner_actor_id: actorId,
      idempotency_key: null, text: 'later', feed: 'following', audience: 'public', reply_permission: 'everyone',
      publish_to_atproto: false, state: 'pending', publish_at: new Date(now.getTime() + 3_600_000), published_post_id: null,
      failure_reason: null, attempts: 0, background_job_id: null, created_at: now, updated_at: now, version: 1}).execute()
    await db.insertInto('greenfield_scheduled_post_content').values({scheduled_post_id: schedId, attachment_id: scheduledFile,
      content_type: 'image', caption: null, position: 0, created_at: now}).execute()
    const inmailFile = await attachment(guest)
    await db.insertInto('greenfield_inmail_drafts').values({draft_id: inmailId, owner_actor_id: actorId, idempotency_key: null,
      recipients: '[]' as never, subject: null, body: '', thread_id: null, reply_to_message_id: null, state: 'editing',
      sent_message_id: null, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('greenfield_inmail_draft_attachments').values({draft_id: inmailId, attachment_id: inmailFile,
      position: 0, created_at: now}).execute()
    const storyDraftFile = await attachment(guest)
    await db.insertInto('greenfield_story_drafts').values({draft_id: storyDraftId, owner_actor_id: actorId, idempotency_key: null,
      media_attachment_id: storyDraftFile, media_kind: 'image', overlay_schema_version: 1, overlay_document: '{}' as never,
      visibility: 'public', state: 'editing', published_story_id: null, created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    for (const reserved of [draftFile, scheduledFile, inmailFile, storyDraftFile]) {
      await expect(collect.submit(guest, {token: link.token, attachmentId: reserved})).rejects.toThrow(/reserved/)
    }

    // A submitted file is bound: the real post, story, scheduling and
    // comment surfaces all refuse it, and comment cleanup cannot expire it.
    const fileId = await attachment(guest)
    const sub = await collect.submit(guest, {token: link.token, attachmentId: fileId})
    const boundRow = await db.selectFrom('attachments').select(['attached_at', 'status']).where('attachment_id', '=', fileId).executeTakeFirstOrThrow()
    expect(boundRow.attached_at).not.toBeNull()
    await expect(new PostWriteService(db, config).create(actorId, {
      text: 'steal it back', audience: 'public', content: [{type: 'image', attachmentId: fileId}]})).rejects.toThrow(/not ready/)
    await expect(new StoryService(db, config).create(actorId, {mediaKind: 'image', attachmentId: fileId, visibility: 'public'}))
      .rejects.toThrow(/not ready/)
    await expect(new ScheduledPostService(db, config).create(actorId, {
      text: 'later', publishAt: new Date(now.getTime() + 3_600_000).toISOString(),
      content: [{type: 'image', attachmentId: fileId}]})).rejects.toThrow(/not ready/)
    await expect(normalizeCommentMedia(db, guest, [{type: 'attachment', attachmentId: fileId}])).rejects.toThrow(/bound/)
    expect(await expireUnreferencedCommentAttachments(db, [fileId], 'no-such-comment', new Date())).toBe(0)
    const after = await db.selectFrom('attachments').select(['attached_at', 'status']).where('attachment_id', '=', fileId).executeTakeFirstOrThrow()
    expect(after.status).toBe('ready')
    expect(after.attached_at).not.toBeNull()
    await collect.decide(owner, sub.submissionId, 'accepted')
    expect((await collect.acceptedAttachment(owner, sub.submissionId)).attachmentId).toBe(fileId)

    // The 50 active links cap holds under concurrency (owner row locked).
    const capOwner = other
    for (let i = 0; i < 49; i++) {
      await db.insertInto('greenfield_collect_links').values({
        link_id: `cap-${suffix}-${i}`, owner_account_id: capOwner, title: 'cap', instructions: null,
        token_hash: hashCollectToken(`cap-token-${suffix}-${i}`), allowed_mime_types: '["image/png"]' as never,
        max_file_bytes: '1000', max_files: 1, max_total_bytes: '1000',
        expires_at: new Date(now.getTime() + 86_400_000), revoked_at: null, created_at: now, updated_at: now}).execute()
    }
    const attempts = await Promise.allSettled(Array.from({length: 5}, (_, i) =>
      collect.createLink(capOwner, {title: `race ${i}`, allowedMimeTypes: ['image/png']})))
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1)
    const active = await db.selectFrom('greenfield_collect_links').select('link_id')
      .where('owner_account_id', '=', capOwner).where('revoked_at', 'is', null).where('expires_at', '>', new Date()).execute()
    expect(active).toHaveLength(50)
  })
})
