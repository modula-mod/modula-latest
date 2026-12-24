import {describe, expect, it} from 'vitest'
import {
  assertRecordDataWithinLimits,
  hasRecordsOwnMarker,
  isRecordsOwnDefinition,
  measureRecordData,
  parseRnRecordCollections,
  recordsOwnPermission,
  recordsOwnSchemaRef,
  refuseRecordsOwnSurface,
  sumCanonicalDataBytes,
  RECORDS_OWN_LIMITS,
} from '../src/product-standard/rn-records-own.js'

const productId = 'example.rn.tasks'

function validDeclaration() {
  return [{
    id: 'task',
    schemaVersion: '1.0.0',
    title: 'Tasks',
    defaultVisibility: 'private',
    retentionPolicy: 'keepOnUninstall',
    fields: [
      {fieldId: 'title', name: 'title', type: 'text', label: 'Title', required: true},
      {fieldId: 'done', name: 'done', type: 'boolean', label: 'Done'},
      {fieldId: 'dueAt', name: 'dueAt', type: 'dateTime', label: 'Due'},
      {fieldId: 'status', name: 'status', type: 'singleSelect', label: 'Status', options: [{value: 'open', label: 'Open'}, {value: 'closed', label: 'Closed'}]},
      {fieldId: 'parent', name: 'parent', type: 'recordReference', label: 'Parent', referenceCollection: 'task'},
    ],
    searchableFields: ['title'],
    filterableFields: ['done'],
    sortableFields: ['dueAt'],
    folderField: 'title',
  }]
}

describe('records.own@1 MPS-RN declaration parser/mapper', () => {
  it('maps a typed declaration to a Greenfield collection definition with a derived schemaRef', () => {
    const [definition] = parseRnRecordCollections(productId, validDeclaration())
    expect(definition.collection).toBe('task')
    expect(definition.schemaRef).toBe('example.rn.tasks/task@1.0.0')
    expect(definition.defaultVisibility).toBe('private')
    expect(definition.retentionPolicy).toBe('keepOnUninstall')
    expect(definition.fields).toHaveLength(5)
    expect(definition.referenceFields).toEqual(['parent'])
    expect(definition.folderField).toBe('title')
    expect(isRecordsOwnDefinition(definition)).toBe(true)
    expect(recordsOwnSchemaRef(productId, 'task', '1.0.0')).toBe('example.rn.tasks/task@1.0.0')
    expect(recordsOwnPermission(productId, 'task', 'read')).toBe('records:module.example.rn.tasks.task:read')
    expect(recordsOwnPermission(productId, 'task', 'delete')).toBe('records:module.example.rn.tasks.task:delete')
  })

  it('refuses a fieldless declaration and an empty declaration list', () => {
    const fieldless = validDeclaration()
    delete (fieldless[0] as Record<string, unknown>).fields
    expect(() => parseRnRecordCollections(productId, fieldless)).toThrow(/fieldless|no fields/)
    const emptyFields = validDeclaration()
    emptyFields[0]!.fields = []
    expect(() => parseRnRecordCollections(productId, emptyFields)).toThrow(/no fields/)
    expect(() => parseRnRecordCollections(productId, [])).toThrow(/at least one/)
  })

  it('refuses non-private visibility, missing retention and author-supplied schemaRef', () => {
    const pub = validDeclaration()
    ;(pub[0] as Record<string, unknown>).defaultVisibility = 'public'
    expect(() => parseRnRecordCollections(productId, pub)).toThrow(/private/)
    const noRetention = validDeclaration()
    delete (noRetention[0] as Record<string, unknown>).retentionPolicy
    expect(() => parseRnRecordCollections(productId, noRetention)).toThrow(/retentionPolicy/)
    const withRef = validDeclaration()
    ;(withRef[0] as Record<string, unknown>).schemaRef = 'author/free-text'
    expect(() => parseRnRecordCollections(productId, withRef)).toThrow(/unknown key/)
    const withPath = validDeclaration()
    ;(withPath[0] as Record<string, unknown>).schemaPath = 'schemas/task.json'
    expect(() => parseRnRecordCollections(productId, withPath)).toThrow(/unknown key/)
  })

  it('refuses asset, sensitive and secret fields and unknown field types', () => {
    const asset = validDeclaration()
    ;(asset[0]!.fields[0] as Record<string, unknown>).type = 'assetReference'
    expect(() => parseRnRecordCollections(productId, asset)).toThrow(/unsupported type/)
    const sensitive = validDeclaration()
    ;(sensitive[0]!.fields[0] as Record<string, unknown>).sensitive = true
    expect(() => parseRnRecordCollections(productId, sensitive)).toThrow(/unknown key/)
    const secret = validDeclaration()
    ;(secret[0]!.fields[0] as Record<string, unknown>).secretRefRequired = true
    expect(() => parseRnRecordCollections(productId, secret)).toThrow(/unknown key/)
  })

  it('refuses undeclared query fields, duplicates and a non-text folder field', () => {
    const undeclared = validDeclaration()
    undeclared[0]!.searchableFields = ['nope']
    expect(() => parseRnRecordCollections(productId, undeclared)).toThrow(/undeclared field/)
    const dup = validDeclaration()
    dup[0]!.filterableFields = ['done', 'done']
    expect(() => parseRnRecordCollections(productId, dup)).toThrow(/repeats field/)
    const folder = validDeclaration()
    folder[0]!.folderField = 'done'
    expect(() => parseRnRecordCollections(productId, folder)).toThrow(/text field/)
  })

  it('refuses cross-product references and references without a target', () => {
    const cross = validDeclaration()
    ;(cross[0]!.fields[4] as Record<string, unknown>).referenceCollection = 'other-product-collection'
    expect(() => parseRnRecordCollections(productId, cross)).toThrow(/same product/)
    const missing = validDeclaration()
    delete (missing[0]!.fields[4] as Record<string, unknown>).referenceCollection
    expect(() => parseRnRecordCollections(productId, missing)).toThrow(/same product/)
  })

  it('refuses declaration cap overflows: collections, fields, options', () => {
    const many = Array.from({length: RECORDS_OWN_LIMITS.maxCollectionsPerProduct + 1}, (_, i) => ({
      ...validDeclaration()[0],
      id: `c${i}`,
      fields: [{fieldId: 'title', name: 'title', type: 'text', label: 'Title'}],
      searchableFields: [],
      filterableFields: [],
      sortableFields: [],
      folderField: undefined,
    }))
    expect(() => parseRnRecordCollections(productId, many)).toThrow(/at most 16 collections/)
    const manyFields = validDeclaration()
    manyFields[0]!.fields = Array.from({length: RECORDS_OWN_LIMITS.maxFieldsPerCollection + 1}, (_, i) => ({
      fieldId: `f${i}`, name: `f${i}`, type: 'text', label: `F${i}`,
    }))
    manyFields[0]!.searchableFields = []
    manyFields[0]!.filterableFields = []
    manyFields[0]!.sortableFields = []
    delete (manyFields[0] as Record<string, unknown>).folderField
    expect(() => parseRnRecordCollections(productId, manyFields)).toThrow(/exceeds 64 fields/)
    const manyOptions = validDeclaration()
    ;(manyOptions[0]!.fields[3] as Record<string, unknown>).options = Array.from(
      {length: RECORDS_OWN_LIMITS.maxSelectOptionsPerField + 1},
      (_, i) => ({value: `v${i}`, label: `V${i}`}),
    )
    expect(() => parseRnRecordCollections(productId, manyOptions)).toThrow(/exceeds 32 options/)
    const dupOptions = validDeclaration()
    ;(dupOptions[0]!.fields[3] as Record<string, unknown>).options = [{value: 'a', label: 'A'}, {value: 'a', label: 'Again'}]
    expect(() => parseRnRecordCollections(productId, dupOptions)).toThrow(/repeats option value/)
    const noOptions = validDeclaration()
    delete (noOptions[0]!.fields[3] as Record<string, unknown>).options
    expect(() => parseRnRecordCollections(productId, noOptions)).toThrow(/non-empty options/)
  })

  it('refuses dotted and module.* collection ids and duplicate collections', () => {
    const dotted = validDeclaration()
    dotted[0]!.id = 'module.task'
    expect(() => parseRnRecordCollections(productId, dotted)).toThrow(/collection id/)
    const dup = [...validDeclaration(), ...validDeclaration()]
    expect(() => parseRnRecordCollections(productId, dup)).toThrow(/duplicate collection id/)
  })

  it('refuses sharing and media surfaces for a marked definition, whatever permissions a release holds', () => {
    const [definition] = parseRnRecordCollections(productId, validDeclaration())
    expect(() => refuseRecordsOwnSurface(definition, 'sharing')).toThrow(/never shared/)
    expect(() => refuseRecordsOwnSurface(definition, 'media')).toThrow(/no media bindings/)
    // An unmarked definition (same shape, no marker) is untouched.
    const unmarked = {...definition, schemaDefinition: undefined}
    expect(isRecordsOwnDefinition(unmarked)).toBe(false)
    expect(() => refuseRecordsOwnSurface(unmarked, 'sharing')).not.toThrow()
    expect(() => refuseRecordsOwnSurface(unmarked, 'media')).not.toThrow()
  })

  it('detects the records.own marker in a raw stored schema_definition', () => {
    const [definition] = parseRnRecordCollections(productId, validDeclaration())
    expect(hasRecordsOwnMarker(definition.schemaDefinition)).toBe(true)
    expect(hasRecordsOwnMarker({})).toBe(false)
    expect(hasRecordsOwnMarker({recordsOwn: {capability: 'records.own@2'}})).toBe(false)
    expect(hasRecordsOwnMarker(null)).toBe(false)
    expect(hasRecordsOwnMarker('recordsOwn')).toBe(false)
    expect(hasRecordsOwnMarker([{recordsOwn: {capability: 'records.own@1'}}])).toBe(false)
  })

  it('sums stored payloads in the same canonical measure as new records', () => {
    const stored = [{title: 'x', done: false}, {b: 2, a: 1}, {notes: 'café ☕'}]
    // The stored total is exactly the sum of the per-record canonical
    // measures — the quantity the quota projection compares against.
    expect(sumCanonicalDataBytes(stored)).toBe(stored.reduce((sum, row) => sum + measureRecordData(row).bytes, 0))
    // Key order does not change the measure (canonical serialisation).
    expect(sumCanonicalDataBytes([{b: 2, a: 1}])).toBe(sumCanonicalDataBytes([{a: 1, b: 2}]))
    // The canonical measure is NOT the jsonb text measure: Postgres
    // jsonb text output inserts spaces after ':' and ',' — the mixed
    // measure the quota block used before. Pin that they differ so the
    // two can never be silently recombined.
    const jsonbTextStyle = '{"done": false, "title": "x"}'
    expect(sumCanonicalDataBytes([{title: 'x', done: false}])).not.toBe(Buffer.byteLength(jsonbTextStyle, 'utf8'))
    // Nullish stored payloads contribute nothing; a non-object payload
    // is an integrity failure, never a silent under-count.
    expect(sumCanonicalDataBytes([null, undefined, {title: 'x'}])).toBe(measureRecordData({title: 'x'}).bytes)
    expect(() => sumCanonicalDataBytes(['not-an-object'])).toThrow(/quota accounting refused/)
  })

  it('accounts the 100 MiB product quota exactly at the boundary in one measure', () => {
    const cap = RECORDS_OWN_LIMITS.maxRecordDataBytesPerProductAccount
    const overhead = measureRecordData({blob: ''}).bytes
    const atCap = {blob: 'x'.repeat(cap - overhead)}
    const storedTotal = sumCanonicalDataBytes([atCap])
    expect(storedTotal).toBe(cap)
    // Projection in the service's form: stored - current + new. At the
    // cap exactly the product is full; one more canonical byte in the
    // replacement record projects over the cap and must be refused.
    const projected = storedTotal - measureRecordData(atCap).bytes + measureRecordData({blob: 'x'.repeat(cap - overhead + 1)}).bytes
    expect(projected).toBe(cap + 1)
    expect(projected > cap).toBe(true)
    const projectedSame = storedTotal - measureRecordData(atCap).bytes + measureRecordData(atCap).bytes
    expect(projectedSame > cap).toBe(false)
  })

  it('measures record data and enforces the per-record byte and depth caps', () => {
    expect(measureRecordData({title: 'x'}).bytes).toBeGreaterThan(0)
    expect(() => assertRecordDataWithinLimits({blob: 'x'.repeat(RECORDS_OWN_LIMITS.maxRecordDataBytes)})).toThrow(/240000 bytes/)
    let deep: Record<string, unknown> = {leaf: true}
    for (let i = 0; i < RECORDS_OWN_LIMITS.maxRecordDepth + 2; i++) deep = {nested: deep}
    expect(() => assertRecordDataWithinLimits(deep)).toThrow(/depth limit/)
    expect(() => assertRecordDataWithinLimits({title: 'fine'})).not.toThrow()
  })
})
