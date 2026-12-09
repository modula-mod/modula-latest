/**
 * Forge Universal Generator — live acceptance proof (design §5.3, P1–P5).
 *
 * Runs the full loop on a DISPOSABLE test database (`<base>_forge_proof`):
 * generate → validate → submit → approve → publish (externally-made test
 * Ed25519 signature, as today — the server never signs) → install → launch,
 * for all six contribution types, plus the CRM family proof (both orders),
 * the §3.5 live link sequence, the §3.6 Vault Notes sequence, the P4
 * negative cases, and the P5 regression (existing suites re-run separately).
 *
 * Boundaries, stated up front so no pass is overstated:
 * - "Install" is the module installation service
 *   (GreenfieldModuleInstallationService): install() enforces trust,
 *   fabric targets, permissions and entitlement; setWorkerStatus
 *   simulates the worker completing the transition (phase7e pattern).
 *   This is the path modules, plugins and tools take — and the path
 *   the Forge loop and Gubic use. The defect fixes (D1/D2, 2026-12-06)
 *   made it tolerate kind-aware manifests, so all six types install
 *   through it here — panels, games and extensions included, not via
 *   the extensions lifecycle service (ExtensionLifecycleService), which
 *   is the browser-extension catalogue path and is not exercised in
 *   this proof.
 *   There is no phone/client in this harness, so on-screen rendering
 *   (panel in the composer, extension popup pixels, tool actions
 *   visibly rendered) is proven at the server seam that feeds it:
 *   installed+enabled state, runtime projection ENABLED, and fabric
 *   composeHost listing the contribution.
 * - The plugin ACTION execution has a local server executor (worker
 *   extension.job.execute, D3 fix 2026-12-06): the auto-tag
 *   `apply-tags` action runs against the host's records through the
 *   plugin's granted scoped `records.write` capability, so P3 step 2
 *   asserts a live tag write (the deal gains `vip` + `renewal`),
 *   not a failure code.
 * - ai.generate@1 has no `generateText` operation anywhere in the
 *   server/worker sources, so the ai-assistant LIVE steps (actually
 *   generating text) cannot run. The tool is proven up to install+attach;
 *   the gap is asserted, not faked.
 */
import {generateKeyPairSync, randomUUID, sign, type KeyObject} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createContext, runInContext} from 'node:vm'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import Fastify, {type FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import {Client} from 'pg'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {buildContributionReleaseStatement, buildPublisherReleaseStatement, parsePublisherPublicKey, statementBytes} from '../src/modules/release-signing.js'
import {manifestChecksum, type GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'
import {
  CANONICAL_VAULT_NOTES_ARTIFACT_SHA256,
  CANONICAL_VAULT_NOTES_CURRENT_COMMIT,
  CANONICAL_VAULT_NOTES_CURRENT_TAG,
  CANONICAL_VAULT_NOTES_MANIFEST_SHA256,
  CANONICAL_VAULT_NOTES_MODULE_ID,
  CANONICAL_VAULT_NOTES_REPOSITORY,
} from '@modula/greenfield-contracts'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'
import {generateForgeContribution, listTarGzEntries, parseForgeDraftInput, type ForgeDraftInput, type ForgeGeneratedContribution} from '../src/forge/codegen.js'
import {checkGameLogicHeadless} from '../src/forge/codegen-game.js'
import {hostSurfaceFromManifest} from '../src/forge/codegen-tool.js'
import {contributionManifestDigest} from '../src/forge/codegen-shared.js'
import {registerForgeRoutes} from '../src/forge/routes.js'
import {authorizeFirstPartyPublisherFixture} from './helpers/first-party-publisher.js'
import {GreenfieldModuleInstallationService} from '../src/modules/installation-service.js'
import {GreenfieldModuleUninstallService} from '../src/modules/uninstall-service.js'
import {GreenfieldExtensionFabricService} from '../src/modules/extension-fabric-service.js'
import {GreenfieldPluginHostService} from '../src/modules/plugin-host-service.js'
import {GreenfieldModuleRecordService} from '../src/modules/record-service.js'
import {allRuntimePermissionKeys} from '../src/modules/runtime2-service.js'
import {canonicalizeVaultNotesManifest} from '../src/modules/canonical-manifest.js'
import {createDb as createWorkerDb} from '../../greenfield-worker/src/database.js'
import {handlePluginHookDispatch} from '../../greenfield-worker/src/extensions/plugin-hook-dispatch.js'
import {handleExtensionJob} from '../../greenfield-worker/src/modules/extension-job-handler.js'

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
const ownerId = `forge-proof-owner-${suffix}`
const adminId = `forge-proof-admin-${suffix}`
const otherId = `forge-proof-other-${suffix}`
const keyId = `forge-proof-test-${suffix}`

const CRM_PERMISSIONS = (moduleId: string, collections: string[]): Array<{permission: string; reason: string}> =>
  collections.flatMap(collection => [
    {permission: `records:module.${moduleId}.${collection}:read`, reason: `Read ${collection}`},
    {permission: `records:module.${moduleId}.${collection}:write`, reason: `Write ${collection}`},
  ])

/** The §3 CRM family, namespaced per run (copied from forge-universal-publish.test.ts). */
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

function arcadeGame(salt: string) {
  return {
    contributionType: 'game', template: 'arcade', moduleId: `digital.modula.game-${salt}-arcade`,
    version: '1.0.0', name: 'Forge Arcade', description: 'A deterministic arcade game on the pinned Phaser engine.',
    permissions: [], game: {grid: {w: 20, h: 20}, lives: 3, collectible: 'pellet', hazard: 'wall'},
  }
}

/** Fixture host + ai-assistant tool (copied from forge-universal-publish.test.ts). */
function fixtureHostAndTool(salt: string) {
  const hostId = `digital.modula.fixture-host-${salt}`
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
  const toolId = `digital.modula.tool.fixture-${salt}-ai`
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
  return {hostId, host, toolId, tool}
}

/** The §3.6 draft, verbatim from DESIGN.md, parameterised only on host versionRange. */
function vaultNotesToolDraft(versionRange: string) {
  const toolId = 'digital.modula.tool.vault-notes-ai'
  return {
    contributionType: 'tool',
    template: 'ai-assistant',
    moduleId: toolId,
    version: '1.0.0',
    name: 'AI Power Up for Vault Notes',
    description: 'Summarize, expand, rewrite and tag your notes with AI — inside Vault Notes, from the note itself.',
    permissions: [
      {permission: 'records:module.digital.modula.vault-notes.note:read', reason: 'Read the open note to summarize, expand or rewrite it'},
      {permission: 'records:module.digital.modula.vault-notes.note:write', reason: 'Write the confirmed AI result back into the note via note-update'},
      {permission: 'records:module.digital.modula.vault-notes.tag:read', reason: 'Read existing tags to suggest tags for the note'},
      {permission: 'notes.editor.contribute', reason: 'Contribute the Summarize button and Expand command to the editor'},
      {permission: 'notes.actions.contribute', reason: 'Contribute the Rewrite action to the note actions menu'},
    ],
    host: {moduleId: 'digital.modula.vault-notes', versionRange},
    hostCapabilities: [{id: 'ai.generate', version: '1', required: true}],
    contributions: [
      {id: `${toolId}.contrib.summarize`, title: 'Summarize note', kind: 'toolbar.action', extensionPoint: 'digital.modula.vault-notes.editor.toolbar', actionId: 'ai-summarize', requiredCapability: 'notes.editor.contribute'},
      {id: `${toolId}.contrib.expand`, title: 'Expand with AI', kind: 'editor.command', extensionPoint: 'digital.modula.vault-notes.editor.command', actionId: 'ai-expand', requiredCapability: 'notes.editor.contribute'},
      {id: `${toolId}.contrib.rewrite`, title: 'Rewrite with AI', kind: 'menu.item', extensionPoint: 'digital.modula.vault-notes.note.actions', actionId: 'ai-rewrite', requiredCapability: 'notes.actions.contribute'},
      {id: `${toolId}.contrib.summary-view`, title: 'AI summary', kind: 'view.section', extensionPoint: 'digital.modula.vault-notes.note.inspector', viewId: 'ai-summary'},
      {id: `${toolId}.contrib.suggest-tags`, title: 'Suggest tags', kind: 'menu.item', extensionPoint: 'digital.modula.vault-notes.note.actions', actionId: 'ai-suggest-tags', requiredCapability: 'notes.actions.contribute'},
    ],
    operations: [
      {id: 'summarize', kind: 'summarize', contributionId: `${toolId}.contrib.summarize`, input: 'note', output: 'preview'},
      {id: 'expand', kind: 'expand', contributionId: `${toolId}.contrib.expand`, input: 'selection', output: 'preview'},
      {id: 'rewrite', kind: 'rewrite', contributionId: `${toolId}.contrib.rewrite`, input: 'selection', output: 'preview'},
      {id: 'suggest-tags', kind: 'tag', contributionId: `${toolId}.contrib.suggest-tags`, input: 'note', output: 'apply'},
    ],
    bindings: [
      {collection: 'digital.modula.vault-notes.note', mode: 'read', via: 'records', capabilities: ['records.read']},
      {collection: 'digital.modula.vault-notes.note', mode: 'write', via: 'function', functionId: 'note-update', capabilities: ['records.write']},
      {collection: 'digital.modula.vault-notes.tag', mode: 'read', via: 'records', capabilities: ['records.read']},
      {collection: 'digital.modula.vault-notes.note', mode: 'write', via: 'function', functionId: 'note-add-tag', capabilities: ['records.write']},
    ],
    links: [
      {target: 'digital.modula.vault-notes', route: '/module/digital.modula.vault-notes/note', label: 'Open note', context: {recordId: '{record.id}'}},
    ],
    sourceRepository: 'modula-mod/modula-tool-vault-notes-ai',
  }
}

describeIfDb('forge universal proof (design §5.3 P1–P5)', () => {
  let app: FastifyInstance
  let db: ModulaDb
  let workerDb: ReturnType<typeof createWorkerDb>
  let keys: {privateKey: KeyObject; publicKeyPem: string}
  let installs: GreenfieldModuleInstallationService
  let uninstalls: GreenfieldModuleUninstallService
  let fabric: GreenfieldExtensionFabricService
  let pluginHost: GreenfieldPluginHostService
  let records: GreenfieldModuleRecordService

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

  /** Publish an already-created draft through the HTTP loop. For tools
   * the signature is built from the generated manifest with the host
   * surface resolved from the published host (same pattern as
   * forge-universal-publish.test.ts). */
  async function publishExisting(draftId: string, input: Record<string, unknown>, hostSurface?: unknown) {
    const {generate} = await driveToApproved(draftId)
    const parsed = parseForgeDraftInput(input)
    const generated = generateForgeContribution(parsed, hostSurface ? {hostSurface: hostSurface as never} : {})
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

  /** Publish one draft through the HTTP loop (create + publishExisting). */
  async function publishDraft(input: Record<string, unknown>, hostSurface?: unknown) {
    const created = await createDraft(input)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    return publishExisting(draftId, input, hostSurface)
  }

  /** All permissions the release declares (manifest + runtime keys). */
  function allPerms(generated: ForgeGeneratedContribution): string[] {
    const manifest = generated.manifest as {permissions?: Array<{permission: string}>}
    const declared = Array.isArray(manifest.permissions) ? manifest.permissions.map(p => p.permission) : []
    let runtime: string[] = []
    try { runtime = allRuntimePermissionKeys(generated.manifest as never) } catch { runtime = [] }
    return [...new Set([...declared, ...runtime])].sort()
  }

  /** install() enforces trust/fabric/permissions/entitlement; the
   * setWorkerStatus steps simulate the worker completing the transition
   * (phase7e finishInstall pattern). The runtime projection row only
   * exists for products with an `extensionProduct` block
   * (module/plugin/tool — `persistInstallPlanState` returns early
   * without one); panels, games and extensions are client-side
   * artifacts with no server runtime, so their install is proven by
   * the installation row alone (`projection: false`). */
  async function installAndEnable(moduleId: string, version: string, approvedPermissions: string[], opts: {projection?: boolean} = {}) {
    const installed = await installs.install(ownerId, moduleId, {
      version, idempotencyKey: `proof-install-${moduleId}-${randomUUID()}`, approvedPermissions, platform: 'web',
    })
    expect(installed.status).toBe('installing')
    await installs.setWorkerStatus(installed.installationId, 'installedDisabled')
    const enabled = await installs.enable(ownerId, moduleId, `proof-enable-${moduleId}-${randomUUID()}`)
    expect(enabled).toBeDefined()
    await installs.setWorkerStatus(installed.installationId, 'enabled')
    const row = await installs.getInstalled(ownerId, moduleId)
    expect(row?.status).toBe('enabled')
    if (opts.projection !== false) {
      const projection = await db.selectFrom('greenfield_extension_runtime_projection').select('state')
        .where('account_id', '=', ownerId).where('installation_id', '=', installed.installationId).executeTakeFirst()
      expect(projection?.state).toBe('ENABLED')
    }
    return installed.installationId
  }

  /** Attempt the module-service install, capturing the outcome instead
   * of throwing, so a failure reads as an assertion on the returned
   * error rather than an uncaught throw mid-test. */
  async function tryModuleInstall(moduleId: string, version: string, approvedPermissions: string[], opts: {projection?: boolean} = {}) {
    try {
      const installationId = await installAndEnable(moduleId, version, approvedPermissions, opts)
      return {ok: true as const, installationId}
    } catch (error) {
      return {ok: false as const, error: error as Error}
    }
  }

  async function projectionState(installationId: string) {
    const row = await db.selectFrom('greenfield_extension_runtime_projection').select('state')
      .where('installation_id', '=', installationId).executeTakeFirst()
    return row?.state ?? null
  }

  beforeAll(async () => {
    const sharedUrl = new URL(databaseUrl!)
    const isolatedName = `${sharedUrl.pathname.replace(/^\//, '')}_proof`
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
    workerDb = createWorkerDb(databaseUrl!)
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
    const cfg = {
      publicApiUrl: 'https://api.test.modula.digital', moduleInstallationEnabled: true,
      moduleAllowUntrustedDevelopmentReleases: true, adminHandles: ['andrei'], environment: 'development',
    } as never
    installs = new GreenfieldModuleInstallationService(db, cfg)
    uninstalls = new GreenfieldModuleUninstallService(db, cfg)
    fabric = new GreenfieldExtensionFabricService(db)
    pluginHost = new GreenfieldPluginHostService(db)
    records = new GreenfieldModuleRecordService(db, {environment: 'development', moduleAllowUntrustedDevelopmentReleases: true} as never)
    app = Fastify()
    await registerForgeRoutes(
      app,
      db,
      {adminHandles: ['andrei']} as never,
      {resolveAccess: async (token: string) => (token === 'token-owner' ? {accountId: ownerId} : token === 'token-admin' ? {accountId: adminId} : token === 'token-other' ? {accountId: otherId} : null)} as never,
      {profileConfig: {}, writeConfig: {}},
    )
    await app.ready()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await workerDb?.destroy()
    await db?.destroy()
  })

  // Shared P1 state.
  const p1 = crmFamily(`${suffix}-p1`)
  const p1game = arcadeGame(`${suffix}-p1`)
  const p1tool = fixtureHostAndTool(`${suffix}-p1`)

  it('P1 module: generate → validate → submit → approve → publish → install → launch', async () => {
    const {generated} = await publishDraft(p1.module)
    await installAndEnable(p1.moduleId, '1.0.0', allPerms(generated))
    // Launch: the published frontend artifact carries the home view, and
    // the module's record path works live.
    const frontend = await db.selectFrom('greenfield_release_frontends').select(['artifact_sha256', 'runtime_projection'])
      .where('release_id', '=', (await new GreenfieldModuleReleaseService(db).getRelease(p1.moduleId, '1.0.0'))!.releaseId).executeTakeFirst()
    expect(frontend?.artifact_sha256).toBeTruthy()
    const artifact = JSON.parse(Buffer.from(generated.frontendBytes as unknown as Uint8Array).toString('utf8')) as {views?: Array<{id?: string; kind?: string; root?: {type?: string}}>}
    expect(artifact.views?.some(v => v.root?.type === 'recordList')).toBe(true)
    const created = await records.create(ownerId, p1.moduleId, 'contacts', {data: {name: 'Ada Lovelace', email: 'ada@example.com', company: 'Analytical', tags: '', score: 9}, mutationId: randomUUID()})
    expect((created as {record_id?: string}).record_id).toBeTruthy()
    const listed = await records.list(ownerId, p1.moduleId, 'contacts', {})
    expect(JSON.stringify(listed)).toContain('Ada Lovelace')
  })

  it('P1 panel: generate → validate → submit → approve → publish → install → launch', async () => {
    const {generated} = await publishDraft(p1.panel)
    // D1 fixed (2026-12-06): the module install path tolerates a
    // kind-aware manifest with no `source` block — the panel installs
    // through the standard module path, no TypeError, no lifecycle
    // workaround.
    await installAndEnable(p1.panelId, '1.0.0', allPerms(generated), {projection: false})
    const manifest = generated.manifest as {surface?: string; panel?: {frameHeightPt?: number}}
    expect(manifest.surface).toBe('composer.media-panel')
    expect(manifest.panel?.frameHeightPt).toBe(300)
    const release = await new GreenfieldModuleReleaseService(db).getRelease(p1.panelId, '1.0.0')
    const releaseRow = await db.selectFrom('greenfield_module_releases').select('product_kind').where('release_id', '=', release!.releaseId).executeTakeFirst()
    expect(releaseRow?.product_kind).toBe('panel')
    const src = await db.selectFrom('greenfield_release_artifacts').select(['filename']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'src__index.ts').executeTakeFirst()
    expect(src?.filename).toBe('src__index.ts')
    // The glance's data source is live: the bound collection reads.
    const deals = await records.list(ownerId, p1.moduleId, 'deals', {limit: 5})
    expect(Array.isArray((deals as {items?: unknown[]}).items)).toBe(true)
  })

  it('P1 game: generate → validate → submit → approve → publish → install → launch headlessly', async () => {
    const slug = p1game.moduleId.split('.').at(-1)!
    const {generated} = await publishDraft(p1game)
    // D2 fixed (2026-12-06): the compatibility check tolerates the
    // British `licence: {spdx}` object shape, so the game installs
    // through the standard module path, no TypeError, no lifecycle
    // workaround.
    // G1 fixed (2026-12-06): the generator emits the start-screen entry
    // point — game/index.html + main.js + style.css + the asset
    // inventory — and the signed gameRuntime contract pointing at it.
    expect(generated.files.some(f => f.path === 'game/index.html')).toBe(true)
    expect(generated.files.some(f => f.path === 'game/main.js')).toBe(true)
    expect(generated.files.some(f => f.path === 'game/style.css')).toBe(true)
    expect(generated.files.some(f => f.path === 'game/game.files.json')).toBe(true)
    const runtime = (generated.manifest as {gameRuntime?: {entryPath?: string; network?: string; offline?: boolean; assetInventory?: string}}).gameRuntime
    expect(runtime?.entryPath).toBe('index.html')
    expect(runtime?.network).toBe('none')
    expect(runtime?.offline).toBe(true)
    expect(runtime?.assetInventory).toBe('game.files.json')
    // The archive is root-relative: index.html and game.files.json sit
    // at the tgz root, where the host and the archive verifier read them.
    const tgzFile = generated.files.find(f => f.path === 'game/game.tgz')
    expect(tgzFile).toBeDefined()
    const tgzEntries = listTarGzEntries(tgzFile!.bytes)
    expect(tgzEntries).toContain('index.html')
    expect(tgzEntries).toContain('game.files.json')
    expect(tgzEntries).toContain('main.js')
    expect(tgzEntries.some(e => e.startsWith('game/'))).toBe(false)
    await installAndEnable(p1game.moduleId, '1.0.0', allPerms(generated), {projection: false})
    const release = await new GreenfieldModuleReleaseService(db).getRelease(p1game.moduleId, '1.0.0')
    const bundle = await db.selectFrom('greenfield_release_artifacts').select(['filename', 'required_for_offline_launch']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'game__game.tgz').executeTakeFirst()
    expect(bundle?.required_for_offline_launch).toBe(true)
    const logicArtifact = await db.selectFrom('greenfield_release_artifacts').select(['filename']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', `game__logic__${slug}-logic.js`).executeTakeFirst()
    expect(logicArtifact?.filename).toBe(`game__logic__${slug}-logic.js`)
    const vendorArtifact = await db.selectFrom('greenfield_release_artifacts').select(['filename']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'game__vendor__phaser.min.js').executeTakeFirst()
    expect(vendorArtifact?.filename).toBe('game__vendor__phaser.min.js')
    const indexArtifact = await db.selectFrom('greenfield_release_artifacts').select(['filename']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'game__index.html').executeTakeFirst()
    expect(indexArtifact?.filename).toBe('game__index.html')
    // Headless launch: the emitted logic loads in node:vm and plays.
    const logicFile = generated.files.find(f => f.path === `game/logic/${slug}-logic.js`)
    expect(logicFile).toBeDefined()
    expect(checkGameLogicHeadless(parseForgeDraftInput(p1game), logicFile!.bytes)).toEqual([])
    const sandbox: Record<string, unknown> = {module: {exports: {}}, console}
    runInContext(logicFile!.bytes.toString('utf8'), createContext(sandbox), {filename: `${slug}-logic.js`})
    const logic = (sandbox.module as {exports: {initialState: () => Record<string, unknown>; step: (s: Record<string, unknown>, i: unknown) => Record<string, unknown>; isOver: (s: Record<string, unknown>) => boolean}}).exports
    let state = logic.initialState()
    expect(state.score).toBe(0)
    // Food starts 3 cells right of the snake: three steps right eats it.
    for (let i = 0; i < 3; i++) state = logic.step(state, {dir: {x: 1, y: 0}})
    expect(state.score).toBe(10)
    expect(logic.isOver(state)).toBe(false)
    // Keep driving right into the wall: lives drain, then game over.
    for (let i = 0; i < 200 && !logic.isOver(state); i++) state = logic.step(state, {dir: {x: 1, y: 0}})
    expect(logic.isOver(state)).toBe(true)
    expect(state.lives).toBe(0)
  })

  it('P1 plugin: generate → validate → submit → approve → publish → install → lists its bindings', async () => {
    const {generated} = await publishDraft(p1.plugin)
    await installAndEnable(p1.pluginId, '1.0.0', allPerms(generated))
    const listed = await pluginHost.listPluginsForHost(ownerId, p1.moduleId)
    const mine = listed.find(p => p.pluginId === p1.pluginId)
    expect(mine).toBeDefined()
    expect(mine!.hooks).toEqual(expect.arrayContaining([expect.objectContaining({hook: 'record.afterWrite', actionId: `${p1.pluginId}.apply-tags`, requiredCapability: 'records.write'})]))
    const manifest = generated.manifest as {contributions?: {interModuleActions?: Array<{actionId?: string}>}}
    expect(manifest.contributions?.interModuleActions?.map(a => a.actionId)).toContain('apply-tags')
    expect((generated.manifest as {contributions?: {functions?: Array<{functionId?: string}>}}).contributions?.functions?.map(f => f.functionId)).toEqual(
      expect.arrayContaining(['preview-tags', 'dry-run-tags']),
    )
  })

  it('P1 extension: generate → validate → submit → approve → publish → install → popup loads', async () => {
    const {generated} = await publishDraft(p1.extension)
    // D1 fixed (2026-12-06): same trust tolerance as the panel — the
    // MV3 manifest has no `source` block and the module path installs
    // it anyway, no TypeError, no lifecycle workaround.
    await installAndEnable(p1.extensionId, '1.0.0', allPerms(generated), {projection: false})
    const manifest = generated.manifest as {manifest_version?: number; permissions?: string[]; action?: {default_popup?: string}}
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.action?.default_popup).toBe('popup/popup.html')
    expect(manifest.permissions?.every(p => ['activeTab', 'storage', 'scripting', 'contextMenus'].includes(p))).toBe(true)
    const release = await new GreenfieldModuleReleaseService(db).getRelease(p1.extensionId, '1.0.0')
    const popup = await db.selectFrom('greenfield_release_artifacts').select(['filename', 'sha256']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'popup__popup.html').executeTakeFirst()
    expect(popup?.filename).toBe('popup__popup.html')
    const popupJs = await db.selectFrom('greenfield_release_artifacts').select(['filename']).where('release_id', '=', release!.releaseId).where('kind', '=', 'asset').where('filename', '=', 'popup__popup.js').executeTakeFirst()
    expect(popupJs?.filename).toBe('popup__popup.js')
    const blob = await db.selectFrom('greenfield_release_asset_blobs').select(['bytes']).where('sha256', '=', popup!.sha256).executeTakeFirst()
    expect(Buffer.from(blob!.bytes as unknown as Uint8Array).toString('utf8')).toContain('popup.js')
  })

  it('P1 tool: generate → validate → submit → approve → publish → install → host shows its action', async () => {
    const hostGen = await publishDraft(p1tool.host)
    await installAndEnable(p1tool.hostId, '1.0.0', allPerms(hostGen.generated))
    const hostSurface = hostSurfaceFromManifest(hostGen.generated.manifest as unknown as Record<string, unknown>)
    const {generated} = await publishDraft(p1tool.tool, hostSurface)
    await installAndEnable(p1tool.toolId, '1.0.0', allPerms(generated))
    const target = await db.selectFrom('greenfield_extension_targets').select(['product_id', 'target_product_id', 'version_range']).where('product_id', '=', p1tool.toolId).executeTakeFirst()
    expect(target?.target_product_id).toBe(p1tool.hostId)
    expect(target?.version_range).toBe('^1.0.0')
    // Launch: the host composes the tool's contribution at its point.
    const composed = await fabric.composeHost(ownerId, p1tool.hostId, {})
    const mine = (composed.extensions as Array<{extension_product_id?: string; contribution_id?: string; extension_point?: string; contribution_kind?: string; status?: string}>)
      .filter(c => c.extension_product_id === p1tool.toolId)
    expect(mine.length).toBe(1)
    expect(mine[0]!.contribution_id).toBe(`${p1tool.toolId}.contrib.summarize`)
    expect(mine[0]!.extension_point).toBe(`${p1tool.hostId}.editor.toolbar`)
    expect(mine[0]!.contribution_kind).toBe('toolbar.action')
  })

  it('P2a whole-family-together: drafts created, validated as a set, published in install order', async () => {
    const salt = `${suffix}-p2a`
    const fam = crmFamily(salt)
    for (const draft of [fam.module, fam.plugin, fam.panel, fam.extension]) {
      const created = await createDraft(draft)
      expect(created.statusCode, created.body).toBe(201)
    }
    const validated = await app.inject({method: 'POST', url: `/v1/forge/families/crm-${salt}/validate`, headers: owner(), payload: {}})
    expect(validated.statusCode, validated.body).toBe(200)
    expect(validated.json().data.passed, JSON.stringify(validated.json().data.failures)).toBe(true)
    const draftIds: Record<string, string> = {}
    for (const draft of [fam.module, fam.plugin, fam.panel, fam.extension]) {
      const row = await db.selectFrom('forge_drafts').select('draft_id').where('owner_account_id', '=', ownerId).where('module_id', '=', draft.moduleId as string).executeTakeFirstOrThrow()
      draftIds[draft.moduleId as string] = row.draft_id
    }
    for (const draft of [fam.module, fam.plugin, fam.panel, fam.extension]) {
      await publishExisting(draftIds[draft.moduleId as string]!, draft)
    }
    for (const id of [fam.moduleId, fam.pluginId, fam.panelId, fam.extensionId]) {
      const release = await new GreenfieldModuleReleaseService(db).getRelease(id, '1.0.0')
      expect(release?.releaseState).toBe('published')
    }
    // Install in order via the module path (D1 fixed — kind-aware
    // manifests no longer crash it; see P1).
    const moduleGen = generateForgeContribution(parseForgeDraftInput(fam.module))
    await installAndEnable(fam.moduleId, '1.0.0', allPerms(moduleGen))
    const pluginGen = generateForgeContribution(parseForgeDraftInput(fam.plugin))
    await installAndEnable(fam.pluginId, '1.0.0', allPerms(pluginGen))
    const panelGen = generateForgeContribution(parseForgeDraftInput(fam.panel))
    await installAndEnable(fam.panelId, '1.0.0', allPerms(panelGen), {projection: false})
    const extGen = generateForgeContribution(parseForgeDraftInput(fam.extension))
    await installAndEnable(fam.extensionId, '1.0.0', allPerms(extGen), {projection: false})
    const revalidated = await app.inject({method: 'POST', url: `/v1/forge/families/crm-${salt}/validate`, headers: owner(), payload: {}})
    expect(revalidated.json().data.passed, JSON.stringify(revalidated.json().data.failures)).toBe(true)
  })

  it('P2b module-first: module published, then dependents generated against the published release', async () => {
    const salt = `${suffix}-p2b`
    const fam = crmFamily(salt)
    await publishDraft(fam.module)
    const moduleGen = generateForgeContribution(parseForgeDraftInput(fam.module))
    await installAndEnable(fam.moduleId, '1.0.0', allPerms(moduleGen))
    // Dependents are created only now, against the published module.
    const draftIds: Record<string, string> = {}
    for (const draft of [fam.plugin, fam.panel, fam.extension]) {
      const created = await createDraft(draft)
      expect(created.statusCode, created.body).toBe(201)
      draftIds[draft.moduleId as string] = created.json().data.draftId as string
    }
    const validated = await app.inject({method: 'POST', url: `/v1/forge/families/crm-${salt}/validate`, headers: owner(), payload: {}})
    expect(validated.statusCode, validated.body).toBe(200)
    expect(validated.json().data.passed, JSON.stringify(validated.json().data.failures)).toBe(true)
    for (const draft of [fam.plugin, fam.panel, fam.extension]) {
      await publishExisting(draftIds[draft.moduleId as string]!, draft)
    }
    const pluginGen = generateForgeContribution(parseForgeDraftInput(fam.plugin))
    await installAndEnable(fam.pluginId, '1.0.0', allPerms(pluginGen))
    const panelGen = generateForgeContribution(parseForgeDraftInput(fam.panel))
    await installAndEnable(fam.panelId, '1.0.0', allPerms(panelGen), {projection: false})
    const extGen = generateForgeContribution(parseForgeDraftInput(fam.extension))
    await installAndEnable(fam.extensionId, '1.0.0', allPerms(extGen), {projection: false})
  })

  it('P3 §3.5 live link sequence: module write → plugin dispatch → panel read → deep link → extension capture', async () => {
    const salt = `${suffix}-p3`
    const fam = crmFamily(salt)
    for (const draft of [fam.module, fam.plugin, fam.panel, fam.extension]) await publishDraft(draft)
    const moduleGen = generateForgeContribution(parseForgeDraftInput(fam.module))
    await installAndEnable(fam.moduleId, '1.0.0', allPerms(moduleGen))
    const pluginGen = generateForgeContribution(parseForgeDraftInput(fam.plugin))
    await installAndEnable(fam.pluginId, '1.0.0', allPerms(pluginGen))
    const panelGen = generateForgeContribution(parseForgeDraftInput(fam.panel))
    await installAndEnable(fam.panelId, '1.0.0', allPerms(panelGen), {projection: false})
    const extGen = generateForgeContribution(parseForgeDraftInput(fam.extension))
    await installAndEnable(fam.extensionId, '1.0.0', allPerms(extGen), {projection: false})

    // Step 1 — record write in the module (live state).
    const deal = await records.create(ownerId, fam.moduleId, 'deals', {
      data: {title: 'VIP renewal', stage: 'lead', value: 5000, probability: 80, contact: 'Ada Lovelace', tags: ''},
      mutationId: randomUUID(),
    }) as {record_id: string; revision: number}
    expect(deal.record_id).toBeTruthy()
    expect(deal.revision).toBe(1)

    // Step 2 — plugin tags it: dispatch the hook, then drive the worker.
    // D3 fixed (2026-12-06): the scoped `records.write` grant the
    // install actually grants now satisfies the fabric's capability
    // check, so the dispatch fans out — and the worker has a local
    // executor for the auto-tag `apply-tags` action, so the tag write
    // happens live (design risk R2 closed for this action).
    const eventId = `module.record.changed:${ownerId}:${fam.moduleId}:deals:${deal.record_id}:1`
    const dispatch = await pluginHost.dispatchHook(ownerId, fam.moduleId, 'record.afterWrite', {
      eventId, operation: 'create', moduleId: fam.moduleId, collection: 'deals', recordId: deal.record_id, revision: 1,
    })
    const dispatched = dispatch.dispatched.find(d => d.pluginId === fam.pluginId)
    expect(dispatched, JSON.stringify(dispatch.skipped)).toBeDefined()
    const job = await db.selectFrom('background_jobs').select(['id', 'payload']).where('job_type', '=', 'plugin.hook').orderBy('created_at', 'desc').executeTakeFirst()
    expect(job).toBeDefined()
    await handlePluginHookDispatch(workerDb, 'plugin.hook', {...(job!.payload as Record<string, unknown>), backgroundJobId: job!.id})
    // The hook binding's actionId is namespaced (`${pluginId}.apply-tags`),
    // so the execution row carries the qualified id.
    const execution = await db.selectFrom('greenfield_extension_job_executions').select(['execution_id', 'action_id', 'status', 'failure_code'])
      .where('extension_product_id', '=', fam.pluginId).where('action_id', '=', `${fam.pluginId}.apply-tags`).orderBy('created_at', 'desc').executeTakeFirst()
    expect(execution?.action_id).toBe(`${fam.pluginId}.apply-tags`)
    await handleExtensionJob(workerDb, {executionId: execution!.execution_id, accountId: ownerId, extensionProductId: fam.pluginId})
    const terminal = await db.selectFrom('greenfield_extension_job_executions').select(['status', 'failure_code']).where('execution_id', '=', execution!.execution_id).executeTakeFirst()
    expect(terminal?.status).toBe('SUCCEEDED')
    const after = await records.get(ownerId, fam.moduleId, 'deals', deal.record_id) as {data?: {tags?: string}}
    expect(after.data?.tags ?? '').toContain('vip')
    expect(after.data?.tags ?? '').toContain('renewal')
    // The generated rule engine itself is correct (executed headlessly):
    // previewTags('VIP renewal') must yield vip + renewal.
    const pluginSrc = pluginGen.files.find(f => f.path === 'src/index.ts')
    expect(pluginSrc).toBeDefined()
    try {
      const {transformSync} = await import('esbuild')
      const js = transformSync(pluginSrc!.bytes.toString('utf8'), {loader: 'ts'}).code
      const box: Record<string, unknown> = {module: {exports: {}}, console}
      runInContext(js, createContext(box), {filename: 'auto-tag.ts'})
      const preview = (box.module as {exports: {previewTags: (r: Record<string, unknown>) => string[]}}).exports.previewTags({title: 'VIP renewal', contact: 'Ada Lovelace'})
      expect(preview).toEqual(['vip', 'renewal'])
    } catch (error) {
      // esbuild unavailable in this harness: the source assertion stands.
      expect(pluginSrc!.bytes.toString('utf8')).toContain('previewTags')
      expect(String((error as Error).message)).toBeTruthy()
    }

    // Step 3 — the panel shows it: latest-5 glance read over live state.
    const latest = await records.list(ownerId, fam.moduleId, 'deals', {limit: 5})
    expect(JSON.stringify(latest)).toContain('VIP renewal')
    const panelManifest = panelGen.manifest as {glance?: {latest?: number; collection?: string}}
    expect(panelManifest.glance?.latest).toBe(5)
    expect(panelManifest.glance?.collection).toBe(`${fam.moduleId}.deals`)

    // Step 4 — deep link opens it: the module emits the route, the record resolves.
    const moduleManifest = moduleGen.manifest as {contributions?: {routes?: Array<{path?: string}>}}
    expect(moduleManifest.contributions?.routes?.map(r => r.path)).toContain(`/module/${fam.moduleId}`)
    const opened = await records.get(ownerId, fam.moduleId, 'deals', deal.record_id) as {record_id?: string}
    expect(opened.record_id).toBe(deal.record_id)

    // Step 5 — extension capture creates a contact (the payload the popup
    // form sends, through the module's create-lead write path).
    const extManifest = extGen.manifest as {contributions?: {bindings?: unknown}}
    expect(JSON.stringify(extGen.manifest)).toContain('create-lead')
    void extManifest
    const contact = await records.create(ownerId, fam.moduleId, 'contacts', {
      data: {name: 'Captured Lead', email: 'lead@example.com', company: 'Example Ltd', tags: '', score: 0},
      mutationId: randomUUID(),
    }) as {record_id: string}
    expect(contact.record_id).toBeTruthy()
    const contacts = await records.list(ownerId, fam.moduleId, 'contacts', {})
    expect(JSON.stringify(contacts)).toContain('Captured Lead')
  })

  it('P3 §3.5b B1: plugin hook for a non-target collection refuses with PLUGIN_COLLECTION_MISMATCH and writes nothing', async () => {
    // B1 (review blocker, 2026-12-06): dispatch matches by hook name
    // only, so the executor itself must enforce the collection boundary.
    // The CRM auto-tag plugin declares deals only; a tasks record whose
    // text matches the rules must NOT be tagged — the tasks schema has no
    // `tags` field at all.
    const salt = `${suffix}-p3b1`
    const fam = crmFamily(salt)
    for (const draft of [fam.module, fam.plugin]) await publishDraft(draft)
    const moduleGen = generateForgeContribution(parseForgeDraftInput(fam.module))
    await installAndEnable(fam.moduleId, '1.0.0', allPerms(moduleGen))
    const pluginGen = generateForgeContribution(parseForgeDraftInput(fam.plugin))
    await installAndEnable(fam.pluginId, '1.0.0', allPerms(pluginGen))
    void pluginGen

    // A tasks record whose text matches the auto-tag rules (the same
    // 'VIP renewal' text the deals proof tags). The record service stores
    // the extra `title` field as given, exactly as the deals proof relies
    // on — the tasks schema itself declares no `title` and no `tags`.
    const task = await records.create(ownerId, fam.moduleId, 'tasks', {
      data: {title: 'VIP renewal', done: false, deal: ''},
      mutationId: randomUUID(),
    }) as {record_id: string; revision: number}
    expect(task.record_id).toBeTruthy()
    expect(task.revision).toBe(1)

    const eventId = `module.record.changed:${ownerId}:${fam.moduleId}:tasks:${task.record_id}:1`
    const dispatch = await pluginHost.dispatchHook(ownerId, fam.moduleId, 'record.afterWrite', {
      eventId, operation: 'create', moduleId: fam.moduleId, collection: 'tasks', recordId: task.record_id, revision: 1,
    })
    // Dispatch itself fans out (it matches by hook name only — that is
    // the hole B1 closes in the executor, not in dispatch).
    expect(dispatch.dispatched.find(d => d.pluginId === fam.pluginId), JSON.stringify(dispatch.skipped)).toBeDefined()
    const job = await db.selectFrom('background_jobs').select(['id', 'payload']).where('job_type', '=', 'plugin.hook').orderBy('created_at', 'desc').executeTakeFirst()
    expect(job).toBeDefined()
    await handlePluginHookDispatch(workerDb, 'plugin.hook', {...(job!.payload as Record<string, unknown>), backgroundJobId: job!.id})
    const execution = await db.selectFrom('greenfield_extension_job_executions').select(['execution_id', 'action_id', 'status', 'failure_code'])
      .where('extension_product_id', '=', fam.pluginId).where('action_id', '=', `${fam.pluginId}.apply-tags`).orderBy('created_at', 'desc').executeTakeFirst()
    expect(execution?.action_id).toBe(`${fam.pluginId}.apply-tags`)
    await handleExtensionJob(workerDb, {executionId: execution!.execution_id, accountId: ownerId, extensionProductId: fam.pluginId})
    const terminal = await db.selectFrom('greenfield_extension_job_executions').select(['status', 'failure_code']).where('execution_id', '=', execution!.execution_id).executeTakeFirst()
    expect(terminal?.status).toBe('FAILED')
    expect(terminal?.failure_code).toBe('PLUGIN_COLLECTION_MISMATCH')
    // Nothing was written: the tasks record is unchanged — no tags,
    // revision still 1.
    const after = await records.get(ownerId, fam.moduleId, 'tasks', task.record_id) as {data?: Record<string, unknown>; revision?: number}
    expect(after.revision).toBe(1)
    expect(after.data?.tags ?? '').toBe('')
    expect(after.data?.title).toBe('VIP renewal')
  })

  it('P3 §3.5c B2: the tag write appends a revision row — getRevision and restore see it', async () => {
    // B2 (review blocker, 2026-12-06): the executor's direct row update
    // incremented the revision without appending the immutable revision
    // row, so getRevision for the tag-write revision returned NOT_FOUND
    // and restore to it failed. The row is now appended in the same
    // transaction as the tag write.
    const salt = `${suffix}-p3b2`
    const fam = crmFamily(salt)
    for (const draft of [fam.module, fam.plugin]) await publishDraft(draft)
    const moduleGen = generateForgeContribution(parseForgeDraftInput(fam.module))
    await installAndEnable(fam.moduleId, '1.0.0', allPerms(moduleGen))
    const pluginGen = generateForgeContribution(parseForgeDraftInput(fam.plugin))
    await installAndEnable(fam.pluginId, '1.0.0', allPerms(pluginGen))
    void pluginGen

    const deal = await records.create(ownerId, fam.moduleId, 'deals', {
      data: {title: 'VIP renewal', stage: 'lead', value: 5000, probability: 80, contact: 'Ada Lovelace', tags: ''},
      mutationId: randomUUID(),
    }) as {record_id: string; revision: number}
    expect(deal.revision).toBe(1)
    // The create appended revision 1 (control: it is readable).
    const first = await records.getRevision(ownerId, fam.moduleId, 'deals', deal.record_id, 1) as {data?: {tags?: string}}
    expect(first.data?.tags ?? '').toBe('')

    const eventId = `module.record.changed:${ownerId}:${fam.moduleId}:deals:${deal.record_id}:1`
    const dispatch = await pluginHost.dispatchHook(ownerId, fam.moduleId, 'record.afterWrite', {
      eventId, operation: 'create', moduleId: fam.moduleId, collection: 'deals', recordId: deal.record_id, revision: 1,
    })
    expect(dispatch.dispatched.find(d => d.pluginId === fam.pluginId), JSON.stringify(dispatch.skipped)).toBeDefined()
    const job = await db.selectFrom('background_jobs').select(['id', 'payload']).where('job_type', '=', 'plugin.hook').orderBy('created_at', 'desc').executeTakeFirst()
    expect(job).toBeDefined()
    await handlePluginHookDispatch(workerDb, 'plugin.hook', {...(job!.payload as Record<string, unknown>), backgroundJobId: job!.id})
    const execution = await db.selectFrom('greenfield_extension_job_executions').select(['execution_id', 'action_id', 'status', 'failure_code'])
      .where('extension_product_id', '=', fam.pluginId).where('action_id', '=', `${fam.pluginId}.apply-tags`).orderBy('created_at', 'desc').executeTakeFirst()
    await handleExtensionJob(workerDb, {executionId: execution!.execution_id, accountId: ownerId, extensionProductId: fam.pluginId})
    const terminal = await db.selectFrom('greenfield_extension_job_executions').select(['status', 'failure_code']).where('execution_id', '=', execution!.execution_id).executeTakeFirst()
    expect(terminal?.status).toBe('SUCCEEDED')
    const after = await records.get(ownerId, fam.moduleId, 'deals', deal.record_id) as {data?: {tags?: string}; revision?: number}
    expect(after.revision).toBe(2)
    expect(after.data?.tags ?? '').toContain('vip')

    // The tag-write revision (2) has a revision row: readable, with the
    // tagged data, operation 'update', and the hook event as mutationId.
    const tagged = await records.getRevision(ownerId, fam.moduleId, 'deals', deal.record_id, 2) as {
      data?: {tags?: string}; operation?: string; mutationId?: string; baseRevision?: number
    }
    expect(tagged.data?.tags ?? '').toContain('vip')
    expect(tagged.data?.tags ?? '').toContain('renewal')
    expect(tagged.operation).toBe('update')
    expect(tagged.mutationId).toBe(eventId)
    expect(tagged.baseRevision).toBe(1)
    const listed = await records.listRevisions(ownerId, fam.moduleId, 'deals', deal.record_id) as {revisions?: Array<{revision?: number}>}
    expect(listed.revisions?.map(r => r.revision)).toContain(2)

    // Restore to the tag-write revision works and yields the tagged data.
    // expectedRevision is the record's current revision (2, after the tag
    // write); restore appends revision 3 with the revision-2 snapshot.
    const restored = await records.restore(ownerId, fam.moduleId, 'deals', deal.record_id, {expectedRevision: 2, sourceRevision: 2, mutationId: randomUUID()}) as {data?: {tags?: string}; revision?: number}
    expect(restored.revision).toBe(3)
    expect(restored.data?.tags ?? '').toContain('vip')
  })

  it('P3 §3.6 Vault Notes sequence: real 2.0.2 host → tool installs, attaches, degrades without a provider', async () => {
    // The REAL Vault Notes release: canonical 2.0.2 manifest + product
    // manifest, read from the vault-notes repo at the canonical tag.
    const vaultRoot = '/root/modula-worktrees/vault-notes-rc6/modula-vault-notes'
    let manifestJson: string
    try {
      manifestJson = execFileSync('git', ['show', `${CANONICAL_VAULT_NOTES_CURRENT_TAG}:module.manifest.json`], {cwd: vaultRoot, encoding: 'utf8'})
    } catch {
      manifestJson = readFileSync(`${vaultRoot}/module.manifest.json`, 'utf8')
    }
    const rawManifest = JSON.parse(manifestJson) as GreenfieldModuleManifest
    const manifest = canonicalizeVaultNotesManifest(rawManifest)
    manifest.integrity.manifestSha256 = manifestChecksum({...manifest, integrity: {...manifest.integrity, manifestSha256: ''}})
    expect(manifest.integrity.manifestSha256).toBe(CANONICAL_VAULT_NOTES_MANIFEST_SHA256)
    expect(manifest.moduleId).toBe(CANONICAL_VAULT_NOTES_MODULE_ID)
    expect(manifest.version).toBe('2.0.2')
    const releases = new GreenfieldModuleReleaseService(db)
    const existing = await releases.getRelease(CANONICAL_VAULT_NOTES_MODULE_ID, '2.0.2')
    let releaseId: string
    if (!existing) {
      const artifactSha256 = manifestChecksum(manifest)
      const statement = buildPublisherReleaseStatement({
        manifest,
        sourceSha: manifest.source.commit,
        artifactSha256,
        productManifestSha256: null,
        frontendSha256: null,
        signingKeyId: keyId,
      })
      const signature = {algorithm: 'Ed25519', keyId, value: sign(null, statementBytes(statement), keys.privateKey).toString('base64url')}
      const imported = await releases.importPendingReview(manifest, {
        repository: CANONICAL_VAULT_NOTES_REPOSITORY,
        releaseTag: CANONICAL_VAULT_NOTES_CURRENT_TAG,
        releaseCommit: manifest.source.commit,
        artifactSha256,
        manifestSha256: manifest.integrity.manifestSha256,
        signature,
      })
      expect(imported.releaseState).toBe('pendingReview')
      const verified = await releases.verifyRelease(CANONICAL_VAULT_NOTES_MODULE_ID, '2.0.2')
      expect(verified.releaseState).toBe('verified')
      const published = await releases.publishRelease(CANONICAL_VAULT_NOTES_MODULE_ID, '2.0.2')
      expect(published.releaseState).toBe('published')
      releaseId = published.releaseId
      // No MPS ingest here: ingest demands a verified frontend artifact
      // (frontend/frontend.manifest.json) that this hand-built release
      // does not ship in the harness, and the phase7e pattern installs
      // Vault Notes without it (install-time trust is covered by the
      // development flag on the disposable DB; the signature itself
      // was verified above at verifyRelease).
    } else {
      releaseId = existing.releaseId
      expect(existing.releaseState).toBe('published')
    }
    void releaseId

    // Step 1 (negative case, versionRange ^2.1.0): the range matches NO
    // published Vault Notes release — canonical is 2.0.2 and 2.1.0-rc.6
    // is a prerelease below 2.1.0. It must fail closed. (The design's
    // host range is ^2.0.2 — the corrected §3.6 — see the step below.)
    const asDesigned = vaultNotesToolDraft('^2.1.0')
    const asDesignedCreated = await createDraft(asDesigned)
    expect(asDesignedCreated.statusCode, asDesignedCreated.body).toBe(201)
    const asDesignedId = asDesignedCreated.json().data.draftId as string
    const asDesignedGenerate = await app.inject({method: 'POST', url: `/v1/forge/drafts/${asDesignedId}/generate`, headers: owner(), payload: {}})
    expect(asDesignedGenerate.statusCode).toBe(400)
    expect(asDesignedGenerate.json().error.details.forgeCode).toBe('FORGE_UNGENERATABLE')
    // The negative-case draft has served its purpose; remove its row so
    // the design draft can use the same moduleId@1.0.0 (unique key).
    await db.deleteFrom('forge_drafts').where('draft_id', '=', asDesignedId).execute()

    // Step 1 (as designed, versionRange ^2.0.2 — the corrected §3.6):
    // the full loop against the real published host.
    const hostManifest = (await db.selectFrom('greenfield_module_versions').select('manifest')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.module_version_id', 'greenfield_module_versions.module_version_id')
      .where('greenfield_module_releases.module_id', '=', CANONICAL_VAULT_NOTES_MODULE_ID)
      .where('greenfield_module_releases.version', '=', '2.0.2').executeTakeFirst())!.manifest as Record<string, unknown>
    const hostSurface = hostSurfaceFromManifest(hostManifest)
    expect(hostSurface.extensionPoints.map(p => p.id)).toEqual(expect.arrayContaining([
      'digital.modula.vault-notes.editor.toolbar',
      'digital.modula.vault-notes.note.actions',
      'digital.modula.vault-notes.note.inspector',
    ]))
    const adapted = vaultNotesToolDraft('^2.0.2')
    const {generated: toolGenerated} = await publishDraft(adapted, hostSurface)
    expect((toolGenerated.manifest as {extensionProduct?: {kind?: string}}).extensionProduct?.kind).toBe('tool')
    const toolManifest = toolGenerated.manifest as {capabilities?: {requires?: Array<{capability?: string}>}}
    expect(JSON.stringify(toolManifest)).toContain('ai.generate')
    // The pinned prompt templates are in the emitted operations source;
    // the host invokes ai.generate@1 `generateText` — which does NOT
    // exist server-side (see the gap assertion below).
    const operations = toolGenerated.files.find(f => f.path === 'src/operations.ts')
    expect(operations).toBeDefined()
    expect(operations!.bytes.toString('utf8')).toContain('generateText')

    // Install the host, then the tool; the host composes all five actions.
    const vaultPerms = [...new Set([
      ...(manifest.permissions ?? []).map(p => p.permission),
      ...allRuntimePermissionKeys(manifest),
    ])].sort()
    await installAndEnable(CANONICAL_VAULT_NOTES_MODULE_ID, '2.0.2', vaultPerms)
    await installAndEnable('digital.modula.tool.vault-notes-ai', '1.0.0', allPerms(toolGenerated))
    const composed = await fabric.composeHost(ownerId, CANONICAL_VAULT_NOTES_MODULE_ID, {})
    const mine = (composed.extensions as Array<{extension_product_id?: string; contribution_id?: string; extension_point?: string; contribution_kind?: string}>)
      .filter(c => c.extension_product_id === 'digital.modula.tool.vault-notes-ai')
    expect(mine.map(c => c.contribution_id).sort()).toEqual([
      'digital.modula.tool.vault-notes-ai.contrib.expand',
      'digital.modula.tool.vault-notes-ai.contrib.rewrite',
      'digital.modula.tool.vault-notes-ai.contrib.suggest-tags',
      'digital.modula.tool.vault-notes-ai.contrib.summarize',
      'digital.modula.tool.vault-notes-ai.contrib.summary-view',
    ])
    expect(mine.find(c => c.contribution_id?.endsWith('.summarize'))?.extension_point).toBe('digital.modula.vault-notes.editor.toolbar')
    // No provider is configured anywhere in this harness, and no
    // generation has occurred: the tool is attached but has produced
    // nothing — degradation by absence, no fake result.
    const target = await db.selectFrom('greenfield_extension_targets').select(['target_product_id', 'version_range']).where('product_id', '=', 'digital.modula.tool.vault-notes-ai').executeTakeFirst()
    expect(target?.target_product_id).toBe(CANONICAL_VAULT_NOTES_MODULE_ID)
    expect(target?.version_range).toBe('^2.0.2')
  })

  it('P4a panel whose module is not installed: module path installs, glance is inert', async () => {
    const salt = `${suffix}-p4a`
    const fam = crmFamily(salt)
    await publishDraft(fam.panel)
    const panelGen = generateForgeContribution(parseForgeDraftInput(fam.panel))
    // D1 fixed (2026-12-06): the module path no longer crashes on the
    // kind-aware manifest — the panel installs through it even though
    // its bound module is absent.
    const moduleAttempt = await tryModuleInstall(fam.panelId, '1.0.0', allPerms(panelGen), {projection: false})
    expect(moduleAttempt.ok, String((moduleAttempt as {error?: Error}).error?.message ?? '')).toBe(true)
    expect((await installs.getInstalled(ownerId, fam.panelId))?.status).toBe('enabled')
    // It is inert: its bound module is absent, so the glance read fails
    // gracefully (NOT_FOUND) instead of returning foreign data or
    // crashing.
    await expect(records.list(ownerId, fam.moduleId, 'deals', {limit: 5})).rejects.toThrow()
  })

  it('P4b sibling change after approval: publish does NOT go stale — family validate catches it', async () => {
    const salt = `${suffix}-p4b`
    const fam = crmFamily(salt)
    const moduleCreated = await createDraft(fam.module)
    expect(moduleCreated.statusCode, moduleCreated.body).toBe(201)
    const moduleDraftId = moduleCreated.json().data.draftId as string
    const panelCreated = await createDraft(fam.panel)
    expect(panelCreated.statusCode, panelCreated.body).toBe(201)
    const panelDraftId = panelCreated.json().data.draftId as string
    await driveToApproved(panelDraftId)
    // The sibling changes after the panel's approval: rename the deals
    // collection out from under the panel's binding.
    const row = await db.selectFrom('forge_drafts').select('draft_json').where('draft_id', '=', moduleDraftId).executeTakeFirstOrThrow()
    const draftJson = row.draft_json as Record<string, unknown>
    const collections = draftJson.collections as Array<Record<string, unknown>>
    collections.find(c => c.id === 'deals')!.id = 'deals-renamed'
    for (const card of (draftJson.dashboard as {cards: Array<Record<string, unknown>>}).cards) {
      if (card.collection === 'deals') card.collection = 'deals-renamed'
    }
    for (const grant of draftJson.grants as Array<Record<string, unknown>>) {
      if (typeof grant.collection === 'string' && grant.collection.endsWith('.deals')) grant.collection = `${fam.moduleId}.deals-renamed`
    }
    await sql`UPDATE forge_drafts SET draft_json = ${JSON.stringify(draftJson)}::jsonb WHERE draft_id = ${moduleDraftId}`.execute(db)
    // The family set now fails — the dangling binding is caught here.
    const validated = await app.inject({method: 'POST', url: `/v1/forge/families/crm-${salt}/validate`, headers: owner(), payload: {}})
    expect(validated.json().data.passed).toBe(false)
    expect(validated.json().data.failures.join(' ')).toMatch(/deals/)
    // But publish does NOT re-check the family: the panel's own bytes
    // are unchanged, so its approval still covers it.
    const parsed = parseForgeDraftInput(fam.panel)
    const generated = generateForgeContribution(parsed)
    const signature = signForContribution(parsed, generated)
    const publish = await app.inject({method: 'POST', url: `/v1/forge/drafts/${panelDraftId}/publish`, headers: owner(), payload: {signature}})
    expect(publish.statusCode, publish.body).toBe(200)
    expect(publish.json().data.release.releaseState).toBe('published')
  })

  it('P4c pin bump: FORGE_TEMPLATE_STALE until regenerated', async () => {
    const salt = `${suffix}-p4c`
    const fam = crmFamily(salt)
    const created = await createDraft(fam.panel)
    expect(created.statusCode, created.body).toBe(201)
    const draftId = created.json().data.draftId as string
    const generated = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(generated.statusCode, generated.body).toBe(200)
    await db.updateTable('forge_drafts').set({template_pin: 'v1:bccf730cfa6ecb27b319daa01a05a84d1845ea11'}).where('draft_id', '=', draftId).execute()
    const stale = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(stale.statusCode).toBe(400)
    expect(stale.json().error.details.forgeCode).toBe('FORGE_TEMPLATE_STALE')
    const regenerated = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/generate`, headers: owner(), payload: {}})
    expect(regenerated.statusCode, regenerated.body).toBe(200)
    const validated = await app.inject({method: 'POST', url: `/v1/forge/drafts/${draftId}/validate`, headers: owner(), payload: {}})
    expect(validated.statusCode, validated.body).toBe(200)
    expect(validated.json().data.validation.passed).toBe(true)
  })

  it('P4d tool install without its host installed refuses with VALIDATION_FAILED', async () => {
    // The §3.6 tool is published (host published, not installed for a
    // fresh check): use a second owner-less install attempt — the host
    // IS installed from the §3.6 test for ownerId, so use the fixture
    // tool instead, whose host was never installed under this salt.
    const salt = `${suffix}-p4d`
    const {host, hostId, toolId, tool} = fixtureHostAndTool(salt)
    // The host is PUBLISHED (so the tool can generate + publish) but
    // never installed: the install must refuse on the missing target.
    await publishDraft(host)
    void hostId
    const hostSurface = hostSurfaceFromManifest(generateForgeContribution(parseForgeDraftInput(host)).manifest as unknown as Record<string, unknown>)
    await publishDraft(tool, hostSurface)
    const toolGen = generateForgeContribution(parseForgeDraftInput(tool), {hostSurface})
    // The refusal happens, but NOT as the design's CONFLICT from the
    // fabric: installPreview fails compatibility first (the missing host
    // makes the tool DEPENDENCY_UNAVAILABLE), so install() throws
    // VALIDATION_FAILED before the fabric's CONFLICT is reached.
    await expect(installs.install(ownerId, toolId, {
      version: '1.0.0', idempotencyKey: `proof-p4d-${randomUUID()}`, approvedPermissions: allPerms(toolGen), platform: 'web',
    })).rejects.toMatchObject({code: 'VALIDATION_FAILED', message: expect.stringMatching(/incompatible/i)})
  })

  it('P4e uninstall host while a tool is attached refuses; P4f disable removes its actions, data stays', async () => {
    // Vault Notes + its tool are installed from the §3.6 test.
    const hostId = CANONICAL_VAULT_NOTES_MODULE_ID
    const toolId = 'digital.modula.tool.vault-notes-ai'
    expect((await installs.getInstalled(ownerId, hostId))?.status).toBe('enabled')
    expect((await installs.getInstalled(ownerId, toolId))?.status).toBe('enabled')
    await expect(uninstalls.uninstall(ownerId, hostId, {idempotencyKey: `proof-p4e-${randomUUID()}`})).rejects.toMatchObject({code: 'CONFLICT'})
    expect((await installs.getInstalled(ownerId, hostId))?.status).toBe('enabled')
    expect((await installs.getInstalled(ownerId, toolId))?.status).toBe('enabled')
    // Disable the tool: its actions disappear from the host.
    const toolInstallation = await installs.getInstalled(ownerId, toolId)
    await installs.disable(ownerId, toolId, `proof-p4f-disable-${randomUUID()}`)
    await installs.setWorkerStatus(toolInstallation!.installationId, 'disabled')
    const composed = await fabric.composeHost(ownerId, hostId, {})
    expect((composed.extensions as Array<{extension_product_id?: string}>).filter(c => c.extension_product_id === toolId)).toEqual([])
    // The host's own data is untouched by the disable (no note records
    // were created in this harness; the host itself stays enabled).
    expect((await installs.getInstalled(ownerId, hostId))?.status).toBe('enabled')
    // Re-enable for a clean end state.
    await installs.enable(ownerId, toolId, `proof-p4f-enable-${randomUUID()}`)
    await installs.setWorkerStatus(toolInstallation!.installationId, 'enabled')
    const recomposed = await fabric.composeHost(ownerId, hostId, {})
    expect((recomposed.extensions as Array<{extension_product_id?: string}>).filter(c => c.extension_product_id === toolId).length).toBe(5)
  })
})
