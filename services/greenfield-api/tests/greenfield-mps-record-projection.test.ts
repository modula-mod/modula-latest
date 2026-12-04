import {readFileSync, readdirSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {describe, expect, it} from 'vitest'
import {projectMpsRecordCollections} from '../src/product-standard/record-projection.js'

const manifest = {
  backend: {
    mode: 'greenfield-records',
    records: [{id: 'task', schemaPath: 'schemas/task.schema.json', schemaVersion: '1.0.0'}],
  },
}

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'completed'],
  properties: {
    title: {type: 'string', maxLength: 160},
    description: {type: 'string', maxLength: 4000},
    completed: {type: 'boolean'},
    priority: {type: 'string', enum: ['low', 'normal', 'high']},
    dueDate: {type: 'string', format: 'date'},
  },
}

const frontend = {
  views: [
    {
      id: 'home',
      bindings: [{
        source: 'record.query',
        recordType: 'task',
        query: {searchParam: 'q', filterParam: 'filter', sortParam: 'sort', filters: {completed: false}},
      }],
    },
    {
      id: 'editor',
      bindings: [{source: 'record.detail', recordType: 'task', recordIdParam: 'taskId'}],
      root: {
        type: 'section',
        children: [
          {type: 'field', field: {id: 'title', type: 'text', label: 'Task title', required: true}},
          {type: 'field', field: {id: 'description', type: 'multilineText', label: 'Description'}},
          {type: 'field', field: {id: 'priority', type: 'singleSelect', label: 'Priority', options: [{value: 'normal', label: 'Normal'}]}},
        ],
      },
    },
  ],
}

describe('MPS record runtime projection', () => {
  it('preserves canonical MPS camelCase record identities', () => {
    const [collection] = projectMpsRecordCollections({
      manifest: {backend: {mode: 'greenfield-records', records: [{id: 'playerProgress', schemaPath: 'schemas/task.schema.json'}]}},
      frontend: null,
      schemas: [{path: 'schemas/task.schema.json', bytes: JSON.stringify(schema)}],
    })
    expect(collection.collection).toBe('playerProgress')
  })

  it('projects closed product schemas and frontend query policy without a product branch', () => {
    const [collection] = projectMpsRecordCollections({
      manifest,
      frontend,
      schemas: [{path: 'schemas/task.schema.json', bytes: JSON.stringify(schema)}],
    })
    expect(collection).toMatchObject({
      collection: 'task',
      schemaRef: 'schemas/task.schema.json',
      defaultVisibility: 'private',
      searchableFields: ['title', 'description'],
      filterableFields: ['title', 'description', 'completed', 'priority', 'dueDate'],
      sortableFields: ['title', 'description', 'completed', 'priority', 'dueDate'],
    })
    expect(collection.fields).toMatchObject([
      {fieldId: 'title', type: 'text', label: 'Task title', required: true},
      {fieldId: 'description', type: 'multilineText'},
      {fieldId: 'completed', type: 'boolean', required: true},
      {fieldId: 'priority', type: 'singleSelect'},
      {fieldId: 'dueDate', type: 'date'},
    ])
  })

  it('rejects missing, traversing, oversized, and open record schema artifacts', () => {
    expect(() => projectMpsRecordCollections({manifest, frontend, schemas: []})).toThrow(/schema .* is required/i)
    expect(() => projectMpsRecordCollections({
      manifest: {backend: {mode: 'greenfield-records', records: [{id: 'task', schemaPath: '../task.json'}]}},
      frontend,
      schemas: [{path: '../task.json', bytes: JSON.stringify(schema)}],
    })).toThrow(/schemaPath is invalid|Unsafe MPS record schema path/)
    expect(() => projectMpsRecordCollections({
      manifest,
      frontend,
      schemas: [{path: 'schemas/task.schema.json', bytes: Buffer.alloc(256 * 1024 + 1)}],
    })).toThrow(/exceeds safety limits/)
    expect(() => projectMpsRecordCollections({
      manifest,
      frontend,
      schemas: [{path: 'schemas/task.schema.json', bytes: JSON.stringify({...schema, additionalProperties: true})}],
    })).toThrow(/closed object schema/)
  })

  it('rejects frontend filters outside the declared record schema', () => {
    const unsafeFrontend = structuredClone(frontend)
    unsafeFrontend.views[0].bindings[0].query.filters = {otherProductField: true}
    expect(() => projectMpsRecordCollections({
      manifest,
      frontend: unsafeFrontend,
      schemas: [{path: 'schemas/task.schema.json', bytes: JSON.stringify(schema)}],
    })).toThrow(/not declared by record schema/)
  })

  it('projects generic local JSON Schema references and scalar constants', () => {
    const referencedSchema = {
      ...schema,
      required: [...schema.required, 'source', 'schemaVersion'],
      properties: {
        ...schema.properties,
        source: {$ref: './source.schema.json'},
        schemaVersion: {const: '1.0.0'},
      },
    }
    const [collection] = projectMpsRecordCollections({
      manifest,
      frontend,
      schemas: [{path: 'schemas/task.schema.json', bytes: JSON.stringify(referencedSchema)}],
    })
    expect(collection.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({fieldId: 'source', type: 'json', required: true}),
      expect.objectContaining({fieldId: 'schemaVersion', type: 'text', required: true}),
    ]))
    expect(() => projectMpsRecordCollections({
      manifest,
      frontend,
      schemas: [{
        path: 'schemas/task.schema.json',
        bytes: JSON.stringify({
          ...schema,
          properties: {...schema.properties, source: {$ref: 'https://untrusted.example/source.schema.json'}},
        }),
      }],
    })).toThrow(/Unsafe MPS record schema field reference/)
  })
})

describe('MPS record union projection', () => {
  const unionManifest = {
    backend: {
      mode: 'greenfield-records',
      records: [{id: 'note', schemaPath: 'schemas/note.schema.json'}],
    },
  }

  const projectUnion = (properties: Record<string, unknown>) => {
    const unionSchema = {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties,
    }
    const [collection] = projectMpsRecordCollections({
      manifest: unionManifest,
      frontend: null,
      schemas: [{path: 'schemas/note.schema.json', bytes: JSON.stringify(unionSchema)}],
    })
    return collection
  }

  it('projects oneOf string-or-recordReference (nullable) as recordReference', () => {
    const collection = projectUnion({
      folderId: {oneOf: [{type: 'string', maxLength: 120}, {$ref: '#/$defs/recordReference'}, {type: 'null'}]},
      templateId: {oneOf: [{type: 'string', maxLength: 120}, {$ref: '#/$defs/recordReference'}]},
    })
    expect(collection.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({fieldId: 'folderId', type: 'recordReference'}),
      expect.objectContaining({fieldId: 'templateId', type: 'recordReference'}),
    ]))
    expect(collection.referenceFields).toEqual(expect.arrayContaining(['folderId', 'templateId']))
  })

  it('projects nullable scalar unions as their scalar type', () => {
    const collection = projectUnion({
      nickname: {oneOf: [{type: 'string', maxLength: 80}, {type: 'null'}]},
      note: {anyOf: [{type: 'string', maxLength: 4000}, {type: 'null'}]},
      due: {oneOf: [{type: 'string', format: 'date'}, {type: 'null'}]},
      level: {oneOf: [{type: 'string', enum: ['low', 'high']}, {type: 'null'}]},
      score: {type: ['number', 'null']},
    })
    expect(collection.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({fieldId: 'nickname', type: 'text'}),
      expect.objectContaining({fieldId: 'note', type: 'multilineText'}),
      expect.objectContaining({fieldId: 'due', type: 'date'}),
      expect.objectContaining({fieldId: 'level', type: 'singleSelect'}),
      expect.objectContaining({fieldId: 'score', type: 'number'}),
    ]))
  })

  it('projects nested unions', () => {
    const collection = projectUnion({
      alias: {oneOf: [{oneOf: [{type: 'string', maxLength: 40}, {type: 'null'}]}, {type: 'null'}]},
    })
    expect(collection.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({fieldId: 'alias', type: 'text'}),
    ]))
  })

  it('rejects unions with no faithful field type', () => {
    expect(() => projectUnion({
      mixed: {oneOf: [{type: 'string'}, {type: 'number'}]},
    })).toThrow(/Unsupported MPS record schema field type/)
    expect(() => projectUnion({
      refMixed: {oneOf: [{type: 'number'}, {$ref: '#/$defs/recordReference'}]},
    })).toThrow(/Unsupported MPS record schema field type/)
    expect(() => projectUnion({
      nullOnly: {oneOf: [{type: 'null'}]},
    })).toThrow(/Unsupported MPS record schema field type/)
    expect(() => projectUnion({
      unsafe: {oneOf: [{type: 'string'}, {$ref: 'https://untrusted.example/ref.json'}]},
    })).toThrow(/Unsafe MPS record schema field reference/)
  })
})

describe('certified Vault Notes pack regression', () => {
  const packRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../fixtures/mps/vault-notes-2.1.0-rc.6')
  const packManifest = JSON.parse(readFileSync(join(packRoot, 'modula.product.json'), 'utf8')) as Record<string, unknown>
  const packSchemas = readdirSync(join(packRoot, 'schemas'))
    .filter(name => name.endsWith('.schema.json'))
    .sort()
    .map(name => ({path: `schemas/${name}`, bytes: readFileSync(join(packRoot, 'schemas', name), 'utf8')}))

  it('projects the certified Vault Notes 2.1.0-rc.6 pack cleanly', () => {
    // Pin the fixture to the union shape that blocked the publish: if the
    // fixture were flattened, this test would stop proving anything.
    const noteSchema = JSON.parse(readFileSync(join(packRoot, 'schemas', 'note.schema.json'), 'utf8')) as {
      properties: Record<string, {oneOf?: unknown[]}>
    }
    expect(noteSchema.properties.folderId?.oneOf).toHaveLength(3)
    expect(noteSchema.properties.templateId?.oneOf).toHaveLength(2)

    const collections = projectMpsRecordCollections({manifest: packManifest, frontend: null, schemas: packSchemas})
    expect(collections).toHaveLength(9)
    expect(collections.map(collection => collection.collection)).toEqual([
      'note', 'folder', 'tag', 'note-link', 'note-version', 'saved-source', 'attachment', 'template', 'saved-search',
    ])
    const note = collections.find(collection => collection.collection === 'note')!
    expect(note.fields).toHaveLength(25)
    expect(note.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({fieldId: 'folderId', type: 'recordReference'}),
      expect.objectContaining({fieldId: 'templateId', type: 'recordReference'}),
      expect.objectContaining({fieldId: 'source', type: 'json'}),
    ]))
    expect(note.referenceFields).toEqual(expect.arrayContaining(['folderId', 'templateId']))
  })
})
