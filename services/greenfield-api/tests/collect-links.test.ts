import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {CollectService, hashCollectToken, parseCreateCollectLink} from '../src/domains/collect/service.js'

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
})
