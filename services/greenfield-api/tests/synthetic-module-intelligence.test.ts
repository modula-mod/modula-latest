import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {
  DETERMINISTIC_TEST_PROVIDER_ID,
  DeterministicTestProvider,
  IntelligenceProviderRegistry,
} from '@modula/intelligence-core'
import {
  DETERMINISTIC_TEST_ADAPTER_LIMITATION,
  DETERMINISTIC_TEST_ADAPTER_STATUS,
  createGovernedIntelligenceRouter,
  selectGovernedIntelligenceProvider,
} from '../src/intelligence/provider-selection.js'
import {projectAiCallableAvailableActions} from '../src/intelligence/action-boundary.js'

const boundarySource = readFileSync(new URL('../src/intelligence/action-boundary.ts', import.meta.url), 'utf8')
const serviceSource = readFileSync(new URL('../src/intelligence/service.ts', import.meta.url), 'utf8')
const bindingSource = readFileSync(new URL('../src/intelligence/mission-runtime-binding.ts', import.meta.url), 'utf8')

describe('generic intelligence discovery and router selection', () => {
  it('projects declared AI-callable actions rather than synthesizing collection permissions or product IDs', () => {
    expect(boundarySource).toContain('projectAiCallableAvailableActions')
    expect(boundarySource).toContain('aiCallable')
    expect(boundarySource).toContain('collectionsForRelease')
    expect(boundarySource).toContain('collectionPermission')
    expect(boundarySource).not.toContain('digital.modula.vault-notes')
    expect(boundarySource).not.toContain('RECENT_VAULT_NOTES')
    expect(serviceSource).toContain('selectGovernedIntelligenceProvider')
    expect(serviceSource).toContain('this.runtime.start')
    expect(bindingSource).toContain('boundary.availableActions')
  })

  it('selects the deterministic test adapter through IntelligenceRouter and never presents it as a live model', async () => {
    const {router, providers} = createGovernedIntelligenceRouter()
    expect(providers.get(DETERMINISTIC_TEST_PROVIDER_ID)).toBeInstanceOf(DeterministicTestProvider)
    const selection = await selectGovernedIntelligenceProvider(router)
    expect(selection).toMatchObject({
      planner: 'dynamic-deterministic-v0',
      router: 'selection-only',
      selectedProviderId: DETERMINISTIC_TEST_PROVIDER_ID,
      selectedProviderExecution: 'local',
      modelProviderStatus: DETERMINISTIC_TEST_ADAPTER_STATUS,
      limitation: DETERMINISTIC_TEST_ADAPTER_LIMITATION,
    })
    expect(selection.modelProviderStatus).toBe(DETERMINISTIC_TEST_ADAPTER_STATUS)
    expect(selection.modelProviderStatus).not.toBe('live-model')
  })

  it('prefers a registered non-test provider when one is available', async () => {
    const providers = new IntelligenceProviderRegistry()
    providers.register({
      id: 'test.modula.registered-local',
      execution: 'local',
      capabilities: ['tool-call'],
      availability: async () => ({state: 'available'}),
      execute: async () => {
        throw new Error('selection-only test stub must not execute')
      },
    })
    const selection = await selectGovernedIntelligenceProvider(createGovernedIntelligenceRouter(providers).router)
    expect(selection.selectedProviderId).toBe('test.modula.registered-local')
    expect(selection.modelProviderStatus).toBe('registered-provider')
    expect(selection.limitation).toBeUndefined()
  })
})

const syntheticModuleId = 'test.modula.synthetic-records'
const syntheticCollection = 'item'
const syntheticRead = `records:module.${syntheticModuleId}.${syntheticCollection}:read`
const itemCollection = {
  collection: syntheticCollection,
  schemaRef: 'schemas/item.json',
  defaultVisibility: 'private' as const,
  fields: [],
  searchableFields: [],
  filterableFields: [],
  sortableFields: [],
}
const undeclaredCollection = {
  ...itemCollection,
  collection: 'plain',
  schemaRef: 'schemas/plain.json',
}

describe('generic AI-callable action projection', () => {
  it('projects an explicit AI-callable record.query onto the declared collection', () => {
    const actions = projectAiCallableAvailableActions({
      moduleId: syntheticModuleId,
      collections: [itemCollection, undeclaredCollection],
      grantedPermissions: [syntheticRead, `records:module.${syntheticModuleId}.plain:read`],
      manifest: {
        actions: [{
          id: `${syntheticModuleId}.action.item.query`,
          functionId: `${syntheticModuleId}.function.item.query`,
          permissions: [syntheticRead],
          sideEffects: ['record.query'],
        }],
        functions: [{
          id: `${syntheticModuleId}.function.item.query`,
          aiCallable: true,
          sideEffects: ['record.query'],
          permissions: [syntheticRead],
          inputSchema: {
            type: 'object',
            properties: {
              collection: {type: 'string', const: syntheticCollection},
              limit: {type: 'integer', minimum: 1, maximum: 100, default: 25},
            },
          },
        }],
        ai: [],
      },
    })
    expect(actions).toEqual([{
      family: 'record.query',
      capability: syntheticRead,
      moduleId: syntheticModuleId,
      actionId: `${syntheticModuleId}.action.item.query`,
      collection: syntheticCollection,
      limits: {min: 1, max: 100, default: 25},
    }])
  })

  it('does not discover a readable collection that has no AI-callable declaration', () => {
    const actions = projectAiCallableAvailableActions({
      moduleId: syntheticModuleId,
      collections: [itemCollection, undeclaredCollection],
      grantedPermissions: [syntheticRead, `records:module.${syntheticModuleId}.plain:read`],
      manifest: {
        actions: [],
        functions: [],
        ai: [],
      },
    })
    expect(actions).toEqual([])
  })

  it('does not project a record.query that is not marked AI-callable', () => {
    const actions = projectAiCallableAvailableActions({
      moduleId: syntheticModuleId,
      collections: [itemCollection],
      grantedPermissions: [syntheticRead],
      manifest: {
        actions: [{
          id: `${syntheticModuleId}.action.item.list-recent`,
          functionId: `${syntheticModuleId}.function.item.list-recent`,
          permissions: [syntheticRead],
          sideEffects: ['record.query'],
        }],
        functions: [{
          id: `${syntheticModuleId}.function.item.list-recent`,
          aiCallable: false,
          sideEffects: ['record.query'],
          permissions: [syntheticRead],
          inputSchema: {type: 'object', properties: {collection: {const: syntheticCollection}}},
        }],
        ai: [],
      },
    })
    expect(actions).toEqual([])
  })

  it('projects a function referenced from Standard ai[].toolDefinitions', () => {
    const actions = projectAiCallableAvailableActions({
      moduleId: syntheticModuleId,
      collections: [itemCollection],
      grantedPermissions: [syntheticRead],
      manifest: {
        functions: [{
          id: `${syntheticModuleId}.function.item.query`,
          sideEffects: ['record.query'],
          permissions: [syntheticRead],
          inputSchema: {type: 'object', properties: {collection: {const: syntheticCollection}}},
        }],
        ai: [{id: 'assistant', toolDefinitions: [{functionId: `${syntheticModuleId}.function.item.query`}]}],
      },
    })
    expect(actions).toEqual([expect.objectContaining({
      family: 'record.query',
      actionId: `${syntheticModuleId}.function.item.query`,
      collection: syntheticCollection,
    })])
  })

  it('does not advertise families the governed boundary cannot execute', () => {
    const actions = projectAiCallableAvailableActions({
      moduleId: syntheticModuleId,
      collections: [itemCollection],
      grantedPermissions: [syntheticRead],
      manifest: {
        functions: [{
          id: `${syntheticModuleId}.function.item.invoke`,
          aiCallable: true,
          sideEffects: ['function.invoke'],
          permissions: [syntheticRead],
          inputSchema: {type: 'object', properties: {collection: {const: syntheticCollection}}},
        }],
        ai: [],
      },
    })
    expect(actions).toEqual([])
  })

  it('keeps a declared AI-callable action unavailable when the matching permission is not granted', () => {
    const actions = projectAiCallableAvailableActions({
      moduleId: syntheticModuleId,
      collections: [itemCollection],
      grantedPermissions: [`records:module.${syntheticModuleId}.${syntheticCollection}:write`],
      manifest: {
        functions: [{
          id: `${syntheticModuleId}.function.item.query`,
          aiCallable: true,
          sideEffects: ['record.query'],
          permissions: [syntheticRead],
          inputSchema: {type: 'object', properties: {collection: {const: syntheticCollection}}},
        }],
        ai: [],
      },
    })
    expect(actions).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Moliboo's first tools: catalog projection of the three tools' descriptors
// with fields. The tools are declared manifest actions on synthetic modules
// — no real module owns saved-items or schedule on main yet, and Vault
// Notes declares every function aiCallable: false (modula-vault-notes
// modula.module.json), so the real note.create needs a manifest change in
// that repo first (follow-up for Andrei, not this PR).
// ---------------------------------------------------------------------------

const toolsModule = (moduleId: string, collection: string, fields: Array<{name: string; type: string; required?: boolean}>) => ({
  moduleId,
  collection: {
    collection,
    schemaRef: `schemas/${collection}.json`,
    defaultVisibility: 'private' as const,
    fields: fields.map(field => ({...field, fieldId: field.name, label: field.name})),
    searchableFields: [],
    filterableFields: [],
    sortableFields: [],
  },
  read: `records:module.${moduleId}.${collection}:read`,
  write: `records:module.${moduleId}.${collection}:write`,
})

function toolsManifest(moduleId: string, collection: string, families: Array<'record.query' | 'record.create'>) {
  const functions = families.map(family => ({
    id: `${moduleId}.function.${collection}.${family === 'record.query' ? 'query' : 'create'}`,
    aiCallable: true,
    sideEffects: [family],
    permissions: [`records:module.${moduleId}.${collection}:${family === 'record.query' ? 'read' : 'write'}`],
    inputSchema: {
      type: 'object',
      properties: {
        collection: {type: 'string', const: collection},
        ...(family === 'record.query' ? {limit: {type: 'integer', minimum: 1, maximum: 100, default: 25}} : {}),
      },
    },
  }))
  return {
    actions: functions.map(fn => ({
      id: `${moduleId}.action.${collection}.${fn.sideEffects[0] === 'record.query' ? 'query' : 'create'}`,
      functionId: fn.id,
      permissions: fn.permissions,
      sideEffects: fn.sideEffects,
    })),
    functions,
    ai: [],
  }
}

describe("Moliboo's first tools: three-tool catalog projection with fields", () => {
  it('projects vault-notes note.create with its declared fields', () => {
    const tool = toolsModule('test.modula.synthetic-vault-notes', 'note', [
      {name: 'title', type: 'text', required: true},
      {name: 'body', type: 'text', required: true},
    ])
    const actions = projectAiCallableAvailableActions({
      moduleId: tool.moduleId,
      collections: [tool.collection],
      grantedPermissions: [tool.read, tool.write],
      manifest: toolsManifest(tool.moduleId, tool.collection.collection, ['record.query', 'record.create']),
    })
    expect(actions).toContainEqual({
      family: 'record.create',
      capability: tool.write,
      moduleId: tool.moduleId,
      actionId: `${tool.moduleId}.action.note.create`,
      collection: 'note',
      fields: [
        {name: 'title', type: 'text', required: true},
        {name: 'body', type: 'text', required: true},
      ],
    })
  })

  it('projects saved-items list (query) and save (create) with fields', () => {
    const tool = toolsModule('test.modula.synthetic-saved-items', 'saved-item', [
      {name: 'url', type: 'text', required: true},
      {name: 'title', type: 'text'},
      {name: 'note', type: 'text'},
    ])
    const actions = projectAiCallableAvailableActions({
      moduleId: tool.moduleId,
      collections: [tool.collection],
      grantedPermissions: [tool.read, tool.write],
      manifest: toolsManifest(tool.moduleId, tool.collection.collection, ['record.query', 'record.create']),
    })
    expect(actions).toContainEqual(expect.objectContaining({
      family: 'record.query',
      capability: tool.read,
      collection: 'saved-item',
      limits: {min: 1, max: 100, default: 25},
      fields: [
        {name: 'url', type: 'text', required: true},
        {name: 'title', type: 'text', required: false},
        {name: 'note', type: 'text', required: false},
      ],
    }))
    expect(actions).toContainEqual(expect.objectContaining({family: 'record.create', capability: tool.write, collection: 'saved-item'}))
  })

  it('projects schedule list (query) and create with fields', () => {
    const tool = toolsModule('test.modula.synthetic-schedule', 'schedule-entry', [
      {name: 'title', type: 'text', required: true},
      {name: 'startTime', type: 'text', required: true},
      {name: 'endTime', type: 'text'},
      {name: 'description', type: 'text'},
    ])
    const actions = projectAiCallableAvailableActions({
      moduleId: tool.moduleId,
      collections: [tool.collection],
      grantedPermissions: [tool.read, tool.write],
      manifest: toolsManifest(tool.moduleId, tool.collection.collection, ['record.query', 'record.create']),
    })
    expect(actions).toContainEqual(expect.objectContaining({
      family: 'record.create',
      capability: tool.write,
      collection: 'schedule-entry',
      fields: [
        {name: 'title', type: 'text', required: true},
        {name: 'startTime', type: 'text', required: true},
        {name: 'endTime', type: 'text', required: false},
        {name: 'description', type: 'text', required: false},
      ],
    }))
  })

  it('does not project a declared create when the write permission is not granted', () => {
    const tool = toolsModule('test.modula.synthetic-schedule', 'schedule-entry', [
      {name: 'title', type: 'text', required: true},
      {name: 'startTime', type: 'text', required: true},
    ])
    const actions = projectAiCallableAvailableActions({
      moduleId: tool.moduleId,
      collections: [tool.collection],
      grantedPermissions: [tool.read],
      manifest: toolsManifest(tool.moduleId, tool.collection.collection, ['record.query', 'record.create']),
    })
    expect(actions).toHaveLength(1)
    expect(actions[0]?.family).toBe('record.query')
  })

  it('never projects destructive or financial families — there is no such tool', () => {
    const tool = toolsModule('test.modula.synthetic-saved-items', 'saved-item', [
      {name: 'url', type: 'text', required: true},
    ])
    const actions = projectAiCallableAvailableActions({
      moduleId: tool.moduleId,
      collections: [tool.collection],
      grantedPermissions: [tool.read, tool.write],
      manifest: {
        functions: [
          {
            id: `${tool.moduleId}.function.saved-item.delete`,
            aiCallable: true,
            sideEffects: ['record.delete'],
            permissions: [tool.write],
            inputSchema: {type: 'object', properties: {collection: {const: 'saved-item'}}},
          },
          {
            id: `${tool.moduleId}.function.saved-item.pay`,
            aiCallable: true,
            sideEffects: ['financial.charge'],
            permissions: [tool.write],
            inputSchema: {type: 'object', properties: {collection: {const: 'saved-item'}}},
          },
        ],
        ai: [],
      },
    })
    expect(actions).toEqual([])
  })
})
