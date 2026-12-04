import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {GreenfieldMpsIngestService} from '../src/product-standard/ingest-service.js'
import {GreenfieldPluginHostService} from '../src/modules/plugin-host-service.js'
import {adapterManifest, configureRegistryTestEnv, evidenceFor, fixtureProduct, registerAccount, stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {authorizedReleaseServiceFromEnv} from './helpers/authorized-publication-fixture.js'
import {createDb as createWorkerDb, type ModulaWorkerDb} from '../../greenfield-worker/src/database.js'
import {loadConfig as loadWorkerConfig} from '../../greenfield-worker/src/config.js'
import {handleModuleInstall} from '../../greenfield-worker/src/modules/installation-handler.js'
import {handleModuleEnable} from '../../greenfield-worker/src/modules/enable-handler.js'
import {handleModuleDisable} from '../../greenfield-worker/src/modules/disable-handler.js'
import {handleModuleUninstall} from '../../greenfield-worker/src/modules/uninstall-handler.js'
import {handleFunctionInvoke} from '../../greenfield-worker/src/functions/invoke.js'
import {handlePluginHookDispatch} from '../../greenfield-worker/src/extensions/plugin-hook-dispatch.js'
import {handleModulePluginLifecycle} from '../../greenfield-worker/src/modules/plugin-lifecycle-handler.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)

const PLUGIN_ID = 'modula.plugin.hello-world'
const HOST_ID = `digital.modula.pluginhost-${suffix}`
const HOOK = 'record.afterWrite'
const FUNCTION_ID = `${PLUGIN_ID}.on-record-write`

const permission = (name: string) => ({permission: name, risk: 'medium', reason: `Fixture ${name}`})

function hostManifest() {
  return adapterManifest(HOST_ID, '1.0.0', {
    permissions: [permission('records.read')],
    contributions: {},
  })
}

function helloWorldManifest(version = '1.0.0', hostRange = '^1.0.0') {
  return adapterManifest(PLUGIN_ID, version, {
    permissions: [permission('records.read')],
    contributions: {
      functions: [
        {
          id: `${PLUGIN_ID}.functions.on-record-write`,
          title: 'On record write',
          functionId: 'on-record-write',
          version: '1.0.0',
          inputSchema: {type: 'object', properties: {collection: {type: 'string'}, recordId: {type: 'string'}}},
          outputSchema: {type: 'object', properties: {hook: {type: 'string'}}},
          requiredCapabilities: ['records.read'],
          executionMode: 'server',
          mutating: false,
          executionRequired: true,
        },
      ],
      interModuleActions: [
        {
          id: `${PLUGIN_ID}.actions.log-write`,
          title: 'Log write',
          actionId: 'log-write',
          version: '1.0.0',
          inputSchema: {type: 'object', properties: {collection: {type: 'string'}}},
          outputSchema: {type: 'object'},
          requiredCapabilities: ['records.read'],
          allowedSourceModules: [HOST_ID],
          execution: {kind: 'record.create', collection: 'plugin.hello-world.invocations'},
          mutating: true,
          executionRequired: true,
        },
      ],
      plugins: [
        {
          id: `${PLUGIN_ID}.plugin.hello-world`,
          title: 'Hello World',
          pluginId: PLUGIN_ID,
          lifecycle: ['install', 'enable', 'disable', 'configure', 'uninstall'],
          hooks: [{hook: HOOK, functionId: FUNCTION_ID}],
          executionRequired: false,
        },
      ],
    },
    extensionProduct: {
      version,
      kind: 'plugin',
      targets: [{productId: HOST_ID, versionRange: hostRange, requiredCapabilities: ['records.read'], requiredExtensionPoints: []}],
      extensionPoints: [],
      contributions: [],
      retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: PLUGIN_ID},
      graphPolicy: {maxDepth: 8, maxNodes: 128},
    },
  } as any)
}

describeIfDb('plugin system: hello-world reference plugin (D-PLUG-7)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let workerDb: ModulaWorkerDb
  let token = ''
  let accountId = ''
  let hostInstallationId = ''
  let pluginInstallationId = ''
  const hostService = () => new GreenfieldPluginHostService(db)
  const auth = () => ({authorization: `Bearer ${token}`})
  const workerConfig = () => loadWorkerConfig()

  async function publish(manifest: ReturnType<typeof adapterManifest>, version: string) {
    const service = authorizedReleaseServiceFromEnv(db, databaseUrl!)
    const pending = await service.importPendingReview(manifest as any, evidenceFor(manifest as any))
    await stageVerifiedRelease(db, pending.releaseId)
    const release = await service.publishRelease(manifest.moduleId, version)
    const product = fixtureProduct(manifest.moduleId, version)
    await new GreenfieldMpsIngestService(db).ingest({filename: 'modula.product.json', bytes: product.mpsBytes, releaseId: release.releaseId, frontend: product.frontend, schemas: product.schemas, assets: product.assets})
    return release
  }

  async function releaseIdFor(moduleId: string, version: string) {
    return (await db.selectFrom('greenfield_module_releases').select('release_id').where('module_id', '=', moduleId).where('version', '=', version).executeTakeFirstOrThrow()).release_id
  }

  async function installAndEnable(moduleId: string, version: string, approvedPermissions: string[]) {
    const install = await app.inject({method: 'POST', url: `/v1/modules/${moduleId}/install`, headers: {...auth(), 'idempotency-key': `install-${moduleId}-${suffix}`}, payload: {version, platform: 'ios', approvedPermissions}})
    expect(install.statusCode, install.body).toBe(202)
    const installationId = install.json().data.installationId as string
    const plan = await db.selectFrom('greenfield_module_install_plans').select('plan_id').where('installation_id', '=', installationId).executeTakeFirstOrThrow()
    const releaseId = await releaseIdFor(moduleId, version)
    await handleModuleInstall(workerDb, workerConfig(), {planId: plan.plan_id, installationId, releaseId, moduleId, accountId})
    const enable = await app.inject({method: 'POST', url: `/v1/modules/${moduleId}/enable`, headers: {...auth(), 'idempotency-key': `enable-${moduleId}-${suffix}`}})
    expect(enable.statusCode, enable.body).toBe(202)
    await handleModuleEnable(workerDb, workerConfig(), {installationId, releaseId, moduleId, accountId})
    return installationId
  }

  async function installationState(installationId: string) {
    const row = await db
      .selectFrom('greenfield_extension_installations')
      .leftJoin('greenfield_extension_runtime_projection', 'greenfield_extension_runtime_projection.installation_id', 'greenfield_extension_installations.installation_id')
      .select(['greenfield_extension_installations.status', 'greenfield_extension_runtime_projection.state as projectionState'])
      .where('greenfield_extension_installations.installation_id', '=', installationId)
      .executeTakeFirstOrThrow()
    return {status: row.status, projectionState: (row as {projectionState?: string | null}).projectionState ?? null}
  }

  async function hookSubscription(installationId: string) {
    return db
      .selectFrom('greenfield_extension_event_subscriptions')
      .select(['subscription_id', 'event_type', 'required_capability', 'status'])
      .where('installation_id', '=', installationId)
      .where('event_type', '=', HOOK)
      .executeTakeFirst()
  }

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!, '4069')
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    workerDb = createWorkerDb(databaseUrl!)
    await app.ready()
    const registered = await registerAccount(app, `plugin-${suffix}@example.com`, `pl${suffix}`, db)
    token = registered.token
    accountId = registered.accountId
    // D-PLUG-7 names the reference plugin modula.plugin.hello-world; `modula.*`
    // is a reserved namespace, so the test DB pre-authorizes the modula.plugin
    // namespace for the first-party publisher `modula` (the same fixture the
    // authorized-publication helper seeds for digital.modula). In production
    // this is registry policy, not a manifest claim.
    await db.insertInto('greenfield_publisher_namespaces').values({
      namespace: 'modula.plugin', publisher_id: 'modula',
      verification_method: 'disposable-authority-separated-test',
      verification_evidence: {fixture: 'plugin-system', productionApproval: false},
      verified_at: new Date(), revoked_at: null, created_at: new Date(),
    }).onConflict(oc => oc.column('namespace').doNothing()).execute()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await workerDb?.destroy()
  })

  it('rejects a plugin whose host has no published release', async () => {
    const service = authorizedReleaseServiceFromEnv(db, databaseUrl!)
    await expect(service.importPendingReview(helloWorldManifest(), evidenceFor(helloWorldManifest()))).rejects.toThrow(/no published release/)
  })

  it('publishes the fixture host, then the hello-world plugin', async () => {
    const host = await publish(hostManifest(), '1.0.0')
    expect(host.releaseState).toBe('published')
    const plugin = await publish(helloWorldManifest(), '1.0.0')
    expect(plugin.releaseState).toBe('published')
    const target = await db.selectFrom('greenfield_extension_targets').select(['target_product_id', 'version_range']).where('release_id', '=', plugin.releaseId).executeTakeFirstOrThrow()
    expect(target).toMatchObject({target_product_id: HOST_ID, version_range: '^1.0.0'})
  })

  it('rejects a plugin with an unsatisfiable host range', async () => {
    const service = authorizedReleaseServiceFromEnv(db, databaseUrl!)
    // Fresh manifest at 1.0.1 so its stored integrity checksum matches the
    // mutated target range (mutating a built manifest breaks evidenceFor).
    const manifest = helloWorldManifest('1.0.1', '^2.0.0')
    await expect(service.importPendingReview(manifest, evidenceFor(manifest))).rejects.toThrow(/does not satisfy|No published version/)
  })

  it('refuses to install the plugin before its host', async () => {
    const install = await app.inject({method: 'POST', url: `/v1/modules/${PLUGIN_ID}/install`, headers: {...auth(), 'idempotency-key': `install-plugin-first-${suffix}`}, payload: {version: '1.0.0', platform: 'ios', approvedPermissions: ['records.read']}})
    expect([400, 409]).toContain(install.statusCode)
    expect(install.body).toMatch(/DEPENDENCY_UNAVAILABLE|not installed|Target|PLUGIN_HOST/)
  })

  it('installs and enables host then plugin, materializing hook subscriptions', async () => {
    hostInstallationId = await installAndEnable(HOST_ID, '1.0.0', ['records.read'])
    expect(await installationState(hostInstallationId)).toEqual({status: 'enabled', projectionState: 'ENABLED'})
    pluginInstallationId = await installAndEnable(PLUGIN_ID, '1.0.0', ['records.read'])
    expect(await installationState(pluginInstallationId)).toEqual({status: 'enabled', projectionState: 'ENABLED'})
    const edge = await db
      .selectFrom('greenfield_extension_installation_edges')
      .select(['source_product_id', 'target_product_id', 'state'])
      .where('source_installation_id', '=', pluginInstallationId)
      .executeTakeFirstOrThrow()
    expect(edge).toMatchObject({source_product_id: PLUGIN_ID, target_product_id: HOST_ID, state: 'enabled'})
    const subscription = await hookSubscription(pluginInstallationId)
    expect(subscription).toMatchObject({event_type: HOOK, required_capability: 'records.read', status: 'enabled'})
    const grant = await db
      .selectFrom('greenfield_extension_capability_grants')
      .select('state')
      .where('consumer_installation_id', '=', pluginInstallationId)
      .where('capability', '=', 'records.read')
      .executeTakeFirstOrThrow()
    expect(grant.state).toBe('granted')
    const pluginRow = await db.selectFrom('greenfield_plugins').select(['plugin_id', 'manifest']).where('plugin_id', '=', PLUGIN_ID).executeTakeFirstOrThrow()
    expect((pluginRow.manifest as any).hooks).toEqual([{hook: HOOK, functionId: FUNCTION_ID}])
  })

  it('lists the plugin for its host with lifecycle state', async () => {
    const plugins = await hostService().listPluginsForHost(accountId, HOST_ID)
    expect(plugins).toHaveLength(1)
    expect(plugins[0]).toMatchObject({pluginId: PLUGIN_ID, version: '1.0.0', status: 'enabled', projectionState: 'ENABLED', hostVersionRange: '^1.0.0'})
    expect(plugins[0].hooks).toEqual([{hook: HOOK, functionId: FUNCTION_ID}])
    expect(plugins[0].lifecycle).toEqual(['install', 'enable', 'disable', 'configure', 'uninstall'])
  })

  it('shows the plugin on GET /v1/plugins with host binding', async () => {
    const anonymous = await app.inject({method: 'GET', url: '/v1/plugins'})
    expect(anonymous.statusCode).toBe(200)
    const row = anonymous.json().data.find((item: any) => item.plugin_id === PLUGIN_ID)
    expect(row).toMatchObject({host: {productId: HOST_ID, versionRange: '^1.0.0'}, hooks: [{hook: HOOK, functionId: FUNCTION_ID}]})
    expect(row.installation).toBeNull()
    const authed = await app.inject({method: 'GET', url: '/v1/plugins', headers: auth()})
    expect(authed.statusCode).toBe(200)
    const own = authed.json().data.find((item: any) => item.plugin_id === PLUGIN_ID)
    expect(own.installation).toMatchObject({installationId: pluginInstallationId, status: 'enabled', projectionState: 'ENABLED'})
  })

  it('dispatches record.afterWrite through the governed function path', async () => {
    const result = await hostService().dispatchHook(accountId, HOST_ID, HOOK, {eventId: `evt-${suffix}`, collection: 'note', recordId: 'r-1'})
    expect(result.skipped).toEqual([])
    expect(result.dispatched).toHaveLength(1)
    expect(result.dispatched[0]).toMatchObject({pluginId: PLUGIN_ID, installationId: pluginInstallationId})
    const job = await db
      .selectFrom('background_jobs')
      .select(['id', 'job_type', 'payload'])
      .where('job_type', '=', 'plugin.hook')
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    await handlePluginHookDispatch(workerDb, 'plugin.hook', {...(job.payload as any), backgroundJobId: job.id})
    const fnJob = await db.selectFrom('greenfield_function_jobs').select(['job_id', 'function_id', 'status']).where('function_id', '=', 'on-record-write').executeTakeFirstOrThrow()
    expect(fnJob.status).toBe('queued')
    await handleFunctionInvoke(workerDb, {jobId: fnJob.job_id, functionId: 'on-record-write', input: {hook: HOOK, pluginId: PLUGIN_ID, functionId: FUNCTION_ID, eventId: `evt-${suffix}`, collection: 'note', recordId: 'r-1'}})
    const done = await db.selectFrom('greenfield_function_jobs').select(['status', 'output']).where('job_id', '=', fnJob.job_id).executeTakeFirstOrThrow()
    expect(done.status).toBe('completed')
    expect(done.output).toMatchObject({label: 'HelloWorld', hook: HOOK, collection: 'note', recordId: 'r-1'})
    const failures = await db.selectFrom('greenfield_extension_failures').select('failure_id').where('extension_id', '=', PLUGIN_ID).execute()
    expect(failures).toEqual([])
  })

  it('drives the module.plugin lifecycle jobs for the plugin', async () => {
    const requested = await hostService().requestPluginLifecycle(accountId, PLUGIN_ID, 'disable')
    expect(requested.installationId).toBe(pluginInstallationId)
    const outbox = await db.selectFrom('outbox_events').select(['event_type', 'payload']).where('event_type', '=', 'module.plugin.disable').orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    await handleModulePluginLifecycle(workerDb, loadWorkerConfig(), {...(outbox.payload as any), jobType: 'module.plugin.disable'})
    expect(await installationState(pluginInstallationId)).toEqual({status: 'disabled', projectionState: 'DISABLED'})
    expect((await hookSubscription(pluginInstallationId))?.status).toBe('disabled')
    const skipped = await hostService().dispatchHook(accountId, HOST_ID, HOOK, {eventId: `evt-skip-${suffix}`, collection: 'note', recordId: 'r-2'})
    expect(skipped.dispatched).toEqual([])
    expect(skipped.skipped).toHaveLength(1)
    await hostService().requestPluginLifecycle(accountId, PLUGIN_ID, 'enable')
    const enableOutbox = await db.selectFrom('outbox_events').select('payload').where('event_type', '=', 'module.plugin.enable').orderBy('created_at', 'desc').executeTakeFirstOrThrow()
    await handleModulePluginLifecycle(workerDb, loadWorkerConfig(), {...(enableOutbox.payload as any), jobType: 'module.plugin.enable'})
    expect(await installationState(pluginInstallationId)).toEqual({status: 'enabled', projectionState: 'ENABLED'})
    expect((await hookSubscription(pluginInstallationId))?.status).toBe('enabled')
  })

  it('disabling the host disables the plugin and blocks its enable; re-enabling restores it', async () => {
    const disable = await app.inject({method: 'POST', url: `/v1/modules/${HOST_ID}/disable`, headers: {...auth(), 'idempotency-key': `disable-host-${suffix}`}})
    expect(disable.statusCode, disable.body).toBe(202)
    await handleModuleDisable(workerDb, {installationId: hostInstallationId, accountId, moduleId: HOST_ID})
    expect(await installationState(hostInstallationId)).toEqual({status: 'disabled', projectionState: 'DISABLED'})
    expect(await installationState(pluginInstallationId)).toEqual({status: 'disabled', projectionState: 'DISABLED'})
    expect((await hookSubscription(pluginInstallationId))?.status).toBe('disabled')
    const blocked = await app.inject({method: 'POST', url: `/v1/modules/${PLUGIN_ID}/enable`, headers: {...auth(), 'idempotency-key': `enable-plugin-blocked-${suffix}`}})
    expect(blocked.statusCode).toBe(409)
    expect(blocked.body).toMatch(/PLUGIN_HOST_NOT_ENABLED|not enabled/)
    const enable = await app.inject({method: 'POST', url: `/v1/modules/${HOST_ID}/enable`, headers: {...auth(), 'idempotency-key': `enable-host-${suffix}`}})
    expect(enable.statusCode, enable.body).toBe(202)
    await handleModuleEnable(workerDb, workerConfig(), {installationId: hostInstallationId, releaseId: await releaseIdFor(HOST_ID, '1.0.0'), moduleId: HOST_ID, accountId})
    expect(await installationState(hostInstallationId)).toEqual({status: 'enabled', projectionState: 'ENABLED'})
    expect(await installationState(pluginInstallationId)).toEqual({status: 'enabled', projectionState: 'ENABLED'})
    expect((await hookSubscription(pluginInstallationId))?.status).toBe('enabled')
  })

  it('uninstalling the host uninstalls the plugin', async () => {
    const uninstall = await app.inject({method: 'DELETE', url: `/v1/modules/${HOST_ID}/install`, headers: {...auth(), 'idempotency-key': `uninstall-host-${suffix}`}, payload: {choice: 'keepData', removeDependants: true}})
    expect(uninstall.statusCode, uninstall.body).toBe(202)
    await handleModuleUninstall(workerDb, {installationId: hostInstallationId, moduleId: HOST_ID})
    expect(await installationState(hostInstallationId)).toEqual({status: 'removed', projectionState: 'NOT_INSTALLED'})
    expect(await installationState(pluginInstallationId)).toEqual({status: 'removed', projectionState: 'NOT_INSTALLED'})
    expect((await hookSubscription(pluginInstallationId))?.status).toBe('removed')
    expect(await hostService().listPluginsForHost(accountId, HOST_ID)).toEqual([])
  })
})
