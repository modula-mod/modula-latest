/**
 * Generated plugin: com.example.modula-plugin (auto-tag).
 *
 * Server-side TypeScript. Forge codegen output — do not hand-edit.
 * The plugin is a pure function of the draft + template pin v6:09eafbc14f7fda8143e6e38eca01ba3a16f76b24.
 *
 * Bindings ship as declared / declared-unproven: inter-module
 * action dispatch end-to-end is unproven in the server, so this
 * plugin never claims a live binding.
 */
import type {ForgePluginContext} from './types.js'

export const PLUGIN_ID = "com.example.modula-plugin" as const
export const PLUGIN_NAME = "Example Auto Tag" as const
export const TARGET_MODULE_ID = "com.example.modula-module" as const
export const TARGET_COLLECTION = "notes" as const
export const TARGET_VERSION_RANGE = "^1.0.0" as const

export type TagRule = {id: string; match: {field: string; pattern: string; kind: 'keyword' | 'regex' | 'equals'}; tag: string; stopOnMatch?: boolean}

export const RULES: TagRule[] = [
  {
    "id": "vip",
    "match": {
      "field": "title",
      "pattern": "VIP",
      "kind": "keyword"
    },
    "tag": "vip",
    "stopOnMatch": false
  }
]

function matchValue(value: unknown, rule: TagRule): boolean {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  if (rule.match.kind === 'equals') return text === rule.match.pattern
  if (rule.match.kind === 'keyword') return text.toLowerCase().includes(rule.match.pattern.toLowerCase())
  try { return new RegExp(rule.match.pattern, 'iu').test(text) } catch { return false }
}

/** Side-effect-free: which tags apply to this record. */
export function previewTags(record: Record<string, unknown>): string[] {
  const tags: string[] = []
  for (const rule of RULES) {
    if (matchValue(record[rule.match.field], rule)) {
      if (!tags.includes(rule.tag)) tags.push(rule.tag)
      if (rule.stopOnMatch) break
    }
  }
  return tags
}

/** Side-effect-free dry run: tags per record, no writes. */
export function dryRunTags(records: Array<Record<string, unknown>>): Array<{id: unknown; tags: string[]}> {
  return records.map((record) => ({id: record.id, tags: previewTags(record)}))
}

/** Side-effect-free: the first matching rule's tag, or null. */
export function suggestTags(record: Record<string, unknown>): string | null {
  const tags = previewTags(record)
  return tags[0] ?? null
}

/** Side-effect-free: every rule's pattern compiles. */
export function validateRules(): Array<{id: string; valid: boolean; error?: string}> {
  return RULES.map((rule) => {
    if (rule.match.kind !== 'regex') return {id: rule.id, valid: true}
    try { new RegExp(rule.match.pattern, 'iu'); return {id: rule.id, valid: true} } catch (err) { return {id: rule.id, valid: false, error: err instanceof Error ? err.message : 'Invalid pattern'} }
  })
}

/**
 * The governed mutating action. The host dedupes on eventId:
 * the same write event never tags twice. Only this action
 * writes; the functions above are side-effect-free.
 */
export async function applyTags(ctx: ForgePluginContext, event: {eventId: string; record: Record<string, unknown>}): Promise<{tags: string[]; deduped: boolean}> {
  if (await ctx.hasProcessed(event.eventId)) return {tags: [], deduped: true}
  const tags = previewTags(event.record)
  if (tags.length > 0) await ctx.updateRecord(TARGET_MODULE_ID, TARGET_COLLECTION, event.record.id, {tags})
  await ctx.markProcessed(event.eventId)
  return {tags, deduped: false}
}

export const HOOKS = [
  {
    "hook": "record.afterWrite",
    "actionId": "apply-tags"
  }
]

/** The bindings this plugin declares. Never a claim of a live binding. */
export const BINDINGS = [
  {
    "collection": "com.example.modula-module.notes",
    "mode": "write",
    "via": "action",
    "actionId": "apply-tags",
    "capabilities": [
      "records.write"
    ],
    "status": "declared"
  }
]

export const BINDING_STATUS = 'declared-unproven' as const