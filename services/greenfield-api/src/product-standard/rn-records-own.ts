import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import {
  validateGreenfieldModuleCollection,
  type GreenfieldModuleCollectionDefinition,
  type GreenfieldModuleFieldDefinition,
} from '@modula/greenfield-module-ui-contracts'
import {moduleError} from '../modules/module-errors.js'

/**
 * records.own@1 — typed private own records for MPS 1.1 RN products
 * (MPS main 7c7b89f, modula-product-standard PR #22).
 *
 * This module is the server-side governed contract for that capability:
 *
 * - `parseRnRecordCollections` is a PURE parser/mapper from the typed
 *   MPS 1.1 RN `backend.records[]` declaration shape
 *   (`ReactNativeRecordCollection` in MPS product-contracts) to the
 *   existing `GreenfieldModuleCollectionDefinition`. It invents no
 *   second database, bridge or wire: the mapped definitions are exactly
 *   what the existing record service, view service and permission model
 *   already consume (`records:module.<productId>.<collection>:read|write|delete`).
 * - The caps below are the MPS contract's proposed v1 limits, enforced
 *   by the record service inside the mutation transaction for releases
 *   whose collections carry the records.own marker (see
 *   `isRecordsOwnDefinition`). Quota refusals are explicit errors with
 *   the stable machine subcode `RECORDS_OWN_QUOTA_EXCEEDED` in details;
 *   nothing is truncated or silently evicted.
 * - Private only, personal account only, online-only: the mapper
 *   refuses any non-private visibility, and the record service refuses
 *   non-private writes and fieldless fallback definitions for marked
 *   releases. The sharing and media-binding services refuse marked
 *   collections outright (`refuseRecordsOwnSurface`), regardless of
 *   any sharing:/media: permissions a release may hold. Acting
 *   Page/organisation/other identities are refused on the records
 *   routes (see modules/routes/index.ts).
 *
 * NOT wired into release registration/ingest: how an MPS 1.1 RN
 * panel/tab/module release is registered into
 * `greenfield_module_record_collections` is the registry/installation
 * owner's integration, still unmounted. Until that lands, no RN
 * records product is registered, granted, installed or downloadable
 * through this code; the enforcement below activates only for releases
 * whose registered collections carry the marker this mapper writes.
 */

export const RECORDS_OWN_CAPABILITY = 'records.own@1' as const

/** Marker written into a mapped definition's schemaDefinition so the
 * runtime can recognise a records.own@1 collection without a migration.
 * The key is deliberately namespaced and versioned. */
export const RECORDS_OWN_SCHEMA_MARKER_KEY = 'recordsOwn' as const

export const RECORDS_OWN_LIMITS = {
  maxCollectionsPerProduct: 16,
  maxFieldsPerCollection: 64,
  maxSelectOptionsPerField: 32,
  maxRecordDataBytes: 240_000,
  maxRecordDepth: 12,
  maxRecordsPerCollection: 10_000,
  maxRecordsPerProductAccount: 25_000,
  maxRecordDataBytesPerProductAccount: 104_857_600,
  maxRevisionBytesPerProductAccount: 262_144_000,
  queryDefaultLimit: 25,
  queryMaxLimit: 100,
  maxEqualityFilters: 6,
  maxRangeFields: 4,
  maxSearchTextChars: 200,
} as const

/** Exactly the MPS field-type set for records.own@1. There is no
 * assetReference, sensitive or secretRefRequired field in v1. */
export const RECORDS_OWN_FIELD_TYPES = [
  'text', 'multilineText', 'boolean', 'singleSelect', 'multiSelect',
  'date', 'dateTime', 'number', 'tags', 'url', 'json', 'richText',
  'recordReference',
] as const

const FIELD_TYPE_SET = new Set<string>(RECORDS_OWN_FIELD_TYPES)
const RETENTION_POLICIES = new Set(['keepOnUninstall', 'deleteOnUninstall', 'exportRequired'])
const COLLECTION_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const FIELD_PATTERN = /^[a-z][a-zA-Z0-9]{0,63}$/
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const COLLECTION_KEYS = new Set([
  'id', 'schemaVersion', 'title', 'defaultVisibility', 'retentionPolicy',
  'fields', 'searchableFields', 'filterableFields', 'sortableFields', 'folderField',
])
const FIELD_KEYS = new Set(['fieldId', 'name', 'type', 'label', 'required', 'options', 'referenceCollection'])

/** The exact per-collection permission id the server already uses. */
export function recordsOwnPermission(productId: string, collection: string, operation: 'read' | 'write' | 'delete'): string {
  return `records:module.${productId}.${collection}:${operation}`
}

/** Derived, never author-supplied free text. */
export function recordsOwnSchemaRef(productId: string, collection: string, schemaVersion: string): string {
  return `${productId}/${collection}@${schemaVersion}`
}

/** True when a raw schemaDefinition value carries the records.own@1
 * marker the mapper writes. Services that only hold the stored
 * schema_definition column (e.g. media binding) check the marker
 * through this helper instead of rebuilding a full definition. */
export function hasRecordsOwnMarker(schemaDefinition: unknown): boolean {
  if (!schemaDefinition || typeof schemaDefinition !== 'object' || Array.isArray(schemaDefinition)) return false
  const marker = (schemaDefinition as Record<string, unknown>)[RECORDS_OWN_SCHEMA_MARKER_KEY]
  return Boolean(marker) && typeof marker === 'object' && !Array.isArray(marker)
    && (marker as Record<string, unknown>).capability === RECORDS_OWN_CAPABILITY
}

/** True when a collection definition came from the records.own@1
 * mapper (its schemaDefinition carries the marker). */
export function isRecordsOwnDefinition(definition: GreenfieldModuleCollectionDefinition): boolean {
  return hasRecordsOwnMarker(definition.schemaDefinition)
}

/** records.own@1 is private own records only: no sharing surface and
 * no media bindings exist in v1. Every service that could create,
 * read, update or revoke a share, or bind/unbind/reorder/describe
 * media for a record, refuses a marked collection through this single
 * guard — the refusal does not depend on the release's granted
 * permissions, so a release that somehow holds sharing:/media:
 * permissions still cannot share or media-bind a marked record. */
export function refuseRecordsOwnSurface(definition: GreenfieldModuleCollectionDefinition, surface: 'sharing' | 'media'): void {
  if (!isRecordsOwnDefinition(definition)) return
  throw moduleError('FORBIDDEN', surface === 'sharing'
    ? 'records.own@1 records are private and are never shared'
    : 'records.own@1 records are private and have no media bindings in v1')
}

/** Canonical byte total of stored record/revision payloads, measured
 * with exactly the same measure as a new record (`measureRecordData`).
 * The product byte quotas compare stored totals against new data, so
 * both sides MUST use one measure: Postgres `octet_length(data::text)`
 * is jsonb text output, whose escaping and number formatting differ
 * from canonical JSON, and mixing the two made the projection neither
 * the canonical total nor reliably conservative. Stored payloads are
 * therefore fetched and measured here; the totals stay bounded by the
 * quotas themselves (record data by the 100 MiB cap, counts by the
 * per-product record cap), so the fetch is proportional to data the
 * quota already admits. Non-object payloads measure as an empty record
 * only when they are nullish; any other non-object is a data-integrity
 * failure and refuses rather than silently under-counting. */
export function sumCanonicalDataBytes(payloads: Iterable<unknown>): number {
  let total = 0
  for (const payload of payloads) {
    if (payload === null || payload === undefined) continue
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      throw moduleError('VALIDATION_FAILED', 'Stored record data is not a JSON object; records.own@1 quota accounting refused')
    }
    total += measureRecordData(payload as Record<string, unknown>).bytes
  }
  return total
}

export function recordsOwnQuotaError(limit: string, message: string): Error {
  return moduleError('VALIDATION_FAILED', message, {subcode: 'RECORDS_OWN_QUOTA_EXCEEDED', limit})
}

/** Canonical UTF-8 byte size and JSON depth of one record's data. The
 * byte measure uses the same canonical serialisation the mutation
 * payload hash uses, so the number a quota decision rests on is the
 * number the wire/storage layer sees. */
export function measureRecordData(data: Record<string, unknown>): {bytes: number; depth: number} {
  return {bytes: Buffer.byteLength(canonicalJsonStringify(data), 'utf8'), depth: jsonDepth(data)}
}

export function assertRecordDataWithinLimits(data: Record<string, unknown>): void {
  const {bytes, depth} = measureRecordData(data)
  if (bytes > RECORDS_OWN_LIMITS.maxRecordDataBytes) {
    throw recordsOwnQuotaError('maxRecordDataBytes', `Record data exceeds the records.own@1 limit of ${RECORDS_OWN_LIMITS.maxRecordDataBytes} bytes`)
  }
  if (depth > RECORDS_OWN_LIMITS.maxRecordDepth) {
    throw recordsOwnQuotaError('maxRecordDepth', `Record data exceeds the records.own@1 depth limit of ${RECORDS_OWN_LIMITS.maxRecordDepth}`)
  }
}

function jsonDepth(value: unknown): number {
  if (!value || typeof value !== 'object') return 0
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)
  if (children.length === 0) return 1
  return 1 + Math.max(...children.map(child => jsonDepth(child)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function fail(message: string): never {
  throw moduleError('VALIDATION_FAILED', `records.own@1 declaration refused: ${message}`)
}

/**
 * Pure parser/mapper: MPS 1.1 RN typed `backend.records[]` declarations
 * -> GreenfieldModuleCollectionDefinition[]. Fail-closed throughout:
 * a fieldless declaration (the server fallback in which unknown-field
 * validation does not run) is refused, as are non-private visibility,
 * undeclared query fields, cross-product references, sensitive/asset
 * fields, and anything above the declaration caps.
 */
export function parseRnRecordCollections(productId: string, input: unknown): GreenfieldModuleCollectionDefinition[] {
  if (typeof productId !== 'string' || productId.length === 0) fail('a canonical product id is required')
  if (!Array.isArray(input) || input.length === 0) fail('at least one typed collection declaration is required; a fieldless records declaration is never admitted')
  if (input.length > RECORDS_OWN_LIMITS.maxCollectionsPerProduct) {
    fail(`at most ${RECORDS_OWN_LIMITS.maxCollectionsPerProduct} collections per product`)
  }
  const collectionIds = new Set<string>()
  for (const raw of input) {
    if (!isRecord(raw) || typeof raw.id !== 'string') fail('every collection declaration must be an object with an id')
    if (!COLLECTION_PATTERN.test(raw.id)) fail(`collection id ${String(raw.id)} must match ${COLLECTION_PATTERN} (local, never module.*)`)
    if (collectionIds.has(raw.id)) fail(`duplicate collection id ${raw.id}`)
    collectionIds.add(raw.id)
  }
  return input.map(raw => mapCollection(productId, raw as Record<string, unknown>, collectionIds))
}

function mapCollection(productId: string, raw: Record<string, unknown>, collectionIds: Set<string>): GreenfieldModuleCollectionDefinition {
  for (const key of Object.keys(raw)) {
    if (!COLLECTION_KEYS.has(key)) fail(`collection ${String(raw.id)} has unknown key ${key}`)
  }
  const id = raw.id as string
  if (typeof raw.schemaVersion !== 'string' || !SEMVER_PATTERN.test(raw.schemaVersion)) {
    fail(`collection ${id} requires an exact schemaVersion`)
  }
  if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.length === 0 || raw.title.length > 120)) {
    fail(`collection ${id} title must be a bounded string`)
  }
  if (raw.defaultVisibility !== 'private') {
    fail(`collection ${id} must declare defaultVisibility "private"; records.own@1 is private only`)
  }
  if (typeof raw.retentionPolicy !== 'string' || !RETENTION_POLICIES.has(raw.retentionPolicy)) {
    fail(`collection ${id} requires a retentionPolicy of keepOnUninstall, deleteOnUninstall or exportRequired`)
  }
  if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
    fail(`collection ${id} declares no fields; a fieldless declaration is never admitted for records.own@1`)
  }
  if (raw.fields.length > RECORDS_OWN_LIMITS.maxFieldsPerCollection) {
    fail(`collection ${id} exceeds ${RECORDS_OWN_LIMITS.maxFieldsPerCollection} fields`)
  }
  const fields = raw.fields.map(field => mapField(id, field, collectionIds))
  const names = new Set<string>()
  const fieldIds = new Set<string>()
  for (const field of fields) {
    if (names.has(field.name)) fail(`collection ${id} declares field name ${field.name} twice`)
    if (fieldIds.has(field.fieldId)) fail(`collection ${id} declares fieldId ${field.fieldId} twice`)
    names.add(field.name)
    fieldIds.add(field.fieldId)
  }
  const searchableFields = queryList(id, 'searchableFields', raw.searchableFields, names)
  const filterableFields = queryList(id, 'filterableFields', raw.filterableFields, names)
  const sortableFields = queryList(id, 'sortableFields', raw.sortableFields, names)
  let folderField: string | undefined
  if (raw.folderField !== undefined) {
    if (typeof raw.folderField !== 'string' || !names.has(raw.folderField)) {
      fail(`collection ${id} folderField must name a declared field`)
    }
    const folder = fields.find(field => field.name === raw.folderField)
    if (folder?.type !== 'text') fail(`collection ${id} folderField must be a text field`)
    folderField = raw.folderField
  }
  const definition: GreenfieldModuleCollectionDefinition = {
    collection: id,
    schemaRef: recordsOwnSchemaRef(productId, id, raw.schemaVersion),
    defaultVisibility: 'private',
    fields,
    searchableFields,
    filterableFields,
    sortableFields,
    ...(folderField ? {folderField} : {}),
    referenceFields: fields.filter(field => field.type === 'recordReference').map(field => field.name),
    schemaDefinition: {
      [RECORDS_OWN_SCHEMA_MARKER_KEY]: {
        capability: RECORDS_OWN_CAPABILITY,
        schemaVersion: raw.schemaVersion,
        declaration: 'mps-1.1-rn-typed',
      },
    },
    retentionPolicy: raw.retentionPolicy as GreenfieldModuleCollectionDefinition['retentionPolicy'],
  }
  const validation = validateGreenfieldModuleCollection(definition, productId)
  if (!validation.valid) {
    fail(`collection ${id} does not map to a valid collection definition: ${validation.issues.map(issue => `${issue.code} ${issue.path}`).join('; ')}`)
  }
  return definition
}

function mapField(collectionId: string, raw: unknown, collectionIds: Set<string>): GreenfieldModuleFieldDefinition {
  if (!isRecord(raw)) fail(`collection ${collectionId} has a field that is not an object`)
  for (const key of Object.keys(raw)) {
    if (!FIELD_KEYS.has(key)) {
      fail(`collection ${collectionId} field ${String(raw.name ?? '?')} has unknown key ${key}; sensitive, secret and asset fields are not part of records.own@1`)
    }
  }
  if (typeof raw.fieldId !== 'string' || !FIELD_PATTERN.test(raw.fieldId)) {
    fail(`collection ${collectionId} has a field with an invalid fieldId`)
  }
  if (typeof raw.name !== 'string' || !FIELD_PATTERN.test(raw.name)) {
    fail(`collection ${collectionId} field ${raw.fieldId} has an invalid name`)
  }
  if (typeof raw.type !== 'string' || !FIELD_TYPE_SET.has(raw.type)) {
    fail(`collection ${collectionId} field ${raw.name} has unsupported type ${String(raw.type)}; records.own@1 admits exactly ${RECORDS_OWN_FIELD_TYPES.join(', ')}`)
  }
  if (typeof raw.label !== 'string' || raw.label.length === 0 || raw.label.length > 80) {
    fail(`collection ${collectionId} field ${raw.name} requires a bounded label`)
  }
  if (raw.required !== undefined && typeof raw.required !== 'boolean') {
    fail(`collection ${collectionId} field ${raw.name} required must be boolean`)
  }
  const field: GreenfieldModuleFieldDefinition = {
    fieldId: raw.fieldId,
    name: raw.name,
    type: raw.type as GreenfieldModuleFieldDefinition['type'],
    label: raw.label,
    ...(raw.required ? {required: true} : {}),
  }
  if (raw.type === 'singleSelect' || raw.type === 'multiSelect') {
    field.options = mapOptions(collectionId, raw)
  } else if (raw.options !== undefined) {
    fail(`collection ${collectionId} field ${raw.name} may declare options only on select fields`)
  }
  if (raw.type === 'recordReference') {
    if (typeof raw.referenceCollection !== 'string' || !collectionIds.has(raw.referenceCollection)) {
      fail(`collection ${collectionId} field ${raw.name} must reference a declared collection of the same product`)
    }
    field.referenceCollection = raw.referenceCollection
  } else if (raw.referenceCollection !== undefined) {
    fail(`collection ${collectionId} field ${raw.name} may declare referenceCollection only on recordReference fields`)
  }
  return field
}

function mapOptions(collectionId: string, raw: Record<string, unknown>): Array<{value: string; label: string}> {
  if (!Array.isArray(raw.options) || raw.options.length === 0) {
    fail(`collection ${collectionId} field ${String(raw.name)} is a select field and must declare non-empty options`)
  }
  if (raw.options.length > RECORDS_OWN_LIMITS.maxSelectOptionsPerField) {
    fail(`collection ${collectionId} field ${String(raw.name)} exceeds ${RECORDS_OWN_LIMITS.maxSelectOptionsPerField} options`)
  }
  const values = new Set<string>()
  return raw.options.map(option => {
    if (!isRecord(option) || typeof option.value !== 'string' || option.value.length === 0
      || typeof option.label !== 'string' || option.label.length === 0) {
      fail(`collection ${collectionId} field ${String(raw.name)} has an invalid option`)
    }
    if (values.has(option.value)) fail(`collection ${collectionId} field ${String(raw.name)} repeats option value ${option.value}`)
    values.add(option.value)
    return {value: option.value, label: option.label}
  })
}

function queryList(collectionId: string, key: string, raw: unknown, fieldNames: Set<string>): string[] {
  if (!Array.isArray(raw)) fail(`collection ${collectionId} requires ${key} to be an array of declared field names`)
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || !fieldNames.has(item)) {
      fail(`collection ${collectionId} ${key} names undeclared field ${String(item)}`)
    }
    if (seen.has(item)) fail(`collection ${collectionId} ${key} repeats field ${item}`)
    seen.add(item)
  }
  return [...seen]
}
