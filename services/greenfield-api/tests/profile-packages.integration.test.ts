import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const MAXIMAL_ASSEMBLY = {
  tabs: [
    {id: 'home', kind: 'builtin'},
    {id: 'vault-notes', kind: 'module', artefactId: 'digital.modula.vault-notes'},
  ],
  boardWidgetIds: ['vault-notes', 'product-hub'],
  installed: [{artefactId: 'digital.modula.vault-notes', kind: 'module', version: '2.1.0'}],
  featuredModuleIds: ['digital.modula.vault-notes'],
}
const MAXIMAL_SETTINGS = {
  appearance: {
    mode: 'dark', variant: 'ocean', surface: 'glass', accentId: 'modula', customAccent: null,
    textScale: 1.1, boldText: true, reduceMotion: false, reduceTransparency: false, increaseContrast: false,
  },
  preferences: {'feed.defaultMode': 'modules', 'units.distance': 'imperial'},
}
const MAXIMAL_IDENTITY = {displayName: 'Someone Else', bio: 'Copied suggestion', coverColour: '#3366FF'}

describeIfDb('Profile Packages (assembly profiles)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-profile-packages-${process.pid}`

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

  it('lazily creates a default profile composed from live Board/appearance/preferences state', async () => {
    const user = await createVerifiedUser(`ppdef${runSuffix}`.slice(0, 20), 'Default Owner')
    const board = await authed(user.accessToken, 'PATCH', '/v1/board/layout', {boardWidgetIds: ['saved', 'profile']})
    expect(board.statusCode, board.body).toBe(200)
    const appearance = await authed(user.accessToken, 'PATCH', '/v1/accounts/me/appearance', {mode: 'dark', variant: 'ocean'})
    expect(appearance.statusCode, appearance.body).toBe(200)
    const prefs = await authed(user.accessToken, 'PATCH', '/v1/accounts/me/app-preferences', {preferences: {'units.distance': 'imperial'}})
    expect(prefs.statusCode, prefs.body).toBe(200)

    const list = await authed(user.accessToken, 'GET', '/v1/me/profiles')
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().data.profiles).toHaveLength(1)
    const summary = list.json().data.profiles[0]
    expect(summary.name).toBe('Default Owner')
    expect(summary.origin).toBe('created')
    expect(summary.visibility).toBe('private')
    expect(list.json().data.activeProfileId).toBe(summary.id)

    const detail = await authed(user.accessToken, 'GET', `/v1/me/profiles/${summary.id}`)
    expect(detail.json().data.profile.assembly.boardWidgetIds).toEqual(['saved', 'profile'])
    expect(detail.json().data.profile.settings.appearance).toMatchObject({mode: 'dark', variant: 'ocean'})
    expect(detail.json().data.profile.settings.preferences).toMatchObject({'units.distance': 'imperial'})
    expect(detail.json().data.profile.identity.displayName).toBe('Default Owner')

    // Second list does not create a second default.
    const again = await authed(user.accessToken, 'GET', '/v1/me/profiles')
    expect(again.json().data.profiles).toHaveLength(1)
  })

  it('runs the full lifecycle with optimistic concurrency and activation', async () => {
    const user = await createVerifiedUser(`pplife${runSuffix}`.slice(0, 20), 'Lifecycle Owner')
    await authed(user.accessToken, 'GET', '/v1/me/profiles') // materialise default

    const created = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Focus'})
    expect(created.statusCode, created.body).toBe(201)
    const profile = created.json().data.profile
    expect(profile).toMatchObject({name: 'Focus', version: 1, origin: 'created', visibility: 'private'})
    expect(profile.assembly).toEqual({tabs: [], boardWidgetIds: [], installed: [], featuredModuleIds: []})

    const patched = await authed(user.accessToken, 'PATCH', `/v1/me/profiles/${profile.id}`, {
      assembly: MAXIMAL_ASSEMBLY, settings: MAXIMAL_SETTINGS, identity: MAXIMAL_IDENTITY, expectedVersion: 1,
    })
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().data.profile.version).toBe(2)
    expect(patched.json().data.profile.assembly).toEqual(MAXIMAL_ASSEMBLY)

    const stale = await authed(user.accessToken, 'PATCH', `/v1/me/profiles/${profile.id}`, {
      name: 'Stale write', expectedVersion: 1,
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('CONFLICT')

    const activated = await authed(user.accessToken, 'POST', `/v1/me/profiles/${profile.id}/activate`)
    expect(activated.statusCode, activated.body).toBe(200)
    expect(activated.json().data.profile.id).toBe(profile.id)
    const list = await authed(user.accessToken, 'GET', '/v1/me/profiles')
    expect(list.json().data.activeProfileId).toBe(profile.id)

    const deleted = await authed(user.accessToken, 'DELETE', `/v1/me/profiles/${profile.id}`)
    expect(deleted.statusCode, deleted.body).toBe(200)
    expect((await authed(user.accessToken, 'GET', `/v1/me/profiles/${profile.id}`)).statusCode).toBe(404)
    const afterDelete = await authed(user.accessToken, 'GET', '/v1/me/profiles')
    // Deleting the active profile clears the binding.
    expect(afterDelete.json().data.activeProfileId).toBeNull()
    expect(afterDelete.json().data.profiles.map((p: any) => p.id)).not.toContain(profile.id)
  })

  it('round-trips export -> import -> export with deep-equal sections and re-minted ids', async () => {
    const user = await createVerifiedUser(`pprt${runSuffix}`.slice(0, 20), 'Round Trip')
    const created = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Portable'})
    const profileId = created.json().data.profile.id as string
    await authed(user.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {
      assembly: MAXIMAL_ASSEMBLY, settings: MAXIMAL_SETTINGS, identity: MAXIMAL_IDENTITY, expectedVersion: 1,
    })
    const exported = await authed(user.accessToken, 'GET', `/v1/me/profiles/${profileId}/export`)
    expect(exported.statusCode, exported.body).toBe(200)
    const doc = exported.json().data
    expect(doc.format).toBe('modula.profile')
    expect(doc.formatVersion).toBe(1)
    expect(doc.source).toEqual({type: 'original'})

    const imported = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Portable Copy', package: doc})
    expect(imported.statusCode, imported.body).toBe(201)
    expect(imported.json().data.profile.origin).toBe('imported')
    const importedId = imported.json().data.profile.id as string
    expect(importedId).not.toBe(profileId)

    const reExported = await authed(user.accessToken, 'GET', `/v1/me/profiles/${importedId}/export`)
    const doc2 = reExported.json().data
    expect(doc2.assembly).toEqual(doc.assembly)
    expect(doc2.settings).toEqual(doc.settings)
    expect(doc2.identity).toEqual(doc.identity)
    expect(doc2.packageId).not.toBe(doc.packageId)

    // A hand-crafted package smuggling excluded content is refused at import.
    const smuggled = await authed(user.accessToken, 'POST', '/v1/me/profiles', {
      name: 'Smuggled', package: {...doc, settings: {...doc.settings, drafts: [{text: 'secret draft'}]}},
    })
    expect(smuggled.statusCode).toBe(400)
  })

  it('duplicates an own profile via fromProfileId', async () => {
    const user = await createVerifiedUser(`ppdup${runSuffix}`.slice(0, 20), 'Duplicator')
    const created = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Original'})
    const profileId = created.json().data.profile.id as string
    await authed(user.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {assembly: MAXIMAL_ASSEMBLY, expectedVersion: 1})
    const copy = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Copy', fromProfileId: profileId})
    expect(copy.statusCode, copy.body).toBe(201)
    expect(copy.json().data.profile.id).not.toBe(profileId)
    expect(copy.json().data.profile.assembly).toEqual(MAXIMAL_ASSEMBLY)
    expect(copy.json().data.profile.origin).toBe('created')
  })

  it('enforces the fork privacy matrix: private invisible, public forkable, blocks hide, fork starts private', async () => {
    const ownerHandle = `ppown${runSuffix}`.slice(0, 20)
    const owner = await createVerifiedUser(ownerHandle, 'Fork Owner')
    const guest = await createVerifiedUser(`ppgst${runSuffix}`.slice(0, 20), 'Fork Guest')

    const created = await authed(owner.accessToken, 'POST', '/v1/me/profiles', {name: 'Shareable'})
    const profileId = created.json().data.profile.id as string
    await authed(owner.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {
      assembly: MAXIMAL_ASSEMBLY, settings: MAXIMAL_SETTINGS, identity: MAXIMAL_IDENTITY, expectedVersion: 1,
    })

    // Private: invisible in discovery and unforkable (404-shaped).
    const hiddenDiscovery = await authed(guest.accessToken, 'GET', `/v1/profiles/${ownerHandle}/assemblies`)
    expect(hiddenDiscovery.statusCode, hiddenDiscovery.body).toBe(200)
    expect(hiddenDiscovery.json().data.profiles).toEqual([])
    const hiddenFork = await authed(guest.accessToken, 'POST', `/v1/profiles/${ownerHandle}/fork`, {sourceProfileId: profileId})
    expect(hiddenFork.statusCode).toBe(404)

    // Public: discoverable and forkable.
    const published = await authed(owner.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {visibility: 'public', expectedVersion: 2})
    expect(published.statusCode, published.body).toBe(200)
    const discovery = await authed(guest.accessToken, 'GET', `/v1/profiles/${ownerHandle}/assemblies`)
    expect(discovery.json().data.profiles).toEqual([{id: profileId, name: 'Shareable', updatedAt: expect.any(String)}])

    const forked = await authed(guest.accessToken, 'POST', `/v1/profiles/${ownerHandle}/fork`, {sourceProfileId: profileId, name: 'My Fork'})
    expect(forked.statusCode, forked.body).toBe(201)
    const fork = forked.json().data.profile
    expect(fork.id).not.toBe(profileId)
    expect(fork.origin).toBe('fork')
    expect(fork.visibility).toBe('private')
    expect(fork.source).toEqual({handle: ownerHandle, name: 'Shareable'})
    expect(fork.assembly).toEqual({
      ...MAXIMAL_ASSEMBLY,
      profileTabs: [
        {kind: 'builtin', builtinKey: 'posts', title: 'Posts', icon: 'square.grid.2x2', hidden: false, target: {}},
        {kind: 'builtin', builtinKey: 'media', title: 'Media', icon: 'photo', hidden: false, target: {}},
        {kind: 'builtin', builtinKey: 'video', title: 'Video', icon: 'play.rectangle', hidden: false, target: {}},
        {kind: 'builtin', builtinKey: 'modules', title: 'Modules', icon: 'square.grid.3x3', hidden: false, target: {}},
        {kind: 'builtin', builtinKey: 'saved', title: 'Saved', icon: 'bookmark', hidden: false, target: {}},
      ],
    })
    expect(fork.identity).toEqual(MAXIMAL_IDENTITY)
    // The fork payload carries none of the excluded classes.
    const raw = JSON.stringify(fork).toLowerCase()
    for (const probe of ['draft', 'message', 'conversation', 'token', 'password', 'nodus', 'moliboo']) {
      expect(raw).not.toContain(probe)
    }
    const forkExport = await authed(guest.accessToken, 'GET', `/v1/me/profiles/${fork.id}/export`)
    expect(forkExport.json().data.source).toEqual({type: 'fork', forkedFromHandle: ownerHandle, forkedFromName: 'Shareable'})

    // Made private after discovery: the fork endpoint re-checks and refuses.
    await authed(owner.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {visibility: 'private', expectedVersion: 3})
    const lateFork = await authed(guest.accessToken, 'POST', `/v1/profiles/${ownerHandle}/fork`, {sourceProfileId: profileId})
    expect(lateFork.statusCode).toBe(404)
    await authed(owner.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {visibility: 'public', expectedVersion: 4})

    // A block in either direction hides discovery and blocks forking.
    await db.insertInto('blocks').values({
      id: randomUUID(), blocker_actor_id: owner.actorId, blocked_actor_id: guest.actorId,
      created_at: new Date(), updated_at: new Date(), deleted_at: null, version: 1,
    }).execute()
    const blockedDiscovery = await authed(guest.accessToken, 'GET', `/v1/profiles/${ownerHandle}/assemblies`)
    expect(blockedDiscovery.json().data.profiles).toEqual([])
    const blockedFork = await authed(guest.accessToken, 'POST', `/v1/profiles/${ownerHandle}/fork`, {sourceProfileId: profileId})
    expect(blockedFork.statusCode).toBe(404)
  })

  it('isolates profiles between accounts', async () => {
    const alice = await createVerifiedUser(`ppisoa${runSuffix}`.slice(0, 20), 'Isolated Alice')
    const bob = await createVerifiedUser(`ppisob${runSuffix}`.slice(0, 20), 'Isolated Bob')
    const created = await authed(alice.accessToken, 'POST', '/v1/me/profiles', {name: 'Alice Only'})
    const profileId = created.json().data.profile.id as string
    expect((await authed(bob.accessToken, 'GET', `/v1/me/profiles/${profileId}`)).statusCode).toBe(404)
    expect((await authed(bob.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {name: 'Hijack', expectedVersion: 1})).statusCode).toBe(404)
    expect((await authed(bob.accessToken, 'DELETE', `/v1/me/profiles/${profileId}`)).statusCode).toBe(404)
    expect((await authed(bob.accessToken, 'POST', `/v1/me/profiles/${profileId}/activate`)).statusCode).toBe(404)
    expect((await authed(bob.accessToken, 'GET', `/v1/me/profiles/${profileId}/export`)).statusCode).toBe(404)
    expect((await authed(bob.accessToken, 'POST', '/v1/me/profiles', {name: 'Steal', fromProfileId: profileId})).statusCode).toBe(404)
    expect((await app.inject({method: 'GET', url: '/v1/me/profiles'})).statusCode).toBe(401)
  })

  it('enforces the per-account profile cap', async () => {
    const user = await createVerifiedUser(`ppcap${runSuffix}`.slice(0, 20), 'Cap Owner')
    await authed(user.accessToken, 'GET', '/v1/me/profiles') // default = 1
    for (let i = 0; i < 24; i++) {
      const res = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: `Profile ${i}`})
      expect(res.statusCode, res.body).toBe(201)
    }
    const over = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'One Too Many'})
    expect(over.statusCode).toBe(400)
    expect(over.json().error.code).toBe('VALIDATION_FAILED')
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
    return {accountId, actorId: actor.id, accessToken}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
