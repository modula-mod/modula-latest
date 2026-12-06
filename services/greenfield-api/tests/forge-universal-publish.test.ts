/**
 * Forge Universal Generator — DB-backed R1 publish loop (design §5.3).
 *
 * Plugin publishes through the existing module-shaped import; panel, game
 * and extension publish through the kind-aware import
 * (importPendingReviewContribution); tools publish through the module
 * import path so the fabric's targets/points rows are written. The CRM
 * family is driven through the HTTP loop in install order, and the
 * family validate route is exercised over the stored drafts.
 *
 * Own isolated DB <db>_forge_universal (the sibling suite uses
 * <db>_forge). Same harness pattern as forge-codegen-publish.test.ts:
 * bare Fastify app + stub sessions, Ed25519 keys generated in-test.
 */
import {generateKeyPairSync, randomUUID, sign, type KeyObject} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import {Client} from 'pg'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {buildContributionReleaseStatement, buildPublisherReleaseStatement, parsePublisherPublicKey, statementBytes} from '../src/modules/release-signing.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {generateForgeContribution, parseForgeDraftInput, type ForgeDraftInput, type ForgeGeneratedContribution} from '../src/forge/codegen.js'
import {hostSurfaceFromManifest} from '../src/forge/codegen-tool.js'
import {contributionManifestDigest} from '../src/forge/codegen-shared.js'
import {registerForgeRoutes} from '../src/forge/routes.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'

async function registerTestSigningKey(db: ModulaDb, publisherId: string, keyId: string, publicKeyPem: string, actorAccountId: string): Promise<string> {
  const {fingerprint} = parsePublisherPublicKey(publicKeyPem)
  const eventId = randomUUID()
  const transitionId = `psklt_${randomUUID()}`
  const operationId = `psklo_${randomUUID()}`
  const identityId = `psi_${randomUUID()}`
  const now = new Date()
  await db.transaction().execute(async trx => {
    await sql`INSERT INTO greenfield_publisher_signing_key_lifecycle_transitions
      (transition_id, operation_id, event_id, event_type, key_id, publisher_id, related_key_id, identity_id, related_identity_id, reason, actor_account_id, actor_database_role, database_transaction_id, public_key_fingerprint, details, occurred_at)
      VALUES (${transitionId}, ${operationId}, ${eventId}, 'registered', ${keyId}, ${publisherId}, NULL, ${identityId}, NULL, NULL, ${actorAccountId}, SESSION_USER::NAME, pg_catalog.pg_current_xact_id(), ${fingerprint}, '{}'::jsonb, ${now})`.execute(trx)
    await trx.insertInto('greenfield_publisher_signing_keys').values({
      key_id: keyId, publisher_id: publisherId, algorithm: 'Ed25519', public_key_pem: publicKeyPem, fingerprint,
      state: 'ACTIVE', valid_from: new Date(Date.now() - 60_000), valid_until: new Date(Date.now() + 3_600_000),
      rotated_at: null, rotated_to_key_id: null, revoked_at: null, revocation_reason: null,
      registered_by_account_id: actorAccountId, created_at: now, updated_at: now,
    }).execute()
    await trx.insertInto('greenfield_publisher_signing_key_events').values({
      event_id: eventId, key_id: keyId, publisher_id: publisherId, event_type: 'registered',
      related_key_id: null, reason: null, actor_account_id: actorAccountId, created_at: now,
    }).execute()
  })
  return identityId
}

async function grantTestReleaseAuthorities(db: ModulaDb, approverAccountId: string): Promise<void> {
  await sql`INSERT INTO greenfield_publisher_release_authority_principals (database_role, authority, account_id, active, revoked_at)
    VALUES (SESSION_USER::NAME, 'TRUST_VERIFIER', NULL, TRUE, NULL),
           (SESSION_USER::NAME, 'PUBLICATION_AUTHORITY', ${approverAccountId}, TRUE, NULL),
           (SESSION_USER::NAME, 'RELEASE_APPROVER', ${approverAccountId}, TRUE, NULL)
    ON CONFLICT (database_role, authority) DO UPDATE SET account_id = EXCLUDED.account_id, active = TRUE, revoked_at = NULL`.execute(db)
}

let databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = randomUUID().slice(0, 8)
const ownerId = `forge-universal-owner-${suffix}`
const adminId = `forge-universal-admin-${suffix}`
const otherId = `forge-universal-other-${suffix}`
const keyId = `forge-universal-test-${suffix}`
const familyId = `crm-${suffix}`

const CRM_PERMISSIONS = (moduleId: string, collections: string[]): Array<{permission: string; reason: string}> =>
  collections.flatMap(collection => [
    {permission: `records:module.${moduleId}.${collection}:read`, reason: `Read ${collection}`},
    {permission: `records:module.${moduleId}.${collection}:write`, reason: `Write ${collection}`},
  ])

/** The §3 CRM family, namespaced per run so re-runs never collide with a
 * previous run's published releases in the reused isolated DB. */
function crmFamily(salt = suffix) {
  const moduleId = `digital.modula.crm-${salt}`
  const pluginId = `modula.plugin.crm-${salt}-auto-tag`
  const panelId = `digital.modula.panel.crm-${salt}-glance`
  const extensionId = `digital.modula.extension.crm-${salt}-capture`
  const family = {id: `crm-${salt}`, displayName: 'CRM'}
  const module = {
    contributionType: 'module', template: 'records', moduleId, version: '1.0.0', name: 'CRM',
    description: 'Contacts, companies, deals pipeline, tasks, notes and activity — everything stays on your device.',
    family,
    permissions: CRM_PERMISSIONS(moduleId, ['contacts', 'companies', 'deals', 'tasks', 'notes', 'activities']),
    collections: [
      {id: 'contacts', title: 'Contacts', fields: [
        {name: 'name', type: 'string', required: true}, {name: 'email', type: 'string'},
        {name: 'company', type: 'string'}, {name: 'tags', type: 'string'}, {name: 'score', type: 'number'}]},
      {id: 'companies', title: 'Companies', fields: [
        {name: 'name', type: 'string', required: true}, {name: 'website', type: 'string'}]},
      {id: 'deals', title: 'Deals', fields: [
        {name: 'stage', type: 'enum', required: true, enumValues: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']},
        {name: 'value', type: 'number'}, {name: 'probability', type: 'number'},
        {name: 'contact', type: 'string'}, {name: 'tags', type: 'string'}]},
      {id: 'tasks', title: 'Tasks', fields: [
        {name: 'due', type: 'date'}, {name: 'done', type: 'boolean'}, {name: 'deal', type: 'string'}]},
      {id: 'notes', title: 'Notes', fields: [
        {name: 'body', type: 'string', required: true}, {name: 'deal', type: 'string'}]},
      {id: 'activities', title: 'Activity', fields: [
        {name: 'kind', type: 'enum', required: true, enumValues: ['email', 'call', 'meeting']},
        {name: 'summary', type: 'string'}, {name: 'deal', type: 'string'}]},
    ],
    functions: [
      {id: 'create-deal', title: 'Create deal', executionMode: 'host', mutating: true, capabilities: ['records.write']},
      {id: 'create-task', title: 'Create task', executionMode: 'host', mutating: true, capabilities: ['records.write']},
      {id: 'create-lead', title: 'Capture lead', executionMode: 'host', mutating: true, capabilities: ['records.write']},
      {id: 'deal-summary', title: 'Deal summary', executionMode: 'server', mutating: false, capabilities: ['records.read']},
    ],
    dashboard: {cards: [
      {collection: 'deals', aggregate: 'sum', field: 'value', title: 'Pipeline value'},
      {collection: 'tasks', aggregate: 'count', title: 'Open tasks'},
      {collection: 'deals', aggregate: 'count', title: 'Open deals'},
    ]},
    grants: [
      {collection: `${moduleId}.deals`, grantedTo: pluginId, mode: 'write', via: 'action'},
      {collection: `${moduleId}.deals`, grantedTo: panelId, mode: 'read', via: 'records'},
      {collection: `${moduleId}.tasks`, grantedTo: panelId, mode: 'read', via: 'records'},
      {collection: `${moduleId}.contacts`, grantedTo: extensionId, mode: 'write', via: 'function'},
    ],
    sourceRepository: 'modula-mod/modula-crm',
  }
  const plugin = {
    contributionType: 'plugin', template: 'auto-tag', moduleId: pluginId, version: '1.0.0', name: 'CRM Auto-tag',
    description: 'Tags CRM deals and contacts from keywords in their text, as they are written.',
    family,
    permissions: [
      {permission: `records:module.${moduleId}.deals:read`, reason: 'Read deal and contact text to match tag rules'},
      {permission: `records:module.${moduleId}.deals:write`, reason: 'Write the computed tags onto the record'},
    ],
    target: {moduleId, versionRange: '^1.0.0', collection: 'deals'},
    rules: [
      {id: 'vip', match: {field: 'title', pattern: 'vip', kind: 'keyword'}, tag: 'vip'},
      {id: 'renewal', match: {field: 'title', pattern: 'renew', kind: 'keyword'}, tag: 'renewal', stopOnMatch: true},
      {id: 'enterprise', match: {field: 'contact', pattern: '@enterprise', kind: 'keyword'}, tag: 'enterprise'},
    ],
    hooks: [{hook: 'record.afterWrite', actionId: 'apply-tags', requiredCapability: 'records.write'}],
    bindings: [
      {collection: `${moduleId}.deals`, mode: 'write', via: 'action', actionId: 'apply-tags', capabilities: ['records.read', 'records.write']},
    ],
    links: [{target: moduleId, route: `/module/${moduleId}`, label: 'Open in CRM'}],
  }
  const panel = {
    contributionType: 'panel', template: 'glance', moduleId: panelId, version: '1.0.0', name: 'CRM Glance',
    description: "Pipeline value and today's follow-ups at a glance, in the composer panel.",
    family,
    permissions: [],
    surface: 'composer.media-panel', systemImage: 'briefcase', frameHeightPt: 300,
    bindings: [
      {collection: `${moduleId}.deals`, mode: 'read', via: 'records', capabilities: ['records.read']},
      {collection: `${moduleId}.tasks`, mode: 'read', via: 'records', capabilities: ['records.read']},
    ],
    glance: {collection: `${moduleId}.deals`, showCount: true, latest: 5, titleField: 'title'},
    links: [{target: moduleId, route: `/module/${moduleId}`, label: 'Open pipeline', context: {recordId: '{record.id}'}}],
  }
  const extension = {
    contributionType: 'extension', template: 'notes', moduleId: extensionId, version: '1.0.0', name: 'CRM Capture',
    description: 'Capture a lead from any web page into the CRM, from the browser toolbar.',
    family,
    permissions: ['activeTab', 'storage'],
    matches: ['https://*/*', 'http://*/*'],
    popup: {blocks: [
      {kind: 'heading', label: 'Capture lead', props: {text: 'Capture lead'}},
      {kind: 'form', label: 'Lead', props: {fields: 'name,email,company'}},
      {kind: 'button', label: 'Save to CRM', props: {label: 'Save to CRM'}},
    ]},
    bindings: [
      {collection: `${moduleId}.contacts`, mode: 'write', via: 'function', functionId: 'create-lead', capabilities: ['records.write']},
    ],
    links: [{target: moduleId, route: `/module/${moduleId}`, label: 'Open in CRM'}],
  }
  return {moduleId, pluginId, panelId, extensionId, family, module, plugin, panel, extension}
}

describeIfDb('forge universal publish (R1)', () => {
  let app: FastifyInstance
  let db: ModulaDb
  let keys: {privateKey: KeyObject; publicKeyPem: string}

  const auth = (token: string) => ({authorization: `Bearer ${token}`})
  const owner = () => auth('token-owner')
  const admin = () => auth('token-admin')

  async function createDraft(input: Record<string, unknown>, headers: Record<string, string> = owner()) {
    return app.inject({method: 'POST', url: '/v1/forge/drafts', headers, payload: input})
  }

  async function driveToApproved(draftId: string) {
    const generate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(generate.statusCode, generate.body).toBe(200)
    const validate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(validate.statusCode, validate.body).toBe(200)
    expect(validate.json().data.validation.passed, JSON.stringify(validate.json().data.validation.checks.filter((c: {passed: boolean}) => !c.passed))).toBe(true)
    const submit = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/submit-for-review`, headers: owner(), payload: {}})
    expect(submit.statusCode, submit.body).toBe(200)
    const approve = await app.inject({method: 'POST', url: `/v1/admin/forge/reviews/${draftId}/approve`, headers: admin(), payload: {}})
    expect(approve.statusCode, approve.body).toBe(200)
    expect(approve.json().data.status).toBe('approved')
    return {generate: generate.json().data, validate: validate.json().data}
  }

  /** Module-shaped signature (module + tool): the statement the service
   * builds from the module manifest. */
  function signForModule(input: ForgeDraftInput, generated: ForgeGeneratedContribution) {
    const manifest = generated.manifest as unknown as Parameters<typeof buildPublisherReleaseStatement>[0]['manifest']
    const statement = buildPublisherReleaseStatement({
      manifest,
      sourceSha: manifest.source?.commit ?? (generated.productManifest.source as {commit: string}).commit,
      artifactSha256: generated.packageSha256,
      productManifestSha256: generated.productManifestSha256,
      frontendSha256: generated.frontendSha256,
      signingKeyId: keyId,
    })
    return {algorithm: 'Ed25519', keyId, value: sign(null, statementBytes(statement), keys.privateKey).toString('base64url')}
  }

  /** Contribution-statement signature (panel/game/extension): the same
   * raw-facts statement the service builds in publish. */
  function signForContribution(input: ForgeDraftInput, generated: ForgeGeneratedContribution) {
    const source = generated.productManifest.source as {repository?: string; commit?: string}
    const manifestSource = generated.manifest.source as {releaseTag?: string} | undefined
    const statement = buildContributionReleaseStatement({
      productId: input.moduleId,
      version: input.version,
      publisherId: 'modula',
      sourceRepository: source.repository ?? 'modula-mod/modula-latest',
      sourceSha: source.commit ?? '',
      releaseTag: manifestSource?.releaseTag ?? `${input.moduleId}-v${input.version}`,
      artifactSha256: generated.packageSha256,
      manifestSha256: contributionManifestDigest(generated.manifest),
      productManifestSha256: generated.productManifestSha256,
      frontendSha256: null,
      signingKeyId: keyId,
    })
    return {algorithm: 'Ed25519', keyId, value: sign(null, statementBytes(statement), keys.privateKey).toString('base64url')}
  }

  async function publishDraft(input: Record<string, unknown>) {
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const {generate} = await driveToApproved(draftId)
    const parsed = parseForgeDraftInput(input)
    const generated = generateForgeContribution(parsed)
    const signature = generated.contributionType === 'panel' || generated.contributionType === 'game' || generated.contributionType === 'extension'
      ? signForContribution(parsed, generated)
      : signForModule(parsed, generated)
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature}})
    expect(publish.statusCode, publish.body).toBe(200)
    expect(publish.json().data.release.releaseState).toBe('published')
    expect(publish.json().data.release.releaseSha256).toBe(generate.packageSha256)
    expect(publish.json().data.release.signatureState).toBe('signed')
    return {draftId, generate, generated}
  }

  beforeAll(async () => {
    const sharedUrl = new URL(databaseUrl!)
    const isolatedName = `${sharedUrl.pathname.replace(/^\//, '')}_forge_universal`
    const maintenanceUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
      ? new URL(process.env.MODULA_TEST_ADMIN_DATABASE_URL)
      : new URL(sharedUrl)
    maintenanceUrl.pathname = '/postgres'
    const isolatedOwner = decodeURIComponent(sharedUrl.username)
    const ownerClause = isolatedOwner ? ` OWNER "${isolatedOwner.replaceAll('"', '""')}"` : ''
    const maintenance = new Client({connectionString: maintenanceUrl.toString()})
    await maintenance.connect()
    try {
      await maintenance.query(`CREATE DATABASE "${isolatedName}"${ownerClause}`)
    } catch (error) {
      if ((error as {code?: string}).code !== '42P04') throw error
    } finally {
      await maintenance.end()
    }
    const isolatedUrl = new URL(sharedUrl)
    isolatedUrl.pathname = `/${isolatedName}`
    databaseUrl = isolatedUrl.toString()
    await migrateUp(databaseUrl)
    db = createDb(databaseUrl!)
    for (const [accountId, handle] of [[ownerId, 'forge-owner'], [adminId, 'andrei'], [otherId, 'forge-other']] as const) {
      await db
        .insertInto('greenfield_accounts')
        .values({account_id: accountId, primary_handle: handle, status: 'active', created_at: new Date(), updated_at: new Date()})
        .execute()
    }
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'digital.modula')
    await authorizeFirstPartyPublisherFixture(db, 'modula', 'Modula', 'modula.plugin')
    await grantTestReleaseAuthorities(db, adminId)
    keys = (() => {
      const pair = generateKeyPairSync('ed25519')
      return {privateKey: pair.privateKey, publicKeyPem: pair.publicKey.export({format: 'pem', type: 'spki'}).toString()}
    })()
    await registerTestSigningKey(db, 'modula', keyId, keys.publicKeyPem, adminId)
    app = Fastify()
    await registerForgeRoutes(
      app,
      db,
      {adminHandles: ['andrei']} as never,
      {resolveAccess: async (token: string) => (token === 'token-owner' ? {accountId: ownerId} : token === 'token-admin' ? {accountId: adminId} : token === 'token-other' ? {accountId: otherId} : null)} as never,
      {profileConfig: {}, writeConfig: {}},
    )
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('plugin publishes through the existing module-shaped import', async () => {
    const {module, pluginId, plugin} = crmFamily(`${suffix}-plugin`)
    // The plugin import asserts its target is published first.
    await publishDraft(module)
    const {generated} = await publishDraft(plugin)
    const release = await new GreenfieldModuleReleaseService(db).getRelease(pluginId, '1.0.0')
    expect(release?.releaseState).toBe('published')
    expect(release?.releaseSha256).toBe(generated.packageSha256)
    const catalogue = await db.selectFrom('greenfield_extension_catalogue').select(['slug', 'catalogue_status']).where('slug', '=', pluginId).executeTakeFirst()
    expect(catalogue?.catalogue_status).toBe('active')
  })

  it('panel publishes through the kind-aware import', async () => {
    const {panelId, panel} = crmFamily(`${suffix}-panel`)
    const {generated} = await publishDraft(panel)
    const release = await new GreenfieldModuleReleaseService(db).getRelease(panelId, '1.0.0')
    expect(release?.releaseState).toBe('published')
    expect(release?.releaseSha256).toBe(generated.packageSha256)
    const file = await db.selectFrom('greenfield_release_artifacts').select(['kind', 'filename', 'sha256']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').executeTakeFirst()
    expect(file?.filename).toBe('src__index.ts')
    expect(file?.sha256).toBe(generated.files.find(f => f.path === 'src/index.ts')?.sha256)
  })

  it('game publishes through the kind-aware import, with the game bundle stored', async () => {
    const game = {
      contributionType: 'game', template: 'arcade', moduleId: `digital.modula.game-${suffix}-arcade`,
      version: '1.0.0', name: 'Forge Arcade', description: 'A deterministic arcade game on the pinned Phaser engine.',
      permissions: [], game: {grid: {w: 20, h: 20}, lives: 3, collectible: 'pellet', hazard: 'wall'},
    }
    const {generated} = await publishDraft(game)
    const release = await new GreenfieldModuleReleaseService(db).getRelease(game.moduleId, '1.0.0')
    expect(release?.releaseState).toBe('published')
    const bundle = await db.selectFrom('greenfield_release_artifacts').select(['kind', 'filename', 'required_for_offline_launch']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'game__game.tgz').executeTakeFirst()
    expect(bundle?.required_for_offline_launch).toBe(true)
    const blob = await db.selectFrom('greenfield_release_asset_blobs').select(['byte_size']).where('sha256', '=', generated.files.find(f => f.path === 'game/game.tgz')!.sha256).executeTakeFirst()
    expect(blob?.byte_size).toBeGreaterThan(0)
  })

  it('extension publishes through the kind-aware import', async () => {
    const {extensionId, extension} = crmFamily(`${suffix}-ext`)
    const {generated} = await publishDraft(extension)
    const release = await new GreenfieldModuleReleaseService(db).getRelease(extensionId, '1.0.0')
    expect(release?.releaseState).toBe('published')
    expect(release?.releaseSha256).toBe(generated.packageSha256)
    const popup = await db.selectFrom('greenfield_release_artifacts').select(['filename']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'popup__popup.html').executeTakeFirst()
    expect(popup?.filename).toBe('popup__popup.html')
  })

  it('tool publishes through the module import path, writing fabric targets/points rows', async () => {
    const hostId = `digital.modula.fixture-host-${suffix}`
    const host = {
      contributionType: 'module', template: 'records', moduleId: hostId, version: '1.0.0', name: 'Fixture Notes',
      description: 'A fixture host module with extension points for tools to attach to.',
      permissions: CRM_PERMISSIONS(hostId, ['note', 'tag']),
      collections: [
        {id: 'note', title: 'Notes', fields: [{name: 'body', type: 'string'}]},
        {id: 'tag', title: 'Tags', fields: [{name: 'name', type: 'string'}]},
      ],
      functions: [
        {id: 'note-update', title: 'Update note', executionMode: 'host', mutating: true, capabilities: ['records.write']},
        {id: 'note-add-tag', title: 'Add tag', executionMode: 'host', mutating: true, capabilities: ['records.write']},
      ],
      extensionPoints: [
        {id: `${hostId}.editor.toolbar`, title: 'Editor toolbar', contributionKinds: ['toolbar.action'], requiredCapability: 'notes.editor.contribute', maxContributions: 20},
        {id: `${hostId}.note.after-save`, title: 'After save', contributionKinds: ['background.action'], requiredCapability: 'notes.events.subscribe', maxContributions: 20},
      ],
    }
    await publishDraft(host)
    const hostRelease = await new GreenfieldModuleReleaseService(db).getRelease(hostId, '1.0.0')
    expect(hostRelease?.releaseState).toBe('published')

    const toolId = `digital.modula.tool.fixture-${suffix}-ai`
    const tool = {
      moduleId: toolId, contributionType: 'tool', template: 'ai-assistant', version: '1.0.0', name: 'AI Power Up for Fixture Notes',
      description: 'Summarize fixture notes, powered by the host model.',
      permissions: [
        {permission: `records:module.${hostId}.note:read`, reason: 'Read notes to summarize them'},
        {permission: `records:module.${hostId}.note:write`, reason: 'Write summaries back through host functions'},
        {permission: 'notes.editor.contribute', reason: 'Contribute AI actions to the note editor'},
      ],
      host: {moduleId: hostId, versionRange: '^1.0.0'},
      hostCapabilities: [{id: 'ai.generate', version: '1', required: true}],
      contributions: [
        {id: `${toolId}.contrib.summarize`, title: 'Summarize note', kind: 'toolbar.action', extensionPoint: `${hostId}.editor.toolbar`, actionId: 'ai-summarize', requiredCapability: 'notes.editor.contribute'},
      ],
      operations: [
        {id: 'summarize', kind: 'summarize', contributionId: `${toolId}.contrib.summarize`, input: 'note', output: 'preview'},
      ],
      bindings: [
        {collection: `${hostId}.note`, mode: 'read', via: 'records', capabilities: ['records.read']},
        {collection: `${hostId}.note`, mode: 'write', via: 'function', functionId: 'note-update', capabilities: ['records.write']},
      ],
    }
    // The tool's publish signature is built from the generated tool
    // manifest with the host surface resolved from the published host.
    const created = await createDraft(tool)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    await driveToApproved(draftId)
    const hostGenerated = generateForgeContribution(parseForgeDraftInput(host))
    const hostSurface = hostSurfaceFromManifest(hostGenerated.manifest as Record<string, unknown>)
    const toolGenerated = generateForgeContribution(parseForgeDraftInput(tool), {hostSurface})
    const signature = signForModule(parseForgeDraftInput(tool), toolGenerated)
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/publish`, headers: owner(), payload: {signature}})
    expect(publish.statusCode, publish.body).toBe(200)
    expect(publish.json().data.release.releaseState).toBe('published')
    const release = await new GreenfieldModuleReleaseService(db).getRelease(toolId, '1.0.0')
    expect(release?.releaseState).toBe('published')
    // The module import path wrote the fabric rows the tool needs at
    // install: its target (the host) and the host's extension points.
    const target = await db.selectFrom('greenfield_extension_targets').select(['product_id', 'target_product_id', 'version_range']).where('product_id', '=', toolId).executeTakeFirst()
    expect(target?.product_id).toBe(toolId)
    expect(target?.target_product_id).toBe(hostId)
    expect(target?.version_range).toBe('^1.0.0')
    const point = await db.selectFrom('greenfield_extension_points').select(['point_key']).where('product_id', '=', hostId).where('point_key', '=', `${hostId}.editor.toolbar`).executeTakeFirst()
    expect(point?.point_key).toBe(`${hostId}.editor.toolbar`)
  })

  it('family validate route passes for the CRM family and fails for a broken one', async () => {
    const salt = `${suffix}-fam`
    const {module, plugin, panel, extension} = crmFamily(salt)
    for (const draft of [module, plugin, panel, extension]) {
      const created = await createDraft(draft)
      expect(created.statusCode, created.body).toBe(201)
    }
    const ok = await app.inject({method: 'POST', url: `/v1/forge/families/crm-${salt}/validate`, headers: owner(), payload: {}})
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().data.passed, JSON.stringify(ok.json().data.failures)).toBe(true)
    expect(ok.json().data.members).toEqual(expect.arrayContaining([`digital.modula.crm-${salt}`, `modula.plugin.crm-${salt}-auto-tag`]))

    // A broken family: the panel binds to a collection the module does
    // not declare. It needs its own salt: reusing crmFamily(salt) would
    // collide with the good family's drafts (409 on create).
    const brokenSalt = `${salt}-broken`
    const brokenFamilyId = `broken-${brokenSalt}`
    const brokenModule = {...crmFamily(brokenSalt).module, family: {id: brokenFamilyId, displayName: 'Broken'}}
    const brokenPanel = {
      ...crmFamily(brokenSalt).panel,
      family: {id: brokenFamilyId, displayName: 'Broken'},
      bindings: [{collection: `digital.modula.crm-${brokenSalt}.nope`, mode: 'read', via: 'records', capabilities: ['records.read']}],
      glance: {collection: `digital.modula.crm-${brokenSalt}.nope`, showCount: true, latest: 5, titleField: 'title'},
    }
    for (const draft of [brokenModule, brokenPanel]) {
      const created = await createDraft(draft)
      expect(created.statusCode, created.body).toBe(201)
    }
    const bad = await app.inject({method: 'POST', url: `/v1/forge/families/${brokenFamilyId}/validate`, headers: owner(), payload: {}})
    expect(bad.statusCode, bad.body).toBe(200)
    expect(bad.json().data.passed).toBe(false)
    expect(bad.json().data.failures.join(' ')).toMatch(/nope/)
  })

  it('CRM family HTTP loop: install order module → plugin → panel → extension, all published', async () => {
    const salt = `${suffix}-loop`
    const {moduleId, pluginId, panelId, extensionId, module, plugin, panel, extension} = crmFamily(salt)
    for (const draft of [module, plugin, panel, extension]) {
      const {generated} = await publishDraft(draft)
      expect(generated.packageSha256).toBeTruthy()
    }
    for (const id of [moduleId, pluginId, panelId, extensionId]) {
      const release = await new GreenfieldModuleReleaseService(db).getRelease(id, '1.0.0')
      expect(release?.releaseState, id).toBe('published')
    }
    const validated = await app.inject({method: 'POST', url: `/v1/forge/families/crm-${salt}/validate`, headers: owner(), payload: {}})
    expect(validated.json().data.passed, JSON.stringify(validated.json().data.failures)).toBe(true)
  })
})
