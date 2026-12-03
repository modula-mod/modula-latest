import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {InMailFolderService} from '../src/domains/messaging/inmail-folders.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('In-Mail folders (migration 106)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let folders: InMailFolderService
  let runSuffix = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4032'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4032'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification tokens
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MESSAGING_INMAIL_FOLDERS_ENABLED = 'true'
    process.env.MODULA_MESSAGING_SCHEDULER_INTERVAL_MS = '0'
    process.env.MODULA_MEDIA_ROOT = `/tmp/modula-inmail-folders-${process.pid}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    folders = new InMailFolderService(db)
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()
    runSuffix = Date.now().toString(36)
  })

  afterAll(async () => {
    await app.close()
    await db.destroy()
  })

  let pool: Record<string, Awaited<ReturnType<typeof createVerifiedUser>>> | null = null
  async function users() {
    if (!pool) {
      pool = {
        alpha: await createVerifiedUser(`imfa${runSuffix}`.slice(0, 20), 'InMail Folders Alpha'),
        beta: await createVerifiedUser(`imfb${runSuffix}`.slice(0, 20), 'InMail Folders Beta'),
        gamma: await createVerifiedUser(`imfc${runSuffix}`.slice(0, 20), 'InMail Folders Gamma'),
      }
    }
    return pool
  }

  async function sendThread(from: {accessToken: string; handle: string}, toHandle: string, subject = 'Folders subject', body = 'Hello folders') {
    const sent = await authed(from.accessToken, 'POST', '/v1/in-mail', {to: toHandle, subject, body})
    expect(sent.statusCode).toBe(201)
    return sent.json().data.thread as {id: string}
  }

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    const verified = await app.inject({
      method: 'POST',
      url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken},
    })
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken
    const me = await app.inject({
      method: 'GET',
      url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`},
    })
    expect(me.statusCode).toBe(200)
    const accountId = me.json().data.accountId
    const profile = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['profiles.id as profile_id', 'actors.id as actor_id'])
      .where('actors.account_id', '=', accountId)
      .executeTakeFirstOrThrow()
    return {accountId, actorId: profile.actor_id, profileId: profile.profile_id, handle, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({
      method: method as any,
      url,
      headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload}),
    })
  }

  it('advertises In-Mail folders in capabilities', async () => {
    const {alpha} = await users()
    const res = await authed(alpha.accessToken, 'GET', '/v1/messaging/capabilities')
    expect(res.statusCode).toBe(200)
    expect(res.json().data.inMailFolders).toMatchObject({
      enabled: true,
      maxFolders: 50,
      maxDepth: 5,
      systemFolders: ['inbox', 'sent', 'drafts', 'spam', 'trash', 'archive'],
      categories: ['primary', 'social', 'promotions', 'updates', 'forums'],
      trashRetentionDays: 30,
    })
  })

  it('keeps no-param list behaviour and auto-files sent vs inbox', async () => {
    const {alpha, beta} = await users()
    const thread = await sendThread(alpha, beta.handle)
    // No params: exactly today's behaviour — both sides see the thread.
    const alphaAll = (await authed(alpha.accessToken, 'GET', '/v1/in-mail?limit=30')).json().data
    const betaAll = (await authed(beta.accessToken, 'GET', '/v1/in-mail?limit=30')).json().data
    expect(alphaAll.items.map((t: any) => t.id)).toContain(thread.id)
    expect(betaAll.items.map((t: any) => t.id)).toContain(thread.id)
    // Compose auto-files: sender Sent, recipient Inbox (Primary by default).
    const alphaSent = (await authed(alpha.accessToken, 'GET', '/v1/in-mail?folder=sent')).json().data
    expect(alphaSent.items.map((t: any) => t.id)).toContain(thread.id)
    expect(alphaSent.items[0]).toMatchObject({folder: 'sent', category: null, important: false, trashedAt: null})
    expect((await authed(alpha.accessToken, 'GET', '/v1/in-mail?folder=inbox')).json().data.items).toEqual([])
    const betaInbox = (await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox')).json().data
    expect(betaInbox.items.map((t: any) => t.id)).toContain(thread.id)
    expect(betaInbox.items[0]).toMatchObject({folder: 'inbox', category: 'primary'})
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=sent')).json().data.items).toEqual([])
    // All Mail holds both sides' copies; drafts/spam/trash/archive are empty.
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=all')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    for (const folder of ['drafts', 'spam', 'trash', 'archive']) {
      expect((await authed(beta.accessToken, 'GET', `/v1/in-mail?folder=${folder}`)).json().data.items).toEqual([])
    }
  })

  it('rejects unknown folders, categories, flags and bad search queries with 400', async () => {
    const {alpha} = await users()
    for (const url of [
      '/v1/in-mail?folder=nope',
      '/v1/in-mail?folder=123',
      '/v1/in-mail?folder=inbox&category=nope',
      '/v1/in-mail?folder=sent&category=social',
      '/v1/in-mail?category=social',
      '/v1/in-mail?important=maybe',
      '/v1/in-mail?unread=1',
      '/v1/in-mail?folder=550e8400-e29b-41d4-a716-446655440000',
      '/v1/in-mail?q=',
      '/v1/in-mail?q=x',
      '/v1/in-mail?q=%20%20',
      `/v1/in-mail?q=${'y'.repeat(201)}`,
    ]) {
      const res = await authed(alpha.accessToken, 'GET', url)
      expect(res.statusCode).toBe(400)
      expect(res.json().error?.code).toBe('VALIDATION_FAILED')
    }
  })

  it('searches subject, body and participant with ?q= and composes with folder filters', async () => {
    const {alpha, beta, gamma} = await users()
    const token = `Q${runSuffix}` // unique per run, so earlier suites' threads never match
    const subjectThread = await sendThread(alpha, beta.handle, `Search subject ${token}`, 'Ordinary body')
    const bodyThread = await sendThread(alpha, beta.handle, 'Ordinary subject', `Search body ${token} with 100% certainty`)
    const gammaThread = await sendThread(beta, gamma.handle, `Unrelated ${token}`, 'Nothing to see here')
    // Subject match (case-insensitive): only the subject thread.
    const bySubject = (await authed(beta.accessToken, 'GET', `/v1/in-mail?q=${encodeURIComponent(`search subject ${token}`.toLowerCase())}`)).json().data
    expect(bySubject.items.map((t: any) => t.id)).toEqual([subjectThread.id])
    // Body match: only the body thread — and '%' is a literal, not a wildcard.
    const byBody = (await authed(beta.accessToken, 'GET', `/v1/in-mail?q=${encodeURIComponent(`search body ${token}`)}`)).json().data
    expect(byBody.items.map((t: any) => t.id)).toEqual([bodyThread.id])
    const byPercent = (await authed(beta.accessToken, 'GET', '/v1/in-mail?q=100%25')).json().data
    expect(byPercent.items.map((t: any) => t.id)).toEqual([bodyThread.id])
    // Participant match: beta searching for alpha's display name finds the
    // alpha threads, but not the thread whose other party is gamma.
    const byParticipant = (await authed(beta.accessToken, 'GET', `/v1/in-mail?q=${encodeURIComponent('Folders Alpha')}`)).json().data
    expect(byParticipant.items.map((t: any) => t.id)).toContain(subjectThread.id)
    expect(byParticipant.items.map((t: any) => t.id)).toContain(bodyThread.id)
    expect(byParticipant.items.map((t: any) => t.id)).not.toContain(gammaThread.id)
    // A query matching nothing returns an empty page, not an error.
    expect((await authed(beta.accessToken, 'GET', `/v1/in-mail?q=${encodeURIComponent(`nomatch ${token}`)}`)).json().data.items).toEqual([])
    // ?q= composes with the folder filter: the subject thread is in beta's
    // inbox, not in Sent.
    expect((await authed(beta.accessToken, 'GET', `/v1/in-mail?folder=inbox&q=${encodeURIComponent(`search subject ${token}`)}`)).json().data.items.map((t: any) => t.id)).toEqual([subjectThread.id])
    expect((await authed(beta.accessToken, 'GET', `/v1/in-mail?folder=sent&q=${encodeURIComponent(`search subject ${token}`)}`)).json().data.items).toEqual([])
  })

  it('moves threads, files category tabs, and flags Important', async () => {
    const {alpha, beta} = await users()
    const thread = await sendThread(alpha, beta.handle, 'Move me')
    // Beta moves it to Social, flags it Important, then archives it.
    const moved = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'inbox', category: 'social'})
    expect(moved.statusCode).toBe(200)
    expect(moved.json().data).toMatchObject({id: thread.id, folder: 'inbox', category: 'social', important: false})
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.map((t: any) => t.id)).not.toContain(thread.id)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox&category=social')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox&category=primary')).json().data.items.map((t: any) => t.id)).not.toContain(thread.id)
    const flagged = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/important`, {important: true})
    expect(flagged.statusCode).toBe(200)
    expect(flagged.json().data).toEqual({id: thread.id, important: true})
    const important = (await authed(beta.accessToken, 'GET', '/v1/in-mail?important=true')).json().data
    expect(important.items.map((t: any) => t.id)).toContain(thread.id)
    expect(important.items[0]).toMatchObject({important: true})
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?important=false')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    const archived = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'archive'})
    expect(archived.json().data).toMatchObject({folder: 'archive', category: 'social'})
    // Archive keeps it in All Mail and out of the inbox; Important survives.
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=all')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox&category=social')).json().data.items.map((t: any) => t.id)).not.toContain(thread.id)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?important=true')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    // Un-archive back to the inbox keeps the Social tab.
    await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'inbox'})
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox&category=social')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    // A stranger cannot move or flag the thread; bad targets are 400s.
    const {gamma} = await users()
    expect((await authed(gamma.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'trash'})).statusCode).toBe(404)
    expect((await authed(gamma.accessToken, 'POST', `/v1/in-mail/${thread.id}/important`, {})).statusCode).toBe(404)
    expect((await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'nope'})).statusCode).toBe(400)
    expect((await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'trash', category: 'social'})).statusCode).toBe(400)
    expect((await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {})).statusCode).toBe(400)
  })

  it('filters unread without touching read state', async () => {
    const {alpha, beta} = await users()
    const thread = await sendThread(alpha, beta.handle, 'Unread filter')
    const unread = (await authed(beta.accessToken, 'GET', '/v1/in-mail?unread=true')).json().data
    expect(unread.items.map((t: any) => t.id)).toContain(thread.id)
    expect((await authed(alpha.accessToken, 'GET', '/v1/in-mail?unread=true')).json().data.items.map((t: any) => t.id)).not.toContain(thread.id)
    // Reading the thread clears unread; the filter follows.
    await authed(beta.accessToken, 'GET', `/v1/in-mail/${thread.id}`)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?unread=true')).json().data.items.map((t: any) => t.id)).not.toContain(thread.id)
  })

  it('creates nested coloured folders, moves threads into them, and lists counts', async () => {
    const {alpha, beta} = await users()
    const thread = await sendThread(alpha, beta.handle, 'Custom folder')
    const parent = (await authed(beta.accessToken, 'POST', '/v1/in-mail/folders', {name: 'Receipts', colour: '#336699'})).json().data.folder
    expect(parent).toMatchObject({name: 'Receipts', parentId: null, colour: '#336699', counts: {total: 0, unread: 0}})
    const child = (await authed(beta.accessToken, 'POST', '/v1/in-mail/folders', {name: '2026', parentId: parent.id})).json().data.folder
    expect(child.parentId).toBe(parent.id)
    // Validation: bad colour, bad parent, duplicate name under the same parent.
    expect((await authed(beta.accessToken, 'POST', '/v1/in-mail/folders', {name: 'Bad', colour: 'red'})).statusCode).toBe(400)
    expect((await authed(beta.accessToken, 'POST', '/v1/in-mail/folders', {name: 'Bad', parentId: 'nope'})).statusCode).toBe(400)
    expect((await authed(beta.accessToken, 'POST', '/v1/in-mail/folders', {name: '2026', parentId: parent.id})).statusCode).toBe(409)
    // Same name under a different parent is fine.
    expect((await authed(beta.accessToken, 'POST', '/v1/in-mail/folders', {name: '2026'})).statusCode).toBe(201)
    // Move the thread into the child folder; counts and list follow.
    const moved = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: child.id})
    expect(moved.statusCode).toBe(200)
    expect(moved.json().data.folder).toBe(child.id)
    const listed = (await authed(beta.accessToken, 'GET', `/v1/in-mail?folder=${child.id}`)).json().data
    expect(listed.items.map((t: any) => t.id)).toContain(thread.id)
    const foldersList = (await authed(beta.accessToken, 'GET', '/v1/in-mail/folders')).json().data
    const childEntry = foldersList.folders.find((f: any) => f.id === child.id)
    expect(childEntry.counts).toEqual({total: 1, unread: 1})
    expect(foldersList.system.find((f: any) => f.id === 'inbox').total).toBeGreaterThanOrEqual(0)
    // Another actor's folder id is not a valid move target for beta.
    const {gamma} = await users()
    const gammaFolder = (await authed(gamma.accessToken, 'POST', '/v1/in-mail/folders', {name: 'Mine'})).json().data.folder
    expect((await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: gammaFolder.id})).statusCode).toBe(400)
    expect((await authed(beta.accessToken, 'GET', `/v1/in-mail?folder=${gammaFolder.id}`)).statusCode).toBe(400)
    // Rename + recolour + re-parent, then delete: threads return to the inbox,
    // children re-parent to the deleted folder's parent.
    const renamed = await authed(beta.accessToken, 'PATCH', `/v1/in-mail/folders/${child.id}`, {name: '2027', colour: '#112233'})
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().data.folder).toMatchObject({name: '2027', colour: '#112233'})
    const deleted = await authed(beta.accessToken, 'DELETE', `/v1/in-mail/folders/${parent.id}`, {})
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().data).toEqual({deleted: true, movedToInbox: 0})
    const afterDelete = (await authed(beta.accessToken, 'GET', '/v1/in-mail/folders')).json().data
    const survivingChild = afterDelete.folders.find((f: any) => f.id === child.id)
    expect(survivingChild.parentId).toBeNull()
    // Deleting the child folder itself moves its thread back to the inbox.
    const deletedChild = await authed(beta.accessToken, 'DELETE', `/v1/in-mail/folders/${child.id}`, {})
    expect(deletedChild.json().data).toEqual({deleted: true, movedToInbox: 1})
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=inbox')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    expect((await authed(beta.accessToken, 'DELETE', `/v1/in-mail/folders/${child.id}`, {})).statusCode).toBe(404)
  })

  it('refuses folder cycles and deep nesting', async () => {
    const {alpha} = await users()
    const ids: string[] = []
    let parentId: string | null = null
    for (let i = 0; i < 5; i++) {
      const res = await authed(alpha.accessToken, 'POST', '/v1/in-mail/folders', {name: `Level ${i}`, ...(parentId ? {parentId} : {})})
      expect(res.statusCode).toBe(201)
      parentId = res.json().data.folder.id
      ids.push(parentId!)
    }
    // Depth 6 is refused, and a folder cannot move into its own subtree.
    expect((await authed(alpha.accessToken, 'POST', '/v1/in-mail/folders', {name: 'Too deep', parentId})).statusCode).toBe(400)
    expect((await authed(alpha.accessToken, 'PATCH', `/v1/in-mail/folders/${ids[0]}`, {parentId: ids[4]})).statusCode).toBe(400)
    expect((await authed(alpha.accessToken, 'PATCH', `/v1/in-mail/folders/${ids[0]}`, {parentId: ids[0]})).statusCode).toBe(400)
  })

  it('trashes with a timestamp and purges only after 30 days', async () => {
    const {alpha, beta} = await users()
    const thread = await sendThread(alpha, beta.handle, 'Trash me')
    const trashed = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'trash'})
    expect(trashed.statusCode).toBe(200)
    expect(trashed.json().data.trashedAt).not.toBeNull()
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=trash')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=all')).json().data.items.map((t: any) => t.id)).not.toContain(thread.id)
    // Fresh trash is not purged; leaving trash clears the timestamp.
    expect(await folders.purgeTrashedInMail()).toEqual({purgedMemberships: 0, purgedThreads: 0, actorIds: []})
    const restored = await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'inbox'})
    expect(restored.json().data.trashedAt).toBeNull()
    // Back-date the trash stamp past 30 days: beta's copy is purged, alpha's Sent copy survives.
    await authed(beta.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'trash'})
    await db
      .updateTable('greenfield_conversation_members')
      .set({inmail_trashed_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)})
      .where('conversation_id', '=', thread.id)
      .where('actor_id', '=', beta.actorId)
      .execute()
    const purged = await folders.purgeTrashedInMail()
    expect(purged).toMatchObject({purgedMemberships: 1, purgedThreads: 0})
    expect(purged.actorIds).toContain(beta.actorId)
    expect((await authed(beta.accessToken, 'GET', '/v1/in-mail?folder=trash')).json().data.items).toEqual([])
    expect((await authed(alpha.accessToken, 'GET', '/v1/in-mail?folder=sent')).json().data.items.map((t: any) => t.id)).toContain(thread.id)
    // Trash both sides: the thread itself is deleted.
    await authed(alpha.accessToken, 'POST', `/v1/in-mail/${thread.id}/move`, {folder: 'trash'})
    await db
      .updateTable('greenfield_conversation_members')
      .set({inmail_trashed_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)})
      .where('conversation_id', '=', thread.id)
      .where('actor_id', '=', alpha.actorId)
      .execute()
    const purgedBoth = await folders.purgeTrashedInMail()
    expect(purgedBoth).toMatchObject({purgedMemberships: 1, purgedThreads: 1})
    expect((await authed(alpha.accessToken, 'GET', `/v1/in-mail/${thread.id}`)).statusCode).toBe(404)
  })

  it('returns CAPABILITY_DISABLED for every folder route by default (flag unset)', async () => {
    // No flag set at all: the shipped default must be off.
    delete process.env.MODULA_MESSAGING_INMAIL_FOLDERS_ENABLED
    const off = await createServer(loadConfig())
    await off.app.ready()
    try {
      const register = await off.app.inject({
        method: 'POST',
        url: '/v1/accounts/register',
        payload: {email: `imfo${runSuffix}@example.com`, password: 'secure-pass-word-1', handle: `imfo${runSuffix}`.slice(0, 20), displayName: 'InMail Folders Off', acceptedTerms: true, inviteCode: 'test-invite'},
      })
      expect(register.statusCode).toBe(201)
      const verified = await off.app.inject({
        method: 'POST',
        url: '/v1/accounts/verify-email',
        payload: {token: register.json().data.verificationToken},
      })
      expect(verified.statusCode).toBe(200)
      const session = await off.app.inject({method: 'POST', url: '/v1/sessions', payload: {email: `imfo${runSuffix}@example.com`, password: 'secure-pass-word-1'}})
      expect([200, 201]).toContain(session.statusCode)
      const token = session.json().data.accessToken
      const caps = (await off.app.inject({method: 'GET', url: '/v1/messaging/capabilities', headers: {authorization: `Bearer ${token}`}})).json().data
      expect(caps.inMailFolders).toEqual({enabled: false})
      const routes: [string, string][] = [
        ['GET', '/v1/in-mail?folder=sent'],
        ['GET', '/v1/in-mail?folder=inbox&category=social'],
        ['GET', '/v1/in-mail?important=true'],
        ['POST', '/v1/in-mail/c1/move'],
        ['POST', '/v1/in-mail/c1/important'],
        ['GET', '/v1/in-mail/folders'],
        ['POST', '/v1/in-mail/folders'],
        ['PATCH', '/v1/in-mail/folders/c1'],
        ['DELETE', '/v1/in-mail/folders/c1'],
      ]
      for (const [method, url] of routes) {
        const res = await off.app.inject({method: method as any, url, headers: {authorization: `Bearer ${token}`}, ...(method === 'GET' ? {} : {payload: {}})})
        expect(res.json().error?.code, `${method} ${url}`).toBe('CAPABILITY_DISABLED')
      }
      // No folder params: the plain list still works with the flag off.
      const plain = await off.app.inject({method: 'GET', url: '/v1/in-mail', headers: {authorization: `Bearer ${token}`}})
      expect(plain.statusCode).toBe(200)
      // ?q= is not a folder param: search still works with the flag off.
      const searched = await off.app.inject({method: 'GET', url: '/v1/in-mail?q=search', headers: {authorization: `Bearer ${token}`}})
      expect(searched.statusCode).toBe(200)
    } finally {
      process.env.MODULA_MESSAGING_INMAIL_FOLDERS_ENABLED = 'true'
      await off.app.close()
      await off.db.destroy()
    }
  })
})
