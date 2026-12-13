/**
 * Export-then-delete must be real or fail closed (downloadable Modula,
 * 2026-12-13). Before this fix the worker retained the records, wrote a
 * retention row with export_id null and completed_at set, and exported
 * nothing.
 *
 * Disposable database only (MODULA_TEST_DATABASE_URL). Rows are seeded
 * directly for an account, a draft extension version, an installation and
 * module records: this suite exercises the uninstall export and worker
 * deletion contract, not registry trust, and creates no release.
 */
import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {acknowledgeModuleUninstallExport, createModuleUninstallExport, MODULE_UNINSTALL_EXPORT_RECORD_LIMIT} from '../src/modules/uninstall-service.js'
import {createDb as createWorkerDb, type ModulaWorkerDb} from '../../greenfield-worker/src/database.js'
import {handleModuleUninstall} from '../../greenfield-worker/src/modules/uninstall-handler.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)

describeIfDb('module exportThenDelete: real export, verified before deletion', () => {
  let db: ReturnType<typeof createDb>
  let workerDb: ModulaWorkerDb
  const accountId = `export-delete-account-${suffix}`
  let n = 0

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    workerDb = createWorkerDb(databaseUrl!)
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId, primary_handle: `exportdelete${suffix}`, status: 'active',
      created_at: new Date(), updated_at: new Date(),
    } as any).execute()
  })

  afterAll(async () => {
    await db?.destroy()
    await workerDb?.destroy()
  })

  async function seedInstallation(recordCount: number) {
    const id = ++n
    const moduleId = `test.modula.export-delete-${suffix}-${id}`
    const extensionId = `extension:${moduleId}`
    const versionId = `${moduleId}@1.0.0`
    const installationId = `installation:${moduleId}:${suffix}`
    const now = new Date()
    await db.insertInto('greenfield_extensions').values({
      extension_id: extensionId, slug: moduleId, publisher_account_id: null, status: 'draft',
      created_at: now, updated_at: now,
    } as any).execute()
    await db.insertInto('greenfield_extension_versions').values({
      extension_version_id: versionId, extension_id: extensionId, version: '1.0.0',
      manifest: {}, status: 'draft', created_at: now,
    } as any).execute()
    await db.insertInto('greenfield_extension_installations').values({
      installation_id: installationId, extension_version_id: versionId, account_id: accountId,
      status: 'uninstalling', config: {}, created_at: now, updated_at: now,
    } as any).execute()
    for (let i = 0; i < recordCount; i++) {
      await db.insertInto('greenfield_module_records').values({
        record_id: `record-${suffix}-${id}-${i}`, account_id: accountId, module_id: moduleId,
        installation_id: installationId, collection: 'note', schema_ref: 'schemas/note.json',
        visibility: 'private', data: {title: `Note ${i}`}, search_text: '', folder_ref: null,
        source_uri: null, retained_after_uninstall: false, revision: 1,
        created_at: now, updated_at: now, deleted_at: null,
      } as any).execute()
    }
    return {moduleId, installationId}
  }

  const liveRecords = async (moduleId: string) => db.selectFrom('greenfield_module_records')
    .selectAll().where('account_id', '=', accountId).where('module_id', '=', moduleId)
    .where('deleted_at', 'is', null).execute()
  const retention = async (installationId: string) => db.selectFrom('greenfield_module_data_retention')
    .selectAll().where('installation_id', '=', installationId).execute()
  const acknowledge = (exportId: string, moduleId: string, installationId: string) =>
    acknowledgeModuleUninstallExport(db, {exportId, accountId, moduleId, installationId})
  const status = async (installationId: string) => (await db.selectFrom('greenfield_extension_installations')
    .select('status').where('installation_id', '=', installationId).executeTakeFirstOrThrow()).status

  it('exports the records inline, then the worker deletes them and records the export id', async () => {
    const {moduleId, installationId} = await seedInstallation(3)
    const exportId = randomUUID()
    const moduleExport = await createModuleUninstallExport(db, {
      exportId, accountId, moduleId, installationId, version: '1.0.0',
    })
    expect(moduleExport.manifest).toMatchObject({moduleId, recordCount: 3, truncated: false})
    const parsed = JSON.parse(moduleExport.body)
    expect(parsed.records.map((r: any) => r.data.title)).toEqual(['Note 0', 'Note 1', 'Note 2'])
    expect(moduleExport.manifest).toMatchObject({purpose: 'uninstall', scope: 'records-only', acknowledgementRequired: true})
    expect(moduleExport.manifest.recordSetHash).toMatch(/^[0-9a-f]{64}$/)
    // Export alone enqueues/deletes nothing: records live until acknowledged.
    expect(await liveRecords(moduleId)).toHaveLength(3)
    await acknowledge(exportId, moduleId, installationId)

    await handleModuleUninstall(workerDb, {installationId, moduleId, dataRetentionChoice: 'exportThenDelete', exportId})

    expect(await liveRecords(moduleId)).toEqual([])
    expect(await status(installationId)).toBe('removed')
    const rows = await retention(installationId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({choice: 'exportThenDelete', record_count: 3, export_id: exportId})
    expect(rows[0].completed_at).not.toBeNull()
  })

  it('refuses to delete when no exportId is supplied, and writes no completed retention', async () => {
    const {moduleId, installationId} = await seedInstallation(2)
    await expect(handleModuleUninstall(workerDb, {installationId, moduleId, dataRetentionChoice: 'exportThenDelete'}))
      .rejects.toThrow(/no exportId/)
    expect(await liveRecords(moduleId)).toHaveLength(2)
    expect(await retention(installationId)).toEqual([])
    expect(await status(installationId)).toBe('uninstalling')
  })

  it('refuses to delete for a missing or foreign export job', async () => {
    const {moduleId, installationId} = await seedInstallation(1)
    await expect(handleModuleUninstall(workerDb, {
      installationId, moduleId, dataRetentionChoice: 'exportThenDelete', exportId: randomUUID(),
    })).rejects.toThrow(/missing or not completed/)
    expect(await liveRecords(moduleId)).toHaveLength(1)
    expect(await retention(installationId)).toEqual([])
  })

  it('refuses to delete records created after the export', async () => {
    const {moduleId, installationId} = await seedInstallation(1)
    const exportId = randomUUID()
    await createModuleUninstallExport(db, {exportId, accountId, moduleId, installationId, version: '1.0.0'})
    await acknowledge(exportId, moduleId, installationId)
    const now = new Date()
    await db.insertInto('greenfield_module_records').values({
      record_id: `record-${suffix}-late-${n}`, account_id: accountId, module_id: moduleId,
      installation_id: installationId, collection: 'note', schema_ref: 'schemas/note.json',
      visibility: 'private', data: {title: 'Late'}, search_text: '', folder_ref: null,
      source_uri: null, retained_after_uninstall: false, revision: 1,
      created_at: now, updated_at: now, deleted_at: null,
    } as any).execute()
    await expect(handleModuleUninstall(workerDb, {
      installationId, moduleId, dataRetentionChoice: 'exportThenDelete', exportId,
    })).rejects.toThrow(/changed after/)
    expect(await liveRecords(moduleId)).toHaveLength(2)
    expect(await retention(installationId)).toEqual([])
  })

  it('keepData still retains records with no export', async () => {
    const {moduleId, installationId} = await seedInstallation(2)
    await handleModuleUninstall(workerDb, {installationId, moduleId, dataRetentionChoice: 'keepData'})
    const rows = await liveRecords(moduleId)
    expect(rows).toHaveLength(2)
    expect(rows.every(r => r.retained_after_uninstall)).toBe(true)
    expect((await retention(installationId))[0]).toMatchObject({choice: 'keepData', export_id: null})
  })

  it('fails closed over the export record limit instead of truncating', async () => {
    const {moduleId, installationId} = await seedInstallation(0)
    const now = new Date()
    const values = Array.from({length: MODULE_UNINSTALL_EXPORT_RECORD_LIMIT + 1}, (_, i) => ({
      record_id: `record-${suffix}-bulk-${i}`, account_id: accountId, module_id: moduleId,
      installation_id: installationId, collection: 'note', schema_ref: 'schemas/note.json',
      visibility: 'private', data: {title: `Bulk ${i}`}, search_text: '', folder_ref: null,
      source_uri: null, retained_after_uninstall: false, revision: 1,
      created_at: now, updated_at: now, deleted_at: null,
    }))
    for (let i = 0; i < values.length; i += 200) {
      await db.insertInto('greenfield_module_records').values(values.slice(i, i + 200) as any).execute()
    }
    const exportId = randomUUID()
    await expect(createModuleUninstallExport(db, {exportId, accountId, moduleId, installationId, version: '1.0.0'}))
      .rejects.toThrow(/limited to/)
    expect(await db.selectFrom('greenfield_module_export_jobs').selectAll()
      .where('export_id', '=', exportId).execute()).toEqual([])
  })

  it('refuses to delete an export the client never acknowledged as saved', async () => {
    const {moduleId, installationId} = await seedInstallation(2)
    const exportId = randomUUID()
    await createModuleUninstallExport(db, {exportId, accountId, moduleId, installationId, version: '1.0.0'})
    await expect(handleModuleUninstall(workerDb, {
      installationId, moduleId, dataRetentionChoice: 'exportThenDelete', exportId,
    })).rejects.toThrow(/never acknowledged/)
    expect(await liveRecords(moduleId)).toHaveLength(2)
    expect(await retention(installationId)).toEqual([])
    expect(await status(installationId)).toBe('uninstalling')
  })

  it('refuses a same-count in-place update after acknowledgement (hash, not count)', async () => {
    const {moduleId, installationId} = await seedInstallation(2)
    const exportId = randomUUID()
    await createModuleUninstallExport(db, {exportId, accountId, moduleId, installationId, version: '1.0.0'})
    await acknowledge(exportId, moduleId, installationId)
    const [row] = await liveRecords(moduleId)
    await db.updateTable('greenfield_module_records')
      .set({data: {title: 'Edited after export'}, revision: row.revision + 1, updated_at: new Date()} as any)
      .where('record_id', '=', row.record_id).execute()
    await expect(handleModuleUninstall(workerDb, {
      installationId, moduleId, dataRetentionChoice: 'exportThenDelete', exportId,
    })).rejects.toThrow(/changed after/)
    expect(await liveRecords(moduleId)).toHaveLength(2)
    expect(await retention(installationId)).toEqual([])
  })

  it('acknowledgement itself fails closed when records changed after the export', async () => {
    const {moduleId, installationId} = await seedInstallation(1)
    const exportId = randomUUID()
    await createModuleUninstallExport(db, {exportId, accountId, moduleId, installationId, version: '1.0.0'})
    const [row] = await liveRecords(moduleId)
    await db.updateTable('greenfield_module_records')
      .set({data: {title: 'Edited'}, revision: row.revision + 1, updated_at: new Date()} as any)
      .where('record_id', '=', row.record_id).execute()
    await expect(acknowledge(exportId, moduleId, installationId)).rejects.toThrow(/changed after/)
    const job = await db.selectFrom('greenfield_module_export_jobs').selectAll()
      .where('export_id', '=', exportId).executeTakeFirstOrThrow()
    expect((job.manifest as any).acknowledgedAt).toBeUndefined()
    // A fresh export of the current records can still be acknowledged.
    const retryId = randomUUID()
    await createModuleUninstallExport(db, {exportId: retryId, accountId, moduleId, installationId, version: '1.0.0'})
    await expect(acknowledge(retryId, moduleId, installationId)).resolves.toBe(retryId)
    await expect(acknowledge(retryId, moduleId, installationId)).rejects.toThrow(/already acknowledged/)
  })
})
