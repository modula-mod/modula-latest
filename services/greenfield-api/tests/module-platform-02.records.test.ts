import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {sql, type Kysely} from 'kysely'
import {manifestChecksum, type GreenfieldModuleManifestV1} from '@modula/greenfield-module-manifest'
import type {GreenfieldModuleCollectionDefinition} from '@modula/greenfield-module-ui-contracts'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import type {Database} from '../src/database/types.js'
import {createDb as createWorkerDb, type ModulaWorkerDb} from '../../greenfield-worker/src/database.js'
import {loadConfig as loadWorkerConfig} from '../../greenfield-worker/src/config.js'
import {handleModuleUpdate} from '../../greenfield-worker/src/modules/update-handler.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {authorizedReleaseServiceFromEnv} from './helpers/authorized-publication-fixture.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

describeIf('MODULE-PLATFORM-02 generic Tasks records', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let workerDb: ModulaWorkerDb
  let token = ''
  let accountId = ''
  let otherToken = ''
  let alpha: ModuleFixture
  let beta: ModuleFixture
  let temporal: ModuleFixture
  let fixtureSuffix = ''
  let alphaRecordId = ''
  let alphaSecondRecordId = ''
  let betaRecordId = ''

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1' // #194: suite reads in-band verification/recovery tokens
    process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'true'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4024'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4024'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_CHECKPOINT_SIGNING_KEY = 'mp02-records-test-cursor-signing-key'
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    workerDb = createWorkerDb(databaseUrl!)
    await app.ready()
    await authorizeFirstPartyPublisherFixture(db, 'audit', 'Audit Fixtures', 'audit.module')

    const suffix = Date.now().toString(36)
    fixtureSuffix = suffix
    alphaRecordId = `alpha-${suffix}`
    alphaSecondRecordId = `alpha-second-${suffix}`
    betaRecordId = `beta-${suffix}`
    const account = await registerAccount(`mp02-${suffix}@example.com`, `mp02${suffix}`.slice(0, 20))
    token = account.token
    accountId = account.accountId
    alpha = await seedModule(db, accountId, `audit.module.tasks-${suffix}`, alphaCollection())
    beta = await seedModule(db, accountId, `audit.module.beta-${suffix}`, betaCollection())
    temporal = await seedModule(db, accountId, `audit.module.temporal-${suffix}`, temporalCollection())
    const other = await registerAccount(`mp02-other-${suffix}@example.com`, `mp02o${suffix}`.slice(0, 20))
    otherToken = other.token
    await installModuleForAccount(db, other.accountId, alpha)
    await installModuleForAccount(db, other.accountId, temporal)
  })

  afterAll(async () => {
    await app?.close()
    await workerDb?.destroy()
    await db?.destroy()
  })

  it('provides typed Tasks CRUD, queries, isolation, idempotent OCC, history, restore, and cursor sync', async () => {
    const betaCreate = await request('POST', `/v1/modules/${beta.moduleId}/records/entity`, {
      mutationId: 'beta-create-1',
      recordId: betaRecordId,
      data: {title: 'Beta target'},
    })
    expect(betaCreate.statusCode).toBe(201)
    expect(betaCreate.json().data.revision).toBe(1)

    const alphaPayload = {
      mutationId: 'alpha-create-1',
      recordId: alphaRecordId,
      data: {
        title: 'Alpha source',
        description: 'Founder launch task',
        status: 'todo',
        dueDate: '2030-01-01T12:00:00.000Z',
        link: {record: {moduleId: beta.moduleId, recordType: 'entity', recordId: betaRecordId}},
        tags: ['founder', 'launch'],
      },
    }
    const invalidTask = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks`, {
      mutationId: 'alpha-invalid-1', recordId: `invalid-${alphaRecordId}`, data: {title: 'Incomplete'},
    })
    expect(invalidTask.statusCode).toBe(400)
    expect(invalidTask.json().error.code).toBe('VALIDATION_FAILED')

    const alphaCreate = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks`, alphaPayload)
    expect(alphaCreate.statusCode).toBe(201)
    expect(alphaCreate.json().data.revision).toBe(1)

    const attachmentId = `task-asset-${alphaRecordId}`
    await seedAttachment(db, accountId, attachmentId)
    const mediaBinding = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}/media`, {
      assetId: attachmentId, role: 'attachment', caption: 'Task reference', order: 0,
    })
    expect(mediaBinding.statusCode).toBe(201)
    const media = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}/media`)
    expect(media.json().data.bindings).toEqual([expect.objectContaining({assetId: attachmentId, caption: 'Task reference'})])

    const replay = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks`, alphaPayload)
    expect(replay.statusCode).toBe(201)
    expect(replay.json().data.record_id).toBe(alphaRecordId)
    expect(await mutationCount(db, alpha.installationId, 'alpha-create-1')).toBe(1)

    const mutationConflict = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks`, {
      ...alphaPayload,
      data: {...alphaPayload.data, title: 'Different payload'},
    })
    expect(mutationConflict.statusCode).toBe(409)
    expect(mutationConflict.json().error.code).toBe('MUTATION_REUSE_CONFLICT')

    const secondCreate = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks`, {
      mutationId: 'alpha-create-2',
      recordId: alphaSecondRecordId,
      data: {
        title: 'Beta follow-up',
        description: 'Second task',
        status: 'todo',
        dueDate: '2030-01-02T12:00:00.000Z',
        tags: ['follow-up'],
        related: [{record: {moduleId: beta.moduleId, recordType: 'entity', recordId: betaRecordId}}],
      },
    })
    expect(secondCreate.statusCode).toBe(201)

    const firstPage = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?sort=dueDate&direction=asc&limit=1`)
    expect(firstPage.statusCode).toBe(200)
    expect(firstPage.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaRecordId])
    expect(firstPage.json().data.nextCursor).toBe('1')
    const secondPage = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?sort=dueDate&direction=asc&limit=1&cursor=1`)
    expect(secondPage.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaSecondRecordId])
    expect(secondPage.json().data.nextCursor).toBeNull()

    const search = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?q=founder`)
    expect(search.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaRecordId])
    const todoFilter = encodeURIComponent(JSON.stringify('todo'))
    const filtered = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?filter.status=${todoFilter}&sort=dueDate&direction=asc`)
    expect(filtered.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaRecordId, alphaSecondRecordId])

    // contains.<field>: array membership, as the native renderer sends it for
    // membership bindings (ProductUIRenderer.recordQueryPath). Plain-string
    // elements match by value; reference-array elements match by recordId.
    const byFounder = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?contains.tags=${encodeURIComponent(JSON.stringify('founder'))}&sort=dueDate&direction=asc`)
    expect(byFounder.statusCode).toBe(200)
    expect(byFounder.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaRecordId])
    const byFollowUp = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?contains.tags=${encodeURIComponent(JSON.stringify('follow-up'))}`)
    expect(byFollowUp.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaSecondRecordId])
    const byRelated = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?contains.related=${encodeURIComponent(JSON.stringify(betaRecordId))}`)
    expect(byRelated.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaSecondRecordId])
    const byMissing = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?contains.tags=${encodeURIComponent(JSON.stringify('missing'))}`)
    expect(byMissing.json().data.items).toEqual([])
    // A non-array field never matches membership, even when it holds the value.
    const byLinkObject = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?contains.link=${encodeURIComponent(JSON.stringify(betaRecordId))}`)
    expect(byLinkObject.json().data.items).toEqual([])
    const badContains = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?contains.unknown=${encodeURIComponent(JSON.stringify('x'))}`)
    expect(badContains.statusCode).toBe(400)
    expect(badContains.json().error.code).toBe('VALIDATION_FAILED')

    const foreignGet = await requestAs(otherToken, 'GET', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}`)
    expect(foreignGet.statusCode).toBe(404)
    const foreignList = await requestAs(otherToken, 'GET', `/v1/modules/${alpha.moduleId}/records/tasks`)
    expect(foreignList.json().data.items).toEqual([])
    const wrongModule = await request('GET', `/v1/modules/${beta.moduleId}/records/entity/${alphaRecordId}`)
    expect(wrongModule.statusCode).toBe(404)

    const forward = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}/references?fieldPath=link`)
    expect(forward.statusCode).toBe(200)
    expect(forward.json().data.references).toEqual([
      {fieldPath: 'link', ordinal: 0, record: {moduleId: beta.moduleId, recordType: 'entity', recordId: betaRecordId}},
    ])

    const reverse = await request('GET', `/v1/modules/${beta.moduleId}/records/entity/${betaRecordId}/reverse-references?fieldPath=link`)
    expect(reverse.statusCode).toBe(200)
    expect(reverse.json().data.references[0].source).toEqual({moduleId: alpha.moduleId, recordType: 'tasks', recordId: alphaRecordId})

    await setGrantedPermissions(db, alpha, [])
    const hiddenReverse = await request('GET', `/v1/modules/${beta.moduleId}/records/entity/${betaRecordId}/reverse-references`)
    expect(hiddenReverse.statusCode).toBe(200)
    expect(hiddenReverse.json().data.references).toEqual([])
    await setGrantedPermissions(db, alpha, alpha.permissions)

    const update = await request('PATCH', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}`, {
      mutationId: 'alpha-update-1',
      expectedRevision: 1,
      data: {title: 'Alpha second', status: 'done'},
    })
    expect(update.statusCode).toBe(200)
    expect(update.json().data.revision).toBe(2)
    expect(update.json().data.data).toMatchObject({description: 'Founder launch task', status: 'done', dueDate: '2030-01-01T12:00:00.000Z'})

    const doneFilter = encodeURIComponent(JSON.stringify('done'))
    const completed = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks?filter.status=${doneFilter}`)
    expect(completed.json().data.items.map((item: {record_id: string}) => item.record_id)).toEqual([alphaRecordId])

    const concurrent = await Promise.all([
      request('PATCH', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}`, {
        mutationId: 'alpha-update-race-a', expectedRevision: 2, data: {title: 'Race A'},
      }),
      request('PATCH', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}`, {
        mutationId: 'alpha-update-race-b', expectedRevision: 2, data: {title: 'Race B'},
      }),
    ])
    expect(concurrent.map(response => response.statusCode).sort()).toEqual([200, 409])
    expect(concurrent.find(response => response.statusCode === 409)?.json().error.code).toBe('REVISION_CONFLICT')

    const history = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}/revisions`)
    expect(history.statusCode).toBe(200)
    expect(history.json().data.revisions.map((revision: {revision: number}) => revision.revision)).toEqual([3, 2, 1])

    const restore = await request('POST', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}/restore`, {
      mutationId: 'alpha-restore-1', expectedRevision: 3, sourceRevision: 1,
    })
    expect(restore.statusCode).toBe(200)
    expect(restore.json().data.revision).toBe(4)
    expect(restore.json().data.data.title).toBe('Alpha source')
    expect(restore.json().data.data.status).toBe('todo')

    const restoredRevision = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}/revisions/4`)
    expect(restoredRevision.statusCode).toBe(200)
    expect(restoredRevision.json().data.operation).toBe('restore')
    expect(restoredRevision.json().data.baseRevision).toBe(3)

    const compatibleReleaseId = await seedCompatibleModuleUpdate(db, alpha)
    const updatePlan = await app.inject({
      method: 'POST',
      url: `/v1/modules/${alpha.moduleId}/update`,
      headers: {authorization: `Bearer ${token}`, 'idempotency-key': 'alpha-compatible-update-1'},
      payload: {version: '1.1.0'},
    })
    expect(updatePlan.statusCode, updatePlan.body).toBe(202)
    await handleModuleUpdate(workerDb, loadWorkerConfig(), {
      installationId: alpha.installationId,
      targetReleaseId: compatibleReleaseId,
      previousStatus: 'enabled',
      moduleId: alpha.moduleId,
      accountId,
      planId: updatePlan.json().data.planId,
    })
    const preserved = await request('GET', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}`)
    expect(preserved.statusCode).toBe(200)
    expect(preserved.json().data).toMatchObject({record_id: alphaRecordId, revision: 4, data: {title: 'Alpha source', status: 'todo'}})

    const syncBeforeDelete = await request('GET', `/v1/modules/${alpha.moduleId}/records/sync`)
    expect(syncBeforeDelete.statusCode).toBe(200)
    expect(syncBeforeDelete.json().data.changes.length).toBeGreaterThan(0)
    const cursor = syncBeforeDelete.json().data.nextCursor as string

    const deleted = await request('DELETE', `/v1/modules/${alpha.moduleId}/records/tasks/${alphaRecordId}`, {
      mutationId: 'alpha-delete-1', expectedRevision: 4,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().data).toEqual({deleted: true, recordId: alphaRecordId, revision: 5})

    const delta = await request('GET', `/v1/modules/${alpha.moduleId}/records/sync?after=${encodeURIComponent(cursor)}`)
    expect(delta.statusCode).toBe(200)
    expect(delta.json().data.changes).toEqual([])
    expect(delta.json().data.tombstones).toEqual([
      expect.objectContaining({moduleId: alpha.moduleId, recordType: 'tasks', recordId: alphaRecordId, revision: 5}),
    ])

    const invalidCursor = await request('GET', `/v1/modules/${beta.moduleId}/records/sync?after=${encodeURIComponent(cursor)}`)
    expect(invalidCursor.statusCode).toBe(400)
    expect(invalidCursor.json().error.code).toBe('INVALID_CURSOR')
  })

  it('enforces canonical typed dates and a fail-closed range window with deterministic pagination', async () => {
    const base = `/v1/modules/${temporal.moduleId}/records/entries`
    const id = (name: string) => `cal-${name}-${fixtureSuffix}`
    const createEntry = (name: string, data: Record<string, unknown>, authToken = token) =>
      requestAs(authToken, 'POST', base, {mutationId: `cal-create-${name}`, recordId: id(name), data})
    const list = (params: Record<string, string>, authToken = token) =>
      requestAs(authToken, 'GET', `${base}?${new URLSearchParams(params).toString()}`)
    const idsOf = (response: {json: () => any}) => response.json().data.items.map((item: {record_id: string}) => item.record_id)

    // Malformed writes are refused whole: no record, no revision row.
    const malformed: Array<[string, Record<string, unknown>]> = [
      ['bad-leap', {title: 'x', day: '2026-02-29'}],
      ['bad-day', {title: 'x', day: '2026-02-30'}],
      ['bad-padding', {title: 'x', day: '2026-2-3'}],
      ['bad-day-zone', {title: 'x', day: '2026-12-13Z'}],
      ['bad-offset', {title: 'x', startsAt: '2030-01-01T12:00:00.000+01:00'}],
      ['bad-naive', {title: 'x', startsAt: '2030-01-01T12:00:00.000'}],
      ['bad-millis', {title: 'x', startsAt: '2030-01-01T12:00:00Z'}],
      ['bad-24h', {title: 'x', startsAt: '2030-01-01T24:00:00.000Z'}],
      ['bad-leap-second', {title: 'x', startsAt: '2030-01-01T23:59:60.000Z'}],
      ['bad-empty', {title: 'x', startsAt: ''}],
      ['bad-empty-day', {title: 'x', day: ''}],
      ['bad-number', {title: 'x', startsAt: 1893456000000}],
    ]
    for (const [name, data] of malformed) {
      const refused = await createEntry(name, data)
      expect(refused.statusCode, name).toBe(400)
      expect(refused.json().error.code, name).toBe('VALIDATION_FAILED')
      expect((await request('GET', `${base}/${id(name)}`)).statusCode, name).toBe(404)
      const revisions = await db.selectFrom('greenfield_module_record_revisions')
        .select(({fn}) => fn.countAll<number>().as('count')).where('record_id', '=', id(name)).executeTakeFirstOrThrow()
      expect(Number(revisions.count), name).toBe(0)
    }

    // Window [2030-03-10, 2030-03-12). d is created before c so equal-start
    // order can only come from the record_id tie-break.
    const entries: Array<[string, Record<string, unknown>]> = [
      ['d-inside', {title: 'D', startsAt: '2030-03-10T09:00:00.000Z', endsAt: '2030-03-10T11:00:00.000Z'}],
      ['a-spanning', {title: 'A', startsAt: '2030-03-09T00:00:00.000Z', endsAt: '2030-03-13T00:00:00.000Z'}],
      ['c-inside', {title: 'C', startsAt: '2030-03-10T09:00:00.000Z', endsAt: '2030-03-10T10:00:00.000Z'}],
      ['b-started-before', {title: 'B', startsAt: '2030-03-09T12:00:00.000Z', endsAt: '2030-03-10T12:00:00.000Z'}],
      ['e-ends-at-start', {title: 'E', startsAt: '2030-03-09T08:00:00.000Z', endsAt: '2030-03-10T00:00:00.000Z'}],
      ['f-starts-at-end', {title: 'F', startsAt: '2030-03-12T00:00:00.000Z', endsAt: '2030-03-12T01:00:00.000Z'}],
      ['g-outside', {title: 'G', startsAt: '2030-03-20T09:00:00.000Z', endsAt: '2030-03-20T10:00:00.000Z'}],
      ['h-unset', {title: 'H', startsAt: null, day: null}],
      ['i-deleted', {title: 'I', startsAt: '2030-03-11T09:00:00.000Z', endsAt: '2030-03-11T10:00:00.000Z'}],
      ['j-day', {title: 'J', day: '2030-01-31'}],
      ['k-day', {title: 'K', day: '2030-02-01'}],
      ['l-day', {title: 'L', day: '2030-02-02'}],
    ]
    for (const [name, data] of entries) {
      const created = await createEntry(name, data)
      expect(created.statusCode, `${name} ${created.body}`).toBe(201)
    }
    const deleted = await request('DELETE', `${base}/${id('i-deleted')}`, {mutationId: 'cal-delete-i', expectedRevision: 1})
    expect(deleted.statusCode).toBe(200)
    // Another account's overlapping record must never appear in this window.
    const foreign = await createEntry('z-foreign', {title: 'Z', startsAt: '2030-03-10T09:30:00.000Z', endsAt: '2030-03-10T10:30:00.000Z'}, otherToken)
    expect(foreign.statusCode).toBe(201)

    // An update touching only another field on a canonical record still passes.
    const renamed = await request('PATCH', `${base}/${id('a-spanning')}`, {
      mutationId: 'cal-update-a', expectedRevision: 1, data: {title: 'A renamed'},
    })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().data.data.startsAt).toBe('2030-03-09T00:00:00.000Z')
    const badUpdate = await request('PATCH', `${base}/${id('a-spanning')}`, {
      mutationId: 'cal-update-bad', expectedRevision: 2, data: {startsAt: '2030-03-09T00:00:00Z'},
    })
    expect(badUpdate.statusCode).toBe(400)
    expect(badUpdate.json().error.code).toBe('VALIDATION_FAILED')

    const window = {
      'range.startsAt.lt': '2030-03-12T00:00:00.000Z',
      'range.endsAt.gt': '2030-03-10T00:00:00.000Z',
      sort: 'startsAt', direction: 'asc',
    }
    const overlap = await list(window)
    expect(overlap.statusCode, overlap.body).toBe(200)
    expect(idsOf(overlap)).toEqual([id('a-spanning'), id('b-started-before'), id('c-inside'), id('d-inside')])
    expect(idsOf(await list(window, otherToken))).toEqual([id('z-foreign')])
    expect(idsOf(await list({...window, recordState: 'deleted'}))).toEqual([id('i-deleted')])

    // Pagination over a window larger than the limit: each record exactly once.
    const paged: string[] = []
    let cursor: string | null = null
    do {
      const page: any = await list({...window, limit: '2', ...(cursor ? {cursor} : {})})
      expect(page.statusCode).toBe(200)
      paged.push(...idsOf(page))
      cursor = page.json().data.nextCursor
    } while (cursor !== null)
    expect(paged).toEqual([id('a-spanning'), id('b-started-before'), id('c-inside'), id('d-inside')])

    // All-day window across a month boundary; equal inclusive bounds cohere.
    expect(idsOf(await list({'range.day.gte': '2030-01-31', 'range.day.lt': '2030-02-02', sort: 'day', direction: 'asc'})))
      .toEqual([id('j-day'), id('k-day')])
    expect(idsOf(await list({
      'range.startsAt.gte': '2030-03-10T09:00:00.000Z', 'range.startsAt.lte': '2030-03-10T09:00:00.000Z',
      sort: 'startsAt', direction: 'asc',
    }))).toEqual([id('c-inside'), id('d-inside')])

    const refusals: Array<[string, Record<string, string>]> = [
      ['text field', {'range.note.gt': 'a'}],
      ['non-filterable date', {'range.hiddenAt.gt': '2030-01-01T00:00:00.000Z'}],
      ['unknown field', {'range.nope.gt': '2030-01-01T00:00:00.000Z'}],
      ['unknown op', {'range.startsAt.between': '2030-01-01T00:00:00.000Z'}],
      ['missing op', {'range.startsAt': '2030-01-01T00:00:00.000Z'}],
      ['non-canonical bound', {'range.startsAt.gt': '2030-01-01'}],
      ['date bound with time', {'range.day.gt': '2030-01-01T00:00:00.000Z'}],
      ['incoherent', {'range.startsAt.gte': '2030-03-12T00:00:00.000Z', 'range.startsAt.lt': '2030-03-10T00:00:00.000Z'}],
      ['equal exclusive', {'range.startsAt.gt': '2030-03-10T00:00:00.000Z', 'range.startsAt.lte': '2030-03-10T00:00:00.000Z'}],
      ['gt+gte', {'range.startsAt.gt': '2030-03-10T00:00:00.000Z', 'range.startsAt.gte': '2030-03-10T00:00:00.000Z'}],
      ['lt+lte', {'range.startsAt.lt': '2030-03-10T00:00:00.000Z', 'range.startsAt.lte': '2030-03-10T00:00:00.000Z'}],
      ['five fields', {
        'range.startsAt.gt': '2030-01-01T00:00:00.000Z', 'range.endsAt.gt': '2030-01-01T00:00:00.000Z',
        'range.remindAt.gt': '2030-01-01T00:00:00.000Z', 'range.day.gt': '2030-01-01', 'range.dayEnd.gt': '2030-01-01',
      }],
    ]
    for (const [name, params] of refusals) {
      const refused = await list(params)
      expect(refused.statusCode, name).toBe(400)
      expect(refused.json().error.code, name).toBe('VALIDATION_FAILED')
    }

    // Prototype-shaped field names fail closed on every query surface and
    // pollute nothing. The attacker-chosen gt sits after the lt-only window
    // below, so a bound inherited from a polluted Object.prototype would
    // make that window incoherent (400); it must return the exact lt-only
    // result instead. filter.__proto__=null is included because a plain
    // object would take it as a prototype write, not a filter.
    const prototypeAttacks: Array<[string, Record<string, string>]> = [
      ['range __proto__', {'range.__proto__.gt': '2030-03-11T00:00:00.000Z'}],
      ['range constructor', {'range.constructor.gt': '2030-03-11T00:00:00.000Z'}],
      ['range toString', {'range.toString.gt': '2030-03-11T00:00:00.000Z'}],
      ['filter __proto__', {'filter.__proto__': '"polluted"'}],
      ['filter __proto__ null', {'filter.__proto__': 'null'}],
      ['filter constructor', {'filter.constructor': '"polluted"'}],
      ['filter toString', {'filter.toString': '"polluted"'}],
      ['contains __proto__', {'contains.__proto__': '"polluted"'}],
      ['contains constructor', {'contains.constructor': '"polluted"'}],
      ['contains toString', {'contains.toString': '"polluted"'}],
      ['bare __proto__', {['__proto__']: 'polluted'}],
    ]
    for (const [name, params] of prototypeAttacks) {
      const refused = await list(params)
      expect(refused.statusCode, name).toBe(400)
      expect(refused.json().error.code, name).toBe('VALIDATION_FAILED')
    }
    expect(({} as Record<string, unknown>).gt).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('gt')
    expect(typeof ({} as Record<string, unknown>).toString).toBe('function')

    // A repeated range param arrives as an array and is refused, never
    // merged or last-one-wins.
    const repeatedParams = new URLSearchParams()
    repeatedParams.append('range.startsAt.lt', '2030-03-10T00:00:00.000Z')
    repeatedParams.append('range.startsAt.lt', '2030-03-12T00:00:00.000Z')
    const repeated = await request('GET', `${base}?${repeatedParams.toString()}`)
    expect(repeated.statusCode).toBe(400)
    expect(repeated.json().error.code).toBe('VALIDATION_FAILED')

    // The lt-only window after the attacks is unaffected: no inherited gt.
    const ltOnly = await list({'range.startsAt.lt': '2030-03-10T00:00:00.000Z', sort: 'startsAt', direction: 'asc'})
    expect(ltOnly.statusCode, ltOnly.body).toBe(200)
    expect(idsOf(ltOnly)).toEqual([id('a-spanning'), id('e-ends-at-start'), id('b-started-before')])

    // Export carries the typed strings unchanged.
    const exported = await request('POST', `/v1/modules/${temporal.moduleId}/export`, {format: 'json'})
    expect(exported.statusCode, exported.body).toBe(200)
    const body = exported.json().data.body as string
    expect(body).toContain('"startsAt": "2030-03-09T00:00:00.000Z"')
    expect(body).toContain('"day": "2030-01-31"')
  })

  async function registerAccount(email: string, handle: string) {
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: 'MP02 Records User', acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(session.statusCode).toBe(200)
    return {accountId: register.json().data.accountId as string, token: session.json().data.accessToken as string}
  }

  async function request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
    return requestAs(token, method, url, payload)
  }

  async function requestAs(authToken: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
    return app.inject({method, url, headers: {authorization: `Bearer ${authToken}`}, payload})
  }
})

type ModuleFixture = {
  moduleId: string
  releaseId: string
  extensionVersionId: string
  installationId: string
  reviewId: string
  permissions: string[]
}

async function seedModule(
  db: Kysely<Database>,
  accountId: string,
  moduleId: string,
  collection: GreenfieldModuleCollectionDefinition,
): Promise<ModuleFixture> {
  const permissions = [
    ...['read', 'write', 'delete'].map(operation => `records:module.${moduleId}.${collection.collection}:${operation}`),
    ...['read', 'write'].map(operation => `media:module.${moduleId}.${collection.collection}:${operation}`),
  ]
  const manifest = moduleManifest(moduleId, collection, permissions)
  const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
  const imported = await releases.importPendingReview(manifest)
  await stageVerifiedRelease(db, imported.releaseId)
  const published = await releases.publishRelease(moduleId, manifest.version)
  const installationId = `mp02-installation:${moduleId}:${accountId}`
  const reviewId = `mp02-review:${moduleId}:${accountId}`
  await db.insertInto('greenfield_module_record_collections').values({
    collection_id: `collection:${published.releaseId}:${collection.collection}`,
    release_id: published.releaseId,
    module_id: moduleId,
    collection: collection.collection,
    schema_ref: collection.schemaRef,
    default_visibility: collection.defaultVisibility,
    fields: jsonb(collection.fields),
    searchable_fields: jsonb(collection.searchableFields),
    filterable_fields: jsonb(collection.filterableFields),
    sortable_fields: jsonb(collection.sortableFields),
    folder_field: collection.folderField ?? null,
    reference_fields: jsonb(collection.referenceFields ?? []),
    schema_definition: jsonb({}),
    retention_policy: collection.retentionPolicy ?? 'keepOnUninstall',
    registration_status: 'registered',
    created_at: new Date(),
    updated_at: new Date(),
  }).execute()
  await db.insertInto('greenfield_extension_installations').values({
    installation_id: installationId,
    extension_version_id: imported.extensionVersionId,
    account_id: accountId,
    status: 'enabled',
    config: {},
    created_at: new Date(),
    updated_at: new Date(),
  }).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({
    review_id: reviewId,
    installation_id: installationId,
    release_id: published.releaseId,
    account_id: accountId,
    granted_permissions: jsonb(permissions),
    denied_permissions: jsonb([]),
    high_risk_increase: false,
    idempotency_key: `review:${moduleId}`,
    reviewed_at: new Date(),
  }).execute()
  return {moduleId, releaseId: published.releaseId, extensionVersionId: imported.extensionVersionId, installationId, reviewId, permissions}
}

async function seedCompatibleModuleUpdate(db: Kysely<Database>, fixture: ModuleFixture): Promise<string> {
  const collection = alphaCollection()
  const manifest = moduleManifest(fixture.moduleId, collection, fixture.permissions, '1.1.0')
  const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
  const imported = await releases.importPendingReview(manifest)
  await stageVerifiedRelease(db, imported.releaseId)
  const published = await releases.publishRelease(fixture.moduleId, manifest.version)
  await db.insertInto('greenfield_module_record_collections').values({
    collection_id: `collection:${published.releaseId}:${collection.collection}`,
    release_id: published.releaseId,
    module_id: fixture.moduleId,
    collection: collection.collection,
    schema_ref: collection.schemaRef,
    default_visibility: collection.defaultVisibility,
    fields: jsonb(collection.fields),
    searchable_fields: jsonb(collection.searchableFields),
    filterable_fields: jsonb(collection.filterableFields),
    sortable_fields: jsonb(collection.sortableFields),
    folder_field: collection.folderField ?? null,
    reference_fields: jsonb(collection.referenceFields ?? []),
    schema_definition: jsonb({}),
    retention_policy: collection.retentionPolicy ?? 'keepOnUninstall',
    registration_status: 'registered',
    created_at: new Date(),
    updated_at: new Date(),
  }).execute()
  return published.releaseId
}

async function seedAttachment(db: Kysely<Database>, accountId: string, attachmentId: string): Promise<void> {
  const now = new Date()
  await db.insertInto('attachments').values({
    attachment_id: attachmentId,
    owner_account_id: accountId,
    kind: 'image',
    mime_type: 'image/png',
    original_filename: 'task-reference.png',
    byte_size: '128',
    checksum: null,
    storage_key: null,
    storage_provider: 'local',
    status: 'ready',
    width: null,
    height: null,
    duration_seconds: null,
    page_count: null,
    thumbnail_key: null,
    preview_key: null,
    metadata: {},
    attached_at: null,
    created_at: now,
    updated_at: now,
  }).execute()
}

async function installModuleForAccount(db: Kysely<Database>, accountId: string, fixture: ModuleFixture): Promise<void> {
  const installationId = `mp02-installation:${fixture.moduleId}:${accountId}`
  await db.insertInto('greenfield_extension_installations').values({
    installation_id: installationId,
    extension_version_id: fixture.extensionVersionId,
    account_id: accountId,
    status: 'enabled',
    config: {},
    created_at: new Date(),
    updated_at: new Date(),
  }).execute()
  await db.insertInto('greenfield_module_permission_reviews').values({
    review_id: `mp02-review:${fixture.moduleId}:${accountId}`,
    installation_id: installationId,
    release_id: fixture.releaseId,
    account_id: accountId,
    granted_permissions: jsonb(fixture.permissions),
    denied_permissions: jsonb([]),
    high_risk_increase: false,
    idempotency_key: `review:${fixture.moduleId}:${accountId}`,
    reviewed_at: new Date(),
  }).execute()
}

async function setGrantedPermissions(db: Kysely<Database>, fixture: ModuleFixture, permissions: string[]): Promise<void> {
  await db.updateTable('greenfield_module_permission_reviews')
    .set({granted_permissions: jsonb(permissions), reviewed_at: new Date()})
    .where('review_id', '=', fixture.reviewId)
    .execute()
}

async function mutationCount(db: Kysely<Database>, installationId: string, mutationId: string): Promise<number> {
  const result = await db.selectFrom('greenfield_module_record_mutations')
    .select(({fn}) => fn.countAll<number>().as('count'))
    .where('installation_id', '=', installationId)
    .where('mutation_id', '=', mutationId)
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

function moduleManifest(
  moduleId: string,
  collection: GreenfieldModuleCollectionDefinition,
  permissions: string[],
  version = '1.0.0',
): GreenfieldModuleManifestV1 {
  const manifest: GreenfieldModuleManifestV1 = {
    manifestVersion: 1,
    moduleId,
    name: moduleId,
    description: 'Synthetic MODULE-PLATFORM-02 fixture.',
    version,
    publisher: {publisherId: 'audit', displayName: 'Audit Fixtures'},
    source: {
      provider: 'github',
      repository: `modula-mod/${moduleId.replaceAll('.', '-')}`,
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'module.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['mp02-synthetic-fixture']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web', 'ios', 'android'],
    },
    permissions: permissions.map(permission => ({permission, reason: 'Synthetic generic record acceptance', risk: 'medium'})),
    contributions: {
      schemas: [{
        id: `${moduleId}.schemas.${collection.collection}`,
        title: collection.collection,
        schemaRef: collection.schemaRef,
        collection: collection.collection,
        defaultVisibility: 'private',
      }],
    },
    extensions: {},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  }
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}

function alphaCollection(): GreenfieldModuleCollectionDefinition {
  return {
    collection: 'tasks',
    schemaRef: 'schemas/audit-tasks.v1.schema.json',
    defaultVisibility: 'private',
    fields: [
      {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
      {fieldId: 'description', name: 'description', type: 'text', label: 'Description', required: true},
      {fieldId: 'status', name: 'status', type: 'singleSelect', label: 'Status', required: true, options: [
        {value: 'todo', label: 'To do'},
        {value: 'in-progress', label: 'In progress'},
        {value: 'done', label: 'Done'},
      ]},
      {fieldId: 'dueDate', name: 'dueDate', type: 'dateTime', label: 'Due date', required: true},
      {fieldId: 'link', name: 'link', type: 'recordReference', label: 'Linked record', required: false},
      {fieldId: 'tags', name: 'tags', type: 'tags', label: 'Tags', required: false},
      {fieldId: 'related', name: 'related', type: 'recordReference', label: 'Related records', required: false},
    ],
    searchableFields: ['title', 'description'],
    filterableFields: ['status', 'link', 'tags', 'related'],
    sortableFields: ['createdAt', 'updatedAt', 'title', 'dueDate'],
    referenceFields: ['link'],
    retentionPolicy: 'keepOnUninstall',
  }
}

function betaCollection(): GreenfieldModuleCollectionDefinition {
  return {
    collection: 'entity',
    schemaRef: 'schemas/audit-beta-entity.v1.schema.json',
    defaultVisibility: 'private',
    fields: [{fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true}],
    searchableFields: ['title'],
    filterableFields: [],
    sortableFields: ['createdAt', 'updatedAt', 'title'],
    referenceFields: [],
    retentionPolicy: 'keepOnUninstall',
  }
}

function temporalCollection(): GreenfieldModuleCollectionDefinition {
  return {
    collection: 'entries',
    schemaRef: 'schemas/audit-temporal-entries.v1.schema.json',
    defaultVisibility: 'private',
    fields: [
      {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
      {fieldId: 'note', name: 'note', type: 'text', label: 'Note', required: false},
      {fieldId: 'startsAt', name: 'startsAt', type: 'dateTime', label: 'Starts at', required: false},
      {fieldId: 'endsAt', name: 'endsAt', type: 'dateTime', label: 'Ends at', required: false},
      {fieldId: 'remindAt', name: 'remindAt', type: 'dateTime', label: 'Remind at', required: false},
      {fieldId: 'hiddenAt', name: 'hiddenAt', type: 'dateTime', label: 'Hidden at', required: false},
      {fieldId: 'day', name: 'day', type: 'date', label: 'Day', required: false},
      {fieldId: 'dayEnd', name: 'dayEnd', type: 'date', label: 'Day end', required: false},
    ],
    searchableFields: ['title'],
    filterableFields: ['note', 'startsAt', 'endsAt', 'remindAt', 'day', 'dayEnd'],
    sortableFields: ['createdAt', 'updatedAt', 'title', 'startsAt', 'day'],
    referenceFields: [],
    retentionPolicy: 'keepOnUninstall',
  }
}
