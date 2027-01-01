import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {ProfileTabsService} from '../src/domains/profile-tabs/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('Custom profile tabs (DESIGN.md §10)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-profile-tabs-${process.pid}`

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

  it('materialises the six built-ins in canonical order on first read', async () => {
    const owner = await createVerifiedUser(`ptb${runSuffix}`.slice(0, 20), 'Tabs Owner')
    const res = await authed(owner.accessToken, 'GET', '/v1/me/profile-tabs')
    expect(res.statusCode, res.body).toBe(200)
    const tabs = res.json().data.tabs
    expect(tabs.map((t: any) => t.builtinKey)).toEqual(['posts', 'media', 'pictures', 'video', 'modules', 'saved'])
    expect(tabs.map((t: any) => t.position)).toEqual([0, 1, 2, 3, 4, 5])
    expect(tabs.every((t: any) => t.kind === 'builtin' && t.hidden === false)).toBe(true)
    expect((await app.inject({method: 'GET', url: '/v1/me/profile-tabs'})).statusCode).toBe(401)
  })

  it('creates custom tabs with per-kind target validation against real contracts', async () => {
    const owner = await createVerifiedUser(`ptc${runSuffix}`.slice(0, 20), 'Tabs Creator')
    const other = await createVerifiedUser(`pto${runSuffix}`.slice(0, 20), 'Tabs Other')

    const collection = await authed(owner.accessToken, 'POST', '/v1/me/collections', {name: 'Research'})
    expect(collection.statusCode, collection.body).toBe(201)
    const collectionId = collection.json().data.collection.id as string
    const otherCollection = await authed(other.accessToken, 'POST', '/v1/me/collections', {name: 'Not Yours'})
    const otherCollectionId = otherCollection.json().data.collection.id as string

    const feed = await authed(owner.accessToken, 'POST', '/v1/feeds', {
      title: `Tech ${runSuffix}`, definition: {rules: [{type: 'keywords', terms: ['modula']}]},
    })
    expect(feed.statusCode, feed.body).toBe(201)
    const feedId = feed.json().data.id as string

    // collection tab: happy path stores the canonical name from the DB row.
    const collTab = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'collection', title: 'Research', icon: 'folder', target: {collectionId},
    })
    expect(collTab.statusCode, collTab.body).toBe(201)
    expect(collTab.json().data.tab.target).toEqual({collectionId, collectionName: 'Research'})
    // someone else's collection: rejected.
    const stolen = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'collection', title: 'Stolen', target: {collectionId: otherCollectionId},
    })
    expect(stolen.statusCode).toBe(404)

    // feed tab: happy path + someone else's feed rejected via a fresh feed of `other`.
    const feedTab = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'feed', title: 'Tech', target: {feedId},
    })
    expect(feedTab.statusCode, feedTab.body).toBe(201)
    expect(feedTab.json().data.tab.target).toEqual({feedId, feedTitle: `Tech ${runSuffix}`})
    const otherFeed = await authed(other.accessToken, 'POST', '/v1/feeds', {
      title: `Other ${runSuffix}`, definition: {rules: [{type: 'keywords', terms: ['x']}]},
    })
    const stolenFeed = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'feed', title: 'Stolen feed', target: {feedId: otherFeed.json().data.id},
    })
    expect(stolenFeed.statusCode).toBe(404)

    // link tab: https ok, non-http rejected.
    const linkTab = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'Site', target: {url: 'https://example.com'},
    })
    expect(linkTab.statusCode, linkTab.body).toBe(201)
    const badLink = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'Bad', target: {url: 'ftp://example.com'},
    })
    expect(badLink.statusCode).toBe(400)
    expect(badLink.json().error.code).toBe('VALIDATION_FAILED')

    // module tab: not installed -> rejected; no profileTab contribution -> rejected;
    // installed + profileTab contribution -> accepted.
    const moduleId = `digital.modula.tabs-${runSuffix}`
    const noInstall = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'module', title: 'Mod', target: {moduleId},
    })
    expect(noInstall.statusCode).toBe(400)
    expect(noInstall.json().error.code).toBe('VALIDATION_FAILED')

    await seedModule(owner.accountId, moduleId, 'route')
    const noContribution = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'module', title: 'Mod', target: {moduleId},
    })
    expect(noContribution.statusCode).toBe(400)

    await seedModule(owner.accountId, moduleId, 'profileTab')
    const modTab = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'module', title: 'Mod', target: {moduleId},
    })
    expect(modTab.statusCode, modTab.body).toBe(201)
    expect(modTab.json().data.tab.target).toEqual({moduleId})
  })

  it('persists order rewrites, rejects builtin deletes, and hides builtins', async () => {
    const owner = await createVerifiedUser(`ptr${runSuffix}`.slice(0, 20), 'Tabs Reorder')
    const link = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'Site', target: {url: 'https://example.com'},
    })
    expect(link.statusCode, link.body).toBe(201)
    const linkId = link.json().data.tab.id as string

    const list = await authed(owner.accessToken, 'GET', '/v1/me/profile-tabs')
    const ids = list.json().data.tabs.map((t: any) => t.id) as string[]
    const reversed = [...ids].reverse()
    const ordered = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs/order', {tabIds: reversed})
    expect(ordered.statusCode, ordered.body).toBe(200)
    const reread = await authed(owner.accessToken, 'GET', '/v1/me/profile-tabs')
    expect(reread.json().data.tabs.map((t: any) => t.id)).toEqual(reversed)
    expect(reread.json().data.tabs.map((t: any) => t.position)).toEqual([0, 1, 2, 3, 4, 5, 6])

    // Partial / foreign order rewrites are rejected.
    const partial = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs/order', {tabIds: [linkId]})
    expect(partial.statusCode).toBe(400)

    // Builtin delete is VALIDATION_FAILED; hiding works and persists.
    const builtin = reread.json().data.tabs.find((t: any) => t.builtinKey === 'saved')
    const del = await authed(owner.accessToken, 'DELETE', `/v1/me/profile-tabs/${builtin.id}`)
    expect(del.statusCode).toBe(400)
    expect(del.json().error.code).toBe('VALIDATION_FAILED')
    const hidden = await authed(owner.accessToken, 'PATCH', `/v1/me/profile-tabs/${builtin.id}`, {
      hidden: true, expectedVersion: builtin.version,
    })
    expect(hidden.statusCode, hidden.body).toBe(200)
    expect(hidden.json().data.tab).toMatchObject({hidden: true, version: builtin.version + 1})
    // Stale version conflicts.
    const stale = await authed(owner.accessToken, 'PATCH', `/v1/me/profile-tabs/${builtin.id}`, {
      hidden: false, expectedVersion: builtin.version,
    })
    expect(stale.statusCode).toBe(409)

    // Custom delete works.
    const delCustom = await authed(owner.accessToken, 'DELETE', `/v1/me/profile-tabs/${linkId}`)
    expect(delCustom.statusCode, delCustom.body).toBe(200)
    const after = await authed(owner.accessToken, 'GET', '/v1/me/profile-tabs')
    expect(after.json().data.tabs.map((t: any) => t.id)).not.toContain(linkId)
  })

  it('visitor profile DTO excludes hidden tabs and includes custom tabs in order; owner sees hidden', async () => {
    const owner = await createVerifiedUser(`ptv${runSuffix}`.slice(0, 20), 'Tabs Visible')
    const visitor = await createVerifiedUser(`ptw${runSuffix}`.slice(0, 20), 'Tabs Visitor')
    const link = await authed(owner.accessToken, 'POST', '/v1/me/profile-tabs', {
      kind: 'link', title: 'My Site', target: {url: 'https://example.com'},
    })
    expect(link.statusCode, link.body).toBe(201)
    const list = await authed(owner.accessToken, 'GET', '/v1/me/profile-tabs')
    const saved = list.json().data.tabs.find((t: any) => t.builtinKey === 'saved')
    await authed(owner.accessToken, 'PATCH', `/v1/me/profile-tabs/${saved.id}`, {
      hidden: true, expectedVersion: saved.version,
    })

    const asVisitor = await authed(visitor.accessToken, 'GET', `/v1/profiles/${owner.handle}`)
    expect(asVisitor.statusCode, asVisitor.body).toBe(200)
    const visitorTabs = asVisitor.json().data.tabs
    expect(visitorTabs.map((t: any) => t.builtinKey ?? t.title)).toEqual(['posts', 'media', 'pictures', 'video', 'modules', 'My Site'])
    expect(visitorTabs.every((t: any) => t.hidden === false)).toBe(true)
    // The P3 actorId contract is untouched.
    expect(asVisitor.json().data.actorId).toBe(owner.actorId)

    const asOwner = await authed(owner.accessToken, 'GET', `/v1/profiles/${owner.handle}`)
    const ownerTabs = asOwner.json().data.tabs
    expect(ownerTabs.map((t: any) => t.builtinKey ?? t.title)).toEqual(['posts', 'media', 'pictures', 'video', 'modules', 'saved', 'My Site'])
    expect(ownerTabs.find((t: any) => t.builtinKey === 'saved').hidden).toBe(true)
  })

  it('fork re-pointing resolves to the forker\u2019s own ids and never the source owner\u2019s', async () => {
    const source = await createVerifiedUser(`pts${runSuffix}`.slice(0, 20), 'Tabs Source')
    const forker = await createVerifiedUser(`ptf${runSuffix}`.slice(0, 20), 'Tabs Forker')
    const service = new ProfileTabsService(db)

    // Source owner's content + tabs.
    const srcCollection = await authed(source.accessToken, 'POST', '/v1/me/collections', {name: 'Shared Research'})
    const srcCollectionId = srcCollection.json().data.collection.id as string
    const srcFeed = await authed(source.accessToken, 'POST', '/v1/feeds', {
      title: 'Shared Tech', definition: {rules: [{type: 'keywords', terms: ['modula']}]},
    })
    const srcFeedId = srcFeed.json().data.id as string
    await service.create(source.actorId, source.accountId, {
      kind: 'collection', title: 'Research', target: {collectionId: srcCollectionId},
    })
    await service.create(source.actorId, source.accountId, {
      kind: 'feed', title: 'Tech', target: {feedId: srcFeedId},
    })
    await service.create(source.actorId, source.accountId, {
      kind: 'link', title: 'Site', target: {url: 'https://example.com'},
    })

    // Forker has a same-named collection but NO same-titled feed.
    const forkCollection = await authed(forker.accessToken, 'POST', '/v1/me/collections', {name: 'Shared Research'})
    const forkCollectionId = forkCollection.json().data.collection.id as string

    const sourceTabs = await service.listForOwner(source.actorId)
    const section = sourceTabs.map(tab => ({
      kind: tab.kind,
      ...(tab.kind === 'builtin' ? {builtinKey: tab.builtinKey} : {}),
      title: tab.title,
      icon: tab.icon,
      hidden: tab.hidden,
      target: tab.target,
    }))
    const imported = await service.importTabs(forker.actorId, forker.accountId, section)
    const customs = imported.filter(tab => tab.kind !== 'builtin')
    const collTab = customs.find(tab => tab.kind === 'collection')!
    expect(collTab.target).toEqual({collectionId: forkCollectionId, collectionName: 'Shared Research'})
    const feedTab = customs.find(tab => tab.kind === 'feed')!
    expect(feedTab.hidden).toBe(true)
    expect(feedTab.target).toEqual({feedTitle: 'Shared Tech', unresolved: true})
    const linkTab = customs.find(tab => tab.kind === 'link')!
    expect(linkTab.target).toEqual({url: 'https://example.com'})
    for (const tab of customs) {
      expect(JSON.stringify(tab.target)).not.toContain(srcCollectionId)
      expect(JSON.stringify(tab.target)).not.toContain(srcFeedId)
    }
    // Package round-trip: the forker's live set re-exports as a valid section.
    const reexported = (await service.listForOwner(forker.actorId)).map(tab => ({
      kind: tab.kind,
      ...(tab.kind === 'builtin' ? {builtinKey: tab.builtinKey} : {}),
      title: tab.title, icon: tab.icon, hidden: tab.hidden, target: tab.target,
    }))
    const {validateProfileTabsSection} = await import('../src/domains/profile-tabs/package-section.js')
    expect(() => validateProfileTabsSection(reexported)).not.toThrow()
  })

  it('enforces the 20 custom tab cap', async () => {
    const owner = await createVerifiedUser(`ptcap${runSuffix}`.slice(0, 18), 'Tabs Cap')
    const service = new ProfileTabsService(db)
    for (let i = 0; i < 20; i++) {
      await service.create(owner.actorId, owner.accountId, {
        kind: 'link', title: `L${i}`, target: {url: 'https://example.com'},
      })
    }
    await expect(service.create(owner.actorId, owner.accountId, {
      kind: 'link', title: 'One too many', target: {url: 'https://example.com'},
    })).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
  })

  /** Seed a published release + installation + one contribution of the given type for an account. */
  async function seedModule(accountId: string, moduleId: string, contributionType: string) {
    const now = new Date()
    const releaseId = randomUUID()
    const extensionVersionId = randomUUID()
    const existing = await db.selectFrom('greenfield_module_releases').select('release_id')
      .where('module_id', '=', moduleId).executeTakeFirst()
    let effectiveReleaseId = existing?.release_id
    if (!effectiveReleaseId) {
      const publisherId = `tabs-publisher-${runSuffix}`
      const publisher = await db.selectFrom('greenfield_publishers').select('publisher_id')
        .where('publisher_id', '=', publisherId).executeTakeFirst()
      if (!publisher) {
        await db.insertInto('greenfield_publishers').values({
          publisher_id: publisherId, display_name: 'Profile Tabs Test', website: null,
          status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now,
          verified_at: now, suspended_at: null, revoked_at: null,
        } as any).execute()
      }
      const moduleVersionId = randomUUID()
      const extensionId = randomUUID()
      await db.insertInto('greenfield_extensions').values({
        extension_id: extensionId, slug: `tabs-ext-${runSuffix}`, publisher_account_id: null,
        status: 'published', created_at: now, updated_at: now,
      } as any).execute()
      await db.insertInto('greenfield_extension_versions').values({
        extension_version_id: extensionVersionId, extension_id: extensionId, version: '1.0.0',
        manifest: {}, status: 'published', created_at: now,
      } as any).execute()
      await db.insertInto('greenfield_module_versions').values({
        module_version_id: moduleVersionId, extension_version_id: extensionVersionId,
        module_id: moduleId, version: '1.0.0', publisher_id: publisherId, manifest: {},
        status: 'published', created_at: now, updated_at: now,
      } as any).execute()
      await db.insertInto('greenfield_module_releases').values({
        release_id: releaseId, module_version_id: moduleVersionId, extension_id: extensionId,
        extension_version_id: extensionVersionId, module_id: moduleId, version: '1.0.0',
        publisher_id: publisherId, release_state: 'published',
        source_repository: 'modula-mod/modula-tabs-test', source_commit: 'a'.repeat(40),
        manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64),
        signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty',
        trust_level: 'firstParty', product_kind: 'module', extension_product: {},
        published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null,
        created_at: now, updated_at: now,
      } as any).execute()
      effectiveReleaseId = releaseId
      await db.insertInto('greenfield_extension_installations').values({
        installation_id: randomUUID(), extension_version_id: extensionVersionId,
        account_id: accountId, status: 'enabled', config: {},
        created_at: now, updated_at: now,
      } as any).execute()
    }
    await db.insertInto('greenfield_module_contributions').values({
      contribution_id: randomUUID(), release_id: effectiveReleaseId, module_id: moduleId,
      contribution_type: contributionType, contribution_key: `key-${contributionType}`,
      manifest: {}, execution_required: false, registration_status: 'registered',
      created_at: now, updated_at: now,
    } as any).execute()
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
