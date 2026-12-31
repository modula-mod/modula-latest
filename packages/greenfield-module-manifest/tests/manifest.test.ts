import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  GREENFIELD_MODULE_MANIFEST_VERSION,
  MODULE_STANDARD_20_SECTION_NAMES,
  MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0,
  OPENING_SECTION_VERSION,
  contributionCounts,
  createDefaultModuleSectionVersions,
  flattenContributionIds,
  groupedOpeningFromItems,
  hasTypedOnboardingItems,
  openingItemsFromGrouped,
  runtimeSupportDiagnosticsForManifest,
  validateGreenfieldModuleManifest,
  validatePermissionRequest,
  validateOpeningAssetsAgainstPackage,
} from '../src/index.js'
import type {GreenfieldModuleBrowserExtensionContribution, GreenfieldModuleComposerPanelContribution, GreenfieldModuleFeedContribution, GreenfieldModuleNewsroomContribution} from '../src/index.js'

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_VERSION,
    moduleId: 'digital.modula.vault-notes',
    name: 'Vault Notes',
    description: 'First-party private notes module.',
    version: '0.1.0',
    publisher: {publisherId: 'modula', displayName: 'Modula'},
    source: {
      provider: 'github',
      repository: 'modula-mod/modula-module-vault-notes',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'module.manifest.json',
    },
    license: {status: 'firstParty', evidenceIds: ['first-party-policy']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'ios'],
    },
    permissions: [{permission: 'schemas:register', reason: 'Register Vault record schemas'}],
    contributions: {
      routes: [{id: 'digital.modula.vault-notes.route.home', title: 'Vault Notes', path: '/module/digital.modula.vault-notes', routeKind: 'module'}],
      functions: [
        {
          id: 'digital.modula.vault-notes.function.create-note',
          title: 'Create Vault Note',
          functionId: 'digital.modula.vault-notes.function.create-note',
          mode: 'declarative',
          inputSchemaRef: 'schemas/create-note-input.v1.schema.json',
          outputSchemaRef: 'schemas/create-note-output.v1.schema.json',
          executionRequired: false,
        },
      ],
    },
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
    ...overrides,
  }
}

function validStandard20Manifest(overrides: Record<string, unknown> = {}) {
  return validManifest({
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    standardVersion: '2.0.0',
    sectionVersions: createDefaultModuleSectionVersions(),
    dependencyGraph: {
      version: '2.0.0',
      requires: [{moduleId: 'digital.modula.contacts', versionRange: '^1.0.0', reason: 'Resolve people linked to notes'}],
      optional: [{provides: 'calendar.api', versionRange: '^1.0.0', reason: 'Link dated notes'}],
      recommended: [{moduleId: 'digital.modula.notifications', versionRange: '^1.0.0', reason: 'Notify on shared notes'}],
      conflicts: [{moduleId: 'digital.modula.legacy-notes', versionRange: '*', reason: 'Legacy storage conflict'}],
      replaces: [],
      provides: [{id: 'notes.records', title: 'Notes Records', version: '1.0.0', kind: 'record'}],
    },
    serviceRegistry: {
      version: '2.0.0',
      items: [{id: 'digital.modula.vault-notes.service.search', title: 'Search Service', version: '1.0.0', kind: 'search', contract: 'vault-notes.search'}],
    },
    apiRegistry: {
      version: '2.0.0',
      items: [{id: 'digital.modula.vault-notes.api.create-note', title: 'Create Note', version: '1.0.0', method: 'POST', path: '/api/modula/digital.modula.vault-notes/notes'}],
    },
    hookRegistry: {
      version: '2.0.0',
      items: [{id: 'digital.modula.vault-notes.hook.before-create', hook: 'BeforeCreateRecord', phase: 'before', target: 'digital.modula.vault-notes'}],
    },
    capabilityDiscovery: {
      version: '2.0.0',
      supportsSearch: true,
      supportsExport: true,
      supportsAI: true,
      supportsOffline: false,
      supportsRealtime: false,
      supportsNotifications: true,
      supportsWidgets: true,
      supportsAutomation: true,
      supportsSync: false,
      supportsHistory: true,
      supportsSharing: true,
      supportsEncryption: true,
      supportsMedia: false,
      supportsComments: false,
      supportsPresence: false,
      supportsVoice: false,
      supportsVideo: false,
      supportsBackend: true,
      supportsCustomBackend: false,
      supportsSelfHosted: true,
    },
    permissionModel: {
      version: '2.0.0',
      categories: {
        data: [{id: 'records:module.digital.modula.vault-notes.notes:write', reason: 'Create private note records', required: true, risk: 'medium'}],
        search: [{id: 'search:index:module.digital.modula.vault-notes', reason: 'Index note metadata', required: false, risk: 'low'}],
      },
    },
    jobRegistry: {version: '2.0.0', items: [{id: 'digital.modula.vault-notes.job.reindex', title: 'Reindex', kind: 'reindex'}]},
    storageModel: {version: '2.0.0', items: [{id: 'digital.modula.vault-notes.storage.notes', kind: 'structured-records', version: '1.0.0'}]},
    widgetRegistry: {version: '2.0.0', items: [{id: 'digital.modula.vault-notes.widget.board', title: 'Recent Notes', surface: 'board'}]},
    navigationRegistry: {version: '2.0.0', items: [{id: 'digital.modula.vault-notes.navigation.route', title: 'Vault Notes', kind: 'route', target: '/module/digital.modula.vault-notes'}]},
    uiContributions: {version: '2.0.0', items: [{id: 'digital.modula.vault-notes.ui.board-card', title: 'Vault Note Card', kind: 'board-card', target: 'board', contract: 'vault-notes.card'}]},
    automationRegistry: {version: '2.0.0', items: [{id: 'digital.modula.vault-notes.automation.create-note', title: 'Create Note', triggers: [], actions: []}]},
    offline: {version: '2.0.0', capable: false, syncStrategy: 'none'},
    realtime: {version: '2.0.0', events: []},
    versioning: {version: '2.0.0', moduleVersion: '0.1.0', standardVersion: '2.0.0'},
    compatibilityMatrix: {version: '2.0.0', greenfieldVersion: '^0.1.0', moduleStandardVersion: '^2.0.0', platforms: ['server', 'ios', 'desktop']},
    marketplace: {version: '2.0.0', verifiedBadge: true, requiredRuntimes: ['greenfield-api'], aiSupport: true},
    engineReadiness: {version: '2.0.0', engines: ['declarative-ui', 'records', 'actions', 'functions', 'ai', 'automation']},
    ...overrides,
  })
}

describe('Greenfield Module Manifest v1 validation', () => {
  it('accepts a valid first-party module', () => {
    expect(validateGreenfieldModuleManifest(validManifest()).valid).toBe(true)
  })

  const governed = (functionId: string) => ({
    id: `digital.modula.vault-notes.functions.${functionId.split('.').pop()}`,
    title: 'Governed',
    functionId,
    version: '1.0.0',
    inputSchema: {type: 'object', properties: {title: {type: 'string'}}, required: ['title'], additionalProperties: false},
    outputSchema: {type: 'object', properties: {id: {type: 'string'}}, required: ['id']},
    requiredCapabilities: ['records:module.digital.modula.vault-notes.note:write'],
    executionMode: 'server',
    mutating: true,
    timeoutMs: 10_000,
    executionRequired: true,
  })

  it('reviews multi-part invocations only against their own executable declaration', () => {
    const functionId = 'digital.modula.vault-notes.function.note.create-daily'
    const request = {permission: `functions:${functionId}:invoke`, reason: 'Create a daily note'}
    const check = (functions: unknown[], permission = request.permission) => validateGreenfieldModuleManifest(validManifest({
      contributions: {functions},
      permissions: [{...request, permission}],
    }))
    const declared = governed(functionId)
    expect(check([declared]).valid).toBe(true)
    expect(validatePermissionRequest(request)).not.toEqual([])
    for (const result of [
      check([]),
      check([governed('digital.modula.vault-notes.function.note.create')]),
      check([{...declared, executionRequired: false}]),
      check([{...declared, executionMode: 'unreviewed'}]),
      check([{functionId, id: declared.id, title: 'Legacy function'}]),
      check([declared], request.permission.replace('create-daily', '*')),
      check([declared], request.permission.replace('create-daily', '.create-daily')),
      check([declared], request.permission.replace('vault-notes', 'other')),
      check([declared], request.permission.replace(':invoke', ':register')),
      check([declared], request.permission + ':extra'),
    ]) {
      expect(result.issues.map(issue => issue.code)).toContain('INVALID_PERMISSION')
    }
  })

  it('accepts governed functions by local id and by fully-qualified module id (D1)', () => {
    const local = validateGreenfieldModuleManifest(validManifest({
      contributions: {functions: [governed('echo')]},
    }))
    expect(local.valid).toBe(true)
    const qualified = validateGreenfieldModuleManifest(validManifest({
      contributions: {functions: [governed('digital.modula.vault-notes.function.note.create')]},
    }))
    expect(qualified.valid).toBe(true)
    const foreign = validateGreenfieldModuleManifest(validManifest({
      contributions: {functions: [governed('digital.modula.other.function.note.create')]},
    }))
    expect(foreign.valid).toBe(false)
    expect(foreign.issues.map(issue => issue.code)).toContain('INVALID_FUNCTION_ID')
  })

  it('rejects unsupported versions, malformed ids, mutable commits and unknown root fields', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({manifestVersion: 3, moduleId: 'Digital.Modula.Bad@1', source: {...validManifest().source, commit: 'main'}, unexpected: true}),
    )
    expect(result.issues.map(issue => issue.code)).toEqual(
      expect.arrayContaining(['UNSUPPORTED_MANIFEST_VERSION', 'INVALID_MODULE_ID', 'INVALID_SOURCE_COMMIT', 'UNKNOWN_ROOT_PROPERTY']),
    )
  })

  it('rejects duplicate and cross-namespace contribution IDs', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        contributions: {
          routes: [
            {id: 'digital.modula.vault-notes.route.home', title: 'Vault Notes', path: '/module/digital.modula.vault-notes', routeKind: 'module'},
            {id: 'digital.modula.vault-notes.route.home', title: 'Duplicate', path: '/module/digital.modula.vault-notes/dup', routeKind: 'module'},
          ],
          tools: [{id: 'digital.modula.other.tool.save', title: 'Bad', toolId: 'digital.modula.other.tool.save', surfaces: ['composer']}],
        },
      }),
    )
    expect(result.issues.map(issue => issue.code)).toEqual(
      expect.arrayContaining(['DUPLICATE_CONTRIBUTION_ID', 'CONTRIBUTION_OUTSIDE_NAMESPACE']),
    )
  })

  it('rejects unknown and reserved DIMON permissions for community modules', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        publisher: {publisherId: 'example', displayName: 'Example'},
        license: {status: 'declared', evidenceIds: ['readme']},
        trust: {requestedLevel: 'reviewedCommunity'},
        permissions: [
          {permission: 'dimon:transaction:request', reason: 'Money movement'},
          {permission: 'unknown:thing', reason: 'Invalid'},
        ],
      }),
    )
    expect(result.issues.map(issue => issue.code)).toContain('INVALID_PERMISSION')
  })

  it('rejects self dependencies and invalid ranges', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        dependencies: [
          {moduleId: 'digital.modula.vault-notes', versionRange: '^0.1.0', optional: false},
          {moduleId: 'digital.modula.tasks', versionRange: 'banana', optional: false},
        ],
      }),
    )
    expect(result.issues.map(issue => issue.code)).toEqual(expect.arrayContaining(['SELF_DEPENDENCY', 'INVALID_SEMVER_RANGE']))
  })

  it('accepts a module-managed backend declaration', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        moduleId: 'com.example.crm',
        publisher: {publisherId: 'example', displayName: 'Example'},
        license: {status: 'verified', evidenceIds: ['license-review']},
        trust: {requestedLevel: 'verifiedPublisher'},
        permissions: [{permission: 'network:api.example.com:request', reason: 'Call the verified CRM backend'}],
        contributions: {},
        backend: {
          mode: 'module-managed',
          protocolVersion: '1.0.0',
          endpoints: {
            baseUrlStrategy: 'registry',
            apiVersion: '1.0.0',
            discoveryPath: '/.well-known/modula-module',
            healthPath: '/v1/health',
            actionsPath: '/v1/actions',
            allowedHosts: ['api.example.com'],
          },
          authentication: {
            strategy: 'greenfield-signed-jwt',
            tokenExchangeRequired: true,
            sessionExchangePath: '/v1/session/exchange',
            tokenTtlSeconds: 900,
          },
          deployment: {
            ownership: 'publisher-hosted',
            multiTenant: true,
            regions: ['eu-west'],
            dataResidency: ['GB', 'EU'],
            selfHostingSupported: true,
          },
          data: {
            primaryStore: 'module-backend',
            categories: [{id: 'contacts', description: 'CRM contacts', location: 'module-backend', classification: 'private', exportable: true, deletable: true}],
            exportSupported: true,
            deletionSupported: true,
            backupResponsibility: 'publisher',
          },
          trust: {
            publisherId: 'example',
            allowedOrigins: ['https://api.example.com'],
          },
          actions: [{
            actionId: 'com.example.crm.action.contact.read',
            method: 'POST',
            path: '/v1/actions/com.example.crm.action.contact.read',
            inputSchema: 'schemas/contact-read.input.json',
            outputSchema: 'schemas/contact-read.output.json',
            permissions: ['crm:contacts:read'],
            idempotent: true,
            sideEffects: 'none',
            confirmation: 'none',
            timeoutMs: 5000,
          }],
        },
      }),
    )
    expect(result.valid).toBe(true)
  })

  it('accepts provider-neutral AI declarations', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        ai: {
          features: ['summarise', 'extract'],
          tools: ['note.search', 'note.create'],
          prompts: ['vault.summary'],
          requiredCapabilities: ['chat', 'structured-output'],
          dataAccess: {
            recordScopes: ['digital.modula.vault-notes.notes'],
            defaultPolicy: 'account-consent',
          },
        },
      }),
    )
    expect(result.valid).toBe(true)
  })

  it('accepts provider-neutral AI product actions', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        ai: {
          features: ['summarise', 'extract', 'generate'],
          prompts: ['vault-notes.summarise.v1'],
          requiredCapabilities: ['text-generation', 'streaming', 'structured-output'],
          dataAccess: {
            recordScopes: ['digital.modula.vault-notes.note'],
            defaultPolicy: 'account-consent',
          },
          productActions: [{
            id: 'vault-notes.ai.summarise',
            name: 'Summarise note',
            description: 'Generate a preview-only summary from one authorised note revision.',
            promptId: 'vault-notes.summarise.v1',
            promptVersionRange: '^1.0.0',
            inputSchema: 'schemas/ai/summarise-note-input.schema.json',
            outputSchema: 'schemas/ai/note-summary-result.schema.json',
            requiredPermissions: ['ai.request', 'ai.stream', 'ai.structured-output', 'ai.context.private'],
            requiredCapabilities: ['text-generation', 'streaming', 'structured-output'],
            context: {
              sources: ['current-record', 'record-metadata'],
              maximumRecords: 1,
              maximumCharacters: 12000,
              allowedClassifications: ['private'],
            },
            execution: {streaming: true, structuredOutput: true, maximumToolCalls: 0, timeoutMs: 30000},
            application: {mode: 'preview-only', explicitConfirmation: true, createsRecordRevision: false},
          }],
        },
        permissions: [
          {permission: 'ai.request', reason: 'Request optional AI actions'},
          {permission: 'ai.stream', reason: 'Stream optional AI suggestions'},
          {permission: 'ai.structured-output', reason: 'Validate structured AI suggestions'},
          {permission: 'ai.context.private', reason: 'Use current private note context'},
        ],
      }),
    )
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('rejects provider-bound AI declarations', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        ai: {
          features: ['summarise'],
          provider: 'openai',
          modelId: 'gpt-provider-bound',
        },
      }),
    )
    expect(result.issues.map(issue => issue.code)).toEqual(
      expect.arrayContaining(['PROVIDER_BOUND_AI_DECLARATION']),
    )
  })

  it('rejects provider-bound AI product actions', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        ai: {
          features: ['summarise'],
          productActions: [{
            id: 'vault-notes.ai.summarise',
            name: 'Summarise note',
            description: 'Bad provider-bound action.',
            promptId: 'vault-notes.summarise.v1',
            promptVersionRange: '^1.0.0',
            inputSchema: 'schemas/ai/summarise-note-input.schema.json',
            outputSchema: 'schemas/ai/note-summary-result.schema.json',
            requiredPermissions: ['ai.request'],
            requiredCapabilities: ['text-generation'],
            context: {sources: ['current-record'], maximumRecords: 1, maximumCharacters: 12000, allowedClassifications: ['private']},
            execution: {streaming: false, structuredOutput: true, maximumToolCalls: 0, timeoutMs: 30000},
            application: {mode: 'preview-only', explicitConfirmation: true, createsRecordRevision: false},
            providerId: 'provider:openai',
          }],
        },
      }),
    )
    expect(result.issues.map(issue => issue.code)).toEqual(
      expect.arrayContaining(['PROVIDER_BOUND_AI_PRODUCT_ACTION']),
    )
  })

  it('rejects unsafe module backend declarations', () => {
    const result = validateGreenfieldModuleManifest(
      validManifest({
        backend: {
          mode: 'module-managed',
          protocolVersion: '1.0.0',
          endpoints: {baseUrlStrategy: 'registry', apiVersion: '1.0.0', healthPath: '/v1/health', allowedHosts: ['localhost']},
          authentication: {tokenExchangeRequired: false},
          deployment: {ownership: 'publisher-hosted', multiTenant: true, selfHostingSupported: false},
          data: {primaryStore: 'module-backend', categories: [], exportSupported: true, deletionSupported: true, backupResponsibility: 'publisher'},
          trust: {publisherId: 'modula', allowedOrigins: ['https://127.0.0.1']},
        },
      }),
    )
    expect(result.issues.map(issue => issue.code)).toEqual(
      expect.arrayContaining(['TOKEN_EXCHANGE_REQUIRED', 'UNSAFE_BACKEND_HOST', 'UNSAFE_BACKEND_ORIGIN']),
    )
  })
})

describe('Greenfield Module Manifest v2 validation', () => {
  it('accepts Standard 2.0 contract-driven registries and dependency graphs', () => {
    const result = validateGreenfieldModuleManifest(validStandard20Manifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('requires v2 when Standard 2.0 fields are present on a legacy manifest', () => {
    const result = validateGreenfieldModuleManifest(validManifest({standardVersion: '2.0.0', sectionVersions: createDefaultModuleSectionVersions()}))
    expect(result.issues.map(issue => issue.code)).toContain('STANDARD_2_REQUIRES_MANIFEST_V2')
  })

  it('rejects module API paths and permission categories outside the Standard 2.0 contract', () => {
    const manifest = validStandard20Manifest({
      apiRegistry: {
        version: '2.0.0',
        items: [{id: 'digital.modula.vault-notes.api.bad', title: 'Bad API', version: '1.0.0', method: 'POST', path: '/api/modula/digital.modula.tasks/notes'}],
      },
      permissionModel: {version: '2.0.0', categories: {unknown: [{id: 'bad:*', reason: 'Bad wildcard'}]}},
    })
    const result = validateGreenfieldModuleManifest(manifest)
    expect(result.issues.map(issue => issue.code)).toEqual(expect.arrayContaining(['INVALID_MODULE_API_PATH', 'UNKNOWN_PERMISSION_CATEGORY', 'WILDCARD_PERMISSION_DENIED']))
  })

  it('classifies every Standard 2.0 section in the host runtime support registry', () => {
    expect(Object.keys(MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0.sections).sort()).toEqual([...MODULE_STANDARD_20_SECTION_NAMES].sort())
    expect(MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0.sections.services).toBe('DECLARATIVE_ONLY')
    expect(MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0.sections.dependencies).toBe('PARTIALLY_SUPPORTED')
    expect(MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0.sections.marketplace).toBe('SUPPORTED')
  })

  it('reports declared Standard 2.0 sections that are not fully operational', () => {
    const diagnostics = runtimeSupportDiagnosticsForManifest(validStandard20Manifest())
    const declaredNonOperational = diagnostics
      .filter(diagnostic => diagnostic.declared && !diagnostic.operational)
      .map(diagnostic => diagnostic.section)

    expect(declaredNonOperational).toEqual(expect.arrayContaining([
      'dependencies',
      'services',
      'apis',
      'hooks',
      'storage',
      'widgets',
      'navigation',
      'ui',
      'automation',
      'offline',
      'realtime',
    ]))
    expect(diagnostics.find(diagnostic => diagnostic.section === 'marketplace')?.operational).toBe(true)
  })

  it('accepts a Standard 2.1 module that remains usable without extensions', () => {
    const manifest = validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      extensionProduct: {
        version: '1.0.0',
        kind: 'module',
        targets: [],
        extensionPoints: [{
          id: 'digital.modula.vault-notes.editor.command',
          title: 'Editor commands',
          contributionKinds: ['editor.command'],
          requiredCapability: 'notes.editor.contribute',
          platforms: ['web', 'ios', 'android'],
          maxContributions: 40,
        }],
        contributions: [],
        retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: 'digital.modula.vault-notes'},
        graphPolicy: {maxDepth: 8, maxNodes: 128},
      },
    })
    const result = validateGreenfieldModuleManifest(manifest)
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts a targeted declarative plugin and rejects executable escape hatches', () => {
    const extensionProduct = {
      version: '1.0.0',
      kind: 'plugin',
      targets: [{
        productId: 'digital.modula.documents',
        versionRange: '>=1.1.0 <2.0.0',
        requiredCapabilities: ['documents.read'],
        requiredExtensionPoints: ['digital.modula.documents.editor.command'],
      }],
      extensionPoints: [],
      contributions: [{
        id: 'digital.modula.vault-notes.contribution.copy-markdown',
        title: 'Copy as Markdown',
        kind: 'editor.command',
        extensionPoint: 'digital.modula.documents.editor.command',
        functionId: 'digital.modula.vault-notes.function.copy-markdown',
        requiredCapability: 'documents.read',
        availability: {platforms: ['web'], requiresOnline: false},
      }],
      retention: {defaultMode: 'DELETE_DATA', supportsUserChoice: false, metadataNamespace: 'digital.modula.vault-notes'},
      graphPolicy: {maxDepth: 8, maxNodes: 128},
    }
    const valid = validateGreenfieldModuleManifest(validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      permissions: [
        {permission: 'notes.read', reason: 'Read one selected note'},
        {permission: 'media.audio.capture', reason: 'Capture user-requested audio'},
        {permission: 'transcription.request', reason: 'Request approved transcription'},
      ],
      extensionProduct,
    }))
    expect(valid.valid, valid.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)

    const unsafe = structuredClone(extensionProduct) as any
    unsafe.targets[0].requiredCapabilities = ['documents.*']
    unsafe.contributions[0].remoteEntry = 'https://untrusted.example/plugin.js'
    const rejected = validateGreenfieldModuleManifest(validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      extensionProduct: unsafe,
    }))
    expect(rejected.issues.map(issue => issue.code)).toEqual(expect.arrayContaining(['WILDCARD_CONTRACT_DENIED', 'UNDECLARED_EXTENSION_FIELD']))
  })
})

describe('Greenfield Module Manifest feeds contribution group (Standard 2.1)', () => {
  function validFeed(overrides: Record<string, unknown> = {}) {
    return {
      id: 'digital.modula.vault-notes.feed.game-dev',
      title: 'Game Dev',
      feedId: 'game-dev',
      kind: 'topic',
      mode: 'declarative',
      sources: [{type: 'posts', topic: 'Game Dev'}],
      filters: {excludeBlockedMuted: true},
      ranking: 'chrono',
      ...overrides,
    }
  }

  function validFeedManifest(feedOverrides: Record<string, unknown> = {}, manifestOverrides: Record<string, unknown> = {}) {
    return validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      contributions: {feeds: [validFeed(feedOverrides)]},
      ...manifestOverrides,
    })
  }

  function codes(result: {issues: {code: string}[]}): string[] {
    return result.issues.map(issue => issue.code)
  }

  it('accepts a valid declarative topic feed', () => {
    const result = validateGreenfieldModuleManifest(validFeedManifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts a valid built-in algorithmic feed with a ranking function', () => {
    const result = validateGreenfieldModuleManifest(
      validFeedManifest({
        id: 'digital.modula.vault-notes.feed.for-you',
        title: 'For You',
        feedId: 'for-you',
        kind: 'algorithmic',
        mode: 'builtIn',
        sources: [{type: 'posts', authors: 'everyone'}],
        filters: {excludeBlockedMuted: true, minLikeCount: 1},
        ranking: {functionId: 'rank-for-you'},
        icon: 'sparkles',
        featured: true,
      }),
    )
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts every declared source shape', () => {
    const result = validateGreenfieldModuleManifest(
      validFeedManifest({
        sources: [
          {type: 'posts', authors: 'following'},
          {type: 'posts', authors: ['digital.modula.andrei', 'digital.modula.muse']},
          {type: 'posts', feedTag: 'modules'},
          {type: 'modules', kind: 'featured'},
          {type: 'reels'},
          {type: 'moliboos', kind: 'moments'},
          {type: 'games'},
          {type: 'news'},
          {type: 'news', sources: ['https://feeds.bbci.co.uk/news/rss.xml']},
        ],
      }),
    )
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts a news source with an allowlisted feed list and rejects bad news sources', () => {
    const news = validateGreenfieldModuleManifest(
      validFeedManifest({sources: [{type: 'news', sources: ['https://feeds.bbci.co.uk/news/rss.xml']}]}),
    )
    expect(news.valid, news.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validFeedManifest({sources: [{type: 'news', sources: ['ftp://example.com/feed.xml']}]}),
        ),
      ),
    ).toContain('INVALID_FEED_SOURCE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validFeedManifest({sources: [{type: 'news', sources: 'https://feeds.bbci.co.uk/news/rss.xml'}]}),
        ),
      ),
    ).toContain('INVALID_FEED_SOURCE')
    expect(
      codes(validateGreenfieldModuleManifest(validFeedManifest({sources: [{type: 'news', bogus: 1}]}))),
    ).toContain('UNKNOWN_FEED_FIELD')
  })

  it('wires feeds through the shared contribution helpers', () => {
    const feed = validFeed() as unknown as GreenfieldModuleFeedContribution
    expect(flattenContributionIds({feeds: [feed]})).toEqual(['digital.modula.vault-notes.feed.game-dev'])
    expect(contributionCounts({feeds: [feed]}).feeds).toBe(1)
  })

  it('requires Standard 2.1 for feed contributions', () => {
    const on20 = validateGreenfieldModuleManifest(
      validFeedManifest({}, {standardVersion: '2.0.0', sectionVersions: createDefaultModuleSectionVersions('2.0.0')}),
    )
    expect(codes(on20)).toContain('FEEDS_REQUIRE_STANDARD_2_1')
    const onV1 = validateGreenfieldModuleManifest(validManifest({contributions: {feeds: [validFeed()]}}))
    expect(codes(onV1)).toContain('FEEDS_REQUIRE_STANDARD_2_1')
  })

  it('rejects unknown fields on the feed, its sources, filters and ranking', () => {
    const result = validateGreenfieldModuleManifest(
      validFeedManifest({
        surprise: true,
        sources: [{type: 'posts', topic: 'Game Dev', bogus: 1}],
        filters: {excludeBlockedMuted: true, nope: 'x'},
      }),
    )
    expect(codes(result).filter(code => code === 'UNKNOWN_FEED_FIELD')).toHaveLength(3)
    const ranking = validateGreenfieldModuleManifest(
      validFeedManifest({mode: 'builtIn', ranking: {functionId: 'rank-for-you', extra: 1}}),
    )
    expect(codes(ranking)).toContain('UNKNOWN_FEED_FIELD')
  })

  it('rejects bad kind, mode, ranking and source values', () => {
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({kind: 'mystery'})))).toContain('INVALID_FEED_KIND')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({mode: 'remote'})))).toContain('INVALID_FEED_MODE')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({ranking: 'ranking-v9'})))).toContain('INVALID_FEED_RANKING')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({ranking: {functionId: 'Bad Id!'}})))).toContain('INVALID_FEED_RANKING')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({sources: [{type: 'tweets'}]})))).toContain('INVALID_FEED_SOURCE_TYPE')
    expect(
      codes(validateGreenfieldModuleManifest(validFeedManifest({sources: [{type: 'posts', topic: 'Game Dev', feedTag: 'modules'}]}))),
    ).toContain('INVALID_FEED_SOURCE')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({sources: [{type: 'posts'}]})))).toContain('INVALID_FEED_SOURCE')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({sources: []})))).toContain('INVALID_FEED_SOURCES')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({sources: [{type: 'modules', kind: 'random'}]})))).toContain('INVALID_FEED_SOURCE')
  })

  it('rejects feedIds that are not local slugs', () => {
    for (const feedId of ['Game Dev', 'game_dev', 'digital.modula.game-dev:game-dev', '', 'game-dev!']) {
      expect(codes(validateGreenfieldModuleManifest(validFeedManifest({feedId})))).toContain('INVALID_FEED_ID')
    }
  })

  it('rejects duplicate feedIds within one module', () => {
    const second = validFeed({id: 'digital.modula.vault-notes.feed.game-dev-2', title: 'Game Dev 2'})
    const result = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        contributions: {feeds: [validFeed(), second]},
      }),
    )
    expect(codes(result)).toContain('DUPLICATE_FEED_ID')
  })

  it('accepts distinct feedIds within one module', () => {
    const second = validFeed({
      id: 'digital.modula.vault-notes.feed.percy-jackson',
      title: 'Percy Jackson',
      feedId: 'percy-jackson',
    })
    const result = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        contributions: {feeds: [validFeed(), second]},
      }),
    )
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('requires excludeBlockedMuted to stay on', () => {
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({filters: {}})))).toContain('INVALID_FEED_FILTER')
    expect(codes(validateGreenfieldModuleManifest(validFeedManifest({filters: {excludeBlockedMuted: false}})))).toContain(
      'INVALID_FEED_FILTER',
    )
  })

  it('rejects a ranking function on a declarative feed', () => {
    const result = validateGreenfieldModuleManifest(validFeedManifest({ranking: {functionId: 'rank-for-you'}}))
    expect(codes(result)).toContain('INVALID_FEED_RANKING')
  })

  it('rejects cross-namespace feed ids through the shared contribution checks', () => {
    const result = validateGreenfieldModuleManifest(validFeedManifest({id: 'digital.modula.other.feed.game-dev'}))
    expect(codes(result)).toContain('CONTRIBUTION_OUTSIDE_NAMESPACE')
  })
})

describe('Greenfield Module Manifest newsroom contribution group (Standard 2.1)', () => {
  function validNewsroom(overrides: Record<string, unknown> = {}) {
    return {
      id: 'digital.modula.vault-notes.newsroom.announcements',
      title: 'Announcements',
      editorId: 'announcements',
      kind: 'announcement',
      audience: 'everyone',
      blocks: ['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button'],
      ...overrides,
    }
  }

  function validNewsroomManifest(editorOverrides: Record<string, unknown> = {}, manifestOverrides: Record<string, unknown> = {}) {
    return validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      contributions: {newsroom: [validNewsroom(editorOverrides)]},
      ...manifestOverrides,
    })
  }

  function codes(result: {issues: {code: string}[]}): string[] {
    return result.issues.map(issue => issue.code)
  }

  it('accepts a valid announcement editor with all six blocks', () => {
    const result = validateGreenfieldModuleManifest(validNewsroomManifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts a release-note editor for module installers and a paper editor', () => {
    const releaseNote = validateGreenfieldModuleManifest(
      validNewsroomManifest({
        id: 'digital.modula.vault-notes.newsroom.release-notes',
        title: 'Release Notes',
        editorId: 'release-notes',
        kind: 'release-note',
        audience: 'module-installers',
        blocks: ['wordmark', 'headline', 'story', 'button'],
      }),
    )
    expect(releaseNote.valid, releaseNote.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    const paper = validateGreenfieldModuleManifest(
      validNewsroomManifest({
        id: 'digital.modula.vault-notes.newsroom.morning-paper',
        title: 'Morning Paper',
        editorId: 'morning-paper',
        kind: 'paper',
        audience: 'everyone',
        blocks: ['wordmark', 'headline', 'standfirst', 'story', 'summary'],
      }),
    )
    expect(paper.valid, paper.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('wires newsroom through the shared contribution helpers', () => {
    const editor = validNewsroom() as unknown as GreenfieldModuleNewsroomContribution
    expect(flattenContributionIds({newsroom: [editor]})).toEqual(['digital.modula.vault-notes.newsroom.announcements'])
    expect(contributionCounts({newsroom: [editor]}).newsroom).toBe(1)
  })

  it('requires Standard 2.1 for newsroom contributions', () => {
    const on20 = validateGreenfieldModuleManifest(
      validNewsroomManifest({}, {standardVersion: '2.0.0', sectionVersions: createDefaultModuleSectionVersions('2.0.0')}),
    )
    expect(codes(on20)).toContain('NEWSROOM_REQUIRE_STANDARD_2_1')
    const onV1 = validateGreenfieldModuleManifest(validManifest({contributions: {newsroom: [validNewsroom()]}}))
    expect(codes(onV1)).toContain('NEWSROOM_REQUIRE_STANDARD_2_1')
  })

  it('rejects unknown fields on the editor', () => {
    const result = validateGreenfieldModuleManifest(validNewsroomManifest({surprise: true}))
    expect(codes(result)).toContain('UNKNOWN_NEWSROOM_FIELD')
  })

  it('rejects bad kind, audience and block values', () => {
    expect(codes(validateGreenfieldModuleManifest(validNewsroomManifest({kind: 'newsletter'})))).toContain('INVALID_NEWSROOM_KIND')
    expect(codes(validateGreenfieldModuleManifest(validNewsroomManifest({audience: 'subscribers'})))).toContain(
      'INVALID_NEWSROOM_AUDIENCE',
    )
    expect(codes(validateGreenfieldModuleManifest(validNewsroomManifest({blocks: ['headline', 'free-html']})))).toContain(
      'INVALID_NEWSROOM_BLOCK',
    )
    expect(codes(validateGreenfieldModuleManifest(validNewsroomManifest({blocks: []})))).toContain('INVALID_NEWSROOM_BLOCKS')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validNewsroomManifest({blocks: ['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button', 'headline']}),
        ),
      ),
    ).toContain('INVALID_NEWSROOM_BLOCKS')
    expect(codes(validateGreenfieldModuleManifest(validNewsroomManifest({blocks: 'headline'})))).toContain(
      'INVALID_NEWSROOM_BLOCKS',
    )
  })

  it('rejects duplicate blocks within one editor', () => {
    const result = validateGreenfieldModuleManifest(validNewsroomManifest({blocks: ['headline', 'headline', 'story']}))
    expect(codes(result)).toContain('DUPLICATE_NEWSROOM_BLOCK')
  })

  it('rejects editorIds that are not local slugs', () => {
    for (const editorId of ['Announcements', 'announcements_dev', 'digital.modula.newsroom:announcements', '', 'announcements!']) {
      expect(codes(validateGreenfieldModuleManifest(validNewsroomManifest({editorId})))).toContain('INVALID_NEWSROOM_EDITOR_ID')
    }
  })

  it('rejects duplicate editorIds within one module', () => {
    const second = validNewsroom({id: 'digital.modula.vault-notes.newsroom.announcements-2', title: 'Announcements 2'})
    const result = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        contributions: {newsroom: [validNewsroom(), second]},
      }),
    )
    expect(codes(result)).toContain('DUPLICATE_NEWSROOM_EDITOR_ID')
  })

  it('accepts distinct editorIds within one module', () => {
    const second = validNewsroom({
      id: 'digital.modula.vault-notes.newsroom.release-notes',
      title: 'Release Notes',
      editorId: 'release-notes',
      kind: 'release-note',
      audience: 'module-installers',
    })
    const result = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        contributions: {newsroom: [validNewsroom(), second]},
      }),
    )
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('rejects cross-namespace newsroom ids through the shared contribution checks', () => {
    const result = validateGreenfieldModuleManifest(validNewsroomManifest({id: 'digital.modula.other.editor.announcements'}))
    expect(codes(result)).toContain('CONTRIBUTION_OUTSIDE_NAMESPACE')
  })
})

describe('Greenfield Module Manifest browser extension (Standard 2.1)', () => {
  function validBrowser(overrides: Record<string, unknown> = {}) {
    return {
      matches: ['*.example.com', 'example.org'],
      blockRules: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
      css: 'body { font-family: serif; }',
      pageActions: [{id: 'open-in-reader', title: 'Open in Reader', kind: 'share_to_modula'}],
      reader: {hideImages: false, font: 'serif'},
      publisherName: 'Modula',
      summary: 'Blocks known tracker hosts.',
      ...overrides,
    }
  }

  function validBrowserExtension(overrides: Record<string, unknown> = {}) {
    return {
      id: 'digital.modula.vault-notes.browser.tracker-block',
      title: 'Tracker Block',
      extensionId: 'tracker-block',
      matches: ['*.example.com', 'example.org'],
      blockRules: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
      ...overrides,
    }
  }

  function validBrowserManifest(
    browserOverrides: Record<string, unknown> = {},
    entryOverrides: Record<string, unknown> = {},
    manifestOverrides: Record<string, unknown> = {},
  ) {
    return validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      browser: validBrowser(browserOverrides),
      contributions: {browserExtensions: [validBrowserExtension(entryOverrides)]},
      ...manifestOverrides,
    })
  }

  function codes(result: {issues: {code: string}[]}): string[] {
    return result.issues.map(issue => issue.code)
  }

  it('accepts a valid browser section with a contribution entry', () => {
    const result = validateGreenfieldModuleManifest(validBrowserManifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts a browser section without a contribution entry, and an entry without the section', () => {
    const sectionOnly = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        browser: validBrowser(),
        contributions: {},
      }),
    )
    expect(sectionOnly.valid, sectionOnly.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    const entryOnly = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        contributions: {browserExtensions: [validBrowserExtension()]},
      }),
    )
    expect(entryOnly.valid, entryOnly.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('wires browserExtensions through the shared contribution helpers', () => {
    const entry = validBrowserExtension() as unknown as GreenfieldModuleBrowserExtensionContribution
    expect(flattenContributionIds({browserExtensions: [entry]})).toEqual(['digital.modula.vault-notes.browser.tracker-block'])
    expect(contributionCounts({browserExtensions: [entry]}).browserExtensions).toBe(1)
  })

  it('requires Standard 2.1 for the browser section and the group', () => {
    const on20 = validateGreenfieldModuleManifest(
      validBrowserManifest({}, {}, {standardVersion: '2.0.0', sectionVersions: createDefaultModuleSectionVersions('2.0.0')}),
    )
    expect(codes(on20)).toContain('BROWSER_REQUIRE_STANDARD_2_1')
    expect(codes(on20)).toContain('BROWSER_EXTENSIONS_REQUIRE_STANDARD_2_1')
    const onV1 = validateGreenfieldModuleManifest(
      validManifest({
        browser: validBrowser(),
        contributions: {browserExtensions: [validBrowserExtension()]},
      }),
    )
    expect(codes(onV1)).toContain('BROWSER_REQUIRE_STANDARD_2_1')
    expect(codes(onV1)).toContain('BROWSER_EXTENSIONS_REQUIRE_STANDARD_2_1')
  })

  it('rejects unknown fields on the section and the entry', () => {
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({surprise: true})))).toContain('UNKNOWN_BROWSER_FIELD')
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({}, {surprise: true})))).toContain(
      'UNKNOWN_BROWSER_EXTENSION_FIELD',
    )
  })

  it('rejects matches that are not lowercase host patterns', () => {
    for (const matches of [
      ['https://example.com'],
      ['example.com/foo'],
      ['example.com:8080'],
      ['Example.COM'],
      ['*.'],
      ['exa mple.com'],
    ]) {
      expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({matches})))).toContain('INVALID_BROWSER_MATCH')
    }
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({matches: []})))).toContain('INVALID_BROWSER_MATCHES')
    expect(
      codes(validateGreenfieldModuleManifest(validBrowserManifest({matches: Array.from({length: 201}, (_, i) => `host${i}.example.com`)}))),
    ).toContain('INVALID_BROWSER_MATCHES')
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({matches: ['*']})))).not.toContain('INVALID_BROWSER_MATCH')
  })

  it('rejects block rules without url-filter and executable-looking rules', () => {
    expect(
      codes(validateGreenfieldModuleManifest(validBrowserManifest({blockRules: [{trigger: {}, action: {type: 'block'}}]}))),
    ).toContain('INVALID_BROWSER_BLOCK_RULE')
    expect(
      codes(validateGreenfieldModuleManifest(validBrowserManifest({blockRules: [{trigger: {'url-filter': '.*'}, action: {type: 'block'}}]}))),
    ).not.toContain('INVALID_BROWSER_BLOCK_RULE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({blockRules: [{trigger: {'url-filter': 'javascript:alert(1)'}, action: {type: 'block'}}]}),
        ),
      ),
    ).toContain('INVALID_BROWSER_BLOCK_RULE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({
            blockRules: Array.from({length: 5001}, () => ({trigger: {'url-filter': '.*'}, action: {type: 'block'}})),
          }),
        ),
      ),
    ).toContain('INVALID_BROWSER_BLOCK_RULES')
  })

  it('rejects oversized and executable-looking css', () => {
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({css: 'x'.repeat(64001)})))).toContain('INVALID_BROWSER_CSS')
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({css: 'body{} <script>alert(1)</script>'})))).toContain(
      'INVALID_BROWSER_CSS',
    )
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({css: 'a{width:expression(1)}'})))).toContain('INVALID_BROWSER_CSS')
  })

  it('rejects bad page actions', () => {
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({
            pageActions: Array.from({length: 5}, (_, i) => ({id: `action-${i}`, title: `Action ${i}`, kind: 'share_to_modula'})),
          }),
        ),
      ),
    ).toContain('INVALID_BROWSER_PAGE_ACTIONS')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({pageActions: [{id: 'open', title: 'Open', kind: 'open_app'}]}),
        ),
      ),
    ).toContain('INVALID_BROWSER_PAGE_ACTION_KIND')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({pageActions: [{id: 'open', title: 'Open', kind: 'open_url'}]}),
        ),
      ),
    ).toContain('INVALID_BROWSER_PAGE_ACTION_TEMPLATE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({pageActions: [{id: 'open', title: 'Open', kind: 'open_url', urlTemplate: 'http://example.com/{url}'}]}),
        ),
      ),
    ).toContain('INVALID_BROWSER_PAGE_ACTION_TEMPLATE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({
            pageActions: [{id: 'open', title: 'Open', kind: 'open_url', urlTemplate: 'https://example.com/{evil}'}],
          }),
        ),
      ),
    ).toContain('INVALID_BROWSER_PAGE_ACTION_TEMPLATE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({
            pageActions: [{id: 'share', title: 'Share', kind: 'share_to_modula', urlTemplate: 'https://example.com/'}],
          }),
        ),
      ),
    ).toContain('INVALID_BROWSER_PAGE_ACTION_TEMPLATE')
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({
            pageActions: [{id: 'open', title: 'Open', kind: 'open_url', urlTemplate: 'https://example.com/open?u={url}&h={host}&t={title}'}],
          }),
        ),
      ),
    ).not.toContain('INVALID_BROWSER_PAGE_ACTION_TEMPLATE')
  })

  it('rejects bad reader values', () => {
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({reader: {font: 'comic'}})))).toContain(
      'INVALID_BROWSER_READER_FONT',
    )
    expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({reader: {hideImages: 'yes'}})))).toContain(
      'INVALID_BROWSER_READER',
    )
  })

  it('accepts legacy-only manifests and agreeing legacy fields', () => {
    const legacyOnly = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        declarativeNetRequest: [{trigger: {'url-filter': '.*'}, action: {type: 'block'}}],
        hostPermissions: ['*.example.com'],
        contributions: {},
      }),
    )
    expect(legacyOnly.valid, legacyOnly.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    const agreeing = validateGreenfieldModuleManifest(
      validBrowserManifest(
        {},
        {},
        {
          declarativeNetRequest: [{trigger: {'url-filter': '.*tracker\\.example\\.com.*'}, action: {type: 'block'}}],
          hostPermissions: ['*.example.com', 'example.org'],
        },
      ),
    )
    expect(agreeing.valid, agreeing.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('rejects legacy fields that disagree with the browser section', () => {
    expect(
      codes(
        validateGreenfieldModuleManifest(
          validBrowserManifest({}, {}, {declarativeNetRequest: [{trigger: {'url-filter': '.*other.*'}, action: {type: 'block'}}]}),
        ),
      ),
    ).toContain('BROWSER_LEGACY_MISMATCH')
    expect(
      codes(validateGreenfieldModuleManifest(validBrowserManifest({}, {}, {hostPermissions: ['other.example.com']}))),
    ).toContain('BROWSER_LEGACY_MISMATCH')
    expect(
      codes(validateGreenfieldModuleManifest(validBrowserManifest({}, {}, {declarativeNetRequest: 'not-an-array'}))),
    ).toContain('INVALID_LEGACY_BROWSER_FIELD')
  })

  it('rejects extensionIds that are not local slugs and mismatched derived ids', () => {
    for (const extensionId of ['Tracker-Block', 'tracker_block', '', 'tracker-block!']) {
      expect(codes(validateGreenfieldModuleManifest(validBrowserManifest({}, {extensionId})))).toContain(
        'INVALID_BROWSER_EXTENSION_ID',
      )
    }
    expect(
      codes(validateGreenfieldModuleManifest(validBrowserManifest({}, {id: 'digital.modula.vault-notes.browser.other'}))),
    ).toContain('INVALID_BROWSER_EXTENSION_ID')
  })

  it('rejects duplicate extensionIds within one module', () => {
    const second = validBrowserExtension({id: 'digital.modula.vault-notes.browser.tracker-block-2', title: 'Tracker Block 2'})
    const result = validateGreenfieldModuleManifest(
      validStandard20Manifest({
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        contributions: {browserExtensions: [validBrowserExtension(), second]},
      }),
    )
    expect(codes(result)).toContain('DUPLICATE_BROWSER_EXTENSION_ID')
  })

  it('rejects cross-namespace browser ids through the shared contribution checks', () => {
    const result = validateGreenfieldModuleManifest(validBrowserManifest({}, {id: 'digital.modula.other.browser.tracker-block'}))
    expect(codes(result)).toContain('CONTRIBUTION_OUTSIDE_NAMESPACE')
  })
})
describe('Greenfield Module Manifest composerPanels contribution group (Standard 2.1)', () => {
  function validPanel(overrides: Record<string, unknown> = {}) {
    return {
      id: 'digital.modula.vault-notes.composerPanels.polls',
      title: 'Polls',
      surface: 'chat',
      systemImage: 'chart.bar',
      capabilities: ['composer.insertText', 'composer.insertMedia'],
      items: [
        {id: 'yes', title: 'Yes', kind: 'text', text: 'Yes'},
        {id: 'logo', title: 'Logo', kind: 'media', imageURL: 'https://modula.digital/logo.png'},
      ],
      ...overrides,
    }
  }

  function validPanelManifest(panelOverrides: Record<string, unknown> = {}, manifestOverrides: Record<string, unknown> = {}) {
    return validStandard20Manifest({
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      contributions: {composerPanels: [validPanel(panelOverrides)]},
      ...manifestOverrides,
    })
  }

  function codes(result: {issues: {code: string}[]}): string[] {
    return result.issues.map(issue => issue.code)
  }

  it('accepts a valid chat panel with text and media items', () => {
    const result = validateGreenfieldModuleManifest(validPanelManifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts the other surfaces and an empty items list', () => {
    for (const surface of ['comments', 'creation', 'stories']) {
      const result = validateGreenfieldModuleManifest(validPanelManifest({surface, items: []}))
      expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    }
  })

  it('wires composerPanels through the shared contribution helpers', () => {
    const panel = validPanel() as unknown as GreenfieldModuleComposerPanelContribution
    expect(flattenContributionIds({composerPanels: [panel]})).toEqual(['digital.modula.vault-notes.composerPanels.polls'])
    expect(contributionCounts({composerPanels: [panel]}).composerPanels).toBe(1)
  })

  it('requires Standard 2.1 for composerPanels contributions', () => {
    const on20 = validateGreenfieldModuleManifest(
      validPanelManifest({}, {standardVersion: '2.0.0', sectionVersions: createDefaultModuleSectionVersions('2.0.0')}),
    )
    expect(codes(on20)).toContain('COMPOSER_PANELS_REQUIRE_STANDARD_2_1')
    const onV1 = validateGreenfieldModuleManifest(validManifest({contributions: {composerPanels: [validPanel()]}}))
    expect(codes(onV1)).toContain('COMPOSER_PANELS_REQUIRE_STANDARD_2_1')
  })

  it('rejects unknown fields on the panel and on items', () => {
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({surprise: true})))).toContain('UNKNOWN_COMPOSER_PANEL_FIELD')
    const badItem = validPanel()
    badItem.items = [{id: 'yes', title: 'Yes', kind: 'text', text: 'Yes', surprise: true} as unknown as never]
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({}, {contributions: {composerPanels: [badItem]}})))).toContain(
      'UNKNOWN_COMPOSER_PANEL_FIELD',
    )
  })

  it('rejects bad surface, capability and duplicate values', () => {
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({surface: 'keyboard'})))).toContain('INVALID_COMPOSER_PANEL_SURFACE')
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({capabilities: ['composer.readText']})))).toContain(
      'INVALID_COMPOSER_PANEL_CAPABILITY',
    )
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({capabilities: []})))).toContain('INVALID_COMPOSER_PANEL_CAPABILITIES')
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({capabilities: ['composer.insertText', 'composer.insertText']})))).toContain(
      'DUPLICATE_COMPOSER_PANEL_CAPABILITY',
    )
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({systemImage: ''})))).toContain('INVALID_COMPOSER_PANEL_SYSTEM_IMAGE')
  })

  it('rejects bad items', () => {
    const textWithoutText = validPanel()
    textWithoutText.items = [{id: 'yes', title: 'Yes', kind: 'text'} as unknown as never]
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({}, {contributions: {composerPanels: [textWithoutText]}})))).toContain(
      'INVALID_COMPOSER_PANEL_ITEM_TEXT',
    )
    const mediaHttp = validPanel()
    mediaHttp.items = [{id: 'logo', title: 'Logo', kind: 'media', imageURL: 'http://modula.digital/logo.png'} as unknown as never]
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({}, {contributions: {composerPanels: [mediaHttp]}})))).toContain(
      'INVALID_COMPOSER_PANEL_ITEM_IMAGE_URL',
    )
    const dupItems = validPanel()
    dupItems.items = [
      {id: 'yes', title: 'Yes', kind: 'text', text: 'Yes'},
      {id: 'yes', title: 'Yes again', kind: 'text', text: 'Yes'},
    ]
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({}, {contributions: {composerPanels: [dupItems]}})))).toContain(
      'DUPLICATE_COMPOSER_PANEL_ITEM_ID',
    )
    const badKind = validPanel()
    badKind.items = [{id: 'x', title: 'X', kind: 'widget'} as unknown as never]
    expect(codes(validateGreenfieldModuleManifest(validPanelManifest({}, {contributions: {composerPanels: [badKind]}})))).toContain(
      'INVALID_COMPOSER_PANEL_ITEM_KIND',
    )
  })

  it('rejects cross-namespace panel ids through the shared contribution checks', () => {
    const result = validateGreenfieldModuleManifest(validPanelManifest({id: 'digital.modula.other.composerPanels.polls'}))
    expect(codes(result)).toContain('CONTRIBUTION_OUTSIDE_NAMESPACE')
  })
})

describe('Greenfield Module Manifest opening experience (Standard 2.1)', () => {
  const SHA = 'a'.repeat(64)
  const RECORD_PERMISSION = 'records:module.digital.modula.fixture.opening.notes:write'

  function fixtureOpening(): Record<string, unknown> {
    return JSON.parse(readFileSync(new URL('../fixtures/modules/opening-fixture/module.manifest.json', import.meta.url), 'utf8')).opening as Record<string, unknown>
  }

  function fixtureManifest(): Record<string, unknown> {
    return JSON.parse(readFileSync(new URL('../fixtures/modules/opening-fixture/module.manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>
  }


  // v2 manifests built from the fixture: the fixture module id and its own
  // record permission, no vault-notes-namespaced registry items. `opening`
  // is stripped unless the test passes it (the both-serialisations test).
  function validStandard20OpeningManifest(overrides: Record<string, unknown> = {}) {
    const manifest = fixtureManifest()
    delete manifest.opening
    return {
      ...manifest,
      manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
      standardVersion: '2.1.0',
      sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
      ...overrides,
    }
  }

  function codes(result: {issues: {code: string}[]}): string[] {
    return result.issues.map(issue => issue.code)
  }

  function expectCode(manifest: unknown, code: string): void {
    const result = validateGreenfieldModuleManifest(manifest)
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(false)
    expect(codes(result)).toContain(code)
  }

  it('accepts the neutral opening fixture file', () => {
    const result = validateGreenfieldModuleManifest(fixtureManifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts a v1 manifest without opening (back-compat)', () => {
    expect(validateGreenfieldModuleManifest(validManifest()).valid).toBe(true)
  })

  it('accepts a v2 manifest with typed onboarding items', () => {
    const opening = fixtureOpening()
    const items = openingItemsFromGrouped(opening as never)
    expect(items).toHaveLength(11)
    expect(items.map(item => item.kind)).toEqual([
      'splash', 'intro', 'tutorial', 'whatsNew', 'checklist', 'permissionsPrimer',
      'firstRunSetup', 'quickStart', 'announcement', 'feedbackPrompt', 'replay',
    ])
    const result = validateGreenfieldModuleManifest(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        onboarding: {version: OPENING_SECTION_VERSION, items},
      }),
    )
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts both serialisations when they agree, and rejects them when they disagree', () => {
    const opening = fixtureOpening()
    const items = openingItemsFromGrouped(opening as never)
    const agreeing = validateGreenfieldModuleManifest(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        opening,
        onboarding: {version: OPENING_SECTION_VERSION, items},
      }),
    )
    expect(agreeing.valid, agreeing.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    const disagreeingItems = structuredClone(items)
    ;(disagreeingItems[0] as Record<string, unknown>).title = 'A different title'
    expectCode(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        opening,
        onboarding: {version: OPENING_SECTION_VERSION, items: disagreeingItems},
      }),
      'OPENING_SERIALISATION_MISMATCH',
    )
  })

  it('rejects the schema negatives (ported from validate-patch.py)', () => {
    const cases: Array<[string, (opening: Record<string, any>) => void, string]> = [
      ['empty opening {}', opening => { Object.keys(opening).forEach(key => delete opening[key]) }, 'OPENING_INVALID_OPENING'],
      ['splash durationMs 100 (below 300)', opening => { opening.splash.durationMs = 100 }, 'OPENING_INVALID_DURATION'],
      ['splash durationMs 9000 (above 5000)', opening => { opening.splash.durationMs = 9000 }, 'OPENING_INVALID_DURATION'],
      ['splash background not a hex colour', opening => { opening.splash.background = 'dark-green' }, 'OPENING_INVALID_COLOUR'],
      ['splash media absolute path', opening => { opening.splash.media.path = '/etc/passwd' }, 'OPENING_INVALID_ASSET_PATH'],
      ['splash media parent traversal', opening => { opening.splash.media.path = '../secret.png' }, 'OPENING_INVALID_ASSET_PATH'],
      ['splash media remote URL', opening => { opening.splash.media.path = 'https://example.com/splash.png' }, 'OPENING_INVALID_ASSET_PATH'],
      ['splash media bad sha256', opening => { opening.splash.media.sha256 = 'xyz' }, 'OPENING_INVALID_ASSET_DIGEST'],
      ['splash media sizeBytes 0', opening => { opening.splash.media.sizeBytes = 0 }, 'OPENING_INVALID_ASSET_SIZE'],
      ['splash showOn bad enum', opening => { opening.splash.showOn = 'always' }, 'OPENING_INVALID_SHOW_ON'],
      ['intro with 9 steps (max 8)', opening => { opening.intro.steps = Array.from({length: 9}, (_, i) => ({id: `s${i}`, title: 't'})) }, 'OPENING_INVALID_STEPS'],
      ['intro step missing title', opening => { opening.intro.steps = [{id: 'only-id'}] }, 'OPENING_INVALID_STRING'],
      ['intro step bad id (uppercase)', opening => { opening.intro.steps = [{id: 'Welcome', title: 't'}] }, 'OPENING_INVALID_ID'],
      ['tutorial trigger bad enum', opening => { opening.tutorial.trigger = 'on-login' }, 'OPENING_INVALID_TRIGGER'],
      ['whatsNew without body or items', opening => { opening.whatsNew = {version: '1.0.0', title: 'Empty'} }, 'OPENING_INVALID_WHATS_NEW'],
      ['whatsNew bad semver', opening => { opening.whatsNew.version = '1.1' }, 'OPENING_INVALID_SEMVER'],
      ['checklist item missing title', opening => { opening.checklist.items = [{id: 'x'}] }, 'OPENING_INVALID_STRING'],
      ['feedbackPrompt afterOpens 2 (below 3)', opening => { opening.feedbackPrompt.afterOpens = 2 }, 'OPENING_INVALID_AFTER_OPENS'],
      ['unknown top-level opening block', opening => { opening.confetti = {colours: ['red']} }, 'UNKNOWN_OPENING_BLOCK'],
    ]
    for (const [label, mutate, code] of cases) {
      const manifest = fixtureManifest()
      mutate(manifest.opening as Record<string, any>)
      expectCode(manifest, code)
    }
    // Unknown root property alongside opening.
    const surprise = fixtureManifest()
    surprise.surprise = true
    expectCode(surprise, 'UNKNOWN_ROOT_PROPERTY')
  })

  it('rejects the section-6 rule violations', () => {
    // Rule 1: asset extension must match its kind.
    const kindMismatch = fixtureManifest()
    ;(kindMismatch.opening as any).splash.media = {path: 'assets/splash.mp4', sha256: SHA, kind: 'image', sizeBytes: 184320}
    expectCode(kindMismatch, 'OPENING_ASSET_KIND_MISMATCH')
    // Rule 4: declared media must total at most 12 MiB.
    const tooMuch = fixtureManifest()
    ;(tooMuch.opening as any).splash.media = {path: 'assets/splash.mp4', sha256: SHA, kind: 'video', sizeBytes: 10 * 1024 * 1024}
    ;(tooMuch.opening as any).intro.steps[1].image.sizeBytes = 2 * 1024 * 1024
    ;(tooMuch.opening as any).quickStart.actions[0].image = {path: 'assets/quick.png', sha256: SHA, kind: 'image', sizeBytes: 1024}
    expectCode(tooMuch, 'OPENING_MEDIA_TOO_LARGE')
    // Rule 5: step ids unique within their list.
    const dupSteps = fixtureManifest()
    ;(dupSteps.opening as any).intro.steps = [
      {id: 'welcome', title: 'One'},
      {id: 'welcome', title: 'Two'},
    ]
    expectCode(dupSteps, 'OPENING_DUPLICATE_ID')
    // Rule 6: primer may only name declared permissions.
    const unknownPrimer = fixtureManifest()
    ;(unknownPrimer.opening as any).permissionsPrimer.permissions = [{permission: 'records:write', title: 'Save', body: 'Saves things.'}]
    expectCode(unknownPrimer, 'OPENING_PRIMER_UNKNOWN_PERMISSION')
    // Rule 7: choice fields need options.
    const choiceNoOptions = fixtureManifest()
    ;(choiceNoOptions.opening as any).firstRunSetup.fields = [{id: 'pick', label: 'Pick one', kind: 'choice'}]
    expectCode(choiceNoOptions, 'OPENING_SETUP_CHOICE_NO_OPTIONS')
    // Rule 8: whatsNew names the manifest version.
    const futureNote = fixtureManifest()
    ;(futureNote.opening as any).whatsNew.version = '9.9.9'
    expectCode(futureNote, 'OPENING_WHATSNEW_VERSION_MISMATCH')
    // Rule 9: announcement expiry must be in the future.
    const expired = fixtureManifest()
    ;(expired.opening as any).announcement.expiresAt = '2020-01-01T00:00:00Z'
    expectCode(expired, 'OPENING_ANNOUNCEMENT_EXPIRED')
    // Rule 11: images at most 2 MiB; video must declare sizeBytes.
    const bigImage = fixtureManifest()
    ;(bigImage.opening as any).splash.media.sizeBytes = 3 * 1024 * 1024
    expectCode(bigImage, 'OPENING_ASSET_TOO_LARGE')
    const videoNoSize = fixtureManifest()
    ;(videoNoSize.opening as any).splash.media = {path: 'assets/splash.mp4', sha256: SHA, kind: 'video'}
    expectCode(videoNoSize, 'OPENING_ASSET_TOO_LARGE')
  })

  it('rejects typed onboarding that is not section 2.1.0', () => {
    const opening = fixtureOpening()
    const items = openingItemsFromGrouped(opening as never)
    // Section version 2.0.0 with typed items.
    expectCode(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        onboarding: {version: '2.0.0', items},
      }),
      'OPENING_SECTION_VERSION_MISMATCH',
    )
    // sectionVersions entry 2.0.0 with a 2.1.0 section.
    const sectionVersions = createDefaultModuleSectionVersions('2.1.0')
    sectionVersions.onboarding = '2.0.0'
    expectCode(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions,
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        onboarding: {version: OPENING_SECTION_VERSION, items},
      }),
      'OPENING_SECTION_VERSION_MISMATCH',
    )
    // Typed items need Standard 2.1.0, like the browser section.
    expectCode(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.0.0',
        sectionVersions: createDefaultModuleSectionVersions('2.0.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        onboarding: {version: OPENING_SECTION_VERSION, items},
      }),
      'OPENING_REQUIRE_STANDARD_2_1',
    )
    // Unknown kind, and a duplicate kind.
    const unknownKind = structuredClone(items)
    ;(unknownKind[0] as Record<string, unknown>).kind = 'confetti'
    expectCode(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        onboarding: {version: OPENING_SECTION_VERSION, items: unknownKind},
      }),
      'UNKNOWN_ONBOARDING_KIND',
    )
    expectCode(
      validStandard20OpeningManifest({
        moduleId: 'digital.modula.fixture.opening',
        standardVersion: '2.1.0',
        sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
        permissions: [{permission: RECORD_PERMISSION, reason: 'Save notes in the fixture module records.'}],
        onboarding: {version: OPENING_SECTION_VERSION, items: [items[0], items[0]]},
      }),
      'OPENING_DUPLICATE_KIND',
    )
    // Untyped legacy items at 2.0.0 stay valid (generic section rules only).
    const legacy = validateGreenfieldModuleManifest(
      validStandard20OpeningManifest({
        standardVersion: '2.0.0',
        sectionVersions: createDefaultModuleSectionVersions('2.0.0'),
        onboarding: {version: '2.0.0', items: [{title: 'Legacy welcome'}]},
      }),
    )
    expect(legacy.valid, legacy.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
    expect(hasTypedOnboardingItems({version: '2.0.0', items: [{title: 'Legacy'}]})).toBe(false)
    expect(hasTypedOnboardingItems({version: '2.1.0', items})).toBe(true)
  })

  it('validates opening assets against package bytes (rules 2, 3, 4)', () => {
    const assets = [
      {asset: {path: 'assets/splash.png', sha256: SHA, kind: 'image' as const, sizeBytes: 184320}, path: '$.opening.splash.media'},
      {asset: {path: 'assets/intro-organise.png', sha256: SHA, kind: 'image' as const, sizeBytes: 92160}, path: '$.opening.intro.steps[1].image'},
    ]
    const issues: Array<{path: string; code: string; message: string}> = []
    const add = (path: string, code: string, message: string) => issues.push({path, code, message})
    const files = new Map([
      ['assets/splash.png', {sha256: SHA, sizeBytes: 184320}],
      ['assets/intro-organise.png', {sha256: SHA, sizeBytes: 92160}],
    ])
    validateOpeningAssetsAgainstPackage(assets, files, add)
    expect(issues).toEqual([])
    // Missing file.
    validateOpeningAssetsAgainstPackage(assets, new Map([['assets/splash.png', {sha256: SHA, sizeBytes: 184320}]]), add)
    expect(issues.map(issue => issue.code)).toContain('OPENING_ASSET_MISSING')
    issues.length = 0
    // Digest mismatch + size mismatch.
    validateOpeningAssetsAgainstPackage(
      assets,
      new Map([
        ['assets/splash.png', {sha256: 'b'.repeat(64), sizeBytes: 111}],
        ['assets/intro-organise.png', {sha256: SHA, sizeBytes: 92160}],
      ]),
      add,
    )
    expect(issues.map(issue => issue.code)).toContain('OPENING_ASSET_DIGEST_MISMATCH')
    expect(issues.map(issue => issue.code)).toContain('OPENING_ASSET_SIZE_MISMATCH')
  })

  it('round-trips grouped <-> typed without loss', () => {
    const opening = fixtureOpening()
    const items = openingItemsFromGrouped(opening as never)
    expect(groupedOpeningFromItems(items)).toEqual(opening)
  })

  it('reports onboarding as partially supported (validated, host render pending)', () => {
    expect(MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0.sections.onboarding).toBe('PARTIALLY_SUPPORTED')
    expect(MODULE_STANDARD_RUNTIME_SUPPORT_2_0_0.diagnostics.onboarding).toContain('native Phase B')
    const diagnostics = runtimeSupportDiagnosticsForManifest(
      validStandard20OpeningManifest({standardVersion: '2.0.0', sectionVersions: createDefaultModuleSectionVersions('2.0.0'), opening: fixtureOpening()}),
    )
    const onboarding = diagnostics.find(diagnostic => diagnostic.section === 'onboarding')
    expect(onboarding?.declared).toBe(true)
    expect(onboarding?.state).toBe('PARTIALLY_SUPPORTED')
    expect(onboarding?.operational).toBe(false)
  })
})
