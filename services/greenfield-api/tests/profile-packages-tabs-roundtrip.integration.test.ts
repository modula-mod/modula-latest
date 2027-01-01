import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Profile packages carry custom profile tabs (round-trip)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-profile-packages-roundtrip-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4037'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4037'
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

  it('a. export carries the owner live custom tabs and hidden builtins', async () => {
    const user = await createVerifiedUser(`rta${runSuffix}`.slice(0, 20), 'Roundtrip A')
    const setup = await setupTabs(user, 'Research', `Tech ${runSuffix}`)

    const created = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Exportable'})
    expect(created.statusCode, created.body).toBe(201)
    const profileId = created.json().data.profile.id as string

    const exported = await authed(user.accessToken, 'GET', `/v1/me/profiles/${profileId}/export`)
    expect(exported.statusCode, exported.body).toBe(200)
    const doc = exported.json().data
    const section = doc.assembly.profileTabs
    expect(Array.isArray(section)).toBe(true)
    expect(section).toHaveLength(9)
    expect(section.slice(0, 6).map((e: any) => e.builtinKey)).toEqual(['posts', 'media', 'pictures', 'video', 'modules', 'saved'])
    expect(section.find((e: any) => e.builtinKey === 'saved')).toMatchObject({kind: 'builtin', hidden: true, target: {}})
    expect(section.filter((e: any) => e.kind === 'builtin' && e.builtinKey !== 'saved').every((e: any) => e.hidden === false)).toBe(true)

    const customs = section.slice(6)
    expect(customs.map((e: any) => e.kind)).toEqual(['collection', 'feed', 'link'])
    expect(customs[0]).toMatchObject({title: 'Research', hidden: false})
    expect(customs[0].target).toEqual({collectionId: setup.collectionId, collectionName: 'Research'})
    expect(customs[1].target).toEqual({feedId: setup.feedId, feedTitle: setup.feedTitle})
    expect(customs[2].target).toEqual({url: 'https://example.com'})
  })

  it('b. same-user restore: import + activate restores customs and the hidden builtin', async () => {
    const user = await createVerifiedUser(`rtb${runSuffix}`.slice(0, 20), 'Roundtrip B')
    const setup = await setupTabs(user, 'Research', `Tech ${runSuffix}`)

    const created = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Source'})
    const profileId = created.json().data.profile.id as string
    const exported = await authed(user.accessToken, 'GET', `/v1/me/profiles/${profileId}/export`)
    const doc = exported.json().data

    // Wipe the live state the package is supposed to restore.
    const before = await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')
    for (const tab of before.json().data.tabs.filter((t: any) => t.kind !== 'builtin')) {
      const del = await authed(user.accessToken, 'DELETE', `/v1/me/profile-tabs/${tab.id}`)
      expect(del.statusCode, del.body).toBe(200)
    }
    const wiped = await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')
    const saved = wiped.json().data.tabs.find((t: any) => t.builtinKey === 'saved')
    const unhidden = await authed(user.accessToken, 'PATCH', `/v1/me/profile-tabs/${saved.id}`, {
      hidden: false, expectedVersion: saved.version,
    })
    expect(unhidden.statusCode, unhidden.body).toBe(200)
    const wipedTabs = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    expect(wipedTabs).toHaveLength(6)
    expect(wipedTabs.every((t: any) => t.hidden === false)).toBe(true)

    const imported = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Restored', package: doc})
    expect(imported.statusCode, imported.body).toBe(201)
    const importedId = imported.json().data.profile.id as string
    const activated = await authed(user.accessToken, 'POST', `/v1/me/profiles/${importedId}/activate`)
    expect(activated.statusCode, activated.body).toBe(200)

    const tabs = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    expect(tabs.map((t: any) => t.builtinKey ?? t.kind)).toEqual([
      'posts', 'media', 'pictures', 'video', 'modules', 'saved', 'collection', 'feed', 'link',
    ])
    const customs = tabs.filter((t: any) => t.kind !== 'builtin')
    expect(customs[0].target).toEqual({collectionId: setup.collectionId, collectionName: 'Research'})
    expect(customs[1].target).toEqual({feedId: setup.feedId, feedTitle: setup.feedTitle})
    expect(customs[2].target).toEqual({url: 'https://example.com'})
    expect(tabs.find((t: any) => t.builtinKey === 'saved').hidden).toBe(true)
  })

  it('c. cross-user fork re-points to the forker own ids and never keeps the owner ids', async () => {
    const ownerHandle = `rtown${runSuffix}`.slice(0, 20)
    const owner = await createVerifiedUser(ownerHandle, 'Roundtrip Owner')
    const setup = await setupTabs(owner, 'Shared Research', 'Shared Tech')

    const created = await authed(owner.accessToken, 'POST', '/v1/me/profiles', {name: 'Forkable Tabs'})
    const profileId = created.json().data.profile.id as string
    const published = await authed(owner.accessToken, 'PATCH', `/v1/me/profiles/${profileId}`, {
      visibility: 'public', expectedVersion: 1,
    })
    expect(published.statusCode, published.body).toBe(200)

    const forker = await createVerifiedUser(`rtfrk${runSuffix}`.slice(0, 20), 'Roundtrip Forker')
    const forkCollection = await authed(forker.accessToken, 'POST', '/v1/me/collections', {name: 'Shared Research'})
    expect(forkCollection.statusCode, forkCollection.body).toBe(201)
    const forkerCollectionId = forkCollection.json().data.collection.id as string
    expect(forkerCollectionId).not.toBe(setup.collectionId)
    // The forker deliberately has NO feed titled 'Shared Tech'.

    const forked = await authed(forker.accessToken, 'POST', `/v1/profiles/${ownerHandle}/fork`, {
      sourceProfileId: profileId, name: 'Forked Tabs',
    })
    expect(forked.statusCode, forked.body).toBe(201)
    const fork = forked.json().data.profile
    // Hidden tabs must not fork: the owner hid 'saved', so it is absent.
    expect(fork.assembly.profileTabs.map((e: any) => e.builtinKey ?? e.kind)).toEqual([
      'posts', 'media', 'pictures', 'video', 'modules', 'collection', 'feed', 'link',
    ])
    // The only hidden entry is the feed the forker cannot resolve (§10.3:
    // unresolvable targets are stored hidden + unresolved, source id removed).
    expect(fork.assembly.profileTabs.filter((e: any) => e.hidden).map((e: any) => e.kind)).toEqual(['feed'])
    expect(fork.assembly.profileTabs.find((e: any) => e.kind === 'feed').target)
      .toEqual({feedTitle: 'Shared Tech', unresolved: true})
    expect(fork.assembly.profileTabs.find((e: any) => e.kind === 'collection').target)
      .toEqual({collectionId: forkerCollectionId, collectionName: 'Shared Research'})
    expect(JSON.stringify(fork.assembly)).not.toContain(setup.collectionId)
    expect(JSON.stringify(fork.assembly)).not.toContain(setup.feedId)

    const activated = await authed(forker.accessToken, 'POST', `/v1/me/profiles/${fork.id}/activate`)
    expect(activated.statusCode, activated.body).toBe(200)

    const tabs = (await authed(forker.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    const collTab = tabs.find((t: any) => t.kind === 'collection')
    expect(collTab.target).toEqual({collectionId: forkerCollectionId, collectionName: 'Shared Research'})
    const feedTab = tabs.find((t: any) => t.kind === 'feed')
    expect(feedTab.hidden).toBe(true)
    expect(feedTab.target).toEqual({feedTitle: 'Shared Tech', unresolved: true})
    expect(feedTab.target.feedId).toBeUndefined()
    const linkTab = tabs.find((t: any) => t.kind === 'link')
    expect(linkTab.target).toEqual({url: 'https://example.com'})
    // 'saved' was not in the forked section: it keeps the forker's own state.
    expect(tabs.find((t: any) => t.builtinKey === 'saved')).toMatchObject({hidden: false})
    for (const tab of tabs) {
      expect(JSON.stringify(tab.target)).not.toContain(setup.collectionId)
      expect(JSON.stringify(tab.target)).not.toContain(setup.feedId)
    }
    const stored = await authed(forker.accessToken, 'GET', `/v1/me/profiles/${fork.id}`)
    expect(JSON.stringify(stored.json().data.profile.assembly)).not.toContain(setup.collectionId)
    expect(JSON.stringify(stored.json().data.profile.assembly)).not.toContain(setup.feedId)
  })

  it('d. malformed profileTabs sections are rejected at import', async () => {
    const user = await createVerifiedUser(`rtd${runSuffix}`.slice(0, 20), 'Roundtrip D')
    const linkEntry = {
      kind: 'link', builtinKey: null, title: 'Site', icon: null, hidden: false,
      target: {url: 'https://example.com'},
    }
    const cases: Array<[string, unknown]> = [
      ['unknown key inside an entry', [{...linkEntry, bogus: 1}]],
      ['bad kind', [{...linkEntry, kind: 'widget'}]],
      ['ftp link url', [{...linkEntry, target: {url: 'ftp://example.com'}}]],
      ['27 entries', Array.from({length: 27}, (_, i) => ({...linkEntry, title: `L${i}`}))],
      ['target smuggling an excluded key', [{
        kind: 'collection', builtinKey: null, title: 'Sneaky', icon: null, hidden: false,
        target: {collectionId: 'whatever', collectionName: 'Research', apiToken: 'secret'},
      }]],
    ]
    for (const [label, profileTabs] of cases) {
      const res = await authed(user.accessToken, 'POST', '/v1/me/profiles', {
        name: `Bad ${label}`.slice(0, 80),
        package: minimalPackage(profileTabs),
      })
      expect(res.statusCode, `${label}: ${res.body}`).toBe(400)
      expect(res.json().error.code, label).toBe('VALIDATION_FAILED')
    }
  })

  it('e. a package without profileTabs imports and activates exactly as before', async () => {
    const user = await createVerifiedUser(`rte${runSuffix}`.slice(0, 20), 'Roundtrip E')
    const link = await authed(user.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'Keep Me', target: {url: 'https://example.com'},
    })
    expect(link.statusCode, link.body).toBe(201)
    const before = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs

    const imported = await authed(user.accessToken, 'POST', '/v1/me/profiles', {
      name: 'Plain', package: minimalPackage(undefined),
    })
    expect(imported.statusCode, imported.body).toBe(201)
    const importedId = imported.json().data.profile.id as string
    expect(imported.json().data.profile.assembly).not.toHaveProperty('profileTabs')
    const activated = await authed(user.accessToken, 'POST', `/v1/me/profiles/${importedId}/activate`)
    expect(activated.statusCode, activated.body).toBe(200)

    const after = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    expect(after.map((t: any) => t.id)).toEqual(before.map((t: any) => t.id))
    expect(after.map((t: any) => t.title)).toEqual(before.map((t: any) => t.title))
  })

  it('f. failed activation is atomic: binding and live tabs are unchanged when the apply fails', async () => {
    const user = await createVerifiedUser(`rtf${runSuffix}`.slice(0, 20), 'Roundtrip F')
    // Materialise the default profile so there is a prior active binding.
    const initial = await authed(user.accessToken, 'GET', '/v1/me/profiles')
    expect(initial.statusCode, initial.body).toBe(200)
    const priorActiveId = initial.json().data.activeProfileId as string
    expect(priorActiveId).toBeTruthy()
    const tabsBefore = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    expect(tabsBefore).toHaveLength(6)

    // 25 link entries pass package validation (section cap) but exceed the
    // live custom-tab cap (20), so the apply inside activate must fail.
    const entries = Array.from({length: 25}, (_, i) => ({
      kind: 'link', builtinKey: null, title: `L${i}`, icon: null, hidden: false,
      target: {url: 'https://example.com'},
    }))
    const imported = await authed(user.accessToken, 'POST', '/v1/me/profiles', {
      name: 'Oversized Tabs', package: minimalPackage(entries),
    })
    expect(imported.statusCode, imported.body).toBe(201)
    const importedId = imported.json().data.profile.id as string
    expect(importedId).not.toBe(priorActiveId)

    const activated = await authed(user.accessToken, 'POST', `/v1/me/profiles/${importedId}/activate`)
    expect(activated.statusCode, activated.body).toBe(400)
    expect(activated.json().error.code).toBe('VALIDATION_FAILED')

    const after = await authed(user.accessToken, 'GET', '/v1/me/profiles')
    expect(after.json().data.activeProfileId).toBe(priorActiveId)
    expect(after.json().data.activeProfileId).not.toBe(importedId)
    const tabsAfter = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    expect(tabsAfter.map((t: any) => t.id)).toEqual(tabsBefore.map((t: any) => t.id))
    expect(tabsAfter.map((t: any) => t.title)).toEqual(tabsBefore.map((t: any) => t.title))
  })

  it('g. activating the same profile twice does not duplicate custom tabs', async () => {
    const user = await createVerifiedUser(`rtg${runSuffix}`.slice(0, 20), 'Roundtrip G')
    const link = await authed(user.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'Site', target: {url: 'https://example.com'},
    })
    expect(link.statusCode, link.body).toBe(201)
    const created = await authed(user.accessToken, 'POST', '/v1/me/profiles', {name: 'Source'})
    const profileId = created.json().data.profile.id as string
    const exported = await authed(user.accessToken, 'GET', `/v1/me/profiles/${profileId}/export`)
    expect(exported.statusCode, exported.body).toBe(200)
    const imported = await authed(user.accessToken, 'POST', '/v1/me/profiles', {
      name: 'Copy', package: exported.json().data,
    })
    expect(imported.statusCode, imported.body).toBe(201)
    const importedId = imported.json().data.profile.id as string

    const shape = (tabs: any[]) => tabs.map((t: any) => ({
      kind: t.kind, builtinKey: t.builtinKey, title: t.title, icon: t.icon,
      hidden: t.hidden, target: t.target, position: t.position,
    }))
    const first = await authed(user.accessToken, 'POST', `/v1/me/profiles/${importedId}/activate`)
    expect(first.statusCode, first.body).toBe(200)
    const afterFirst = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs

    const second = await authed(user.accessToken, 'POST', `/v1/me/profiles/${importedId}/activate`)
    expect(second.statusCode, second.body).toBe(200)
    const afterSecond = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs

    expect(shape(afterSecond)).toEqual(shape(afterFirst))
    expect(afterSecond.filter((t: any) => t.kind !== 'builtin')).toHaveLength(1)
    expect(afterSecond).toHaveLength(7)
  })

  function minimalPackage(profileTabs: unknown) {
    return {
      format: 'modula.profile',
      formatVersion: 1,
      name: 'Handcrafted',
      identity: {},
      assembly: {
        tabs: [], boardWidgetIds: [], installed: [], featuredModuleIds: [],
        ...(profileTabs === undefined ? {} : {profileTabs}),
      },
      settings: {},
    }
  }

  /** Creates a collection + feed + collection/feed/link tabs, and hides the 'saved' builtin. */
  async function setupTabs(
    user: {accessToken: string},
    collectionName: string,
    feedTitle: string,
  ) {
    const collection = await authed(user.accessToken, 'POST', '/v1/me/collections', {name: collectionName})
    expect(collection.statusCode, collection.body).toBe(201)
    const collectionId = collection.json().data.collection.id as string
    const feed = await authed(user.accessToken, 'POST', '/v1/feeds', {
      title: feedTitle, definition: {rules: [{type: 'keywords', terms: ['modula']}]},
    })
    expect(feed.statusCode, feed.body).toBe(201)
    const feedId = feed.json().data.id as string

    const collTab = await authed(user.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'collection', title: 'Research', target: {collectionId},
    })
    expect(collTab.statusCode, collTab.body).toBe(201)
    const feedTab = await authed(user.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'feed', title: 'Tech', target: {feedId},
    })
    expect(feedTab.statusCode, feedTab.body).toBe(201)
    const linkTab = await authed(user.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'Site', target: {url: 'https://example.com'},
    })
    expect(linkTab.statusCode, linkTab.body).toBe(201)

    const tabs = (await authed(user.accessToken, 'GET', '/v1/me/profile-tabs')).json().data.tabs
    const saved = tabs.find((t: any) => t.builtinKey === 'saved')
    const hidden = await authed(user.accessToken, 'PATCH', `/v1/me/profile-tabs/${saved.id}`, {
      hidden: true, expectedVersion: saved.version,
    })
    expect(hidden.statusCode, hidden.body).toBe(200)
    return {collectionId, feedId, feedTitle}
  }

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

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
