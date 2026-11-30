import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import type {GreenfieldDomainEvent} from '@modula/greenfield-contracts'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {handleSearchIndex} from '../src/search/index.js'

describe('Phase 7E search projector source', () => {
  it('uses projection tables, source-version ordering and sanitized failure state', () => {
    const projector = readFileSync(new URL('../src/search/projector.ts', import.meta.url), 'utf8')
    const index = readFileSync(new URL('../src/search/index.ts', import.meta.url), 'utf8')
    expect(projector).toContain('search_documents.source_version <= EXCLUDED.source_version')
    expect(projector).toContain('search_projection_failures')
    expect(projector).toContain('sanitised_details')
    expect(index).toContain('isSearchOperationalEvent')
    expect(index).toContain('handleSearchReindex')
  })

  it('excludes all distribution-acceptance fixture module families from the index', () => {
    const projector = readFileSync(new URL('../src/search/projector.ts', import.meta.url), 'utf8')
    const moduleReleaseProjector = readFileSync(new URL('../src/search/module-release-projector.ts', import.meta.url), 'utf8')
    const moduleProjector = readFileSync(new URL('../src/search/module-projector.ts', import.meta.url), 'utf8')
    expect(projector).toContain('export function isSearchFixtureModuleId')
    expect(projector).toContain('audit-[0-9a-f]+')
    expect(projector).toContain('test\\.modula\\.distribution-[0-9a-f]+')
    expect(moduleReleaseProjector).toContain('isSearchFixtureModuleId')
    expect(moduleReleaseProjector).not.toContain('isGeneratedSearchFixtureModuleId')
    expect(moduleProjector).toContain('isSearchFixtureModuleId')
    expect(moduleProjector).not.toContain('isGeneratedSearchFixtureModuleId')
  })
  it('excludes test-marked accounts from the search index', () => {
    const profileProjector = readFileSync(new URL('../src/search/profile-projector.ts', import.meta.url), 'utf8')
    const postProjector = readFileSync(new URL('../src/search/post-projector.ts', import.meta.url), 'utf8')
    expect(profileProjector).toContain('is_test_account')
    expect(postProjector).toContain('is_test_account')
    expect(profileProjector).toContain("status: 'unavailable'")
    expect(postProjector).toContain("status: 'unavailable'")
  })
})

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('Phase 7E search projector worker (live database)', () => {
  let db: ModulaWorkerDb
  const suffix = randomUUID().slice(0, 8)
  const accountId = `worker-search-account-${suffix}`
  const actorId = `worker-search-actor-${suffix}`
  const postId = `worker-search-post-${suffix}`
  const eventId = `event-worker-search-${suffix}`
  const testAccountId = `worker-search-test-account-${suffix}`
  const testActorId = `worker-search-test-actor-${suffix}`
  const testPostId = `worker-search-test-post-${suffix}`
  const testProfileId = `profile-${testActorId}`

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl!)
    db = createDb(testDatabaseUrl!)
    await seedPost(db, accountId, actorId, postId, suffix)
    await seedTestAccount(db, testAccountId, testActorId, testPostId, suffix)
  })

  afterAll(async () => {
    await db?.destroy()
  })

  it('projects a post once and ignores a stale source version', async () => {
    await insertDomainEvent(db, eventId, postId, 2, suffix)
    await handleSearchIndex(db, {
      event: {
        eventId,
        eventType: 'post.updated',
        eventVersion: '1.0.0',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: 2,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${eventId}`,
        requestId: `req-${eventId}`,
        correlationId: `corr-${eventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {postId, sourceVersion: 2},
        metadata: {},
      },
      projectorId: 'search.post-projector',
    })
    await handleSearchIndex(db, {
      event: {
        eventId,
        eventType: 'post.updated',
        eventVersion: '1.0.0',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: 1,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${eventId}`,
        requestId: `req-${eventId}`,
        correlationId: `corr-${eventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {postId, sourceVersion: 1},
        metadata: {},
      },
      projectorId: 'search.post-projector',
    })
    const rows = await db.selectFrom('search_documents').select(['document_id', 'source_version']).where('entity_type', '=', 'post').where('entity_id', '=', postId).execute()
    expect(rows).toHaveLength(1)
    expect(Number(rows[0]!.source_version)).toBe(2)
  })

  it('tombstones a distribution-acceptance fixture release instead of indexing it', async () => {
    const fixtureModuleId = `test.modula.distribution-${suffix}`
    const releaseId = `worker-search-fixture-release-${suffix}`
    await seedModuleRelease(db, {moduleId: fixtureModuleId, releaseId, tag: `fixture-${suffix}`, manifestName: 'MODULE-DISTRIBUTION-03 isolated acceptance', version: '1.1.0'})
    const event = moduleEvent(`event-worker-search-fixture-release-${suffix}`, 'module.release.published', 'moduleRelease', releaseId, {releaseId, moduleId: fixtureModuleId, sourceVersion: 1}, accountId, actorId)
    await insertDomainEventRow(db, event)
    await handleSearchIndex(db, {event, projectorId: 'search.module-release-projector'})
    const row = await db.selectFrom('search_documents').select(['status', 'title']).where('entity_type', '=', 'module-release').where('entity_id', '=', releaseId).executeTakeFirstOrThrow()
    expect(row.status).toBe('unavailable')
    expect(row.title).toBeNull()
  })

  it('tombstones an audit distribution-acceptance fixture module', async () => {
    const fixtureModuleId = `audit-${suffix}.module.distribution`
    const event = moduleEvent(`event-worker-search-fixture-module-${suffix}`, 'module.updated', 'module', fixtureModuleId, {moduleId: fixtureModuleId, sourceVersion: 1}, accountId, actorId)
    await insertDomainEventRow(db, event)
    await handleSearchIndex(db, {event, projectorId: 'search.module-projector'})
    const row = await db.selectFrom('search_documents').select(['status']).where('entity_type', '=', 'module').where('entity_id', '=', fixtureModuleId).executeTakeFirstOrThrow()
    expect(row.status).toBe('unavailable')
  })

  it('still projects a normal published module release as active', async () => {
    const moduleId = `digital.modula.control-notes-${suffix}`
    const releaseId = `worker-search-control-release-${suffix}`
    await seedModuleRelease(db, {moduleId, releaseId, tag: `control-${suffix}`, manifestName: 'Control Notes', version: '1.1.0'})
    const event = moduleEvent(`event-worker-search-control-release-${suffix}`, 'module.release.published', 'moduleRelease', releaseId, {releaseId, moduleId, sourceVersion: 1}, accountId, actorId)
    await insertDomainEventRow(db, event)
    await handleSearchIndex(db, {event, projectorId: 'search.module-release-projector'})
    const row = await db.selectFrom('search_documents').select(['status', 'title']).where('entity_type', '=', 'module-release').where('entity_id', '=', releaseId).executeTakeFirstOrThrow()
    expect(row.status).toBe('active')
    expect(row.title).toBe('Control Notes 1.1.0')
  })
  it('tombstones a test-account profile instead of indexing it', async () => {
    const testEventId = `event-worker-search-test-profile-${suffix}`
    await insertSearchDomainEvent(db, {eventId: testEventId, eventType: 'profile.updated', aggregateType: 'profile', aggregateId: testProfileId, aggregateVersion: 1, accountId: testAccountId, actorId: testActorId, payload: {profileId: testProfileId, sourceVersion: 1}})
    await handleSearchIndex(db, {
      event: {
        eventId: testEventId,
        eventType: 'profile.updated',
        eventVersion: '1.0.0',
        aggregateType: 'profile',
        aggregateId: testProfileId,
        aggregateVersion: 1,
        accountId: testAccountId,
        actorId: testActorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${testEventId}`,
        requestId: `req-${testEventId}`,
        correlationId: `corr-${testEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {profileId: testProfileId, sourceVersion: 1},
        metadata: {},
      },
      projectorId: 'search.profile-projector',
    })
    const rows = await db.selectFrom('search_documents').select(['document_id', 'status', 'title']).where('entity_type', '=', 'profile').where('entity_id', '=', testProfileId).execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('unavailable')
    expect(rows[0]!.title).toBeNull()
  })

  it('tombstones a test-account post instead of indexing it', async () => {
    const testEventId = `event-worker-search-test-post-${suffix}`
    await insertSearchDomainEvent(db, {eventId: testEventId, eventType: 'post.updated', aggregateType: 'post', aggregateId: testPostId, aggregateVersion: 1, accountId: testAccountId, actorId: testActorId, payload: {postId: testPostId, sourceVersion: 1}})
    await handleSearchIndex(db, {
      event: {
        eventId: testEventId,
        eventType: 'post.updated',
        eventVersion: '1.0.0',
        aggregateType: 'post',
        aggregateId: testPostId,
        aggregateVersion: 1,
        accountId: testAccountId,
        actorId: testActorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${testEventId}`,
        requestId: `req-${testEventId}`,
        correlationId: `corr-${testEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {postId: testPostId, sourceVersion: 1},
        metadata: {},
      },
      projectorId: 'search.post-projector',
    })
    const rows = await db.selectFrom('search_documents').select(['document_id', 'status', 'title']).where('entity_type', '=', 'post').where('entity_id', '=', testPostId).execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('unavailable')
    expect(rows[0]!.title).toBeNull()
  })

  it('still projects a normal account profile as active', async () => {
    const profileId = `profile-${actorId}`
    const profileEventId = `event-worker-search-profile-${suffix}`
    await insertSearchDomainEvent(db, {eventId: profileEventId, eventType: 'profile.updated', aggregateType: 'profile', aggregateId: profileId, aggregateVersion: 1, accountId, actorId, payload: {profileId, sourceVersion: 1}})
    await handleSearchIndex(db, {
      event: {
        eventId: profileEventId,
        eventType: 'profile.updated',
        eventVersion: '1.0.0',
        aggregateType: 'profile',
        aggregateId: profileId,
        aggregateVersion: 1,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${profileEventId}`,
        requestId: `req-${profileEventId}`,
        correlationId: `corr-${profileEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {profileId, sourceVersion: 1},
        metadata: {},
      },
      projectorId: 'search.profile-projector',
    })
    const rows = await db.selectFrom('search_documents').select(['document_id', 'status', 'title']).where('entity_type', '=', 'profile').where('entity_id', '=', profileId).execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('active')
    expect(rows[0]!.title).toBe(`Worker Search ${suffix}`)
  })

  it('re-projects an author post when their profile handle changes', async () => {
    const profileId = `profile-${actorId}`
    const postEventId = `event-worker-search-rename-post-${suffix}`
    const profileEventId = `event-worker-search-rename-profile-${suffix}`
    await insertDomainEvent(db, postEventId, postId, 2, suffix)
    await handleSearchIndex(db, {
      event: {
        eventId: postEventId,
        eventType: 'post.updated',
        eventVersion: '1.0.0',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: 2,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${postEventId}`,
        requestId: `req-${postEventId}`,
        correlationId: `corr-${postEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {postId, sourceVersion: 2},
        metadata: {},
      },
      projectorId: 'search.post-projector',
    })
    const profileRow = await db.selectFrom('profiles').select('version').where('id', '=', profileId).executeTakeFirstOrThrow()
    const nextVersion = profileRow.version + 1
    await db.updateTable('profiles').set({handle: `renamed-${suffix}`, display_name: 'Renamed Author', version: nextVersion}).where('id', '=', profileId).execute()
    await insertSearchDomainEvent(db, {eventId: profileEventId, eventType: 'profile.updated', aggregateType: 'profile', aggregateId: profileId, aggregateVersion: nextVersion, accountId, actorId, payload: {profileId, sourceVersion: nextVersion}})
    await handleSearchIndex(db, {
      event: {
        eventId: profileEventId,
        eventType: 'profile.updated',
        eventVersion: '1.0.0',
        aggregateType: 'profile',
        aggregateId: profileId,
        aggregateVersion: nextVersion,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${profileEventId}`,
        requestId: `req-${profileEventId}`,
        correlationId: `corr-${profileEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {profileId, sourceVersion: nextVersion},
        metadata: {},
      },
      projectorId: 'search.profile-projector',
    })
    const postRow = await db.selectFrom('search_documents').select(['source_version', 'metadata', 'status']).where('entity_type', '=', 'post').where('entity_id', '=', postId).executeTakeFirstOrThrow()
    const postMetadata = postRow.metadata as Record<string, unknown>
    expect(postRow.status).toBe('active')
    expect(postMetadata.handle).toBe(`renamed-${suffix}`)
    expect(postMetadata.authorDisplayName).toBe('Renamed Author')
    // The re-projection keeps the post row version as the source version;
    // it must not freeze the document at an epoch-millisecond version.
    expect(Number(postRow.source_version)).toBe(2)
    const profileDoc = await db.selectFrom('search_documents').select(['title']).where('entity_type', '=', 'profile').where('entity_id', '=', profileId).executeTakeFirstOrThrow()
    expect(profileDoc.title).toBe('Renamed Author')
  })

  it('does not rewrite posts on a bio-only profile change', async () => {
    const profileId = `profile-${actorId}`
    const postEventId = `event-worker-search-bio-post-${suffix}`
    const profileEventId = `event-worker-search-bio-profile-${suffix}`
    await insertDomainEvent(db, postEventId, postId, 2, suffix)
    await handleSearchIndex(db, {
      event: {
        eventId: postEventId,
        eventType: 'post.updated',
        eventVersion: '1.0.0',
        aggregateType: 'post',
        aggregateId: postId,
        aggregateVersion: 2,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${postEventId}`,
        requestId: `req-${postEventId}`,
        correlationId: `corr-${postEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {postId, sourceVersion: 2},
        metadata: {},
      },
      projectorId: 'search.post-projector',
    })
    // The post document is in sync with the current profile now. Record
    // its indexed_at, then make a bio-only change: a rewrite would stamp
    // a new indexed_at, so equality (after a sleep past the clock
    // granularity) proves the comparison gate skipped the post.
    const before = await db.selectFrom('search_documents').select(['indexed_at', 'metadata']).where('entity_type', '=', 'post').where('entity_id', '=', postId).executeTakeFirstOrThrow()
    await new Promise(resolve => setTimeout(resolve, 50))
    const profileRow = await db.selectFrom('profiles').select(['version', 'handle']).where('id', '=', profileId).executeTakeFirstOrThrow()
    const nextVersion = profileRow.version + 1
    await db.updateTable('profiles').set({bio: 'Bio only, no handle change', version: nextVersion}).where('id', '=', profileId).execute()
    await insertSearchDomainEvent(db, {eventId: profileEventId, eventType: 'profile.updated', aggregateType: 'profile', aggregateId: profileId, aggregateVersion: nextVersion, accountId, actorId, payload: {profileId, sourceVersion: nextVersion}})
    await handleSearchIndex(db, {
      event: {
        eventId: profileEventId,
        eventType: 'profile.updated',
        eventVersion: '1.0.0',
        aggregateType: 'profile',
        aggregateId: profileId,
        aggregateVersion: nextVersion,
        accountId,
        actorId,
        producerKind: 'service',
        producerId: 'service.greenfield-worker.test',
        traceId: `corr-${profileEventId}`,
        requestId: `req-${profileEventId}`,
        correlationId: `corr-${profileEventId}`,
        occurredAt: new Date().toISOString(),
        recordedAt: new Date().toISOString(),
        visibility: 'public',
        classification: 'internal',
        payload: {profileId, sourceVersion: nextVersion},
        metadata: {},
      },
      projectorId: 'search.profile-projector',
    })
    const after = await db.selectFrom('search_documents').select(['indexed_at', 'metadata']).where('entity_type', '=', 'post').where('entity_id', '=', postId).executeTakeFirstOrThrow()
    expect(after.indexed_at.getTime()).toBe(before.indexed_at.getTime())
    const afterMetadata = after.metadata as Record<string, unknown>
    expect(afterMetadata.handle).toBe(profileRow.handle)
  })
})

async function seedPost(db: ModulaWorkerDb, accountId: string, actorId: string, postId: string, suffix: string): Promise<void> {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: `wrk${suffix}`, status: 'active', created_at: now, updated_at: now}).execute()
  await db.insertInto('actors').values({id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null} as any).execute()
  await db
    .insertInto('profiles')
    .values({
      id: `profile-${actorId}`,
      actor_id: actorId,
      handle: `wrk${suffix}`,
      display_name: `Worker Search ${suffix}`,
      kind: 'person',
      bio: '',
      avatar_url: null,
      cover_url: null,
      cover_colour: null,
      pronouns: null,
      location_label: null,
      location_visibility: null,
      website_label: null,
      website_url: null,
      website_domain: null,
      website_visibility: null,
      focus_status_id: 'available',
      focus_status_label: 'Available',
      focus_status_message: '',
      focus_status_updated_at: now,
      visibility: 'public',
      module_count: 0,
      featured_module_ids: [],
      identity_claims: [],
      joined_at: now,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      version: 1,
    })
    .execute()
  await db
    .insertInto('posts')
    .values({
      id: postId,
      author_actor_id: actorId,
      kind: 'text',
      text: `Worker searchable ${suffix}`,
      feed: 'following',
      audience: 'public',
      reply_permission: 'everyone',
      idempotency_key: null,
      link_domain: null,
      link_title: null,
      link_description: null,
      link_image: null,
      module_name: null,
      module_action_label: null,
      module_status: null,
      glow_colour: null,
      like_count: 0,
      reaction_count: 0,
      quote_count: 0,
      reply_count: 0,
      repost_count: 0,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      version: 2,
    })
    .execute()
}

async function insertDomainEvent(db: ModulaWorkerDb, eventId: string, postId: string, sourceVersion: number, suffix: string): Promise<void> {
  const now = new Date()
  await db
    .insertInto('greenfield_domain_events')
    .values({
      event_id: eventId,
      event_type: 'post.updated',
      event_version: '1.0.0',
      aggregate_type: 'post',
      aggregate_id: postId,
      aggregate_version: sourceVersion,
      account_id: `worker-search-account-${suffix}`,
      actor_id: `worker-search-actor-${suffix}`,
      producer_kind: 'service',
      producer_id: 'service.greenfield-worker.test',
      product_id: null,
      installation_id: null,
      release_id: null,
      trace_id: `corr-${eventId}`,
      request_id: `req-${eventId}`,
      correlation_id: `corr-${eventId}`,
      causation_id: null,
      idempotency_key: null,
      visibility: 'public',
      classification: 'internal',
      payload: {postId, sourceVersion},
      metadata: {},
      occurred_at: now,
      recorded_at: now,
    })
    .execute()
}

async function seedModuleRelease(
  db: ModulaWorkerDb,
  input: {moduleId: string; releaseId: string; tag: string; manifestName: string; version: string},
): Promise<void> {
  const now = new Date()
  const publisherId = `search-fixture-publisher-${input.tag}`
  const extensionId = `search-fixture-extension-${input.tag}`
  const extensionVersionId = `search-fixture-extension-version-${input.tag}`
  const moduleVersionId = `search-fixture-module-version-${input.tag}`
  const manifest = {
    manifestVersion: 1,
    moduleId: input.moduleId,
    name: input.manifestName,
    description: `Search fixture release ${input.tag}`,
    version: input.version,
    publisher: {publisherId, displayName: 'Search Fixture'},
    compatibility: {},
    extensions: {},
  }
  await db.insertInto('greenfield_publishers').values({publisher_id: publisherId, display_name: 'Search Fixture', website: null, status: 'verified', trust_level: 'firstParty', created_at: now, updated_at: now, verified_at: now, suspended_at: null, revoked_at: null}).execute()
  await db.insertInto('greenfield_extensions').values({extension_id: extensionId, slug: input.moduleId, publisher_account_id: null, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_extension_versions').values({extension_version_id: extensionVersionId, extension_id: extensionId, version: input.version, manifest, status: 'published', created_at: now}).execute()
  await db.insertInto('greenfield_module_versions').values({module_version_id: moduleVersionId, extension_version_id: extensionVersionId, module_id: input.moduleId, version: input.version, publisher_id: publisherId, manifest, status: 'published', created_at: now, updated_at: now}).execute()
  await db.insertInto('greenfield_module_releases').values({release_id: input.releaseId, module_version_id: moduleVersionId, extension_id: extensionId, extension_version_id: extensionVersionId, module_id: input.moduleId, version: input.version, publisher_id: publisherId, release_state: 'published', source_repository: 'modula-mod/search-fixture', source_commit: 'a'.repeat(40), manifest_path: 'module.manifest.json', manifest_sha256: 'b'.repeat(64), release_sha256: 'c'.repeat(64), signature_key_id: null, signature: null, compatibility: {}, license_status: 'firstParty', trust_level: 'firstParty', product_kind: 'module', extension_product: {}, published_at: now, quarantined_at: null, revoked_at: null, superseded_at: null, created_at: now, updated_at: now}).execute()
}

function moduleEvent(
  eventId: string,
  eventType: string,
  aggregateType: string,
  aggregateId: string,
  payload: Record<string, unknown>,
  accountId: string,
  actorId: string,
): GreenfieldDomainEvent<Record<string, unknown>> {
  return {
    eventId,
    eventType,
    eventVersion: '1.0.0',
    aggregateType,
    aggregateId,
    aggregateVersion: 1,
    accountId,
    actorId,
    producerKind: 'service',
    producerId: 'service.greenfield-worker.test',
    traceId: `corr-${eventId}`,
    requestId: `req-${eventId}`,
    correlationId: `corr-${eventId}`,
    occurredAt: new Date().toISOString(),
    recordedAt: new Date().toISOString(),
    visibility: 'public',
    classification: 'internal',
    payload,
    metadata: {},
  }
}

async function insertDomainEventRow(db: ModulaWorkerDb, event: GreenfieldDomainEvent<Record<string, unknown>>): Promise<void> {
  const now = new Date()
  await db
    .insertInto('greenfield_domain_events')
    .values({
      event_id: event.eventId,
      event_type: event.eventType,
      event_version: event.eventVersion,
      aggregate_type: event.aggregateType,
      aggregate_id: event.aggregateId,
      aggregate_version: event.aggregateVersion ?? null,
      account_id: event.accountId ?? null,
      actor_id: event.actorId ?? null,
      producer_kind: event.producerKind,
      producer_id: event.producerId,
      product_id: event.productId ?? null,
      installation_id: event.installationId ?? null,
      release_id: event.releaseId ?? null,
      trace_id: event.traceId,
      request_id: event.requestId,
      correlation_id: event.correlationId,
      causation_id: event.causationId ?? null,
      idempotency_key: null,
      visibility: event.visibility,
      classification: event.classification,
      payload: event.payload,
      metadata: event.metadata ?? {},
      occurred_at: now,
      recorded_at: now,
    })
    .execute()
}
async function seedTestAccount(db: ModulaWorkerDb, accountId: string, actorId: string, postId: string, suffix: string): Promise<void> {
  const now = new Date()
  await db.insertInto('greenfield_accounts').values({account_id: accountId, primary_handle: `testwrk${suffix}`, status: 'active', is_test_account: true, created_at: now, updated_at: now}).execute()
  await db.insertInto('actors').values({id: actorId, account_id: accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null} as any).execute()
  await db
    .insertInto('profiles')
    .values({
      id: `profile-${actorId}`,
      actor_id: actorId,
      handle: `testwrk${suffix}`,
      display_name: `Worker Search Test ${suffix}`,
      kind: 'person',
      bio: '',
      avatar_url: null,
      cover_url: null,
      cover_colour: null,
      pronouns: null,
      location_label: null,
      location_visibility: null,
      website_label: null,
      website_url: null,
      website_domain: null,
      website_visibility: null,
      focus_status_id: 'available',
      focus_status_label: 'Available',
      focus_status_message: '',
      focus_status_updated_at: now,
      visibility: 'public',
      module_count: 0,
      featured_module_ids: [],
      identity_claims: [],
      joined_at: now,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      version: 1,
    })
    .execute()
  await db
    .insertInto('posts')
    .values({
      id: postId,
      author_actor_id: actorId,
      kind: 'text',
      text: `Worker test-account searchable ${suffix}`,
      feed: 'following',
      audience: 'public',
      reply_permission: 'everyone',
      idempotency_key: null,
      link_domain: null,
      link_title: null,
      link_description: null,
      link_image: null,
      module_name: null,
      module_action_label: null,
      module_status: null,
      glow_colour: null,
      like_count: 0,
      reaction_count: 0,
      quote_count: 0,
      reply_count: 0,
      repost_count: 0,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      version: 1,
    })
    .execute()
}

async function insertSearchDomainEvent(db: ModulaWorkerDb, input: {eventId: string; eventType: string; aggregateType: string; aggregateId: string; aggregateVersion: number; accountId: string; actorId: string; payload: Record<string, unknown>}): Promise<void> {
  const now = new Date()
  await db
    .insertInto('greenfield_domain_events')
    .values({
      event_id: input.eventId,
      event_type: input.eventType,
      event_version: '1.0.0',
      aggregate_type: input.aggregateType,
      aggregate_id: input.aggregateId,
      aggregate_version: input.aggregateVersion,
      account_id: input.accountId,
      actor_id: input.actorId,
      producer_kind: 'service',
      producer_id: 'service.greenfield-worker.test',
      product_id: null,
      installation_id: null,
      release_id: null,
      trace_id: `corr-${input.eventId}`,
      request_id: `req-${input.eventId}`,
      correlation_id: `corr-${input.eventId}`,
      causation_id: null,
      idempotency_key: null,
      visibility: 'public',
      classification: 'internal',
      payload: input.payload,
      metadata: {},
      occurred_at: now,
      recorded_at: now,
    })
    .execute()
}
