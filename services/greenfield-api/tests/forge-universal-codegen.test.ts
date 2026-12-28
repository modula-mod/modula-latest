/**
 * Forge Universal Generator — acceptance B1–B6 (design §5.3).
 *
 * Pure, no DB: per-type parse/generate/validate round-trips with
 * determinism (two generations, identical packageSha256) and survival
 * checks (B1); B2 byte-equality for legacy modules; B3 negative parse
 * cases, all failing closed with FORGE_UNGENERATABLE; B4 family-set
 * validation over the CRM family (§3) incl. the family-with-tool case,
 * the host-removed case and the standalone published-host case; B5
 * AiBuildPlanV2 fixtures (4-item CRM plan + 1-item Vault Notes plan);
 * B6 template pin v8 + per-type template manifests agree with codegen.
 *
 * The DB-backed publish loop (R1 kind-aware import incl. tools, the
 * family validate route, the CRM family HTTP loop) lives in
 * forge-codegen-publish.test.ts.
 */
import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {
  FORGE_TEMPLATE_PIN,
  familyMemberFromDraft,
  generateForgeContribution,
  isLegacyModule,
  parseForgeDraftInput,
  validateFamilySet,
  validateGeneratedContribution,
  type ForgeDraftInput,
  type ForgeFamilyMember,
} from '../src/forge/codegen.js'
import {hostSurfaceFromManifest} from '../src/forge/codegen-tool.js'
import {planItemToDraftBody, planToDrafts} from '../src/forge/plan-to-draft.js'
import {canonicalPackageBytes, sha256Hex} from '../src/forge/codegen-shared.js'

const vaultNotesManifest = JSON.parse(
  readFileSync(new URL('./fixtures/vault-notes-2.1.0-rc.6.module.json', import.meta.url), 'utf8'),
) as Record<string, unknown>
const fixtureHostManifest = JSON.parse(
  readFileSync(new URL('./fixtures/fixture-host.module.json', import.meta.url), 'utf8'),
) as Record<string, unknown>
const vaultSurface = hostSurfaceFromManifest(vaultNotesManifest)
const fixtureSurface = hostSurfaceFromManifest(fixtureHostManifest)

function expectUngeneratable(fn: () => unknown, label: string): void {
  try {
    fn()
  } catch (error) {
    expect((error as {forgeCode?: string}).forgeCode, label).toBe('FORGE_UNGENERATABLE')
    return
  }
  throw new Error(`expected FORGE_UNGENERATABLE for ${label}, but the draft parsed`)
}

/** Parse → generate → validate, asserting the round-trip passes and is
 * deterministic (a second generation has the identical packageSha256).
 * Tools need their host surface; every other type generates standalone. */
function roundTrip(
  draft: Record<string, unknown>,
  opts: {hostSurface?: typeof vaultSurface} = {},
): {input: ForgeDraftInput; generated: ReturnType<typeof generateForgeContribution>} {
  const input = parseForgeDraftInput(draft)
  const generated = generateForgeContribution(input, {hostSurface: opts.hostSurface})
  const result = validateGeneratedContribution(input, generated, opts.hostSurface ? {hostSurface: opts.hostSurface} : {})
  expect(result.passed, JSON.stringify(result.checks.filter(c => !c.passed))).toBe(true)
  const again = generateForgeContribution(input, {hostSurface: opts.hostSurface})
  expect(again.packageSha256).toBe(generated.packageSha256)
  expect(generated.templatePin).toBe(FORGE_TEMPLATE_PIN)
  return {input, generated}
}

const CRM_PERMISSIONS = (collections: string[]): Array<{permission: string; reason: string}> =>
  collections.flatMap(collection => [
    {permission: `records:module.digital.modula.crm.${collection}:read`, reason: `Read ${collection}`},
    {permission: `records:module.digital.modula.crm.${collection}:write`, reason: `Write ${collection}`},
  ])

/** The §3.1 CRM module draft, with the two build-phase corrections the
 * design fixture needs: namespaced permissions (bare records.read /
 * records.write are not supported module permissions) and grants[]
 * mirroring every member binding that points at this module (the
 * module declares its grants; the family check verifies them exactly). */
const CRM_MODULE: Record<string, unknown> = {
  contributionType: 'module',
  template: 'records',
  moduleId: 'digital.modula.crm',
  version: '1.0.0',
  name: 'CRM',
  description: 'Contacts, companies, deals pipeline, tasks, notes and activity — everything stays on your device.',
  family: {id: 'crm', displayName: 'CRM'},
  permissions: CRM_PERMISSIONS(['contacts', 'companies', 'deals', 'tasks', 'notes', 'activities']),
  collections: [
    {id: 'contacts', title: 'Contacts', fields: [
      {name: 'name', type: 'string', required: true},
      {name: 'email', type: 'string'},
      {name: 'company', type: 'string'},
      {name: 'tags', type: 'string'},
      {name: 'score', type: 'number'}]},
    {id: 'companies', title: 'Companies', fields: [
      {name: 'name', type: 'string', required: true},
      {name: 'website', type: 'string'}]},
    {id: 'deals', title: 'Deals', fields: [
      {name: 'stage', type: 'enum', required: true, enumValues: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']},
      {name: 'value', type: 'number'},
      {name: 'probability', type: 'number'},
      {name: 'contact', type: 'string'},
      {name: 'tags', type: 'string'}]},
    {id: 'tasks', title: 'Tasks', fields: [
      {name: 'due', type: 'date'},
      {name: 'done', type: 'boolean'},
      {name: 'deal', type: 'string'}]},
    {id: 'notes', title: 'Notes', fields: [
      {name: 'body', type: 'string', required: true},
      {name: 'deal', type: 'string'}]},
    {id: 'activities', title: 'Activity', fields: [
      {name: 'kind', type: 'enum', required: true, enumValues: ['email', 'call', 'meeting']},
      {name: 'summary', type: 'string'},
      {name: 'deal', type: 'string'}]},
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
    {collection: 'digital.modula.crm.deals', grantedTo: 'modula.plugin.crm-auto-tag', mode: 'write', via: 'action'},
    {collection: 'digital.modula.crm.deals', grantedTo: 'digital.modula.panel.crm-glance', mode: 'read', via: 'records'},
    {collection: 'digital.modula.crm.tasks', grantedTo: 'digital.modula.panel.crm-glance', mode: 'read', via: 'records'},
    {collection: 'digital.modula.crm.contacts', grantedTo: 'digital.modula.extension.crm-capture', mode: 'write', via: 'function'},
  ],
  sourceRepository: 'modula-mod/modula-crm',
}

/** The §3.2 CRM plugin draft (auto-tag), verbatim from the design. */
const CRM_PLUGIN: Record<string, unknown> = {
  contributionType: 'plugin',
  template: 'auto-tag',
  moduleId: 'modula.plugin.crm-auto-tag',
  version: '1.0.0',
  name: 'CRM Auto-tag',
  description: 'Tags CRM deals and contacts from keywords in their text, as they are written.',
  family: {id: 'crm', displayName: 'CRM'},
  permissions: [
    {permission: 'records:module.digital.modula.crm.deals:read', reason: 'Read deal and contact text to match tag rules'},
    {permission: 'records:module.digital.modula.crm.deals:write', reason: 'Write the computed tags onto the record'},
  ],
  target: {moduleId: 'digital.modula.crm', versionRange: '^1.0.0', collection: 'deals'},
  rules: [
    {id: 'vip', match: {field: 'title', pattern: 'vip', kind: 'keyword'}, tag: 'vip'},
    {id: 'renewal', match: {field: 'title', pattern: 'renew', kind: 'keyword'}, tag: 'renewal', stopOnMatch: true},
    {id: 'enterprise', match: {field: 'contact', pattern: '@enterprise', kind: 'keyword'}, tag: 'enterprise'},
  ],
  hooks: [{hook: 'record.afterWrite', actionId: 'apply-tags', requiredCapability: 'records.write'}],
  bindings: [
    {collection: 'digital.modula.crm.deals', mode: 'write', via: 'action', actionId: 'apply-tags', capabilities: ['records.read', 'records.write']},
  ],
  links: [{target: 'digital.modula.crm', route: '/module/digital.modula.crm', label: 'Open in CRM'}],
}

/** The §3.3 CRM panel draft (glance), verbatim from the design. */
const CRM_PANEL: Record<string, unknown> = {
  contributionType: 'panel',
  template: 'glance',
  moduleId: 'digital.modula.panel.crm-glance',
  version: '1.0.0',
  name: 'CRM Glance',
  description: "Pipeline value and today's follow-ups at a glance, in the composer panel.",
  family: {id: 'crm', displayName: 'CRM'},
  permissions: [],
  surface: 'composer.media-panel',
  systemImage: 'briefcase',
  frameHeightPt: 300,
  bindings: [
    {collection: 'digital.modula.crm.deals', mode: 'read', via: 'records', capabilities: ['records.read']},
    {collection: 'digital.modula.crm.tasks', mode: 'read', via: 'records', capabilities: ['records.read']},
  ],
  glance: {collection: 'digital.modula.crm.deals', showCount: true, latest: 5, titleField: 'title'},
  links: [{target: 'digital.modula.crm', route: '/module/digital.modula.crm', label: 'Open pipeline', context: {recordId: '{record.id}'}}],
}

/** The §3.4 CRM extension draft (notes), verbatim from the design. */
const CRM_EXTENSION: Record<string, unknown> = {
  contributionType: 'extension',
  template: 'notes',
  moduleId: 'digital.modula.extension.crm-capture',
  version: '1.0.0',
  name: 'CRM Capture',
  description: 'Capture a lead from any web page into the CRM, from the browser toolbar.',
  family: {id: 'crm', displayName: 'CRM'},
  permissions: ['activeTab', 'storage'],
  matches: ['https://*/*', 'http://*/*'],
  popup: {blocks: [
    {kind: 'heading', label: 'Capture lead', props: {text: 'Capture lead'}},
    {kind: 'form', label: 'Lead', props: {fields: 'name,email,company'}},
    {kind: 'button', label: 'Save to CRM', props: {label: 'Save to CRM'}},
  ]},
  bindings: [
    {collection: 'digital.modula.crm.contacts', mode: 'write', via: 'function', functionId: 'create-lead', capabilities: ['records.write']},
  ],
  links: [{target: 'digital.modula.crm', route: '/module/digital.modula.crm', label: 'Open in CRM'}],
}

/** The formatter + automation tool drafts, exactly as stored in
 * templates/modula-tool/ (read back from the stored manifests). */
const FORMATTER_TOOL: Record<string, unknown> = {
  moduleId: 'digital.modula.tool.fixture-notes-format',
  contributionType: 'tool',
  template: 'formatter',
  version: '1.0.0',
  name: 'Fixture Notes Formatter',
  description: 'Local formatting transforms for Fixture Notes — no model, no network.',
  permissions: [
    {permission: 'records:module.digital.modula.fixture-notes.note:read', reason: 'Read notes to format them'},
    {permission: 'records:module.digital.modula.fixture-notes.note:write', reason: 'Write formatted notes back through the host function'},
  ],
  host: {moduleId: 'digital.modula.fixture-notes', versionRange: '^1.0.0'},
  contributions: [
    {id: 'digital.modula.tool.fixture-notes-format.contrib.title-case', title: 'Title Case', kind: 'toolbar.action', extensionPoint: 'digital.modula.fixture-notes.editor.toolbar', actionId: 'format-title-case', requiredCapability: 'notes.editor.contribute'},
    {id: 'digital.modula.tool.fixture-notes-format.contrib.markdown-cleanup', title: 'Clean Up Markdown', kind: 'toolbar.action', extensionPoint: 'digital.modula.fixture-notes.editor.toolbar', actionId: 'format-markdown-cleanup', requiredCapability: 'notes.editor.contribute'},
  ],
  operations: [
    {id: 'title-case', kind: 'title-case', contributionId: 'digital.modula.tool.fixture-notes-format.contrib.title-case', input: 'selection', output: 'preview'},
    {id: 'markdown-cleanup', kind: 'markdown-cleanup', contributionId: 'digital.modula.tool.fixture-notes-format.contrib.markdown-cleanup', input: 'selection', output: 'preview'},
  ],
  bindings: [
    {collection: 'digital.modula.fixture-notes.note', mode: 'read', via: 'records', capabilities: ['records.read']},
    {collection: 'digital.modula.fixture-notes.note', mode: 'write', via: 'function', functionId: 'note-update', capabilities: ['records.write']},
  ],
}
const AUTOMATION_TOOL: Record<string, unknown> = {
  moduleId: 'digital.modula.tool.fixture-notes-auto-tag',
  contributionType: 'tool',
  template: 'automation',
  version: '1.0.0',
  name: 'Fixture Notes Auto Tag',
  description: 'Tags new notes automatically when they are created.',
  permissions: [
    {permission: 'records:module.digital.modula.fixture-notes.note:write', reason: 'Add tags to new notes through the host function'},
    {permission: 'records:module.digital.modula.fixture-notes.tag:read', reason: 'Read tags'},
    {permission: 'notes.events.subscribe', reason: 'Subscribe to note creation events'},
  ],
  host: {moduleId: 'digital.modula.fixture-notes', versionRange: '^1.0.0'},
  contributions: [
    {id: 'digital.modula.tool.fixture-notes-auto-tag.contrib.auto-tag', title: 'Auto tag on save', kind: 'background.action', extensionPoint: 'digital.modula.fixture-notes.note.after-save', actionId: 'auto-tag', requiredCapability: 'notes.events.subscribe'},
  ],
  rules: [
    {id: 'tag-urgent', event: 'vault.note.created.v1', match: {field: 'title', pattern: 'urgent', kind: 'keyword'}, action: {functionId: 'note-add-tag', args: {tag: 'urgent'}}},
  ],
  bindings: [
    {collection: 'digital.modula.fixture-notes.note', mode: 'write', via: 'function', functionId: 'note-add-tag', capabilities: ['records.write']},
    {collection: 'digital.modula.fixture-notes.tag', mode: 'read', via: 'records', capabilities: ['records.read']},
  ],
}

/** The §3.6 AI Power Up for Vault Notes draft. The host versionRange is
 * '>=2.1.0-rc.6 <3.0.0': the design's '^2.1.0' does not admit the rc
 * host under the live range checker (a prerelease sorts below its
 * release), so the fixture widens the range to the actual host; the
 * plan mapping (B5) still emits the design's '^2.1.0' byte-for-byte. */
const VAULT_AI_TOOL: Record<string, unknown> = {
  moduleId: 'digital.modula.tool.vault-notes-ai',
  contributionType: 'tool',
  template: 'ai-assistant',
  version: '1.0.0',
  name: 'AI Power Up for Vault Notes',
  description: 'AI summaries, rewrites and tag suggestions for Vault Notes, powered by the host model.',
  permissions: [
    {permission: 'records:module.digital.modula.vault-notes.note:read', reason: 'Read notes to summarize, expand and tag them'},
    {permission: 'records:module.digital.modula.vault-notes.note:write', reason: 'Write summaries and rewrites back through host functions'},
    {permission: 'records:module.digital.modula.vault-notes.tag:read', reason: 'Read tags to suggest new ones'},
    {permission: 'notes.editor.contribute', reason: 'Contribute AI actions to the note editor'},
    {permission: 'notes.actions.contribute', reason: 'Contribute AI actions to the note menu'},
  ],
  host: {moduleId: 'digital.modula.vault-notes', versionRange: '>=2.1.0-rc.6 <3.0.0'},
  hostCapabilities: [{id: 'ai.generate', version: '1', required: true}],
  sourceRepository: 'modula-mod/modula-tool-vault-notes-ai',
  contributions: [
    {id: 'digital.modula.tool.vault-notes-ai.contrib.summarize', title: 'Summarize note', kind: 'toolbar.action', extensionPoint: 'digital.modula.vault-notes.editor.toolbar', actionId: 'ai-summarize', requiredCapability: 'notes.editor.contribute'},
    {id: 'digital.modula.tool.vault-notes-ai.contrib.expand', title: 'Expand selection', kind: 'editor.command', extensionPoint: 'digital.modula.vault-notes.editor.command', actionId: 'ai-expand', requiredCapability: 'notes.editor.contribute'},
    {id: 'digital.modula.tool.vault-notes-ai.contrib.rewrite', title: 'Rewrite selection', kind: 'menu.item', extensionPoint: 'digital.modula.vault-notes.note.actions', actionId: 'ai-rewrite', requiredCapability: 'notes.actions.contribute'},
    {id: 'digital.modula.tool.vault-notes-ai.contrib.summary-view', title: 'AI summary', kind: 'view.section', extensionPoint: 'digital.modula.vault-notes.note.inspector', viewId: 'ai-summary'},
    {id: 'digital.modula.tool.vault-notes-ai.contrib.suggest-tags', title: 'Suggest tags', kind: 'menu.item', extensionPoint: 'digital.modula.vault-notes.note.actions', actionId: 'ai-suggest-tags', requiredCapability: 'notes.actions.contribute'},
  ],
  operations: [
    {id: 'summarize', kind: 'summarize', contributionId: 'digital.modula.tool.vault-notes-ai.contrib.summarize', input: 'note', output: 'preview'},
    {id: 'expand', kind: 'expand', contributionId: 'digital.modula.tool.vault-notes-ai.contrib.expand', input: 'selection', output: 'preview'},
    {id: 'rewrite', kind: 'rewrite', contributionId: 'digital.modula.tool.vault-notes-ai.contrib.rewrite', input: 'selection', output: 'preview'},
    {id: 'suggest-tags', kind: 'tag', contributionId: 'digital.modula.tool.vault-notes-ai.contrib.suggest-tags', input: 'note', output: 'apply'},
  ],
  bindings: [
    {collection: 'digital.modula.vault-notes.note', mode: 'read', via: 'records', capabilities: ['records.read']},
    {collection: 'digital.modula.vault-notes.note', mode: 'write', via: 'function', functionId: 'note-update', capabilities: ['records.write']},
    {collection: 'digital.modula.vault-notes.tag', mode: 'read', via: 'records', capabilities: ['records.read']},
    {collection: 'digital.modula.vault-notes.note', mode: 'write', via: 'function', functionId: 'note-add-tag', capabilities: ['records.write']},
  ],
  links: [{target: 'digital.modula.vault-notes', route: '/module/digital.modula.vault-notes/note', label: 'Open note', context: {recordId: '{record.id}'}}],
}

/** Build family members the way the service does: re-derive each draft,
 * take the member summary, and enrich it with the emitted routes (from
 * the navigation registry + module routes) and the plugin's emitted
 * action id — the facts validateFamilySet's link/action checks need. */
function membersFor(drafts: Record<string, unknown>[]): ForgeFamilyMember[] {
  const inputs = drafts.map(draft => parseForgeDraftInput(draft))
  // A tool draft needs its host surface to generate: resolve it from a
  // sibling host draft in the same set (the service does the same from
  // the family set or the registry).
  const surfaceFor = (input: ForgeDraftInput): typeof vaultSurface | undefined => {
    if (input.contributionType !== 'tool' || !input.host) return undefined
    const hostInput = inputs.find(candidate => candidate.moduleId === input.host!.moduleId)
    if (!hostInput) return undefined
    return hostSurfaceFromManifest(generateForgeContribution(hostInput).manifest as Record<string, unknown>)
  }
  return inputs.map(input => {
    const hostSurface = surfaceFor(input)
    const member = familyMemberFromDraft(input)
    if (hostSurface) member.hostSurface = hostSurface
    if (input.contributionType === 'tool' && !hostSurface) return member
    const generated = generateForgeContribution(input, hostSurface ? {hostSurface} : {})
    const manifest = generated.manifest as Record<string, unknown>
    const routes: string[] = []
    const nav = manifest.navigationRegistry as {items?: Array<{route?: string}>} | undefined
    for (const item of nav?.items ?? []) if (typeof item.route === 'string') routes.push(item.route)
    const contribRoutes = (manifest.contributions as {routes?: Array<{path?: string}>} | undefined)?.routes
    for (const route of contribRoutes ?? []) if (typeof route.path === 'string') routes.push(route.path)
    if (routes.length) member.routes = routes
    const actions = (manifest.contributions as {interModuleActions?: Array<{actionId?: string}>} | undefined)?.interModuleActions
    if (actions?.[0]?.actionId) member.actions = [actions[0].actionId]
    return member
  })
}

describe('B1 module templates', () => {
  const base = (template: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    contributionType: 'module',
    template,
    moduleId: `digital.modula.test-${template}`,
    version: '1.0.0',
    name: `Test ${template}`,
    description: `Test module for the ${template} template.`,
    permissions: [{permission: 'records:module.digital.modula.test.records:read', reason: 'Read test records'}],
    ...extra,
  })
  it('basic round-trips with static blocks', () => {
    const {generated} = roundTrip(base('basic', {
      moduleId: 'digital.modula.test-basic',
      permissions: [],
      blocks: [
        {kind: 'heading', label: 'Welcome'},
        {kind: 'text', label: 'Hello, Modula'},
        {kind: 'button', label: 'Start', props: {action: 'start'}},
      ],
    }))
    expect((generated.manifest as Record<string, unknown>).moduleId).toBe('digital.modula.test-basic')
  })
  it('records round-trips with field-derived schemas', () => {
    const {generated} = roundTrip(base('records', {
      moduleId: 'digital.modula.test-records',
      collections: [{id: 'notes', title: 'Notes', fields: [
        {name: 'body', type: 'string'},
      ]}],
    }))
    const schemas = ((generated.manifest.contributions as Record<string, unknown>).schemas as Array<Record<string, unknown>>)
    expect(schemas).toHaveLength(1)
    expect(schemas[0]!.collection).toBe('notes')
    expect(schemas[0]!.schema).toBeDefined()
  })
  it('dashboard requires cards and round-trips', () => {
    const {generated} = roundTrip(base('dashboard', {
      moduleId: 'digital.modula.test-dashboard',
      collections: [{id: 'deals', title: 'Deals', fields: [
        {name: 'value', type: 'number'},
      ]}],
      dashboard: {cards: [{collection: 'deals', aggregate: 'sum', field: 'value', title: 'Pipeline value'}]},
    }))
    expect(generated.manifest).toBeDefined()
    expectUngeneratable(() => parseForgeDraftInput(base('dashboard', {
      moduleId: 'digital.modula.test-dashboard',
      collections: [{id: 'deals', title: 'Deals', fields: [{name: 'value', type: 'number'}]}],
    })), 'dashboard without cards')
  })
  it('document requires exactly one collection with a body field', () => {
    roundTrip(base('document', {
      moduleId: 'digital.modula.test-document',
      collections: [{id: 'doc', title: 'Document', fields: [
        {name: 'body', type: 'string', required: true},
      ]}],
    }))
  })
  it('intelligence emits the scoring functions', () => {
    const {generated} = roundTrip(base('intelligence', {
      moduleId: 'digital.modula.test-intelligence',
      collections: [{id: 'leads', title: 'Leads', fields: [
        {name: 'name', type: 'string', required: true},
        {name: 'score', type: 'number'},
      ]}],
      functions: [{id: 'score-lead', title: 'Score lead', executionMode: 'server', mutating: false, capabilities: ['records.read']}],
      scoring: {field: 'score', rules: [{when: {field: 'name', equals: 'VIP'}, weight: 10}], suggest: true},
    }))
    const functions = ((generated.manifest.contributions as Record<string, unknown>).functions as Array<Record<string, unknown>>)
    expect(functions.map(f => f.id)).toContain('digital.modula.test-intelligence.function.score-record')
    expect(functions.map(f => f.id)).toContain('digital.modula.test-intelligence.function.suggest-next-step')
  })
  it('the CRM module (§3.1) round-trips', () => {
    const {generated} = roundTrip(CRM_MODULE)
    expect((generated.productManifest.identity as Record<string, unknown>).kind).toBe('module')
    const schemas = ((generated.manifest.contributions as Record<string, unknown>).schemas as Array<unknown>)
    expect(schemas).toHaveLength(6)
  })
})

describe('B1 panel templates', () => {
  const base = (template: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    contributionType: 'panel',
    template,
    moduleId: `digital.modula.panel.test-${template}`,
    version: '1.0.0',
    name: `Test ${template}`,
    description: `Test panel for the ${template} template.`,
    permissions: [],
    surface: 'composer.media-panel',
    ...extra,
  })
  it('scratchpad round-trips with no binding', () => {
    const {generated} = roundTrip(base('scratchpad', {
      items: {fields: [{name: 'title', type: 'string', required: true}, {name: 'body', type: 'string'}]},
    }))
    expect((generated.manifest as Record<string, unknown>).template).toBe('scratchpad')
    expect((generated.files.find(f => f.path === 'src/index.ts')?.bytes.toString('utf8') ?? '')).toContain('FlatList')
  })
  it('glance round-trips (the §3.3 CRM panel)', () => {
    const {generated} = roundTrip(CRM_PANEL)
    expect((generated.manifest as Record<string, unknown>).template).toBe('glance')
  })
  it('composer round-trips with exactly one write-via-function binding', () => {
    roundTrip(base('composer', {
      bindings: [{collection: 'digital.modula.crm.tasks', mode: 'write', via: 'function', functionId: 'create-task', capabilities: ['records.write']}],
      composer: {collection: 'digital.modula.crm.tasks', functionId: 'create-task', fields: ['title', 'due']},
    }))
  })
  it('utility calculator round-trips', () => {
    roundTrip(base('utility', {
      utility: {kind: 'calculator', spec: {operations: ['add', 'subtract', 'multiply', 'divide']}},
    }))
  })
  it('utility timer round-trips', () => {
    roundTrip(base('utility', {
      moduleId: 'digital.modula.panel.test-timer',
      utility: {kind: 'timer', spec: {presetsMinutes: [5, 25], stopwatch: true}},
    }))
  })
  it('utility converter round-trips', () => {
    roundTrip(base('utility', {
      moduleId: 'digital.modula.panel.test-converter',
      utility: {kind: 'converter', spec: {units: [{category: 'length', from: 'm', to: 'km'}]}},
    }))
  })
})

describe('B1 game templates', () => {
  const base = (template: string, game: Record<string, unknown>): Record<string, unknown> => ({
    contributionType: 'game',
    template,
    moduleId: `digital.modula.game.test-${template}`,
    version: '1.0.0',
    name: `Test ${template}`,
    description: `Test game for the ${template} template.`,
    permissions: [],
    game,
  })
  it('arcade round-trips on the pinned Phaser engine', () => {
    const {generated} = roundTrip(base('arcade', {grid: {w: 20, h: 20}, lives: 3, collectible: 'coin', hazard: 'spike'}))
    expect((generated.productManifest.identity as Record<string, unknown>).kind).toBe('game')
    expect(generated.files.some(f => f.path === 'game/game.tgz')).toBe(true)
  })
  it('puzzle round-trips', () => {
    roundTrip(base('puzzle', {pieces: ['I', 'O', 'T', 'S'], linesToLevel: 10, hold: true}))
  })
  it('board round-trips on HTML5', () => {
    roundTrip(base('board', {board: {w: 8, h: 8}, pieces: ['pawn', 'rook', 'king'], winCondition: 'checkmate'}))
  })
  it('runner round-trips', () => {
    roundTrip(base('runner', {obstacles: ['spike', 'pit'], powerups: ['shield']}))
  })
  it('voxel round-trips on raw WebGL', () => {
    roundTrip(base('voxel', {worldSeed: 42, worldSize: {x: 16, y: 16, z: 16}, blocks: ['grass', 'dirt', 'stone']}))
  })
})

describe('B1 plugin templates', () => {
  const target = {moduleId: 'digital.modula.crm', versionRange: '^1.0.0', collection: 'deals'}
  const base = (template: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    contributionType: 'plugin',
    template,
    moduleId: `modula.plugin.test-${template}`,
    version: '1.0.0',
    name: `Test ${template}`,
    description: `Test plugin for the ${template} template.`,
    permissions: [
      {permission: 'records:module.digital.modula.crm.deals:read', reason: 'Read records'},
      {permission: 'records:module.digital.modula.crm.deals:write', reason: 'Write records'},
    ],
    target,
    bindings: [{collection: 'digital.modula.crm.deals', mode: 'write', via: 'action', actionId: 'apply-tags', capabilities: ['records.read', 'records.write']}],
    ...extra,
  })
  it('auto-tag round-trips (the §3.2 CRM plugin)', () => {
    const {generated} = roundTrip(CRM_PLUGIN)
    expect(((generated.productManifest.identity as Record<string, unknown>).kind)).toBe('plugin')
    const contributions = generated.manifest.contributions as {functions?: Array<{functionId?: string}>; interModuleActions?: Array<{actionId?: string}>; plugins?: Array<{pluginId?: string}>}
    expect(contributions.plugins?.[0]?.pluginId).toBe(CRM_PLUGIN.moduleId)
    expect((contributions.functions ?? []).map(fn => fn.functionId)).toContain('preview-tags')
    expect(contributions.interModuleActions?.[0]?.actionId).toBe('apply-tags')
    expect((generated.files.find(f => f.path === 'src/index.ts')?.bytes.toString('utf8') ?? '')).toContain('previewTags')
  })
  it('audit-trail round-trips', () => {
    roundTrip(base('audit-trail', {
      hooks: [{hook: 'record.afterWrite', actionId: 'append-audit', requiredCapability: 'records.write'}],
      audited: {collections: ['deals'], events: ['create', 'update']},
      bindings: [{collection: 'digital.modula.crm.deals', mode: 'write', via: 'action', actionId: 'append-audit', capabilities: ['records.read', 'records.write']}],
    }))
  })
  it('duplicate-guard round-trips', () => {
    roundTrip(base('duplicate-guard', {
      hooks: [{hook: 'record.beforeWrite', actionId: 'handle-duplicate', requiredCapability: 'records.read'}],
      keyFields: ['email'],
      onDuplicate: 'flag',
      bindings: [{collection: 'digital.modula.crm.deals', mode: 'write', via: 'action', actionId: 'handle-duplicate', capabilities: ['records.read', 'records.write']}],
    }))
  })
  it('digest round-trips with no hooks (job-triggered)', () => {
    roundTrip(base('digest', {
      digest: {collections: ['deals'], window: 'daily', includeCounts: true},
      bindings: [{collection: 'digital.modula.crm.deals', mode: 'read', via: 'records', capabilities: ['records.read']}],
    }))
  })
  it('archive round-trips', () => {
    roundTrip(base('archive', {
      hooks: [{hook: 'record.afterWrite', actionId: 'archive-records', requiredCapability: 'records.write'}],
      archive: {collection: 'deals', rule: {field: 'stage', equals: 'lost'}, archiveCollection: 'archived-deals'},
      bindings: [{collection: 'digital.modula.crm.deals', mode: 'write', via: 'action', actionId: 'archive-records', capabilities: ['records.read', 'records.write']}],
    }))
  })
})

describe('B1 extension templates', () => {
  const base = (template: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    contributionType: 'extension',
    template,
    moduleId: `digital.modula.extension.test-${template}`,
    version: '1.0.0',
    name: `Test ${template}`,
    description: `Test extension for the ${template} template.`,
    permissions: ['activeTab', 'storage'],
    matches: ['https://*/*'],
    ...extra,
  })
  it('notes round-trips (the §3.4 CRM extension)', () => {
    const {generated} = roundTrip(CRM_EXTENSION)
    expect((generated.manifest as Record<string, unknown>).manifest_version).toBe(3)
    expect(((generated.manifest as Record<string, unknown>).host_permissions as string[])).toEqual(['https://*/*', 'http://*/*'])
  })
  it('reader round-trips', () => {
    roundTrip(base('reader', {
      readerSpec: {fontSizes: [14, 16, 18], themes: ['light', 'dark', 'sepia']},
    }))
  })
  it('cleaner round-trips', () => {
    roundTrip(base('cleaner', {
      cleaner: {params: ['utm_source', 'utm_medium', 'fbclid'], keepParams: ['q']},
    }))
  })
  it('password round-trips with a popup', () => {
    roundTrip(base('password', {
      popup: {blocks: [{kind: 'heading', label: 'Generate password'}, {kind: 'button', label: 'Copy', props: {label: 'Copy'}}]},
      password: {minLength: 12, maxLength: 32, charsets: ['lower', 'upper', 'digits']},
    }))
  })
  it('dark-mode round-trips', () => {
    roundTrip(base('dark-mode', {
      darkMode: {css: 'html { background: #111; color: #eee; }'},
    }))
  })
})

describe('B1 tool templates', () => {
  it('ai-assistant round-trips against the real Vault Notes host (§3.6)', () => {
    const {generated} = roundTrip(VAULT_AI_TOOL, {hostSurface: vaultSurface})
    const manifest = generated.manifest as Record<string, unknown>
    expect((manifest.extensionProduct as Record<string, unknown>).kind).toBe('tool')
    expect((generated.productManifest.identity as Record<string, unknown>).kind).toBe('tool')
    expect(((generated.productManifest.capabilities as Record<string, unknown>).requires as string[])).toContain('ai.generate@1')
    const operations = generated.files.find(f => f.path === 'src/operations.ts')?.bytes.toString('utf8') ?? ''
    expect(operations).toContain('Summarize the following note in 3-5 short bullet points')
    expect(operations).not.toContain('fetch(')
  })
  it('formatter round-trips against the fixture host', () => {
    roundTrip(FORMATTER_TOOL, {hostSurface: fixtureSurface})
  })
  it('automation round-trips against the fixture host', () => {
    roundTrip(AUTOMATION_TOOL, {hostSurface: fixtureSurface})
  })
  it('a tool generates nothing without a host surface', () => {
    const input = parseForgeDraftInput(VAULT_AI_TOOL)
    expectUngeneratable(() => generateForgeContribution(input), 'tool generation without a host surface')
  })
})

describe('B2 legacy byte-equality', () => {
  it('a legacy records module is byte-identical across generations and carries no v6 fields', () => {
    const legacy = {
      contributionType: 'module',
      template: 'records',
      moduleId: 'digital.modula.test-legacy',
      version: '1.0.0',
      name: 'Legacy Notes',
      description: 'A legacy records module.',
      permissions: [{permission: 'records:module.digital.modula.test-legacy.notes:read', reason: 'Read notes'}],
      collections: [{id: 'notes', title: 'Notes'}],
    }
    const input = parseForgeDraftInput(legacy)
    expect(isLegacyModule(input)).toBe(true)
    const first = generateForgeContribution(input)
    const second = generateForgeContribution(input)
    expect(second.packageSha256).toBe(first.packageSha256)
    expect(second.manifestSha256).toBe(first.manifestSha256)
    const manifest = first.manifest as Record<string, unknown>
    expect(manifest.family).toBeUndefined()
    expect(manifest.familyBindings).toBeUndefined()
    expect((manifest.contributions as Record<string, unknown>).bindings).toBeUndefined()
    // The v6 path (dashboard on the same base) is not legacy and differs.
    const v6 = parseForgeDraftInput({...legacy, dashboard: {cards: [{collection: 'notes', aggregate: 'count', title: 'Notes'}]}})
    expect(isLegacyModule(v6)).toBe(false)
    expect(generateForgeContribution(v6).packageSha256).not.toBe(first.packageSha256)
  })
})

describe('B3 negative parse cases', () => {
  it('rejects an unknown contribution type', () => {
    expectUngeneratable(() => parseForgeDraftInput({contributionType: 'widget', template: 'basic', moduleId: 'digital.modula.test-x', version: '1.0.0', name: 'X'}), 'unknown contributionType')
  })
  it('rejects an unknown template for a known type', () => {
    expectUngeneratable(() => parseForgeDraftInput({contributionType: 'panel', template: 'hologram', moduleId: 'digital.modula.panel.x', version: '1.0.0', name: 'X', surface: 'composer.media-panel'}), 'unknown panel template')
  })
  it('rejects a plugin binding to a non-target collection', () => {
    expectUngeneratable(() => parseForgeDraftInput({...CRM_PLUGIN, bindings: [
      {collection: 'digital.modula.crm.contacts', mode: 'write', via: 'action', actionId: 'apply-tags', capabilities: ['records.read', 'records.write']},
    ]}), 'plugin binding to a non-target collection')
  })
  it('rejects a write binding via records', () => {
    expectUngeneratable(() => parseForgeDraftInput({...CRM_PANEL, template: 'composer', bindings: [
      {collection: 'digital.modula.crm.tasks', mode: 'write', via: 'records', capabilities: ['records.write']},
    ], composer: {collection: 'digital.modula.crm.tasks', functionId: 'create-task', fields: ['title']}}), 'records+write')
  })
  it('rejects a network permission on a module', () => {
    const input = parseForgeDraftInput({...CRM_MODULE, permissions: [
      ...CRM_PERMISSIONS(['contacts']), {permission: 'network:*', reason: 'Call home'},
    ]})
    const result = validateGeneratedContribution(input, generateForgeContribution(input))
    expect(result.passed).toBe(false)
    expect(result.checks.find(c => c.id === 'permission-scheme')?.passed).toBe(false)
  })
  it('rejects a plugin function binding on record.afterWrite for the mutating action id', () => {
    expectUngeneratable(() => parseForgeDraftInput({...CRM_PLUGIN, hooks: [
      {hook: 'record.afterWrite', functionId: 'apply-tags', requiredCapability: 'records.write'},
    ]}), 'plugin function binding naming the mutating action')
  })
  it('rejects a game declaring permissions', () => {
    expectUngeneratable(() => parseForgeDraftInput({
      contributionType: 'game', template: 'arcade', moduleId: 'digital.modula.game.test-net',
      version: '1.0.0', name: 'Net game', description: 'A game that asks for the network.',
      permissions: ['network:*'], game: {grid: {w: 10, h: 10}},
    }), 'game with network permissions')
  })
  it('rejects an extension permission outside the MV3 allowlist', () => {
    expectUngeneratable(() => parseForgeDraftInput({...CRM_EXTENSION, permissions: ['tabs', 'cookies']}), 'extension permission outside the MV3 allowlist')
  })
  it('rejects a tool with no host', () => {
    expectUngeneratable(() => parseForgeDraftInput({...VAULT_AI_TOOL, host: undefined}), 'tool without host')
  })
  it('rejects a tool hosted by a non-module kind', () => {
    const input = parseForgeDraftInput(VAULT_AI_TOOL)
    for (const kind of ['tool', 'panel', 'game', 'extension'] as const) {
      expectUngeneratable(() => generateForgeContribution(input, {hostSurface: {...vaultSurface, kind}}), `tool hosted by ${kind}`)
    }
  })
  it('rejects a tool binding to a collection its host does not own', () => {
    expectUngeneratable(() => parseForgeDraftInput({...VAULT_AI_TOOL, bindings: [
      {collection: 'digital.modula.other-host.note', mode: 'read', via: 'records', capabilities: ['records.read']},
    ]}), 'tool binding to a non-existent host collection')
  })
  it('rejects a tool contributing to an undeclared extension point', () => {
    const contributions = [...(VAULT_AI_TOOL.contributions as Array<Record<string, unknown>>)]
    contributions[0] = {...contributions[0], extensionPoint: 'digital.modula.vault-notes.nope.toolbar'}
    const input = parseForgeDraftInput({...VAULT_AI_TOOL, contributions})
    const result = validateGeneratedContribution(input, generateForgeContribution(input, {hostSurface: vaultSurface}), {hostSurface: vaultSurface})
    expect(result.passed).toBe(false)
    expect(result.checks.find(c => c.id === 'host-binding')?.passed).toBe(false)
  })
  it('rejects a tool contribution whose kind the point does not accept', () => {
    const contributions = [...(VAULT_AI_TOOL.contributions as Array<Record<string, unknown>>)]
    contributions[0] = {...contributions[0], kind: 'menu.item'}
    const input = parseForgeDraftInput({...VAULT_AI_TOOL, contributions})
    const result = validateGeneratedContribution(input, generateForgeContribution(input, {hostSurface: vaultSurface}), {hostSurface: vaultSurface})
    expect(result.passed).toBe(false)
    expect(result.checks.find(c => c.id === 'host-binding')?.passed).toBe(false)
  })
  it('rejects a host capability other than ai.generate@1', () => {
    expectUngeneratable(() => parseForgeDraftInput({...VAULT_AI_TOOL, hostCapabilities: [{id: 'ai.chat', version: '1', required: true}]}), 'host capability other than ai.generate')
  })
  it('rejects tool permissions outside host scope', () => {
    for (const bad of [
      'records:module.digital.modula.other-host.note:read',
      'records:module.digital.modula.vault-notes.note:delete',
      'schemas:register',
    ]) {
      const input = parseForgeDraftInput({...VAULT_AI_TOOL, permissions: [
        ...(VAULT_AI_TOOL.permissions as Array<Record<string, unknown>>), {permission: bad, reason: 'Out of scope'},
      ]})
      const result = validateGeneratedContribution(input, generateForgeContribution(input, {hostSurface: vaultSurface}), {hostSurface: vaultSurface})
      expect(result.passed, bad).toBe(false)
      expect(result.checks.find(c => c.id === 'permission-scheme')?.passed, bad).toBe(false)
    }
  })
  it('rejects a host capability on a formatter tool', () => {
    expectUngeneratable(() => parseForgeDraftInput({
      moduleId: 'digital.modula.tool.fixture-notes-format',
      contributionType: 'tool', template: 'formatter', version: '1.0.0', name: 'Formatter', description: 'Formats notes.',
      permissions: [{permission: 'records:module.digital.modula.fixture-notes.note:read', reason: 'Read notes'}],
      host: {moduleId: 'digital.modula.fixture-notes', versionRange: '^1.0.0'},
      hostCapabilities: [{id: 'ai.generate', version: '1', required: true}],
      contributions: [{id: 'digital.modula.tool.fixture-notes-format.contrib.title-case', title: 'Title case', kind: 'toolbar.action', extensionPoint: 'digital.modula.fixture-notes.editor.toolbar', actionId: 'format-title-case'}],
      operations: [{id: 'title-case', kind: 'title-case', contributionId: 'digital.modula.tool.fixture-notes-format.contrib.title-case', input: 'selection', output: 'preview'}],
      bindings: [{collection: 'digital.modula.fixture-notes.note', mode: 'read', via: 'records', capabilities: ['records.read']}],
    }), 'host capability on formatter')
  })
})

describe('B4 family-set validation (the CRM family, §3)', () => {
  it('validates the four-member CRM family as a set', () => {
    const result = validateFamilySet(membersFor([CRM_MODULE, CRM_PLUGIN, CRM_PANEL, CRM_EXTENSION]))
    expect(result.passed, JSON.stringify(result.failures)).toBe(true)
    expect(result.failures).toEqual([])
  })
  it('fails when a member is removed (grants no longer match the bindings)', () => {
    const result = validateFamilySet(membersFor([CRM_MODULE, CRM_PLUGIN, CRM_EXTENSION]))
    expect(result.passed).toBe(false)
    expect(result.failures.join(' ')).toMatch(/glance|grants/i)
  })
  it('fails when a collection is renamed in the owner module', () => {
    const renamed = structuredClone(CRM_MODULE)
    const collections = renamed.collections as Array<Record<string, unknown>>
    collections[2]!.id = 'deals-renamed'
    for (const grant of renamed.grants as Array<Record<string, unknown>>) {
      if (grant.collection === 'digital.modula.crm.deals') grant.collection = 'digital.modula.crm.deals-renamed'
    }
    for (const card of (renamed.dashboard as Record<string, unknown>).cards as Array<Record<string, unknown>>) {
      if (card.collection === 'deals') card.collection = 'deals-renamed'
    }
    const result = validateFamilySet(membersFor([renamed, CRM_PLUGIN, CRM_PANEL, CRM_EXTENSION]))
    expect(result.passed).toBe(false)
    expect(result.failures.join(' ')).toMatch(/deals/)
  })
  it('fails on a family displayName mismatch', () => {
    const renamed = structuredClone(CRM_PANEL)
    ;(renamed.family as Record<string, unknown>).displayName = 'CRM but renamed'
    const result = validateFamilySet(membersFor([CRM_MODULE, CRM_PLUGIN, renamed, CRM_EXTENSION]))
    expect(result.passed).toBe(false)
    expect(result.failures.join(' ')).toMatch(/displayName|family/i)
  })
  it('fails a link to a non-family target', () => {
    const linked = structuredClone(CRM_PANEL)
    linked.links = [{target: 'digital.modula.unknown', route: '/module/digital.modula.unknown', label: 'Nowhere'}]
    const result = validateFamilySet(membersFor([CRM_MODULE, CRM_PLUGIN, linked, CRM_EXTENSION]))
    expect(result.passed).toBe(false)
  })
  it('fails a link whose route the target does not emit', () => {
    const linked = structuredClone(CRM_PANEL)
    linked.links = [{target: 'digital.modula.crm', route: '/module/digital.modula.crm/no-such-route', label: 'Nowhere'}]
    const result = validateFamilySet(membersFor([CRM_MODULE, CRM_PLUGIN, linked, CRM_EXTENSION]))
    expect(result.passed).toBe(false)
  })
  it('validates the family with a tool attached to the CRM module', () => {
    const moduleWithPoints = structuredClone(CRM_MODULE)
    moduleWithPoints.extensionPoints = [
      {id: 'digital.modula.crm.deals.toolbar', title: 'Deal toolbar', contributionKinds: ['toolbar.action'], requiredCapability: 'records.read', maxContributions: 20},
    ]
    moduleWithPoints.grants = [
      ...(CRM_MODULE.grants as Array<Record<string, unknown>>),
      {collection: 'digital.modula.crm.deals', grantedTo: 'digital.modula.tool.crm-ai', mode: 'read', via: 'records'},
      {collection: 'digital.modula.crm.deals', grantedTo: 'digital.modula.tool.crm-ai', mode: 'write', via: 'function'},
    ]
    const crmTool = {
      moduleId: 'digital.modula.tool.crm-ai',
      contributionType: 'tool',
      template: 'ai-assistant',
      version: '1.0.0',
      name: 'AI Power Up for CRM',
      description: 'Summarize deals and suggest next steps in CRM.',
      family: {id: 'crm', displayName: 'CRM'},
      permissions: [
        {permission: 'records:module.digital.modula.crm.deals:read', reason: 'Read deals to summarize them'},
        {permission: 'records:module.digital.modula.crm.deals:write', reason: 'Write summaries back through host functions'},
        {permission: 'records.read', reason: 'Contribute to the deal toolbar'},
      ],
      host: {moduleId: 'digital.modula.crm', versionRange: '^1.0.0'},
      hostCapabilities: [{id: 'ai.generate', version: '1', required: true}],
      contributions: [
        {id: 'digital.modula.tool.crm-ai.contrib.summarize', title: 'Summarize deal', kind: 'toolbar.action', extensionPoint: 'digital.modula.crm.deals.toolbar', actionId: 'ai-summarize', requiredCapability: 'records.read'},
      ],
      operations: [
        {id: 'summarize', kind: 'summarize', contributionId: 'digital.modula.tool.crm-ai.contrib.summarize', input: 'record', output: 'preview'},
      ],
      bindings: [
        {collection: 'digital.modula.crm.deals', mode: 'read', via: 'records', capabilities: ['records.read']},
        {collection: 'digital.modula.crm.deals', mode: 'write', via: 'function', functionId: 'create-deal', capabilities: ['records.write']},
      ],
    }
    const result = validateFamilySet(membersFor([moduleWithPoints, CRM_PLUGIN, CRM_PANEL, CRM_EXTENSION, crmTool]))
    expect(result.passed, JSON.stringify(result.failures)).toBe(true)
  })
  it('fails with FORGE_FAMILY_HOST_REMOVED when a tool loses its host', () => {
    const crmTool = {
      moduleId: 'digital.modula.tool.crm-ai',
      contributionType: 'tool',
      template: 'ai-assistant',
      version: '1.0.0',
      name: 'AI Power Up for CRM',
      description: 'Summarize deals in CRM.',
      family: {id: 'crm', displayName: 'CRM'},
      permissions: [{permission: 'records:module.digital.modula.crm.deals:read', reason: 'Read deals'}],
      host: {moduleId: 'digital.modula.crm', versionRange: '^1.0.0'},
      hostCapabilities: [{id: 'ai.generate', version: '1', required: true}],
      contributions: [
        {id: 'digital.modula.tool.crm-ai.contrib.summarize', title: 'Summarize deal', kind: 'toolbar.action', extensionPoint: 'digital.modula.crm.deals.toolbar', actionId: 'ai-summarize'},
      ],
      operations: [
        {id: 'summarize', kind: 'summarize', contributionId: 'digital.modula.tool.crm-ai.contrib.summarize', input: 'record', output: 'preview'},
      ],
      bindings: [
        {collection: 'digital.modula.crm.deals', mode: 'read', via: 'records', capabilities: ['records.read']},
      ],
    }
    // The module (the tool's host) is removed from the family.
    const result = validateFamilySet(membersFor([crmTool]))
    expect(result.passed).toBe(false)
    expect(result.failures.join(' ')).toContain('FORGE_FAMILY_HOST_REMOVED')
  })
  it('validates a standalone tool against its published host (§3.6)', () => {
    const input = parseForgeDraftInput(VAULT_AI_TOOL)
    const generated = generateForgeContribution(input, {hostSurface: vaultSurface})
    const result = validateGeneratedContribution(input, generated, {hostSurface: vaultSurface})
    expect(result.passed, JSON.stringify(result.checks.filter(c => !c.passed))).toBe(true)
  })
  it('rejects a tool that claims a family while its host is a published release', () => {
    const member = familyMemberFromDraft(parseForgeDraftInput({...VAULT_AI_TOOL, family: {id: 'vault', displayName: 'Vault'}}))
    member.hostSurface = vaultSurface
    const result = validateFamilySet([member])
    expect(result.passed).toBe(false)
    expect(result.failures.join(' ')).toContain('FORGE_FAMILY_HOST_MISMATCH')
  })
})

describe('B5 AiBuildPlanV2 → draft mapping', () => {
  // Plan items are FLAT (design §4.1 as implemented): the item `id` is
  // the draft's moduleId, every draft field sits at the item's top
  // level, and the plan carries the shared family. planToDrafts
  // returns [{itemId, draft}] in canonical order
  // (module, plugin, tool, panel, extension, game).
  const crmPlan = {
    version: 2,
    title: 'CRM',
    family: {id: 'crm', displayName: 'CRM'},
    items: [
      {kind: 'module', id: 'digital.modula.crm', template: 'records', name: 'CRM', description: 'Contacts, companies, deals pipeline, tasks, notes and activity — everything stays on your device.', collections: CRM_MODULE.collections, functions: CRM_MODULE.functions, dashboard: CRM_MODULE.dashboard, grants: CRM_MODULE.grants, permissions: CRM_MODULE.permissions, sourceRepository: 'modula-mod/modula-crm'},
      {kind: 'plugin', id: 'modula.plugin.crm-auto-tag', template: 'auto-tag', name: 'CRM Auto-tag', description: 'Tags CRM deals and contacts from keywords in their text, as they are written.', permissions: CRM_PLUGIN.permissions, target: CRM_PLUGIN.target, rules: CRM_PLUGIN.rules, hooks: CRM_PLUGIN.hooks, bindings: CRM_PLUGIN.bindings, links: CRM_PLUGIN.links},
      {kind: 'panel', id: 'digital.modula.panel.crm-glance', template: 'glance', name: 'CRM Glance', description: "Pipeline value and today's follow-ups at a glance, in the composer panel.", surface: 'composer.media-panel', systemImage: 'briefcase', frameHeightPt: 300, bindings: CRM_PANEL.bindings, glance: CRM_PANEL.glance, links: CRM_PANEL.links},
      {kind: 'extension', id: 'digital.modula.extension.crm-capture', template: 'notes', name: 'CRM Capture', description: 'Capture a lead from any web page into the CRM, from the browser toolbar.', browserPermissions: ['activeTab', 'storage'], matches: CRM_EXTENSION.matches, popup: CRM_EXTENSION.popup, bindings: CRM_EXTENSION.bindings, links: CRM_EXTENSION.links},
    ],
  }
  it('maps the 4-item CRM plan to the four §3 drafts (byte-for-byte except version defaulting)', () => {
    const drafts = planToDrafts(crmPlan as never)
    expect(drafts).toHaveLength(4)
    expect(drafts.map(d => d.itemId)).toEqual(['digital.modula.crm', 'modula.plugin.crm-auto-tag', 'digital.modula.panel.crm-glance', 'digital.modula.extension.crm-capture'])
    expect(drafts[0]!.draft.version).toBe('0.1.0')
    // With versions supplied, the mapping is byte-for-byte the §3 drafts.
    const withVersions = structuredClone(crmPlan)
    for (const item of withVersions.items) (item as Record<string, unknown>).version = '1.0.0'
    const versioned = planToDrafts(withVersions as never)
    expect(versioned).toHaveLength(4)
    const byId = new Map(versioned.map(d => [d.draft.moduleId, d.draft]))
    expect(byId.get('digital.modula.crm')).toEqual(JSON.parse(JSON.stringify(CRM_MODULE)))
    expect(byId.get('modula.plugin.crm-auto-tag')).toEqual(JSON.parse(JSON.stringify(CRM_PLUGIN)))
    expect(byId.get('digital.modula.panel.crm-glance')).toEqual(JSON.parse(JSON.stringify(CRM_PANEL)))
    expect(byId.get('digital.modula.extension.crm-capture')).toEqual(JSON.parse(JSON.stringify(CRM_EXTENSION)))
    // And every mapped draft parses.
    for (const {draft} of versioned) parseForgeDraftInput(draft)
  })
  it('rejects the whole plan on an unknown block kind', () => {
    const bad = structuredClone(crmPlan)
    ;(bad.items[0] as Record<string, unknown>).blocks = [{kind: 'hologram'}]
    expect(() => planToDrafts(bad as never)).toThrow(/unknown block kind/i)
  })
  it('rejects the whole plan when an item links to an item not in the plan', () => {
    // Implementation note: the design says "rejects that item"; the
    // implementation rejects the whole plan (a throw), which is the
    // fail-closed reading — the AI proposes links, it never resolves
    // them, and a plan with a dangling link is not half-applied.
    const bad = structuredClone(crmPlan)
    ;(bad.items[2] as Record<string, unknown>).links = [{target: 'digital.modula.unknown', route: '/module/digital.modula.unknown', label: 'Nowhere'}]
    expect(() => planToDrafts(bad as never)).toThrow(/not in the plan/i)
  })
  it('maps the 1-item Vault Notes plan to the §3.6 draft (byte-for-byte except version defaulting)', () => {
    const vaultPointIds = ((vaultNotesManifest.extensionProduct as Record<string, unknown>).extensionPoints as Array<Record<string, unknown>>).map(p => p.id as string)
    const opts = {
      publishedIds: new Set(['digital.modula.vault-notes']),
      publishedHosts: new Map([['digital.modula.vault-notes', {extensionPoints: vaultPointIds}]]),
    }
    const plan = {
      version: 2,
      title: 'AI Power Up for Vault Notes',
      items: [{kind: 'tool', id: 'digital.modula.tool.vault-notes-ai', template: 'ai-assistant', name: 'AI Power Up for Vault Notes', description: 'AI summaries, rewrites and tag suggestions for Vault Notes, powered by the host model.', permissions: VAULT_AI_TOOL.permissions, host: {moduleId: 'digital.modula.vault-notes', versionRange: '^2.1.0'}, hostCapabilities: VAULT_AI_TOOL.hostCapabilities, sourceRepository: 'modula-mod/modula-tool-vault-notes-ai', contributions: VAULT_AI_TOOL.contributions, operations: VAULT_AI_TOOL.operations, bindings: VAULT_AI_TOOL.bindings, links: VAULT_AI_TOOL.links}],
    }
    const drafts = planToDrafts(plan as never, opts)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]!.draft.moduleId).toBe('digital.modula.tool.vault-notes-ai')
    expect(drafts[0]!.draft.version).toBe('0.1.0')
    const withVersion = structuredClone(plan)
    ;(withVersion.items[0] as Record<string, unknown>).version = '1.0.0'
    const versioned = planToDrafts(withVersion as never, opts)
    const expected = {...VAULT_AI_TOOL, host: {moduleId: 'digital.modula.vault-notes', versionRange: '^2.1.0'}}
    expect(versioned[0]!.draft).toEqual(JSON.parse(JSON.stringify(expected)))
    parseForgeDraftInput(versioned[0]!.draft)
  })
  it('rejects a tool plan item contributing to a point the published host does not declare', () => {
    const vaultPointIds = ((vaultNotesManifest.extensionProduct as Record<string, unknown>).extensionPoints as Array<Record<string, unknown>>).map(p => p.id as string)
    const opts = {
      publishedIds: new Set(['digital.modula.vault-notes']),
      publishedHosts: new Map([['digital.modula.vault-notes', {extensionPoints: vaultPointIds}]]),
    }
    const plan = {
      version: 2,
      title: 'AI Power Up for Vault Notes',
      items: [{kind: 'tool', id: 'digital.modula.tool.vault-notes-ai', template: 'ai-assistant', name: 'AI Power Up for Vault Notes', description: 'AI for Vault Notes.', permissions: VAULT_AI_TOOL.permissions, host: {moduleId: 'digital.modula.vault-notes', versionRange: '^2.1.0'}, hostCapabilities: VAULT_AI_TOOL.hostCapabilities, contributions: [{...(VAULT_AI_TOOL.contributions as Array<Record<string, unknown>>)[0], extensionPoint: 'digital.modula.vault-notes.nope.toolbar'}], operations: VAULT_AI_TOOL.operations, bindings: VAULT_AI_TOOL.bindings}],
    }
    expect(() => planToDrafts(plan as never, opts)).toThrow(/does not declare/i)
  })
  it('rejects a tool plan item with no host, with blocks, or with an unresolvable host', () => {
    const baseItem = {
      kind: 'tool', id: 'digital.modula.tool.vault-notes-ai', template: 'ai-assistant', name: 'AI Power Up for Vault Notes', description: 'AI for Vault Notes.',
      permissions: VAULT_AI_TOOL.permissions,
      host: {moduleId: 'digital.modula.vault-notes', versionRange: '^2.1.0'},
      hostCapabilities: VAULT_AI_TOOL.hostCapabilities,
    }
    const noHost = structuredClone(baseItem)
    delete (noHost as Record<string, unknown>).host
    // planToDrafts rejects it at the host-resolution check (no host to
    // resolve); the mapper itself reports 'declares no host'.
    expect(() => planToDrafts({version: 2, title: 'p1', items: [noHost]} as never)).toThrow(/neither an item in the plan nor a published contribution/i)
    expect(() => planItemToDraftBody({version: 2, title: 'p1', items: [noHost]} as never, noHost as never)).toThrow(/declares no host/i)
    const withBlocks = structuredClone(baseItem)
    ;(withBlocks as Record<string, unknown>).blocks = [{kind: 'heading'}]
    // planToDrafts rejects it at the host-resolution check first (the
    // host is not in this one-item plan); the mapper reports the
    // blocks rule directly.
    expect(() => planToDrafts({version: 2, title: 'p2', items: [withBlocks]} as never)).toThrow(/neither an item in the plan nor a published contribution/i)
    expect(() => planItemToDraftBody({version: 2, title: 'p2', items: [withBlocks]} as never, withBlocks as never)).toThrow(/declares blocks/i)
    const unknownHost = structuredClone(baseItem)
    ;(unknownHost as Record<string, unknown>).host = {moduleId: 'digital.modula.no-such-host', versionRange: '^1.0.0'}
    expect(() => planToDrafts({version: 2, title: 'p3', items: [unknownHost]} as never)).toThrow(/neither an item in the plan nor a published contribution/i)
  })
})

describe('B6 template manifests agree with codegen', () => {
  it('template pin is v8 (pinned to the template source commit)', () => {
    expect(FORGE_TEMPLATE_PIN.startsWith('v8:')).toBe(true)
  })
  it('the three tool templates regenerate byte-for-byte from their drafts', () => {
    for (const [name, draft, surface] of [
      ['ai-assistant', VAULT_AI_TOOL, vaultSurface],
      ['formatter', FORMATTER_TOOL, fixtureSurface],
      ['automation', AUTOMATION_TOOL, fixtureSurface],
    ] as const) {
      const input = parseForgeDraftInput(draft)
      const generated = generateForgeContribution(input, {hostSurface: surface})
      const stored = JSON.parse(readFileSync(new URL(`../../../templates/modula-tool/${name}/tool.manifest.json`, import.meta.url), 'utf8')) as Record<string, unknown>
      const storedProduct = JSON.parse(readFileSync(new URL(`../../../templates/modula-tool/${name}/modula.product.json`, import.meta.url), 'utf8')) as Record<string, unknown>
      const storedPackage = JSON.parse(readFileSync(new URL(`../../../templates/modula-tool/${name}/package.json`, import.meta.url), 'utf8')) as Record<string, unknown>
      expect(generated.manifest, `${name} manifest`).toEqual(stored)
      expect(generated.productManifest, `${name} product manifest`).toEqual(storedProduct)
      expect(generated.packageJson, `${name} package.json`).toEqual(storedPackage)
      expect(generated.packageSha256).toBe(sha256Hex(canonicalPackageBytes(stored, storedProduct, storedPackage)))
    }
  })
  it('the stored panel template regenerates from its draft', () => {
    const draft = {
      contributionType: 'panel', template: 'scratchpad', moduleId: 'com.example.modula-panel',
      version: '1.0.0', name: 'Quick Notes',
      description: 'Example Forge panel — a scratchpad that lives in the composer media panel.',
      permissions: [], surface: 'composer.media-panel', systemImage: 'note.text', frameHeightPt: 420,
      items: {fields: [{name: 'title', type: 'string', required: true}, {name: 'body', type: 'string'}]},
    }
    const input = parseForgeDraftInput(draft)
    const generated = generateForgeContribution(input)
    const stored = JSON.parse(readFileSync(new URL('../../../templates/modula-panel/panel.manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>
    expect(generated.manifest).toEqual(stored)
  })
  it('the stored plugin template regenerates from its draft', () => {
    const draft = {
      contributionType: 'plugin', template: 'auto-tag', moduleId: 'com.example.modula-plugin',
      version: '1.0.0', name: 'Example Auto Tag',
      description: 'Example Forge plugin — tags records automatically on write.',
      permissions: [
        {permission: 'records:module.com.example.modula-module.notes:read', reason: 'Reads notes to tag them.'},
      ],
      target: {moduleId: 'com.example.modula-module', versionRange: '^1.0.0', collection: 'notes'},
      rules: [{id: 'vip', match: {field: 'title', pattern: 'VIP', kind: 'keyword'}, tag: 'vip', stopOnMatch: false}],
      hooks: [{hook: 'record.afterWrite', actionId: 'apply-tags'}],
      bindings: [{collection: 'com.example.modula-module.notes', mode: 'write', via: 'action', actionId: 'apply-tags', capabilities: ['records.write']}],
    }
    const input = parseForgeDraftInput(draft)
    const generated = generateForgeContribution(input)
    const stored = JSON.parse(readFileSync(new URL('../../../templates/modula-plugin/plugin.manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>
    expect(generated.manifest).toEqual(stored)
  })
  it('the stored extension template regenerates from its draft', () => {
    const draft = {
      contributionType: 'extension', template: 'notes', moduleId: 'com.example.modula-extension',
      version: '1.0.0', name: 'Example Notes',
      description: 'Example Forge browser extension — capture notes from any page.',
      permissions: ['activeTab', 'storage'],
      matches: ['*'],
      popup: {blocks: [
        {kind: 'heading', label: 'Quick note', props: {text: 'Quick note'}},
        {kind: 'text', label: 'One note per tab, stored only on this device.', props: {text: 'One note per tab, stored only on this device.'}},
        {kind: 'button', label: 'Save note', props: {label: 'Save note'}},
      ]},
    }
    const input = parseForgeDraftInput(draft)
    const generated = generateForgeContribution(input)
    const stored = JSON.parse(readFileSync(new URL('../../../templates/modula-extension/manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>
    expect(generated.manifest).toEqual(stored)
  })
  it('the stored game template agrees with codegen on identity, pin and artifact digest', () => {
    const draft = {
      contributionType: 'game', template: 'arcade', moduleId: 'com.example.modula-game',
      version: '1.0.0', name: 'Example Arcade',
      description: 'Example Forge game — a deterministic arcade game on the pinned Phaser engine.',
      permissions: [],
      game: {grid: {w: 20, h: 20}, speedRamp: {start: 170, step: 8, min: 70}, lives: 3, collectible: 'pellet', hazard: 'wall'},
    }
    const input = parseForgeDraftInput(draft)
    const generated = generateForgeContribution(input)
    const storedProduct = JSON.parse(readFileSync(new URL('../../../templates/modula-game/modula.product.json', import.meta.url), 'utf8')) as Record<string, unknown>
    expect((storedProduct.identity as Record<string, unknown>).id).toBe('com.example.modula-game')
    expect((storedProduct.identity as Record<string, unknown>).kind).toBe('game')
    expect(((storedProduct.release as Record<string, unknown>).provenance as Record<string, unknown>).gameSha256)
      .toBe(((generated.productManifest.release as Record<string, unknown>).provenance as Record<string, unknown>).gameSha256)
    expect(generated.templatePin).toBe(FORGE_TEMPLATE_PIN)
  })
})
