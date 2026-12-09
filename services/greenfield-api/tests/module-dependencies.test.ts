/**
 * Module dependencies — server piece (DESIGN module-dependencies §3/§6/§7/§9).
 *
 * DB-backed suite on a disposable Postgres (MODULA_TEST_DATABASE_URL;
 * describe.skip without it), following the phase7e pattern: full server
 * via createServer, releases seeded through the real code paths
 * (importPendingReview -> stageVerifiedRelease -> publishRelease), and
 * worker lifecycle handlers invoked directly with the queued payloads.
 *
 * The three Builder releases are fixtures mirroring the real modules'
 * declarations (digital.modula.builder 1.0.0 <- builder-account 1.0.0 <-
 * builder-onboarding 1.0.0, ranges >=1.0.0 <2.0.0); the modules are NOT
 * published in production, so the chain exists only in this disposable DB.
 */
import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  createDefaultModuleSectionVersions,
  manifestChecksum,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {stageVerifiedRelease} from './helpers/registry-fixtures.js'
import {authorizedReleaseServiceFromEnv} from './helpers/authorized-publication-fixture.js'
import {createDb as createWorkerDb, type ModulaWorkerDb} from '../../greenfield-worker/src/database.js'
import {loadConfig as loadWorkerConfig} from '../../greenfield-worker/src/config.js'
import {handleModuleInstall} from '../../greenfield-worker/src/modules/installation-handler.js'
import {handleModuleEnable} from '../../greenfield-worker/src/modules/enable-handler.js'
import {handleModuleDisable} from '../../greenfield-worker/src/modules/disable-handler.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const BUILDER = 'digital.modula.builder'
const BUILDER_ACCOUNT = 'digital.modula.builder-account'
const BUILDER_ONBOARDING = 'digital.modula.builder-onboarding'
const RANGE_1X = '>=1.0.0 <2.0.0'

describeIfDb('Module dependencies (server): resolution, guards, closure install, read routes, Forge check', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let workerDb: ModulaWorkerDb
  const suffix = randomUUID().slice(0, 8)
  const absentId = `digital.modula.deps-absent-${suffix}`
  const versionDepId = `digital.modula.deps-version-${suffix}`
  const consumerHighId = `digital.modula.deps-consumer-high-${suffix}`
  const consumerOutId = `digital.modula.deps-consumer-out-${suffix}`
  const consumerMissingId = `digital.modula.deps-consumer-missing-${suffix}`
  const cycleAId = `digital.modula.deps-cycle-a-${suffix}`
  const cycleBId = `digital.modula.deps-cycle-b-${suffix}`
  const optConsumerId = `digital.modula.deps-opt-consumer-${suffix}`

  let accountA: {accountId: string; token: string}
  let accountB: {accountId: string; token: string}
  let accountC: {accountId: string; token: string}

  beforeAll(async () => {
    configureTestEnv()
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    workerDb = createWorkerDb(databaseUrl!)
    await db.deleteFrom('greenfield_auth_rate_limits').where('purpose', '=', 'email_verification').execute()
    await app.ready()

    accountA = await registerAccount(`deps-a-${suffix}@example.com`, `depsa${suffix}`.slice(0, 20))
    accountB = await registerAccount(`deps-b-${suffix}@example.com`, `depsb${suffix}`.slice(0, 20))
    accountC = await registerAccount(`deps-c-${suffix}@example.com`, `depsc${suffix}`.slice(0, 20))

    // The Builder chain (fixtures mirroring the real module manifests).
    await ensurePublishedRelease(fixtureManifest(BUILDER, '1.0.0'))
    await ensurePublishedRelease(fixtureManifest(BUILDER_ACCOUNT, '1.0.0', [{moduleId: BUILDER, versionRange: RANGE_1X, optional: false, reason: 'Builder Account requires the Builder module'}]))
    await ensurePublishedRelease(fixtureManifest(BUILDER_ONBOARDING, '1.0.0', [{moduleId: BUILDER_ACCOUNT, versionRange: RANGE_1X, optional: false, reason: 'Builder Onboarding requires Builder Account'}]))
    // Version-choice fixtures.
    await ensurePublishedRelease(fixtureManifest(versionDepId, '1.9.0'))
    await ensurePublishedRelease(fixtureManifest(versionDepId, '1.10.0'))
    await ensurePublishedRelease(fixtureManifest(versionDepId, '2.0.0'))
    await ensurePublishedRelease(fixtureManifest(consumerHighId, '1.0.0', [{moduleId: versionDepId, versionRange: '^1.0.0', optional: false}]))
    await ensurePublishedRelease(fixtureManifest(consumerOutId, '1.0.0', [{moduleId: versionDepId, versionRange: '^3.0.0', optional: false}]))
    await ensurePublishedRelease(fixtureManifest(consumerMissingId, '1.0.0', [{moduleId: absentId, versionRange: '^1.0.0', optional: false}]))
    // Seeded cycle in the published graph.
    await ensurePublishedRelease(fixtureManifest(cycleAId, '1.0.0', [{moduleId: cycleBId, versionRange: '^1.0.0', optional: false}]))
    await ensurePublishedRelease(fixtureManifest(cycleBId, '1.0.0', [{moduleId: cycleAId, versionRange: '^1.0.0', optional: false}]))
    // Optional dependant of Builder (must never block its disable).
    await ensurePublishedRelease(fixtureManifest(optConsumerId, '1.0.0', [{moduleId: BUILDER, versionRange: RANGE_1X, optional: true, reason: 'Optional Builder integration'}]))
  })

  afterAll(async () => {
    await app?.close()
    await workerDb?.destroy()
    await db?.destroy()
  })

  it('resolves the Builder chain for a fresh account in topological order', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/v1/modules/${BUILDER_ONBOARDING}/dependency-resolution`,
      headers: {authorization: `Bearer ${accountC.token}`},
    })
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.moduleId).toBe(BUILDER_ONBOARDING)
    expect(data.version).toBe('1.0.0')
    expect(data.installable).toBe(true)
    expect(data.errors).toEqual([])
    expect(data.dependencies).toEqual([{
      moduleId: BUILDER_ACCOUNT,
      versionRange: RANGE_1X,
      kind: 'required',
      resolvedVersion: '1.0.0',
      state: 'notInstalled',
      blocking: true,
    }])
    expect(data.installOrder.map((entry: any) => entry.moduleId)).toEqual([BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING])
    expect(data.tree.moduleId).toBe(BUILDER_ONBOARDING)
    expect(data.tree.children[0].moduleId).toBe(BUILDER_ACCOUNT)
    expect(data.tree.children[0].children[0].moduleId).toBe(BUILDER)
  })

  it('registry listing carries the declared dependencies of the latest published release', async () => {
    const response = await app.inject({method: 'GET', url: `/v1/registry/modules/${BUILDER_ONBOARDING}`})
    expect(response.statusCode).toBe(200)
    expect(response.json().data.dependencies).toEqual([{
      moduleId: BUILDER_ACCOUNT,
      versionRange: RANGE_1X,
      optional: false,
      resolvedVersion: '1.0.0',
    }])
    const root = await app.inject({method: 'GET', url: `/v1/registry/modules/${BUILDER}`})
    expect(root.json().data.dependencies).toEqual([])
  })

  it('resolves the highest satisfying version; an out-of-range requirement is unavailable', async () => {
    const high = await app.inject({
      method: 'GET',
      url: `/v1/modules/${consumerHighId}/dependency-resolution`,
      headers: {authorization: `Bearer ${accountC.token}`},
    })
    expect(high.statusCode).toBe(200)
    expect(high.json().data.dependencies[0]).toMatchObject({moduleId: versionDepId, resolvedVersion: '1.10.0', state: 'notInstalled'})
    expect(high.json().data.installable).toBe(true)

    const out = await app.inject({
      method: 'GET',
      url: `/v1/modules/${consumerOutId}/dependency-resolution`,
      headers: {authorization: `Bearer ${accountC.token}`},
    })
    expect(out.statusCode).toBe(200)
    expect(out.json().data.dependencies[0]).toMatchObject({moduleId: versionDepId, resolvedVersion: null, state: 'unavailable'})
    expect(out.json().data.installable).toBe(false)
  })

  it('fails closed on a seeded cycle, naming the cycle path', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/v1/modules/${cycleAId}/dependency-resolution`,
      headers: {authorization: `Bearer ${accountC.token}`},
    })
    expect(response.statusCode).toBe(200)
    const data = response.json().data
    expect(data.installable).toBe(false)
    const cycleError = data.errors.find((error: string) => error.startsWith('DEPENDENCY_CYCLE'))
    expect(cycleError).toBeTruthy()
    expect(cycleError).toContain(`${cycleAId} -> ${cycleBId} -> ${cycleAId}`)
  })

  it('installing the chain root leaves every required dependency installed and enabled', async () => {
    const install = await app.inject({
      method: 'POST',
      url: `/v1/modules/${BUILDER_ONBOARDING}/install`,
      headers: {authorization: `Bearer ${accountB.token}`, 'idempotency-key': `deps-install-b-${suffix}`},
      payload: {},
    })
    expect(install.statusCode).toBe(202)

    const installations = await chainInstallations(accountB.accountId)
    expect(installations.map(row => row.module_id).sort()).toEqual([BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING].sort())
    expect(installations.every(row => row.status === 'installing')).toBe(true)

    // The install arranged enablement for the whole closure: one
    // module.enable outbox event per member.
    const enableEvents = await db.selectFrom('outbox_events').select(['payload'])
      .where('event_type', '=', 'module.enable').execute()
    const closureEvents = enableEvents.filter(event => (event.payload as any)?.accountId === accountB.accountId && (event.payload as any)?.closureAutoEnable === true)
    expect(closureEvents.map(event => (event.payload as any).moduleId).sort()).toEqual([BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING].sort())

    // Installs were applied in topological order (dependencies first):
    // lifecycle event ids are UUIDv7, so their order is creation order.
    const lifecycle = await db.selectFrom('greenfield_extension_lifecycle_events')
      .select(['event_id', 'extension_id'])
      .where('account_id', '=', accountB.accountId)
      .where('event', '=', 'module.install.requested')
      .orderBy('event_id', 'asc')
      .execute()
    expect(lifecycle.map(row => row.extension_id)).toEqual([BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING])

    await drainChainLifecycle(accountB.accountId)
    const after = await chainInstallations(accountB.accountId)
    expect(after.map(row => [row.module_id, row.status])).toEqual(expect.arrayContaining([
      [BUILDER, 'enabled'],
      [BUILDER_ACCOUNT, 'enabled'],
      [BUILDER_ONBOARDING, 'enabled'],
    ]))
  })

  it('reports satisfied dependencies and an empty install order once the chain is installed', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/v1/modules/${BUILDER_ONBOARDING}/dependency-resolution`,
      headers: {authorization: `Bearer ${accountB.token}`},
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.dependencies[0]).toMatchObject({moduleId: BUILDER_ACCOUNT, state: 'satisfied', blocking: false})
    expect(response.json().data.installOrder).toEqual([])
    expect(response.json().data.installable).toBe(true)
  })

  it('disable guard blocks on enabled dependants; enable guard names the disabled dependency', async () => {
    await installChainRoot(accountA, `deps-install-a-${suffix}`)
    await drainChainLifecycle(accountA.accountId)

    // Disabling Builder while Account + Onboarding are enabled: blocked,
    // dependants in reverse topological order (disable Onboarding first).
    const blocked = await app.inject({
      method: 'POST',
      url: `/v1/modules/${BUILDER}/disable`,
      headers: {authorization: `Bearer ${accountA.token}`, 'idempotency-key': `deps-disable-blocked-${suffix}`},
      payload: {},
    })
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.code).toBe('DEPENDENCY_BLOCKED')
    expect(blocked.json().error.details.dependants.map((entry: any) => entry.moduleId)).toEqual([BUILDER_ONBOARDING, BUILDER_ACCOUNT])
    expect(blocked.json().error.details.dependants[0].versionRange).toBe(RANGE_1X)

    // Disable in the dependants' order: Onboarding, then Account.
    await disableViaApi(accountA, BUILDER_ONBOARDING, `deps-disable-onb-${suffix}`)
    await disableViaApi(accountA, BUILDER_ACCOUNT, `deps-disable-acc-${suffix}`)

    // Enabling Onboarding while Account is installed but disabled fails
    // closed, naming Account with its state.
    const unsatisfied = await app.inject({
      method: 'POST',
      url: `/v1/modules/${BUILDER_ONBOARDING}/enable`,
      headers: {authorization: `Bearer ${accountA.token}`, 'idempotency-key': `deps-enable-onb-${suffix}`},
      payload: {},
    })
    expect(unsatisfied.statusCode).toBe(409)
    expect(unsatisfied.json().error.code).toBe('DEPENDENCY_UNSATISFIED')
    expect(unsatisfied.json().error.details.missing).toEqual([{moduleId: BUILDER_ACCOUNT, versionRange: RANGE_1X, state: 'installedDisabled'}])

    // Disabled dependants do not block: Builder can now be disabled.
    await disableViaApi(accountA, BUILDER, `deps-disable-builder-${suffix}`)

    // Optional dependants never block: re-enable Builder, install + enable
    // the optional consumer, then disabling Builder still passes.
    await enableViaApi(accountA, BUILDER, `deps-enable-builder-${suffix}`)
    const optInstall = await app.inject({
      method: 'POST',
      url: `/v1/modules/${optConsumerId}/install`,
      headers: {authorization: `Bearer ${accountA.token}`, 'idempotency-key': `deps-install-opt-${suffix}`},
      payload: {},
    })
    expect(optInstall.statusCode).toBe(202)
    const optInstallationId = optInstall.json().data.installationId
    const optPlan = await db.selectFrom('greenfield_module_install_plans').select(['plan_id', 'release_id'])
      .where('installation_id', '=', optInstallationId).executeTakeFirstOrThrow()
    await handleModuleInstall(workerDb, loadWorkerConfig(), {planId: optPlan.plan_id, installationId: optInstallationId, releaseId: optPlan.release_id, moduleId: optConsumerId, accountId: accountA.accountId})
    await enableViaApi(accountA, optConsumerId, `deps-enable-opt-${suffix}`)
    await disableViaApi(accountA, BUILDER, `deps-disable-builder-opt-${suffix}`)
  })

  it('install with an unresolvable required dependency fails naming the dependency', async () => {
    const install = await app.inject({
      method: 'POST',
      url: `/v1/modules/${consumerMissingId}/install`,
      headers: {authorization: `Bearer ${accountC.token}`, 'idempotency-key': `deps-install-missing-${suffix}`},
      payload: {},
    })
    expect(install.statusCode).toBe(400)
    expect(install.json().error.message).toContain(absentId)
    const installations = await db.selectFrom('greenfield_extension_installations')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
      .select(['greenfield_module_releases.module_id'])
      .where('greenfield_extension_installations.account_id', '=', accountC.accountId)
      .where('greenfield_module_releases.module_id', '=', consumerMissingId)
      .execute()
    expect(installations).toEqual([])
  })

  it('developer read routes return only the caller rows', async () => {
    // Each account gets its own publisher, namespace and product through
    // the real write routes.
    const setup = async (account: {accountId: string; token: string}, tag: string) => {
      const publisherId = `deps-pub-${tag}-${suffix}`
      const created = await app.inject({
        method: 'POST',
        url: '/v1/developer/publishers',
        headers: {authorization: `Bearer ${account.token}`},
        payload: {publisherId, displayName: `Deps Test Publisher ${tag}`},
      })
      expect(created.statusCode).toBe(201)
      const namespace = `deps${tag}${suffix}.example`
      const claimed = await app.inject({
        method: 'POST',
        url: `/v1/developer/publishers/${publisherId}/namespaces`,
        headers: {authorization: `Bearer ${account.token}`},
        payload: {namespace},
      })
      expect(claimed.statusCode).toBe(201)
      const productId = `${namespace}.widget`
      const product = await app.inject({
        method: 'POST',
        url: '/v1/developer/products',
        headers: {authorization: `Bearer ${account.token}`},
        payload: {productId, publisherId, kind: 'module', displayName: `Deps Widget ${tag}`},
      })
      expect(product.statusCode).toBe(201)
      return {publisherId, namespace, productId}
    }
    const a = await setup(accountA, 'a')
    const b = await setup(accountB, 'b')

    const publishersA = await app.inject({method: 'GET', url: '/v1/developer/publishers', headers: {authorization: `Bearer ${accountA.token}`}})
    expect(publishersA.statusCode).toBe(200)
    const own = publishersA.json().data.filter((publisher: any) => publisher.publisherId === a.publisherId)
    expect(own).toHaveLength(1)
    expect(own[0].namespaces).toEqual([{namespace: a.namespace, verified: false, status: 'pending', verificationStatus: 'pending'}])
    expect(own[0].verificationStatus).toBe('pending')
    expect(publishersA.json().data.map((publisher: any) => publisher.publisherId)).not.toContain(b.publisherId)
    const publishersB = await app.inject({method: 'GET', url: '/v1/developer/publishers', headers: {authorization: `Bearer ${accountB.token}`}})
    expect(publishersB.json().data.map((publisher: any) => publisher.publisherId)).not.toContain(a.publisherId)
    expect(publishersB.json().data.map((publisher: any) => publisher.publisherId)).toContain(b.publisherId)

    // Signing grants are seeded as rows (there is deliberately no API to
    // create them); each caller sees only their own.
    const now = new Date()
    for (const [account, owned] of [[accountA, a], [accountB, b]] as const) {
      await db.insertInto('greenfield_publisher_signing_authorizations').values({
        authorization_id: `psa_${randomUUID()}`,
        publisher_id: owned.publisherId,
        product_id: owned.productId,
        account_id: account.accountId,
        state: 'ACTIVE',
        valid_from: now,
        valid_until: null,
        granted_by_account_id: accountA.accountId,
        created_at: now,
        updated_at: now,
      }).execute()
    }
    const grantsA = await app.inject({method: 'GET', url: '/v1/developer/signing-grants', headers: {authorization: `Bearer ${accountA.token}`}})
    expect(grantsA.statusCode).toBe(200)
    expect(grantsA.json().data).toHaveLength(1)
    expect(grantsA.json().data[0]).toMatchObject({publisherId: a.publisherId, productId: a.productId, state: 'ACTIVE', grantedByAccountId: accountA.accountId, validUntil: null})
    expect(grantsA.json().data[0].authorizationId).toBeTruthy()
    expect(grantsA.json().data[0].validFrom).toBeTruthy()
    const grantsB = await app.inject({method: 'GET', url: '/v1/developer/signing-grants', headers: {authorization: `Bearer ${accountB.token}`}})
    expect(grantsB.json().data).toHaveLength(1)
    expect(grantsB.json().data[0].productId).toBe(b.productId)
  })

  it('forge drafts list returns only the caller drafts, with the summary', async () => {
    const draftId = await createForgeDraft(accountA, `digital.modula.depsdrafts${suffix}`, {})
    const listA = await app.inject({method: 'GET', url: '/v1/forge/drafts', headers: {authorization: `Bearer ${accountA.token}`}})
    expect(listA.statusCode).toBe(200)
    expect(listA.json().data.drafts.map((draft: any) => draft.draftId)).toContain(draftId)
    expect(listA.json().data.drafts.find((draft: any) => draft.draftId === draftId)).toMatchObject({moduleId: `digital.modula.depsdrafts${suffix}`, version: '1.0.0', status: 'draft'})
    expect(listA.json().data.summary).toMatchObject({hasDraft: true, hasSubmitted: false, hasPublished: false})
    expect(listA.json().data.summary.total).toBe(listA.json().data.drafts.length)

    const listB = await app.inject({method: 'GET', url: '/v1/forge/drafts', headers: {authorization: `Bearer ${accountB.token}`}})
    expect(listB.json().data.drafts.map((draft: any) => draft.draftId)).not.toContain(draftId)

    // A draft that has been submitted counts towards hasSubmitted: walk it
    // through the real generate -> validate -> submit flow.
    await generateAndValidate(accountA, draftId)
    const submitted = await app.inject({
      method: 'POST',
      url: `/v1/forge/drafts/${draftId}/submit-for-review`,
      headers: {authorization: `Bearer ${accountA.token}`},
      payload: {},
    })
    expect(submitted.statusCode).toBe(200)
    const after = await app.inject({method: 'GET', url: '/v1/forge/drafts', headers: {authorization: `Bearer ${accountA.token}`}})
    expect(after.json().data.summary.hasSubmitted).toBe(true)
    expect(after.json().data.summary.byStatus.in_review).toBe(1)
  })

  it('forge validate: resolvable dependencies pass with deps listed; unresolvable and cyclic drafts fail', async () => {
    // Resolvable: required Builder (published) + optional absent (listed, never failing).
    const okDraft = await createForgeDraft(accountA, `digital.modula.depsforgeok${suffix}`, {
      dependencies: [
        {moduleId: BUILDER, versionRange: RANGE_1X},
        {moduleId: absentId, versionRange: '^1.0.0', optional: true},
      ],
    })
    const okValidation = await generateAndValidate(accountA, okDraft)
    expect(okValidation.passed).toBe(true)
    const okCheck = okValidation.checks.find((check: any) => check.id === 'dependencies')
    expect(okCheck).toMatchObject({name: 'Declared dependencies resolve against the published registry', passed: true, failures: []})
    expect(okCheck.details).toEqual(expect.arrayContaining([
      {id: BUILDER, versionRange: RANGE_1X, kind: 'required', resolvedVersion: '1.0.0'},
      {id: absentId, versionRange: '^1.0.0', kind: 'optional', resolvedVersion: null},
    ]))

    // Unresolvable required dependency: validation fails, draft cannot be submitted.
    const badDraft = await createForgeDraft(accountA, `digital.modula.depsforgebad${suffix}`, {
      dependencies: [{moduleId: absentId, versionRange: '^1.0.0'}],
    })
    const badValidation = await generateAndValidate(accountA, badDraft)
    expect(badValidation.passed).toBe(false)
    const badCheck = badValidation.checks.find((check: any) => check.id === 'dependencies')
    expect(badCheck.passed).toBe(false)
    expect(badCheck.failures.join('\n')).toContain(absentId)
    const submit = await app.inject({
      method: 'POST',
      url: `/v1/forge/drafts/${badDraft}/submit-for-review`,
      headers: {authorization: `Bearer ${accountA.token}`},
      payload: {},
    })
    expect(submit.statusCode).toBe(409)

    // A draft depending on the seeded cycle fails with the cycle path.
    const cycleDraft = await createForgeDraft(accountA, `digital.modula.depsforgecycle${suffix}`, {
      dependencies: [{moduleId: cycleAId, versionRange: '^1.0.0'}],
    })
    const cycleValidation = await generateAndValidate(accountA, cycleDraft)
    expect(cycleValidation.passed).toBe(false)
    const cycleCheck = cycleValidation.checks.find((check: any) => check.id === 'dependencies')
    expect(cycleCheck.passed).toBe(false)
    expect(cycleCheck.failures.join('\n')).toContain('DEPENDENCY_CYCLE')
    expect(cycleCheck.failures.join('\n')).toContain(`${cycleAId} -> ${cycleBId} -> ${cycleAId}`)
  })

  // --- helpers -----------------------------------------------------------

  async function chainInstallations(accountId: string) {
    return db.selectFrom('greenfield_extension_installations')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
      .select(['greenfield_extension_installations.installation_id', 'greenfield_extension_installations.status', 'greenfield_module_releases.module_id', 'greenfield_module_releases.release_id'])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_module_releases.module_id', 'in', [BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING])
      .execute()
  }

  async function installChainRoot(account: {accountId: string; token: string}, idempotencyKey: string) {
    const install = await app.inject({
      method: 'POST',
      url: `/v1/modules/${BUILDER_ONBOARDING}/install`,
      headers: {authorization: `Bearer ${account.token}`, 'idempotency-key': idempotencyKey},
      payload: {},
    })
    expect(install.statusCode).toBe(202)
  }

  /** Run the queued install then enable jobs for the chain, in topo order. */
  async function drainChainLifecycle(accountId: string) {
    const plans = await db.selectFrom('greenfield_module_install_plans')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.release_id', 'greenfield_module_install_plans.release_id')
      .select(['greenfield_module_install_plans.plan_id', 'greenfield_module_install_plans.installation_id', 'greenfield_module_install_plans.release_id', 'greenfield_module_releases.module_id'])
      .where('greenfield_module_install_plans.account_id', '=', accountId)
      .where('greenfield_module_releases.module_id', 'in', [BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING])
      .execute()
    const topo = [BUILDER, BUILDER_ACCOUNT, BUILDER_ONBOARDING]
    plans.sort((a, b) => topo.indexOf(a.module_id) - topo.indexOf(b.module_id))
    expect(plans).toHaveLength(3)
    for (const plan of plans) {
      await handleModuleInstall(workerDb, loadWorkerConfig(), {planId: plan.plan_id, installationId: plan.installation_id, releaseId: plan.release_id, moduleId: plan.module_id, accountId})
    }
    for (const plan of plans) {
      await handleModuleEnable(workerDb, loadWorkerConfig(), {installationId: plan.installation_id, moduleId: plan.module_id, accountId})
    }
  }

  async function disableViaApi(account: {accountId: string; token: string}, moduleId: string, idempotencyKey: string) {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/modules/${moduleId}/disable`,
      headers: {authorization: `Bearer ${account.token}`, 'idempotency-key': idempotencyKey},
      payload: {},
    })
    expect(response.statusCode).toBe(202)
    const installation = (await chainInstallations(account.accountId)).find(row => row.module_id === moduleId)
      ?? (await db.selectFrom('greenfield_extension_installations')
        .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
        .select(['greenfield_extension_installations.installation_id', 'greenfield_module_releases.release_id'])
        .where('greenfield_extension_installations.account_id', '=', account.accountId)
        .where('greenfield_module_releases.module_id', '=', moduleId)
        .executeTakeFirstOrThrow())
    await handleModuleDisable(workerDb, {installationId: installation.installation_id, releaseId: installation.release_id, moduleId, accountId: account.accountId})
  }

  async function enableViaApi(account: {accountId: string; token: string}, moduleId: string, idempotencyKey: string) {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/modules/${moduleId}/enable`,
      headers: {authorization: `Bearer ${account.token}`, 'idempotency-key': idempotencyKey},
      payload: {},
    })
    expect(response.statusCode).toBe(202)
    const installation = await db.selectFrom('greenfield_extension_installations')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
      .select(['greenfield_extension_installations.installation_id'])
      .where('greenfield_extension_installations.account_id', '=', account.accountId)
      .where('greenfield_module_releases.module_id', '=', moduleId)
      .executeTakeFirstOrThrow()
    await handleModuleEnable(workerDb, loadWorkerConfig(), {installationId: installation.installation_id, moduleId, accountId: account.accountId})
  }

  async function createForgeDraft(account: {accountId: string; token: string}, moduleId: string, extra: Record<string, unknown>): Promise<string> {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/forge/drafts',
      headers: {authorization: `Bearer ${account.token}`},
      payload: {moduleId, version: '1.0.0', name: moduleId, description: `Fixture draft ${moduleId}`, permissions: [], ...extra},
    })
    expect(created.statusCode, created.body).toBe(201)
    return created.json().data.draftId as string
  }

  async function generateAndValidate(account: {accountId: string; token: string}, draftId: string) {
    const generated = await app.inject({
      method: 'POST',
      url: `/v1/forge/drafts/${draftId}/generate`,
      headers: {authorization: `Bearer ${account.token}`},
      payload: {},
    })
    expect(generated.statusCode).toBe(200)
    const validated = await app.inject({
      method: 'POST',
      url: `/v1/forge/drafts/${draftId}/validate`,
      headers: {authorization: `Bearer ${account.token}`},
      payload: {},
    })
    expect(validated.statusCode).toBe(200)
    return validated.json().data.validation
  }

  async function ensurePublishedRelease(manifest: GreenfieldModuleManifest) {
    const releases = authorizedReleaseServiceFromEnv(db, databaseUrl!)
    const existing = await releases.getRelease(manifest.moduleId, manifest.version)
    if (existing) return existing
    const imported = await releases.importPendingReview(manifest)
    await stageVerifiedRelease(db, imported.releaseId)
    return releases.publishRelease(manifest.moduleId, manifest.version)
  }

  async function registerAccount(email: string, handle: string) {
    const password = 'secure-pass-word-1'
    const register = await app.inject({
      method: 'POST',
      url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: 'Deps User', acceptedTerms: true, inviteCode: 'test-invite'},
    })
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect(session.statusCode).toBe(200)
    return {accountId: register.json().data.accountId as string, token: session.json().data.accessToken as string}
  }
})

function configureTestEnv(): void {
  process.env.NODE_ENV = 'test'
  process.env.MODULA_ENVIRONMENT = 'development'
  process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
  process.env.MODULA_API_HOST = '127.0.0.1'
  process.env.MODULA_API_PORT = '4033'
  process.env.MODULA_PUBLIC_API_URL = 'https://api.test.modula.digital'
  process.env.MODULA_DATABASE_URL = databaseUrl!
  process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
  process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
  process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
  process.env.MODULA_INVITE_ONLY = 'false'
  process.env.GREENFIELD_MODULE_REGISTRY_ENABLED = 'true'
  process.env.GREENFIELD_MODULE_INSTALLATION_ENABLED = 'true'
  process.env.GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES = 'true'
  process.env.GREENFIELD_MODULE_DECLARATIVE_CONTRIBUTIONS_ENABLED = 'true'
  process.env.GREENFIELD_MODULE_FIRST_PARTY_EXECUTION_ENABLED = 'true'
  process.env.GREENFIELD_AI_GATEWAY_ENABLED = 'true'
  process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
  process.env.MODULA_CHECKPOINT_SIGNING_KEY = 'module-dependencies-test-signing-key'
  process.env.MODULA_MODULE_SECRETS_KEY = 'module-dependencies-test-secret-key'
}

type FixtureDependency = {moduleId: string; versionRange: string; optional: boolean; reason?: string}

function fixtureManifest(moduleId: string, version: string, dependencies: FixtureDependency[] = []): GreenfieldModuleManifest {
  const manifest = {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId,
    name: moduleId.split('.').at(-1) ?? moduleId,
    description: `Fixture module ${moduleId}`,
    version,
    standardVersion: '2.0.0',
    sectionVersions: createDefaultModuleSectionVersions(),
    publisher: {publisherId: 'modula', displayName: 'Modula', website: 'https://modula.digital'},
    source: {
      provider: 'github',
      repository: 'modula-mod/module-dependencies-fixtures',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'dist/greenfield.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['module-dependencies-fixture']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web'],
    },
    permissions: [],
    dependencies: dependencies.map(dependency => ({
      moduleId: dependency.moduleId,
      versionRange: dependency.versionRange,
      optional: dependency.optional,
      ...(dependency.reason ? {reason: dependency.reason} : {}),
    })),
    contributions: {},
    dependencyGraph: {
      version: '2.0.0',
      requires: dependencies.filter(dependency => !dependency.optional).map(dependency => ({
        moduleId: dependency.moduleId,
        versionRange: dependency.versionRange,
        ...(dependency.reason ? {reason: dependency.reason} : {}),
      })),
      optional: dependencies.filter(dependency => dependency.optional).map(dependency => ({
        moduleId: dependency.moduleId,
        versionRange: dependency.versionRange,
        ...(dependency.reason ? {reason: dependency.reason} : {}),
      })),
      recommended: [],
      conflicts: [],
      replaces: [],
      provides: [],
    },
    capabilityDiscovery: {version: '2.0.0'},
    serviceRegistry: {version: '2.0.0', items: []},
    apiRegistry: {version: '2.0.0', items: []},
    hookRegistry: {version: '2.0.0', items: []},
    permissionModel: {version: '2.0.0', categories: {}},
    jobRegistry: {version: '2.0.0', items: []},
    storageModel: {version: '2.0.0', items: []},
    widgetRegistry: {version: '2.0.0', items: []},
    navigationRegistry: {version: '2.0.0', items: []},
    uiContributions: {version: '2.0.0', items: []},
    eventBus: {version: '2.0.0', items: []},
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
  } as unknown as GreenfieldModuleManifest
  manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
  return manifest
}
