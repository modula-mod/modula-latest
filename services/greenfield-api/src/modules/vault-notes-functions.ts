import type {Transaction} from 'kysely'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {Database} from '../database/types.js'
import {moduleError} from './module-errors.js'
import {GreenfieldModuleRecordService} from './record-service.js'
import type {GovernedServerFunctionHandler} from './governed-function-service.js'

/**
 * D1 (function.invoke): built-in server implementations for the Vault Notes
 * functions the UI invokes (Create from template, Open today's note).
 *
 * Governance: these handlers ship in the reviewed server release, and a
 * function only reaches them when the installed release declares it as a
 * governed server function (exact functionId + version + executionMode) and
 * the caller holds the reviewed invoke capability. Schema validation, the
 * mutation ledger, and the invocation audit still run in
 * GreenfieldGovernedFunctionService. The `greenfield_function_implementations`
 * row path remains the route for any other module's server functions; this
 * allow-list exists because no production registration path for those rows
 * exists yet, so without it no declared server function could ever execute.
 *
 * Template semantics live here, not in the host: the daily note title is the
 * date and its body mirrors the module's system.daily seed
 * (src/templates/index.ts). A host must never hardcode them.
 */

export const VAULT_NOTES_MODULE_ID = 'digital.modula.vault-notes'
export const VAULT_NOTES_GOVERNED_FUNCTION_VERSION = '1.0.0'

const NOTE_CREATE_FUNCTION_ID = `${VAULT_NOTES_MODULE_ID}.function.note.create`
const NOTE_CREATE_DAILY_FUNCTION_ID = `${VAULT_NOTES_MODULE_ID}.function.note.create-daily`
const DAILY_TEMPLATE_ID = 'system.daily'

const DAILY_DOCUMENT_BODY = '## Priorities\n\n## Notes\n\n## Reflection'

const HANDLERS: ReadonlyMap<string, GovernedServerFunctionHandler> = new Map([
  [NOTE_CREATE_FUNCTION_ID, noteCreate],
  [NOTE_CREATE_DAILY_FUNCTION_ID, noteCreateDaily],
])

/**
 * Built-in server handler for a Vault Notes declaration, if one exists.
 * Bound to the module and the exact function version, not the id alone:
 * these handlers bypass the reviewed implementation row, so another
 * module declaring the same id, or Vault Notes declaring a later version
 * of it, must go through implementation review like everything else
 * rather than silently inheriting the v1 handler.
 */
export function vaultNotesServerFunctionHandler(
  moduleId: string,
  functionId: string,
  version: string,
): GovernedServerFunctionHandler | undefined {
  if (moduleId !== VAULT_NOTES_MODULE_ID || version !== VAULT_NOTES_GOVERNED_FUNCTION_VERSION) return undefined
  return HANDLERS.get(functionId)
}

type NoteRow = {record_id: string; data: unknown; revision: number}

async function noteCreate({db, accountId, context, input, mutationId, config}: Parameters<GovernedServerFunctionHandler>[0]) {
  const value = requireObject(input)
  const title = requireString(value.title, 'title', 240)
  const document = requireObject(value.document, 'document')
  const folderId = optionalString(value.folderId, 'folderId', 120)
  const tagIds = optionalStringArray(value.tagIds, 'tagIds')
  if (!mutationId) throw moduleError('VALIDATION_FAILED', 'mutationId is required')
  const now = new Date()
  const data: Record<string, unknown> = {
    title,
    document,
    plainTextProjection: plainTextFromDocument(document) || title,
    tagIds: tagIds ?? [],
    pinned: false,
    favourite: false,
    archived: false,
    source: {sourceType: 'manual', capturedAt: now.toISOString(), title: 'Manual source'},
    dataSchemaVersion: '1.0.0',
  }
  if (folderId) {
    data.folderId = {record: {moduleId: context.moduleId, recordType: 'folder', recordId: folderId}}
  }
  const created = await recordService(db, config).create(accountId, context.moduleId, 'note', {data, mutationId})
  return noteOutput(created as unknown as NoteRow)
}

async function noteCreateDaily({db, accountId, context, input, mutationId, config}: Parameters<GovernedServerFunctionHandler>[0]) {
  const value = requireObject(input)
  const date = value.date === undefined ? todayUtc() : requireDateString(value.date)
  const templateId = optionalString(value.templateId, 'templateId', 180)
  if (!mutationId) throw moduleError('VALIDATION_FAILED', 'mutationId is required')
  const service = recordService(db, config)
  const existing = await service.list(accountId, context.moduleId, 'note', {filters: {dailyDate: date}, limit: 1})
  if (existing.items.length > 0) return noteOutput(existing.items[0] as unknown as NoteRow)
  const instantiated = await instantiateDailyTemplate(service, accountId, context.moduleId, templateId, date)
  // Re-check inside the same transaction: a concurrent create-daily may have
  // committed since the first read. The last writer still wins only when no
  // daily note exists.
  const rechecked = await service.list(accountId, context.moduleId, 'note', {filters: {dailyDate: date}, limit: 1})
  if (rechecked.items.length > 0) return noteOutput(rechecked.items[0] as unknown as NoteRow)
  const now = new Date()
  const data: Record<string, unknown> = {
    title: instantiated.title,
    document: instantiated.document,
    plainTextProjection: plainTextFromDocument(instantiated.document) || instantiated.title,
    dailyDate: date,
    tagIds: [],
    pinned: false,
    favourite: false,
    archived: false,
    properties: {version: '1.0.0', values: instantiated.properties},
    source: {sourceType: 'manual', capturedAt: now.toISOString(), title: 'Daily note'},
    dataSchemaVersion: '1.0.0',
  }
  if (instantiated.templateRecordId) {
    data.templateId = {record: {moduleId: context.moduleId, recordType: 'template', recordId: instantiated.templateRecordId}}
  }
  const created = await service.create(accountId, context.moduleId, 'note', {data, mutationId})
  return noteOutput(created as unknown as NoteRow)
}

async function instantiateDailyTemplate(
  service: GreenfieldModuleRecordService,
  accountId: string,
  moduleId: string,
  templateId: string | undefined,
  date: string,
): Promise<{title: string; document: Record<string, unknown>; properties: unknown[]; templateRecordId?: string}> {
  if (templateId && templateId !== DAILY_TEMPLATE_ID) {
    const row = await service.get(accountId, moduleId, 'template', templateId)
    const template = (row.data ?? {}) as Record<string, unknown>
    const titlePattern = requireString(template.titlePattern, 'titlePattern', 240)
    const document = requireObject(template.document, 'document')
    const values = (template.properties as {values?: unknown} | undefined)?.values
    return {
      title: titlePattern.replaceAll('{{date}}', date),
      document,
      properties: Array.isArray(values) ? values : [],
      templateRecordId: templateId,
    }
  }
  // No template record: the module's system.daily seed (title is the date).
  return {title: date, document: documentFromText(DAILY_DOCUMENT_BODY), properties: []}
}

/** Mirrors the module's createDocumentFromText: blank-line-separated paragraphs. */
function documentFromText(text: string): Record<string, unknown> {
  return {
    schemaVersion: '1.0.0',
    blocks: text.split(/\n{2,}/).filter(Boolean).map((paragraph, index) => ({
      id: `block-${index + 1}`,
      type: 'paragraph',
      text: paragraph.trim(),
    })),
  }
}

/** Mirrors the module's plainTextProjection over a structured document. */
function plainTextFromDocument(document: unknown): string {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return ''
  const blocks = (document as {blocks?: unknown}).blocks
  if (!Array.isArray(blocks)) return ''
  return blocks.map(block => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return ''
    const item = block as Record<string, unknown>
    if (item.type === 'divider') return ''
    if (item.type === 'table') {
      const columns = Array.isArray(item.columns) ? item.columns : []
      const rows = Array.isArray(item.rows) ? (item.rows as unknown[]).flat() : []
      return [...columns, ...rows].join('\t')
    }
    if (Array.isArray(item.items) && item.items.length) return (item.items as unknown[]).join('\n')
    if (Array.isArray(item.inlines) && item.inlines.length) {
      return (item.inlines as Array<Record<string, unknown>>).map(inline => String(inline.text ?? '')).join('')
    }
    return String(item.text ?? item.title ?? item.url ?? '')
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function recordService(db: Transaction<Database>, config: AppConfig): GreenfieldModuleRecordService {
  return new GreenfieldModuleRecordService(db as unknown as ModulaDb, config)
}

function noteOutput(row: NoteRow): {id: string; title: string; revision: number} {
  const data = (row.data ?? {}) as Record<string, unknown>
  return {id: row.record_id, title: String(data.title ?? ''), revision: row.revision}
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

function requireObject(value: unknown, name = 'input'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw moduleError('VALIDATION_FAILED', `${name} must be an object`)
  return value as Record<string, unknown>
}

function requireString(value: unknown, name: string, maxLength?: number): string {
  if (typeof value !== 'string' || value.length === 0) throw moduleError('VALIDATION_FAILED', `${name} is required`)
  if (maxLength !== undefined && value.length > maxLength) throw moduleError('VALIDATION_FAILED', `${name} is too long`)
  return value
}

function optionalString(value: unknown, name: string, maxLength?: number): string | undefined {
  if (value === undefined || value === null) return undefined
  return requireString(value, name, maxLength)
}

function optionalStringArray(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw moduleError('VALIDATION_FAILED', `${name} must be a string array`)
  return value as string[]
}

function requireDateString(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw moduleError('VALIDATION_FAILED', 'date must be a YYYY-MM-DD string')
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw moduleError('VALIDATION_FAILED', 'date is not a real calendar date')
  return value
}
