/**
 * AiBuildPlanV2 → Forge draft mapping (universal generator, v6).
 *
 * Pure, deterministic, server-side. The Builder Module adopts this
 * later (its PRs are open); the Builder owns the per-item user
 * confirmation — a plan never becomes a draft without it, and that
 * confirmation lives in the Builder, not here. The AI may propose
 * bindings/links but never resolves them: a plan item that links to an
 * item not in the plan is rejected, and an unknown block kind rejects
 * the whole plan.
 *
 * The mapping is byte-faithful: the 4-item CRM plan maps to the four
 * design §3 drafts byte-for-byte except version defaulting (a plan
 * item without a version gets '0.1.0').
 */
import {fail} from './codegen-shared.js'
import {MODULE_BLOCK_KINDS} from './codegen.js'
import type {ForgeDraftInput} from './codegen.js'

export type AiBuildPlanItem = {
  id: string
  kind: string
  name: string
  description?: string
  template?: string
  fields?: Array<Record<string, unknown>>
  collections?: Array<Record<string, unknown>>
  functions?: Array<Record<string, unknown>>
  blocks?: Array<Record<string, unknown>>
  dashboard?: Record<string, unknown>
  scoring?: Record<string, unknown>
  bindings?: Array<Record<string, unknown>>
  links?: Array<Record<string, unknown>>
  target?: Record<string, unknown>
  rules?: Array<Record<string, unknown>>
  hooks?: Array<Record<string, unknown>>
  keyFields?: string[]
  onDuplicate?: string
  audited?: Record<string, unknown>
  digest?: Record<string, unknown>
  archive?: Record<string, unknown>
  surface?: string
  systemImage?: string
  frameHeightPt?: number
  items?: Record<string, unknown>
  glance?: Record<string, unknown>
  composer?: Record<string, unknown>
  utility?: Record<string, unknown>
  game?: Record<string, unknown>
  orientation?: string
  touchControls?: string
  graphics?: string
  matches?: string[]
  blockRules?: Array<Record<string, unknown>>
  css?: string
  pageActions?: Array<Record<string, unknown>>
  reader?: Record<string, unknown>
  popup?: Record<string, unknown>
  storageKey?: string
  password?: Record<string, unknown>
  darkMode?: Record<string, unknown>
  cleaner?: Record<string, unknown>
  readerSpec?: Record<string, unknown>
  permissions?: Array<Record<string, unknown>>
  browserPermissions?: string[]
  host?: {moduleId: string; versionRange: string}
  hostCapabilities?: Array<Record<string, unknown>>
  operations?: Array<Record<string, unknown>>
  contributions?: Array<Record<string, unknown>>
  extensionPoints?: Array<Record<string, unknown>>
  family?: {id: string; displayName: string}
  grants?: Array<Record<string, unknown>>
  version?: string
  sourceRepository?: string
}

export type AiBuildPlanV2 = {
  version: 2
  title: string
  family?: {id: string; displayName: string}
  items: AiBuildPlanItem[]
}

const PLAN_ITEM_KINDS: Record<string, {contributionType: string; defaultTemplate: string}> = {
  module: {contributionType: 'module', defaultTemplate: 'records'},
  panel: {contributionType: 'panel', defaultTemplate: 'scratchpad'},
  game: {contributionType: 'game', defaultTemplate: 'arcade'},
  plugin: {contributionType: 'plugin', defaultTemplate: 'auto-tag'},
  extension: {contributionType: 'extension', defaultTemplate: 'notes'},
  tool: {contributionType: 'tool', defaultTemplate: 'ai-assistant'},
}

const LOCAL_ID = /^[a-z][a-z0-9-]*$/

function planFail(message: string): never {
  fail('FORGE_UNGENERATABLE', `AiBuildPlanV2: ${message}`)
}

/**
 * Map one plan item to a draft body (the shape
 * POST /v1/forge/drafts accepts). The item's `id` becomes the draft's
 * moduleId (the cross-type identity key); the plan-level family is
 * inherited unless the item declares its own.
 *
 * Tool items (design §4.1): `host` is required — it must name
 * another item in the plan or an already-published contribution
 * (checked by planToDrafts via opts); `blocks` is forbidden on a
 * tool item, and `host` is forbidden on a non-tool item.
 */
export function planItemToDraftBody(
  plan: AiBuildPlanV2,
  item: AiBuildPlanItem,
  opts: {publishedIds?: Set<string>; publishedHosts?: Map<string, {extensionPoints: string[]}>} = {},
): Record<string, unknown> {
  const kind = PLAN_ITEM_KINDS[item.kind]
  if (!kind) planFail(`unknown item kind '${item.kind}' for item '${item.id}' (the whole plan is rejected)`)
  if (typeof item.id !== 'string' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(item.id)) {
    planFail(`item '${String(item.id)}' id must be a lowercase reverse-domain identifier`)
  }
  if (typeof item.name !== 'string' || item.name.length < 1 || item.name.length > 120) {
    planFail(`item '${item.id}' name must be 1..120 characters`)
  }
  if (item.kind === 'tool') {
    if (item.blocks !== undefined) planFail(`tool item '${item.id}' declares blocks; a tool has no canvas`)
    if (!item.host || typeof item.host.moduleId !== 'string') {
      planFail(`tool item '${item.id}' declares no host; a tool attaches to exactly one host`)
    }
  } else if (item.host !== undefined) {
    planFail(`non-tool item '${item.id}' declares a host; only tool items carry one`)
  }
  if (item.blocks !== undefined) {
    for (const block of item.blocks) {
      const kind = (block as Record<string, unknown> | null)?.kind
      if (typeof kind !== 'string' || !MODULE_BLOCK_KINDS.has(kind)) {
        planFail(`item '${item.id}' declares unknown block kind '${String(kind)}' (the whole plan is rejected)`)
      }
    }
  }
  const family = item.family ?? plan.family
  const body: Record<string, unknown> = {
    moduleId: item.id,
    contributionType: kind.contributionType,
    template: item.template ?? kind.defaultTemplate,
    name: item.name,
    ...(item.description !== undefined ? {description: item.description} : {description: item.name}),
    version: item.version ?? '0.1.0',
    ...(family !== undefined ? {family: {...family}} : {}),
  }
  const copy = (key: string, value: unknown): void => {
    if (value !== undefined) body[key] = value
  }
  copy('collections', item.collections)
  copy('functions', item.functions)
  copy('blocks', item.blocks)
  copy('dashboard', item.dashboard)
  copy('scoring', item.scoring)
  copy('bindings', item.bindings)
  copy('links', item.links)
  copy('grants', item.grants)
  copy('sourceRepository', item.sourceRepository)
  copy('surface', item.surface)
  copy('systemImage', item.systemImage)
  copy('frameHeightPt', item.frameHeightPt)
  copy('items', item.items)
  copy('glance', item.glance)
  copy('composer', item.composer)
  copy('utility', item.utility)
  copy('game', item.game)
  copy('orientation', item.orientation)
  copy('touchControls', item.touchControls)
  copy('graphics', item.graphics)
  copy('target', item.target)
  copy('rules', item.rules)
  copy('hooks', item.hooks)
  copy('keyFields', item.keyFields)
  copy('onDuplicate', item.onDuplicate)
  copy('audited', item.audited)
  copy('digest', item.digest)
  copy('archive', item.archive)
  copy('matches', item.matches)
  copy('blockRules', item.blockRules)
  copy('css', item.css)
  copy('pageActions', item.pageActions)
  copy('reader', item.reader)
  copy('popup', item.popup)
  copy('storageKey', item.storageKey)
  copy('password', item.password)
  copy('darkMode', item.darkMode)
  copy('cleaner', item.cleaner)
  copy('readerSpec', item.readerSpec)
  copy('host', item.host)
  copy('hostCapabilities', item.hostCapabilities)
  copy('operations', item.operations)
  copy('contributions', item.contributions)
  copy('extensionPoints', item.extensionPoints)
  if (kind.contributionType === 'plugin' || kind.contributionType === 'module' || kind.contributionType === 'tool') {
    copy('permissions', item.permissions ?? [])
  } else if (kind.contributionType === 'extension') {
    // The draft body carries MV3 permissions in `permissions` (the
    // extension parser reads that field); the plan item names them
    // `browserPermissions`.
    copy('permissions', item.browserPermissions ?? [])
  } else {
    copy('permissions', [])
  }
  return body
}

/**
 * Map a whole plan to draft bodies. Rejects the whole plan when any
 * item has an unknown kind, and rejects an item whose bindings or
 * links name an item that is not in the plan (the AI proposes, never
 * resolves).
 */
/** Canonical output order (design §4.2): module, plugin, tool,
 * panel, extension, game — stable within type. */
const PLAN_OUTPUT_ORDER = ['module', 'plugin', 'tool', 'panel', 'extension', 'game'] as const

export function planToDrafts(
  plan: AiBuildPlanV2,
  opts: {publishedIds?: Set<string>; publishedHosts?: Map<string, {extensionPoints: string[]}>} = {},
): Array<{itemId: string; draft: Record<string, unknown>}> {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) planFail('plan must be an object')
  if (plan.version !== 2) planFail('plan version must be 2')
  if (typeof plan.title !== 'string' || plan.title.length < 1 || plan.title.length > 120) {
    planFail('plan title must be 1..120 characters')
  }
  if (!Array.isArray(plan.items) || plan.items.length < 1 || plan.items.length > 20) {
    planFail('plan items must be 1..20 items')
  }
  const ids = new Set<string>()
  for (const item of plan.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) planFail('plan items must be objects')
    if (typeof item.id !== 'string' || item.id.length < 1) planFail('plan items must have an id')
    if (ids.has(item.id)) planFail(`duplicate plan item id: ${item.id}`)
    ids.add(item.id)
    if (!PLAN_ITEM_KINDS[item.kind]) {
      planFail(`unknown item kind '${item.kind}' for item '${item.id}' (the whole plan is rejected)`)
    }
  }
  const drafts: Array<{itemId: string; draft: Record<string, unknown>}> = []
  for (const item of plan.items) {
    // A binding or link that names an item outside the plan is
    // rejected: the AI proposes links, it never resolves them.
    // A tool's bindings and links name its host; when the host is a
    // published contribution (not a plan item) that is legitimate —
    // the host itself is verified by the tool check below.
    const publishedHostId =
      item.kind === 'tool' && typeof item.host?.moduleId === 'string' && (opts.publishedIds?.has(item.host.moduleId) ?? false)
        ? item.host.moduleId
        : undefined
    for (const binding of item.bindings ?? []) {
      const collection = binding.collection
      if (typeof collection !== 'string') planFail(`item '${item.id}' binding collection must be a string`)
      const owner = collection.split('.').slice(0, -1).join('.')
      if (!ids.has(owner) && owner !== publishedHostId) {
        planFail(`item '${item.id}' binds to ${collection}, whose owner ${owner} is not in the plan`)
      }
    }
    for (const link of item.links ?? []) {
      if (typeof link.target !== 'string') planFail(`item '${item.id}' link target must be a string`)
      if (!ids.has(link.target) && link.target !== publishedHostId) {
        planFail(`item '${item.id}' links to ${link.target}, which is not in the plan`)
      }
    }
    for (const grant of item.grants ?? []) {
      if (typeof grant.grantedTo !== 'string') planFail(`item '${item.id}' grant grantedTo must be a string`)
      if (!ids.has(grant.grantedTo)) {
        planFail(`item '${item.id}' grants to ${grant.grantedTo}, which is not in the plan`)
      }
    }
    if (item.kind === 'tool') {
      // The AI proposes a tool but never resolves its host binding:
      // the host must be another item in the plan or an
      // already-published contribution, else the item is rejected.
      const hostId = item.host?.moduleId
      if (typeof hostId !== 'string' || (!ids.has(hostId) && !(opts.publishedIds?.has(hostId) ?? false))) {
        planFail(`tool item '${item.id}' host '${String(hostId)}' is neither an item in the plan nor a published contribution`)
      }
      if (hostId === item.id) planFail(`tool item '${item.id}' cannot host itself`)
      // For a published host with a supplied point list, an
      // invented extension point rejects the item. In-plan hosts
      // are NOT checked at plan time (Forge validate-time).
      const publishedHost = opts.publishedHosts?.get(hostId)
      if (publishedHost) {
        for (const contribution of item.contributions ?? []) {
          const point = contribution.extensionPoint
          if (typeof point !== 'string' || !publishedHost.extensionPoints.includes(point)) {
            planFail(`tool item '${item.id}' contributes to extension point '${String(point)}', which host ${hostId} does not declare`)
          }
        }
      }
    }
    drafts.push({itemId: item.id, draft: planItemToDraftBody(plan, item, opts)})
  }
  drafts.sort((a, b) => {
    const orderA = PLAN_OUTPUT_ORDER.indexOf((a.draft.contributionType as (typeof PLAN_OUTPUT_ORDER)[number]) ?? 'module')
    const orderB = PLAN_OUTPUT_ORDER.indexOf((b.draft.contributionType as (typeof PLAN_OUTPUT_ORDER)[number]) ?? 'module')
    return orderA - orderB
  })
  return drafts
}

export function isPlanItemId(value: string): boolean {
  return LOCAL_ID.test(value)
}

export type {ForgeDraftInput}
