import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {sql, type Kysely} from 'kysely'
import {manifestChecksum, type GreenfieldModuleManifestV1} from '@modula/greenfield-module-manifest'
import type {GreenfieldModuleCollectionDefinition} from '@modula/greenfield-module-ui-contracts'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import type {Database} from '../src/database/types.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {authorizedReleaseServiceFromEnv} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
const encoded = (value: unknown) => encodeURIComponent(JSON.stringify(value))

// Governed Record Media v1 server slice: the mediaRoles join, typed
// numeric sort, single-reference filters, governed bind with atomic
// replaceRole, and isolation. Own records only throughout; account
// progress / continue watching are gated on a migration number and the
// route says so instead of faking a list.
describeIf('Governed Record Media v1', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let owner: AccountFixture
  let other: AccountFixture
  let module: ModuleFixture
  let suffix = ''
  let registrationIndex = 30

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'true'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4029'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4029'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_TRUST_PROXY = 'true'
    process.env.MODULA_CHECKPOINT_SIGNING_KEY = 'governed-media-cursor-key'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await app.ready()
    await authorizeFirstPartyPublisherFixture(db, 'audit', 'Audit Fixtures', 'audit.module')
    suffix = Date.now().toString(36)
    owner = await registerAccount(`gm-owner-${suffix}@example.com`, `gmo${suffix}`.slice(0, 20))
    other = await registerAccount(`gm-other-${suffix}@example.com`, `gmx${suffix}`.slice(0, 20))
    module = await seedModule(db, [owner.accountId, other.accountId], `audit.module.media-${suffix}`)

    for (const id of [`story-a-${suffix}`, `story-b-${suffix}`]) {
      expect((await request(owner.token, 'POST', `/v1/modules/${module.moduleId}/records/story`, {
        mutationId: `create-${id}`, recordId: id, data: {title: id},
      })).statusCode).toBe(201)
    }
    const chapter = async (id: string, episode: number, story: string) => {
      const response = await request(owner.token, 'POST', `/v1/modules/${module.moduleId}/records/chapter`, {
        mutationId: `create-${id}`, recordId: id,
        data: {
          title: id, episode, state: 'published', tags: ['drama'],
          story: {record: {moduleId: module.moduleId, recordType: 'story', recordId: story}},
        },
      })
      expect(response.statusCode).toBe(201)
    }
    await chapter(`ep10-${suffix}`, 10, `story-a-${suffix}`)
    await chapter(`ep2-${suffix}`, 2, `story-a-${suffix}`)
    await chapter(`ep1-${suffix}`, 1, `story-a-${suffix}`)
    await chapter(`ep3b-${suffix}`, 3, `story-b-${suffix}`)
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('orders episodes numerically and scopes by one structured reference', async () => {
    const base = `/v1/modules/${module.moduleId}/records/chapter`
    const reference = encoded({moduleId: module.moduleId, recordType: 'story', recordId: `story-a-${suffix}`})
    const ordered = await request(owner.token, 'GET', `${base}?reference.story=${reference}&sort=episode&direction=asc`)
    expect(ordered.statusCode).toBe(200)
    expect(ordered.json().data.items.map((item: {record_id: string}) => item.record_id))
      .toEqual([`ep1-${suffix}`, `ep2-${suffix}`, `ep10-${suffix}`])
    expect(ordered.json().data.items[0].media).toBeUndefined()

    // A bare id resolves only through the definition's referenceCollection.
    const bare = await request(owner.token, 'GET', `${base}?filter.story=${encoded(`story-b-${suffix}`)}`)
    expect(bare.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([`ep3b-${suffix}`])
    // Module and type are part of the identity: the same id under another
    // collection scopes to nothing.
    const wrongType = encoded({moduleId: module.moduleId, recordType: 'chapter', recordId: `story-a-${suffix}`})
    expect((await request(owner.token, 'GET', `${base}?reference.story=${wrongType}`)).json().data.items).toEqual([])

    expect((await request(owner.token, 'GET', `${base}?filter.episode=${encoded(2)}`)).json().data.items).toHaveLength(1)
    for (const query of [
      `filter.episode=${encoded('two')}`,
      `filter.state=${encoded(2)}`,
      `filter.tags=${encoded('drama')}`,
      `reference.title=${reference}`,
      `reference.story=${encoded({recordId: 'x'})}`,
      `reference.story=${encoded('story-a')}`,
      'mediaRoles=poster,video,still,cover,hero',
      'mediaRoles=Poster',
      'mediaRoles=',
      'mediaRoles=poster,poster',
    ]) {
      const response = await request(owner.token, 'GET', `${base}?${query}`)
      expect(response.statusCode, query).toBe(400)
      expect(response.json().error.code, query).toBe('VALIDATION_FAILED')
    }

    const gated = await request(owner.token, 'GET', `${base}?continueWatching=true&mediaRoles=poster,video`)
    expect(gated.json().error.code).toBe('CAPABILITY_UNAVAILABLE')
  })

  it('joins governed media onto list and detail, ids only', async () => {
    const recordId = `ep1-${suffix}`
    await seedAttachment(owner.accountId, `poster-${suffix}`, {kind: 'image', mime: 'image/png', width: 720, height: 1280, thumbnail: true, preview: true})
    await seedAttachment(owner.accountId, `video-${suffix}`, {kind: 'video', mime: 'video/mp4', width: 1080, height: 1920, duration: 94.5, thumbnail: true, preview: false})
    const mediaPath = `/v1/modules/${module.moduleId}/records/chapter/${recordId}/media`

    // Kind is the probed attachment kind, never the caller's word.
    const wrongKind = await request(owner.token, 'POST', mediaPath, {assetId: `poster-${suffix}`, role: 'video', accept: 'video', replaceRole: true, mediaType: 'video'})
    expect(wrongKind.statusCode).toBe(400)
    expect((await request(owner.token, 'POST', mediaPath, {assetId: `poster-${suffix}`, role: 'Poster!', accept: 'image'})).statusCode).toBe(400)
    expect((await request(owner.token, 'POST', mediaPath, {assetId: `poster-${suffix}`, replaceRole: true})).statusCode).toBe(400)

    expect((await request(owner.token, 'POST', mediaPath, {assetId: `poster-${suffix}`, role: 'poster', accept: 'image', replaceRole: true})).statusCode).toBe(201)
    const video = await request(owner.token, 'POST', mediaPath, {assetId: `video-${suffix}`, role: 'video', accept: 'video', replaceRole: true, mediaType: 'image'})
    expect(video.statusCode).toBe(201)
    expect(video.json().data).toMatchObject({kind: 'video', mediaType: 'video', durationSeconds: 94.5, hasThumbnail: true, hasPreview: false})

    const listed = await request(owner.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter?mediaRoles=poster,video&sort=episode&direction=asc`)
    expect(listed.statusCode).toBe(200)
    const first = listed.json().data.items.find((item: {record_id: string}) => item.record_id === recordId)
    expect(first.media.map((item: {role: string}) => item.role).sort()).toEqual(['poster', 'video'])
    const joinedVideo = first.media.find((item: {role: string}) => item.role === 'video')
    expect(joinedVideo).toMatchObject({
      assetId: `video-${suffix}`, kind: 'video', contentType: 'video/mp4',
      width: 1080, height: 1920, durationSeconds: 94.5, hasThumbnail: true, hasPreview: false,
    })
    expect(joinedVideo.filename).toBeUndefined()
    expect(joinedVideo.url).toBeUndefined()
    expect(joinedVideo.progress).toBeUndefined()
    const empty = listed.json().data.items.find((item: {record_id: string}) => item.record_id === `ep2-${suffix}`)
    expect(empty.media).toEqual([])

    const detail = await request(owner.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter/${recordId}?mediaRoles=video`)
    expect(detail.json().data.media).toHaveLength(1)
    // The legacy binding response keeps its fields and gains the canonical ones.
    const legacy = await request(owner.token, 'GET', mediaPath)
    expect(legacy.json().data.bindings[0]).toMatchObject({filename: expect.any(String), kind: expect.any(String)})

    // Media read is its own grant.
    const withoutMedia = module.permissions.filter(item => item !== `media:module.${module.moduleId}.chapter:read`)
    await db.updateTable('greenfield_module_permission_reviews').set({granted_permissions: jsonb(withoutMedia)})
      .where('review_id', '=', module.ownerReviewId).execute()
    try {
      const denied = await request(owner.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter?mediaRoles=poster`)
      expect(denied.json().error.code).toBe('MODULE_PERMISSION_DENIED')
      expect((await request(owner.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter`)).statusCode).toBe(200)
    } finally {
      await db.updateTable('greenfield_module_permission_reviews').set({granted_permissions: jsonb(module.permissions)})
        .where('review_id', '=', module.ownerReviewId).execute()
    }
  })

  it('replaces a role atomically and leaves the old binding on failure', async () => {
    const recordId = `ep1-${suffix}`
    const mediaPath = `/v1/modules/${module.moduleId}/records/chapter/${recordId}/media`
    await seedAttachment(owner.accountId, `video2-${suffix}`, {kind: 'video', mime: 'video/mp4', duration: 30})
    const before = (await request(owner.token, 'GET', mediaPath)).json().data.bindings
    const oldVideo = before.find((item: {role: string}) => item.role === 'video')

    const replaced = await request(owner.token, 'POST', mediaPath, {assetId: `video2-${suffix}`, role: 'video', accept: 'video', replaceRole: true})
    expect(replaced.statusCode).toBe(201)
    const after = (await request(owner.token, 'GET', mediaPath)).json().data.bindings
    expect(after.filter((item: {role: string}) => item.role === 'video')).toHaveLength(1)
    expect(after.find((item: {role: string}) => item.role === 'video').assetId).toBe(`video2-${suffix}`)
    expect(after.find((item: {role: string}) => item.role === 'video').order).toBe(oldVideo.order)
    // The old asset survives, attached_at intact, and both ids are audited.
    const oldAsset = await db.selectFrom('attachments').selectAll().where('attachment_id', '=', `video-${suffix}`).executeTakeFirstOrThrow()
    expect(oldAsset.attached_at).not.toBeNull()
    const audit = await db.selectFrom('audit_events').selectAll()
      .where('event_type', '=', 'module.record.media.bound').where('resource_id', '=', recordId).execute()
    expect(JSON.stringify(audit)).toContain(oldVideo.bindingId)
    expect(JSON.stringify(audit)).toContain(`video-${suffix}`)

    // Idempotent for the asset that already holds the role.
    const again = await request(owner.token, 'POST', mediaPath, {assetId: `video2-${suffix}`, role: 'video', accept: 'video', replaceRole: true})
    expect(again.json().data.bindingId).toBe(replaced.json().data.bindingId)

    // A failure inside the transaction leaves the old binding untouched.
    await seedAttachment(owner.accountId, `video3-${suffix}`, {kind: 'video', mime: 'video/mp4', duration: 31})
    await sql.raw(`CREATE FUNCTION gm_fail_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.details->>'bindingId' = 'gm-failure-${suffix}' THEN RAISE EXCEPTION 'controlled media failure'; END IF; RETURN NEW; END $$`).execute(db)
    await sql.raw(`CREATE TRIGGER gm_fail_${suffix} BEFORE INSERT ON greenfield_module_record_changes FOR EACH ROW EXECUTE FUNCTION gm_fail_${suffix}()`).execute(db)
    try {
      expect((await request(owner.token, 'POST', mediaPath, {
        bindingId: `gm-failure-${suffix}`, assetId: `video3-${suffix}`, role: 'video', accept: 'video', replaceRole: true,
      })).statusCode).toBe(500)
      const intact = (await request(owner.token, 'GET', mediaPath)).json().data.bindings
      expect(intact.find((item: {role: string}) => item.role === 'video').assetId).toBe(`video2-${suffix}`)
    } finally {
      await sql.raw(`DROP TRIGGER gm_fail_${suffix} ON greenfield_module_record_changes`).execute(db)
      await sql.raw(`DROP FUNCTION gm_fail_${suffix}()`).execute(db)
    }

    // An asset that stops being ready is not joined, never substituted.
    await db.updateTable('attachments').set({status: 'failed'}).where('attachment_id', '=', `video2-${suffix}`).execute()
    const detail = await request(owner.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter/${recordId}?mediaRoles=poster,video`)
    expect(detail.json().data.media.map((item: {role: string}) => item.role)).toEqual(['poster'])
  })

  it('a governed non-replacing bind never silently returns the wrong role', async () => {
    const recordId = `ep2-${suffix}`
    const mediaPath = `/v1/modules/${module.moduleId}/records/chapter/${recordId}/media`
    await seedAttachment(owner.accountId, `still-${suffix}`, {kind: 'image', mime: 'image/png', width: 720, height: 1280})
    // Bound the legacy way first, as a plain attachment.
    const legacy = await request(owner.token, 'POST', mediaPath, {assetId: `still-${suffix}`, role: 'attachment'})
    expect(legacy.statusCode).toBe(201)
    expect(legacy.json().data.role).toBe('attachment')

    // Cardinality-many governed bind under another role: an explicit
    // conflict, never a 201 carrying the old attachment binding.
    const conflict = await request(owner.token, 'POST', mediaPath, {assetId: `still-${suffix}`, role: 'poster', accept: 'image'})
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().error.code).toBe('CONFLICT')
    const bindings = (await request(owner.token, 'GET', mediaPath)).json().data.bindings
    expect(bindings.map((item: {role: string}) => item.role)).toEqual(['attachment'])
    const detail = await request(owner.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter/${recordId}?mediaRoles=poster`)
    expect(detail.json().data.media).toEqual([])

    // The same governed role is idempotent, and legacy idempotency per
    // asset is unchanged even when the legacy caller names another role.
    const same = await request(owner.token, 'POST', mediaPath, {assetId: `still-${suffix}`, role: 'attachment', accept: 'image'})
    expect(same.statusCode).toBe(201)
    expect(same.json().data.bindingId).toBe(legacy.json().data.bindingId)
    const legacyAgain = await request(owner.token, 'POST', mediaPath, {assetId: `still-${suffix}`, role: 'poster'})
    expect(legacyAgain.statusCode).toBe(201)
    expect(legacyAgain.json().data.bindingId).toBe(legacy.json().data.bindingId)
    expect(legacyAgain.json().data.role).toBe('attachment')
  })

  it('never widens record or byte access to another account', async () => {
    const recordId = `ep1-${suffix}`
    expect((await request(other.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter?mediaRoles=poster,video`)).json().data.items).toEqual([])
    expect((await request(other.token, 'GET', `/v1/modules/${module.moduleId}/records/chapter/${recordId}?mediaRoles=poster`)).statusCode).toBe(404)
    expect((await request(other.token, 'GET', `/v1/attachments/poster-${suffix}/content`)).statusCode).toBe(403)
    expect((await request(other.token, 'GET', `/v1/attachments/poster-${suffix}/preview`)).statusCode).toBe(403)
    expect((await request(other.token, 'POST', `/v1/modules/${module.moduleId}/records/chapter/${recordId}/media`, {
      assetId: `poster-${suffix}`, role: 'poster', accept: 'image', replaceRole: true,
    })).statusCode).toBe(404)
  })

  async function registerAccount(email: string, handle: string): Promise<AccountFixture> {
    const password = 'secure-pass-word-1'
    const headers = {'x-forwarded-for': `198.51.100.${registrationIndex++}`}
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', headers, payload: {email, password, handle, displayName: handle, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', headers, payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', headers, payload: {email, password}})
    return {accountId: register.json().data.accountId, token: session.json().data.accessToken}
  }

  async function seedAttachment(accountId: string, attachmentId: string, input: {
    kind: 'image' | 'video'; mime: string; width?: number; height?: number; duration?: number; thumbnail?: boolean; preview?: boolean
  }) {
    const now = new Date()
    await db.insertInto('attachments').values({
      attachment_id: attachmentId, owner_account_id: accountId, kind: input.kind, mime_type: input.mime,
      original_filename: `${attachmentId}.bin`, byte_size: '12345', checksum: null, storage_key: null,
      storage_provider: 'local', status: 'ready', width: input.width ?? null, height: input.height ?? null,
      duration_seconds: input.duration ?? null, page_count: null,
      thumbnail_key: input.thumbnail ? `${attachmentId}.thumb.jpg` : null,
      preview_key: input.preview ? `${attachmentId}.preview.jpg` : null,
      metadata: {}, attached_at: null, created_at: now, updated_at: now,
    }).execute()
  }

  async function request(token: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
    return app.inject({method, url, headers: {authorization: `Bearer ${token}`}, payload})
  }
})

type AccountFixture = {accountId: string; token: string}
type ModuleFixture = {moduleId: string; ownerReviewId: string; permissions: string[]}

async function seedModule(db: Kysely<Database>, accountIds: string[], moduleId: string): Promise<ModuleFixture> {
  const collections = [storyCollection(), chapterCollection()]
  const permissions = collections.flatMap(collection => [
    ...['read', 'write', 'delete'].map(operation => `records:module.${moduleId}.${collection.collection}:${operation}`),
    ...['read', 'write'].map(operation => `media:module.${moduleId}.${collection.collection}:${operation}`),
  ])
  const manifest = moduleManifest(moduleId, collections, permissions)
  const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
  const imported = await releases.importPendingReview(manifest)
  await stageVerifiedRelease(db, imported.releaseId)
  const published = await releases.publishRelease(moduleId, manifest.version)
  for (const collection of collections) {
    await db.insertInto('greenfield_module_record_collections').values({
      collection_id: `collection:${published.releaseId}:${collection.collection}`, release_id: published.releaseId,
      module_id: moduleId, collection: collection.collection, schema_ref: collection.schemaRef,
      default_visibility: 'private', fields: jsonb(collection.fields), searchable_fields: jsonb(collection.searchableFields),
      filterable_fields: jsonb(collection.filterableFields), sortable_fields: jsonb(collection.sortableFields),
      folder_field: null, reference_fields: jsonb(collection.referenceFields ?? []), schema_definition: jsonb({}),
      retention_policy: 'keepOnUninstall', registration_status: 'registered', created_at: new Date(), updated_at: new Date(),
    }).execute()
  }
  let ownerReviewId = ''
  for (const [index, accountId] of accountIds.entries()) {
    const installationId = `gm-installation:${moduleId}:${accountId}`
    const reviewId = `gm-review:${moduleId}:${accountId}`
    if (index === 0) ownerReviewId = reviewId
    await db.insertInto('greenfield_extension_installations').values({installation_id: installationId, extension_version_id: imported.extensionVersionId, account_id: accountId, status: 'enabled', config: {}, created_at: new Date(), updated_at: new Date()}).execute()
    await db.insertInto('greenfield_module_permission_reviews').values({review_id: reviewId, installation_id: installationId, release_id: published.releaseId, account_id: accountId, granted_permissions: jsonb(permissions), denied_permissions: jsonb([]), high_risk_increase: false, idempotency_key: `review:${reviewId}`, reviewed_at: new Date()}).execute()
  }
  return {moduleId, ownerReviewId, permissions}
}

function moduleManifest(moduleId: string, collections: GreenfieldModuleCollectionDefinition[], permissions: string[]): GreenfieldModuleManifestV1 {
  const manifest: GreenfieldModuleManifestV1 = {
    manifestVersion: 1, moduleId, name: moduleId, description: 'Synthetic governed media fixture.', version: '1.0.0',
    publisher: {publisherId: 'audit', displayName: 'Audit Fixtures'},
    source: {provider: 'github', repository: `modula-mod/${moduleId.replaceAll('.', '-')}`, commit: '0123456789abcdef0123456789abcdef01234567', manifestPath: 'module.manifest.json'},
    license: {status: 'firstParty', evidenceIds: ['governed-media-synthetic-fixture']}, trust: {requestedLevel: 'firstParty'},
    compatibility: {minimumGreenfieldVersion: '0.1.0', minimumModulaHostVersion: '0.1.0', protocolVersions: ['greenfield.v1'], platforms: ['server', 'web', 'ios', 'android']},
    permissions: permissions.map(permission => ({permission, reason: 'Synthetic governed media acceptance', risk: 'medium' as const})),
    contributions: {schemas: collections.map(collection => ({id: `${moduleId}.schemas.${collection.collection}`, title: collection.collection, schemaRef: collection.schemaRef, collection: collection.collection, defaultVisibility: 'private' as const}))},
    extensions: {}, integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  }
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}

function storyCollection(): GreenfieldModuleCollectionDefinition {
  return {
    collection: 'story', schemaRef: 'schemas/audit-media-story.v1.schema.json', defaultVisibility: 'private',
    fields: [{fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true}],
    searchableFields: ['title'], filterableFields: [], sortableFields: ['createdAt', 'updatedAt', 'title'],
    referenceFields: [], retentionPolicy: 'keepOnUninstall',
  }
}

function chapterCollection(): GreenfieldModuleCollectionDefinition {
  return {
    collection: 'chapter', schemaRef: 'schemas/audit-media-chapter.v1.schema.json', defaultVisibility: 'private',
    fields: [
      {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
      {fieldId: 'episode', name: 'episode', type: 'number', label: 'Episode', required: true},
      {fieldId: 'state', name: 'state', type: 'singleSelect', label: 'State', required: false, options: [{value: 'draft', label: 'Draft'}, {value: 'published', label: 'Published'}]},
      {fieldId: 'tags', name: 'tags', type: 'tags', label: 'Tags', required: false},
      {fieldId: 'story', name: 'story', type: 'recordReference', label: 'Story', required: false, referenceCollection: 'story'},
    ],
    searchableFields: ['title'], filterableFields: ['episode', 'state', 'tags', 'story'],
    sortableFields: ['createdAt', 'updatedAt', 'title', 'episode'], referenceFields: ['story'],
    retentionPolicy: 'keepOnUninstall',
  }
}
