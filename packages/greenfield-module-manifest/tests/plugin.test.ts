import {describe, expect, it} from 'vitest'
import {
  GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
  createDefaultModuleSectionVersions,
  pluginContributionForManifest,
  pluginHooksForManifest,
  validateGreenfieldModuleManifest,
} from '../src/index.js'

const PLUGIN_ID = 'modula.plugin.hello-world'
const HOST_ID = 'digital.modula.plugin-host-fixture'

function governedFunction(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  }
}

function governedAction(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  }
}

function pluginContribution(overrides: Record<string, unknown> = {}) {
  return {
    id: `${PLUGIN_ID}.plugin.hello-world`,
    title: 'Hello World',
    pluginId: PLUGIN_ID,
    lifecycle: ['install', 'enable', 'disable', 'configure', 'uninstall'],
    hooks: [{hook: 'record.afterWrite', functionId: `${PLUGIN_ID}.on-record-write`}],
    executionRequired: false,
    ...overrides,
  }
}

function pluginManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: GREENFIELD_MODULE_MANIFEST_STANDARD_2_VERSION,
    moduleId: PLUGIN_ID,
    name: 'Hello World',
    description: 'Reference first-party plugin proving the plugin loop.',
    version: '1.0.0',
    standardVersion: '2.1.0',
    sectionVersions: createDefaultModuleSectionVersions('2.1.0'),
    publisher: {publisherId: 'modula', displayName: 'Modula'},
    source: {
      provider: 'github',
      repository: 'modula-mod/modula-plugin-hello-world',
      commit: '0123456789abcdef0123456789abcdef01234567',
      manifestPath: 'module.manifest.json',
      releaseTag: `${PLUGIN_ID}-v1.0.0`,
    },
    license: {status: 'firstParty', evidenceIds: ['first-party-policy']},
    trust: {requestedLevel: 'firstParty'},
    compatibility: {
      minimumGreenfieldVersion: '0.1.0',
      minimumModulaHostVersion: '0.1.0',
      protocolVersions: ['greenfield.v1'],
      platforms: ['server', 'web', 'ios', 'android'],
    },
    permissions: [{permission: 'records.read', reason: 'Observe host record writes'}],
    dependencies: [],
    contributions: {
      functions: [governedFunction()],
      interModuleActions: [governedAction()],
      plugins: [pluginContribution()],
    },
    dependencyGraph: {version: '2.0.0', requires: [], optional: [], recommended: [], conflicts: [], replaces: [], provides: []},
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
    extensionProduct: {
      version: '1.0.0',
      kind: 'plugin',
      targets: [{productId: HOST_ID, versionRange: '^1.0.0', requiredCapabilities: ['records.read'], requiredExtensionPoints: []}],
      extensionPoints: [],
      contributions: [],
      retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: PLUGIN_ID},
      graphPolicy: {maxDepth: 8, maxNodes: 128},
    },
    integrity: {manifestSha256: 'a'.repeat(64), releaseSha256: 'b'.repeat(64)},
    ...overrides,
  }
}

function codes(result: {issues: {code: string}[]}): string[] {
  return result.issues.map(issue => issue.code)
}

describe('plugin contributions (D-PLUG-1 / D-PLUG-2)', () => {
  it('accepts the hello-world reference plugin manifest', () => {
    const result = validateGreenfieldModuleManifest(pluginManifest())
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('accepts an action binding as well as a function binding', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [
          pluginContribution({
            hooks: [
              {hook: 'record.afterWrite', functionId: `${PLUGIN_ID}.on-record-write`},
              {hook: 'session.created', actionId: `${PLUGIN_ID}.log-write`},
            ],
          }),
        ],
      },
    })
    const result = validateGreenfieldModuleManifest(manifest)
    expect(result.valid, result.issues.map(issue => `${issue.code} ${issue.path}`).join('\n')).toBe(true)
  })

  it('rejects a lifecycle event outside the real lifecycle enum', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [pluginContribution({lifecycle: ['install', 'explode']})],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('INVALID_PLUGIN_LIFECYCLE_EVENT')
  })

  it('rejects an unknown hook name', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [pluginContribution({hooks: [{hook: 'record.explode', functionId: `${PLUGIN_ID}.on-record-write`}]})],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('INVALID_PLUGIN_HOOK')
  })

  it('rejects a hook binding that names no execution', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [pluginContribution({hooks: [{hook: 'record.afterWrite'}]})],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('INVALID_PLUGIN_HOOK_BINDING')
  })

  it('rejects a hook binding that names both a function and an action', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [
          pluginContribution({
            hooks: [{hook: 'record.afterWrite', functionId: `${PLUGIN_ID}.on-record-write`, actionId: `${PLUGIN_ID}.log-write`}],
          }),
        ],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('INVALID_PLUGIN_HOOK_BINDING')
  })

  it('rejects a hook binding naming a function the plugin does not declare', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [pluginContribution({hooks: [{hook: 'record.afterWrite', functionId: `${PLUGIN_ID}.no-such-function`}]})],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('UNKNOWN_PLUGIN_HOOK_FUNCTION')
  })

  it('rejects a hook binding naming an action the plugin does not declare', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [pluginContribution({hooks: [{hook: 'session.created', actionId: `${PLUGIN_ID}.no-such-action`}]})],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('UNKNOWN_PLUGIN_HOOK_ACTION')
  })

  it('rejects a pluginId outside the product namespace', () => {
    const manifest = pluginManifest({
      contributions: {
        functions: [governedFunction()],
        interModuleActions: [governedAction()],
        plugins: [pluginContribution({pluginId: 'digital.modula.someone-else'})],
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('INVALID_PLUGIN_ID')
  })

  it('resolves hook bindings from the manifest helper', () => {
    const manifest = pluginManifest() as unknown as Parameters<typeof pluginHooksForManifest>[0]
    expect(pluginContributionForManifest(manifest, PLUGIN_ID)?.pluginId).toBe(PLUGIN_ID)
    expect(pluginHooksForManifest(manifest, PLUGIN_ID)).toEqual([
      {hook: 'record.afterWrite', functionId: `${PLUGIN_ID}.on-record-write`},
    ])
    expect(pluginHooksForManifest(manifest)).toHaveLength(1)
    expect(pluginHooksForManifest(manifest, 'modula.plugin.nope')).toEqual([])
  })
})

describe('plugin-kind extensionProduct (D-PLUG-1 / D-PLUG-5)', () => {
  it('rejects a plugin with zero targets', () => {
    const manifest = pluginManifest({
      extensionProduct: {
        version: '1.0.0',
        kind: 'plugin',
        targets: [],
        extensionPoints: [],
        contributions: [],
        retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: PLUGIN_ID},
        graphPolicy: {maxDepth: 8, maxNodes: 128},
      },
    })
    const result = validateGreenfieldModuleManifest(manifest)
    expect(codes(result)).toEqual(expect.arrayContaining(['MISSING_EXTENSION_TARGET', 'PLUGIN_REQUIRES_SINGLE_TARGET']))
  })

  it('rejects a plugin with two targets', () => {
    const manifest = pluginManifest({
      extensionProduct: {
        version: '1.0.0',
        kind: 'plugin',
        targets: [
          {productId: HOST_ID, versionRange: '^1.0.0', requiredCapabilities: [], requiredExtensionPoints: []},
          {productId: 'digital.modula.other-host', versionRange: '^1.0.0', requiredCapabilities: [], requiredExtensionPoints: []},
        ],
        extensionPoints: [],
        contributions: [],
        retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: PLUGIN_ID},
        graphPolicy: {maxDepth: 8, maxNodes: 128},
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('PLUGIN_REQUIRES_SINGLE_TARGET')
  })

  it('still rejects a plugin targeting itself', () => {
    const manifest = pluginManifest({
      extensionProduct: {
        version: '1.0.0',
        kind: 'plugin',
        targets: [{productId: PLUGIN_ID, versionRange: '^1.0.0', requiredCapabilities: [], requiredExtensionPoints: []}],
        extensionPoints: [],
        contributions: [],
        retention: {defaultMode: 'KEEP_DATA', supportsUserChoice: true, metadataNamespace: PLUGIN_ID},
        graphPolicy: {maxDepth: 8, maxNodes: 128},
      },
    })
    expect(codes(validateGreenfieldModuleManifest(manifest))).toContain('SELF_EXTENSION_TARGET')
  })
})
