/**
 * P18 Mini App manifest contract (design section 5.1) and the declarative
 * tier schema (design section 12).
 *
 * The manifest is the ENTIRE runtime contract: what the app may do, where
 * it may appear, what it may touch. Anything not declared is denied. This
 * module is pure (no DB, no I/O) so the Forge checklist, the registry
 * service, the Bot API and the tests all enforce exactly the same rules.
 *
 * Standing rule enforcement (design sections 2.1-2.3, Option A): a Mini
 * App is a signed, hash-pinned package installed through Forge. A manifest
 * that declares remote or executable content -- a URL entry point, a web /
 * html / script / bundle URL, a wildcard network origin -- is REJECTED
 * here, before any registry row can exist. No code path in P18 downloads
 * and executes JavaScript (or any executable code) at runtime.
 */

export const MINI_APP_SURFACES = ['chat', 'feed', 'profile', 'command-centre'] as const
export type MiniAppSurface = (typeof MINI_APP_SURFACES)[number]

export const MINI_APP_CATEGORIES = [
  'games', 'shopping', 'booking', 'food-drink', 'utilities', 'quizzes-polls', 'productivity', 'finance',
] as const

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/
const ORIGIN_PATTERN = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/
const ACTION_PATTERN = /^[a-z][a-z0-9_]*$/
const PRIMITIVE_TYPES = new Set(['number', 'string', 'boolean'])

/**
 * Top-level manifest keys that would turn a Mini App into downloaded
 * executable content. Any of these present -- in any casing the JSON
 * parser preserves -- fails validation outright (design section 2.2:
 * the Telegram model is exactly this, and it is banned).
 */
const FORBIDDEN_CONTENT_KEYS = new Set([
  'url', 'weburl', 'web_url', 'html', 'htmlurl', 'html_url', 'scripturl', 'script_url',
  'remoteurl', 'remote_url', 'bundleurl', 'bundle_url', 'codeurl', 'code_url',
  'webappurl', 'web_app_url', 'entryurl', 'entry_url', 'homepage', 'src',
])

const IDENTITY_FIELDS = new Set(['display_name', 'avatar'])

/**
 * Strict allowlist of top-level manifest keys (design section 5.1).
 * The manifest is the ENTIRE contract: any key outside this set is
 * rejected, never ignored. This is an allowlist, not a denylist -- a
 * denylist (the previous FORBIDDEN_CONTENT_KEYS-only check) accepted
 * entryPoint, webview, script, bundle, remoteBundleUrl, web-url and
 * every other undeclared executable-content key by default.
 */
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'id', 'version', 'kind', 'min_host_version', 'entry', 'surfaces',
  'capabilities', 'intents', 'data_schema', 'declarative', 'owner_bot',
])

const ALLOWED_STORAGE_KEYS = new Set(['quota_kb'])
const ALLOWED_NETWORK_KEYS = new Set(['allowlist'])
const ALLOWED_DATA_SCHEMA_KEYS = new Set(['outbound'])
const ALLOWED_INTENT_KEYS = new Set(['action', 'params'])
const ALLOWED_DECLARATIVE_KEYS = new Set(['version', 'screens'])
const ALLOWED_SCREEN_KEYS = new Set(['id', 'type', 'title', 'fields', 'itemsSource', 'options', 'submitAction'])
const ALLOWED_FIELD_KEYS = new Set(['name', 'type', 'label', 'required', 'options'])

function rejectUnknownKeys(record: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(`unknown ${where} key "${key}": anything not in the contract is denied (design section 5.1)`)
    }
  }
}

export type MiniAppCapabilities = {
  identity: string[]
  storageQuotaKb: number
  networkAllowlist: string[]
  messagingSendToCurrentChat: boolean
  payments: boolean
  location: boolean
  camera: boolean
  contacts: boolean
  notifications: boolean
}

export type DeclarativeScreen = {
  id: string
  type: 'form' | 'list' | 'choice'
  title: string
  fields?: Array<{name: string; type: 'text' | 'number' | 'date' | 'select' | 'textarea'; label: string; required?: boolean; options?: string[]}>
  itemsSource?: string
  options?: string[]
  submitAction?: string
}

export type MiniAppManifest = {
  id: string
  version: string
  kind: 'rn' | 'declarative'
  minHostVersion: string
  entry: string | null
  surfaces: MiniAppSurface[]
  capabilities: MiniAppCapabilities
  intents: Array<{action: string; params: Record<string, string>}>
  outboundSchema: Record<string, Record<string, string>>
  declarativeScreens: DeclarativeScreen[] | null
  ownerBotId: string | null
}

export class ManifestError extends Error {
  code = 'VALIDATION_FAILED'
  constructor(message: string) {
    super(message)
    this.name = 'ManifestError'
  }
}

function fail(message: string): never {
  throw new ManifestError(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseParamSchema(value: unknown, where: string): Record<string, string> {
  if (!isRecord(value)) fail(`${where} must be an object of field types`)
  const out: Record<string, string> = {}
  for (const [key, type] of Object.entries(value)) {
    if (typeof type !== 'string' || !PRIMITIVE_TYPES.has(type)) {
      fail(`${where}.${key} must be one of number, string, boolean`)
    }
    out[key] = type
  }
  return out
}

function parseDeclarativeScreens(value: unknown): DeclarativeScreen[] {
  if (!isRecord(value)) fail('declarative schema must be an object')
  rejectUnknownKeys(value, ALLOWED_DECLARATIVE_KEYS, 'declarative schema')
  if (value.version !== 1 || !Array.isArray(value.screens) || value.screens.length === 0) {
    fail('declarative schema must be {version: 1, screens: [at least one screen]}')
  }
  const screens: DeclarativeScreen[] = []
  const ids = new Set<string>()
  for (const raw of value.screens as unknown[]) {
    if (!isRecord(raw)) fail('declarative screen must be an object')
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_CONTENT_KEYS.has(key.toLowerCase())) {
        fail(`declarative screen declares forbidden content key: ${key}`)
      }
    }
    rejectUnknownKeys(raw, ALLOWED_SCREEN_KEYS, 'declarative screen')
    const id = raw.id
    const type = raw.type
    const title = raw.title
    if (typeof id !== 'string' || !ACTION_PATTERN.test(id)) fail('declarative screen id must be a snake_case identifier')
    if (ids.has(id)) fail(`duplicate declarative screen id: ${id}`)
    ids.add(id)
    if (type !== 'form' && type !== 'list' && type !== 'choice') fail(`declarative screen ${id} has an unsupported type`)
    const screenKeysByType: Record<string, Set<string>> = {
      form: new Set(['id', 'type', 'title', 'fields', 'submitAction']),
      list: new Set(['id', 'type', 'title', 'itemsSource']),
      choice: new Set(['id', 'type', 'title', 'options']),
    }
    rejectUnknownKeys(raw, screenKeysByType[type]!, `declarative ${type} screen`)
    if (typeof title !== 'string' || title.trim() === '' || title.length > 120) fail(`declarative screen ${id} needs a title`)
    const screen: DeclarativeScreen = {id, type, title}
    if (type === 'form') {
      if (!Array.isArray(raw.fields) || raw.fields.length === 0) fail(`form screen ${id} needs fields`)
      screen.fields = (raw.fields as unknown[]).map((field) => {
        if (!isRecord(field)) fail(`form screen ${id} has a malformed field`)
        rejectUnknownKeys(field, ALLOWED_FIELD_KEYS, 'declarative field')
        const name = field.name
        const fieldType = field.type
        const label = field.label
        if (typeof name !== 'string' || !ACTION_PATTERN.test(name)) fail(`form screen ${id} has a field with a bad name`)
        if (fieldType !== 'text' && fieldType !== 'number' && fieldType !== 'date' && fieldType !== 'select' && fieldType !== 'textarea') {
          fail(`form screen ${id} field ${name} has an unsupported type`)
        }
        if (typeof label !== 'string' || label.trim() === '') fail(`form screen ${id} field ${name} needs a label`)
        const parsed: NonNullable<DeclarativeScreen['fields']>[number] = {name, type: fieldType, label}
        if (field.required !== undefined && typeof field.required !== 'boolean') {
          fail(`form screen ${id} field ${name} required must be a boolean`)
        }
        if (field.required === true) parsed.required = true
        if (fieldType !== 'select' && field.options !== undefined) {
          fail(`form screen ${id} field ${name} may only carry options when it is a select`)
        }
        if (fieldType === 'select') {
          if (!Array.isArray(field.options) || field.options.length === 0 || !field.options.every((o) => typeof o === 'string')) {
            fail(`form screen ${id} field ${name} is a select and needs string options`)
          }
          parsed.options = field.options as string[]
        }
        return parsed
      })
      if (raw.submitAction !== undefined) {
        if (typeof raw.submitAction !== 'string' || !ACTION_PATTERN.test(raw.submitAction)) {
          fail(`form screen ${id} submitAction must be a snake_case action name`)
        }
        screen.submitAction = raw.submitAction
      }
    }
    if (type === 'list') {
      if (typeof raw.itemsSource !== 'string' || !ACTION_PATTERN.test(raw.itemsSource)) {
        fail(`list screen ${id} needs an itemsSource action name (data comes from the bot via the Bot API)`)
      }
      screen.itemsSource = raw.itemsSource
    }
    if (type === 'choice') {
      if (!Array.isArray(raw.options) || raw.options.length === 0 || !raw.options.every((o) => typeof o === 'string')) {
        fail(`choice screen ${id} needs string options`)
      }
      screen.options = raw.options as string[]
    }
    screens.push(screen)
  }
  return screens
}

/**
 * Validate a raw manifest JSON value against the section 5.1 contract.
 * Returns the normalised manifest or throws ManifestError
 * (code VALIDATION_FAILED). Rejection of executable/remote content is
 * deliberate and comes first: it is the standing-rule gate.
 */
export function parseMiniAppManifest(raw: unknown): MiniAppManifest {
  if (!isRecord(raw)) fail('manifest must be a JSON object')

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_CONTENT_KEYS.has(key.toLowerCase())) {
      fail(`manifest declares forbidden content key "${key}": Mini Apps are signed packages, not URLs (design section 2.3)`)
    }
  }
  // Strict allowlist (design section 5.1): anything not declared in the
  // contract is denied. Unknown top-level keys -- entryPoint, webview,
  // script, bundle, remoteBundleUrl, web-url, and anything else a future
  // smuggler invents -- reject the manifest outright.
  rejectUnknownKeys(raw, ALLOWED_TOP_LEVEL_KEYS, 'manifest')

  const kind = raw.kind === undefined ? 'rn' : raw.kind
  if (kind !== 'rn' && kind !== 'declarative') fail('manifest kind must be "rn" or "declarative"')

  const id = raw.id
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    fail('manifest id must be a namespaced id like acme.booktable')
  }
  const version = raw.version
  if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) fail('manifest version must be semver (x.y.z)')
  const minHostVersion = raw.min_host_version
  if (typeof minHostVersion !== 'string' || !SEMVER_PATTERN.test(minHostVersion)) {
    fail('manifest min_host_version must be semver (x.y.z)')
  }

  // Entry point: a path INSIDE the signed package for RN apps. A URL here
  // is downloaded executable code and is rejected, not normalised.
  let entry: string | null = null
  if (kind === 'rn') {
    const rawEntry = raw.entry
    if (typeof rawEntry !== 'string' || rawEntry.trim() === '') fail('an RN Mini App manifest needs an entry path inside its package')
    if (rawEntry.includes('://') || rawEntry.startsWith('/') || rawEntry.startsWith('data:') || rawEntry.split('/').includes('..')) {
      fail('manifest entry must be a relative path inside the signed package, never a URL')
    }
    if (!rawEntry.endsWith('.js')) fail('manifest entry must name the package bundle (a .js file inside the package)')
    entry = rawEntry
  } else if (raw.entry !== undefined) {
    fail('a declarative Mini App has no entry: it ships no client code (design section 12)')
  }

  if (!Array.isArray(raw.surfaces) || raw.surfaces.length === 0) fail('manifest surfaces must be a non-empty array')
  const surfaces: MiniAppSurface[] = []
  for (const surface of raw.surfaces as unknown[]) {
    if (typeof surface !== 'string' || !(MINI_APP_SURFACES as readonly string[]).includes(surface)) {
      fail(`unsupported Mini App surface: ${String(surface)}`)
    }
    if (!surfaces.includes(surface as MiniAppSurface)) surfaces.push(surface as MiniAppSurface)
  }

  if (!isRecord(raw.capabilities)) fail('manifest capabilities must be an object')
  const caps = raw.capabilities
  const allowedCapKeys = new Set(['identity', 'storage', 'network', 'messaging', 'payments', 'location', 'camera', 'contacts', 'notifications'])
  for (const key of Object.keys(caps)) {
    if (!allowedCapKeys.has(key)) fail(`unknown capability "${key}": anything not in the contract is denied`)
  }

  let identity: string[] = []
  if (caps.identity !== undefined) {
    if (!Array.isArray(caps.identity)) fail('capabilities.identity must be an array')
    for (const field of caps.identity as unknown[]) {
      if (typeof field !== 'string' || !IDENTITY_FIELDS.has(field)) {
        fail('capabilities.identity may only declare display_name and avatar (design section 5.1: never handle, email or user id)')
      }
      if (!identity.includes(field)) identity.push(field)
    }
  }

  let storageQuotaKb = 0
  if (caps.storage !== undefined) {
    if (!isRecord(caps.storage)) fail('capabilities.storage must be an object')
    rejectUnknownKeys(caps.storage, ALLOWED_STORAGE_KEYS, 'capabilities.storage')
    if (typeof caps.storage.quota_kb !== 'number' || !Number.isInteger(caps.storage.quota_kb)
      || caps.storage.quota_kb < 0 || caps.storage.quota_kb > 4096) {
      fail('capabilities.storage.quota_kb must be an integer between 0 and 4096')
    }
    storageQuotaKb = caps.storage.quota_kb
  }

  let networkAllowlist: string[] = []
  if (caps.network !== undefined) {
    if (!isRecord(caps.network)) fail('capabilities.network must be an object')
    rejectUnknownKeys(caps.network, ALLOWED_NETWORK_KEYS, 'capabilities.network')
    if (!Array.isArray(caps.network.allowlist)) {
      fail('capabilities.network.allowlist must be an array of https origins')
    }
    for (const origin of caps.network.allowlist as unknown[]) {
      if (typeof origin !== 'string' || origin.includes('*')) {
        fail('capabilities.network allowlist may not contain wildcards (design section 5.1)')
      }
      if (!ORIGIN_PATTERN.test(origin)) fail(`capabilities.network allowlist entry is not an https origin: ${String(origin)}`)
      if (!networkAllowlist.includes(origin)) networkAllowlist.push(origin)
    }
  }

  let messagingSendToCurrentChat = false
  if (caps.messaging !== undefined) {
    if (!isRecord(caps.messaging)) fail('capabilities.messaging must be an object')
    for (const key of Object.keys(caps.messaging)) {
      if (key !== 'send_to_current_chat') fail(`unknown messaging capability "${key}"`)
    }
    if (caps.messaging.send_to_current_chat !== undefined && typeof caps.messaging.send_to_current_chat !== 'boolean') {
      fail('capabilities.messaging.send_to_current_chat must be a boolean')
    }
    messagingSendToCurrentChat = caps.messaging.send_to_current_chat === true
  }

  const boolCap = (name: string): boolean => {
    const value = caps[name]
    if (value === undefined) return false
    if (typeof value !== 'boolean') fail(`capabilities.${name} must be a boolean`)
    return value
  }

  const intents: MiniAppManifest['intents'] = []
  if (raw.intents !== undefined) {
    if (!Array.isArray(raw.intents)) fail('manifest intents must be an array')
    for (const intent of raw.intents as unknown[]) {
      if (!isRecord(intent)) fail('each intent must be an object')
      rejectUnknownKeys(intent, ALLOWED_INTENT_KEYS, 'intent')
      if (typeof intent.action !== 'string' || !ACTION_PATTERN.test(intent.action)) {
        fail('each intent needs a snake_case action')
      }
      intents.push({action: intent.action, params: parseParamSchema(intent.params ?? {}, `intents.${intent.action}.params`)})
    }
  }

  let outboundSchema: MiniAppManifest['outboundSchema'] = {}
  if (raw.data_schema !== undefined) {
    if (!isRecord(raw.data_schema)) fail('manifest data_schema must be an object')
    rejectUnknownKeys(raw.data_schema, ALLOWED_DATA_SCHEMA_KEYS, 'data_schema')
    const outbound = raw.data_schema.outbound ?? {}
    if (!isRecord(outbound)) fail('manifest data_schema.outbound must be an object')
    for (const [name, schema] of Object.entries(outbound)) {
      outboundSchema[name] = parseParamSchema(schema, `data_schema.outbound.${name}`)
    }
  }

  let declarativeScreens: DeclarativeScreen[] | null = null
  if (kind === 'declarative') {
    declarativeScreens = parseDeclarativeScreens(raw.declarative)
  } else if (raw.declarative !== undefined) {
    fail('only a declarative Mini App may carry a declarative schema')
  }

  const ownerBotId = raw.owner_bot === undefined ? null : raw.owner_bot
  if (ownerBotId !== null && typeof ownerBotId !== 'string') fail('manifest owner_bot must be a bot id string')

  return {
    id, version, kind, minHostVersion, entry, surfaces,
    capabilities: {
      identity, storageQuotaKb, networkAllowlist, messagingSendToCurrentChat,
      payments: boolCap('payments'), location: boolCap('location'), camera: boolCap('camera'),
      contacts: boolCap('contacts'), notifications: boolCap('notifications'),
    },
    intents, outboundSchema, declarativeScreens, ownerBotId,
  }
}

/**
 * Serialise a normalised manifest back to the raw (snake_case) JSON
 * shape. This is the ONLY manifest shape the registry stores or serves:
 * the raw submission is never persisted, so keys or values the
 * validator normalised away (duplicates, defaults) cannot leak into
 * catalogue, single-app or launch responses. Round-trips exactly:
 * parseMiniAppManifest(serializeMiniAppManifest(m)) deep-equals m.
 */
export function serializeMiniAppManifest(manifest: MiniAppManifest): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: manifest.id,
    version: manifest.version,
    kind: manifest.kind,
    min_host_version: manifest.minHostVersion,
  }
  if (manifest.kind === 'rn') out.entry = manifest.entry
  out.surfaces = [...manifest.surfaces]
  out.capabilities = {
    identity: [...manifest.capabilities.identity],
    storage: {quota_kb: manifest.capabilities.storageQuotaKb},
    network: {allowlist: [...manifest.capabilities.networkAllowlist]},
    messaging: {send_to_current_chat: manifest.capabilities.messagingSendToCurrentChat},
    payments: manifest.capabilities.payments,
    location: manifest.capabilities.location,
    camera: manifest.capabilities.camera,
    contacts: manifest.capabilities.contacts,
    notifications: manifest.capabilities.notifications,
  }
  // Param/schema maps serialise with sorted keys: these are maps, not
  // ordered lists, and a JSONB round-trip does not preserve key order,
  // so canonical equality must not depend on it.
  const sortedRecord = (record: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  out.intents = manifest.intents.map((intent) => ({action: intent.action, params: sortedRecord(intent.params)}))
  out.data_schema = {
    outbound: Object.fromEntries(
      Object.entries(manifest.outboundSchema)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, schema]) => [name, sortedRecord(schema)]),
    ),
  }
  if (manifest.kind === 'declarative') {
    out.declarative = {
      version: 1,
      screens: (manifest.declarativeScreens ?? []).map((screen) => {
        const raw: Record<string, unknown> = {id: screen.id, type: screen.type, title: screen.title}
        if (screen.fields) {
          raw.fields = screen.fields.map((field) => {
            const rawField: Record<string, unknown> = {name: field.name, type: field.type, label: field.label}
            if (field.required) rawField.required = true
            if (field.options) rawField.options = [...field.options]
            return rawField
          })
        }
        if (screen.itemsSource) raw.itemsSource = screen.itemsSource
        if (screen.options) raw.options = [...screen.options]
        if (screen.submitAction) raw.submitAction = screen.submitAction
        return raw
      }),
    }
  }
  if (manifest.ownerBotId) out.owner_bot = manifest.ownerBotId
  return out
}

/**
 * Canonical JSON for a normalised manifest: deterministic key order
 * (serializeMiniAppManifest builds a fixed shape), so two manifests are
 * equal iff their canonical strings are equal. Used to bind a submitted
 * manifest to the manifest declared in the approved Forge draft.
 */
export function canonicalMiniAppManifestJson(manifest: MiniAppManifest): string {
  return JSON.stringify(serializeMiniAppManifest(manifest))
}

/** Flat capability strings, the unit of server-side enforcement. */
export function declaredCapabilities(manifest: MiniAppManifest): Set<string> {
  const caps = new Set<string>()
  for (const field of manifest.capabilities.identity) caps.add(`identity.${field}`)
  if (manifest.capabilities.storageQuotaKb > 0) caps.add('storage')
  if (manifest.capabilities.networkAllowlist.length > 0) caps.add('network')
  if (manifest.capabilities.messagingSendToCurrentChat) caps.add('messaging.send_to_current_chat')
  if (manifest.capabilities.payments) caps.add('payments')
  if (manifest.capabilities.location) caps.add('location')
  if (manifest.capabilities.camera) caps.add('camera')
  if (manifest.capabilities.contacts) caps.add('contacts')
  if (manifest.capabilities.notifications) caps.add('notifications')
  return caps
}

/** Human-readable permissions summary for the catalogue (design section 3.1). */
export function permissionsSummary(manifest: MiniAppManifest): string[] {
  const summary: string[] = []
  if (manifest.capabilities.identity.length > 0) summary.push(`Sees your ${manifest.capabilities.identity.map((f) => f.replace('_', ' ')).join(' and ')}`)
  if (manifest.capabilities.networkAllowlist.length > 0) summary.push(`Connects to ${manifest.capabilities.networkAllowlist.join(', ')}`)
  if (manifest.capabilities.storageQuotaKb > 0) summary.push(`Stores up to ${manifest.capabilities.storageQuotaKb} KB on your device`)
  if (manifest.capabilities.messagingSendToCurrentChat) summary.push('Can send its result into the chat it was opened from')
  if (manifest.capabilities.payments) summary.push('Can ask you to pay through Modula')
  if (manifest.capabilities.location) summary.push('Can ask for your location')
  if (manifest.capabilities.camera) summary.push('Can ask to use your camera')
  if (manifest.capabilities.contacts) summary.push('Can ask for your contacts')
  if (manifest.capabilities.notifications) summary.push('Can send you notifications')
  if (summary.length === 0) summary.push('No permissions requested')
  return summary
}

/**
 * Bridge method -> capability it requires (design section 5.2). The host
 * enforces this on the client; the server enforces the same table for
 * server-visible bridge effects (sendData). A method absent from the
 * table does not exist.
 */
export const BRIDGE_CAPABILITIES: Record<string, string | null> = {
  ready: null,
  close: null,
  getTheme: null,
  haptic: null,
  getUser: 'identity.display_name',
  fetch: 'network',
  storageGet: 'storage',
  storageSet: 'storage',
  sendData: 'messaging.send_to_current_chat',
  openInvoice: 'payments',
  requestLocation: 'location',
  requestCamera: 'camera',
  requestContacts: 'contacts',
}

export function bridgeMethodAllowed(manifest: MiniAppManifest, method: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(BRIDGE_CAPABILITIES, method)) return false
  const required: string | null | undefined = BRIDGE_CAPABILITIES[method]
  if (required === null) return true
  if (required === undefined) return false
  return declaredCapabilities(manifest).has(required)
}

/**
 * Validate data a Mini App submits through sendData against its declared
 * outbound schema (design sections 4.4 and 5.1). Returns the payload name
 * or throws ManifestError. Anything undeclared is rejected.
 */
export function validateSendData(manifest: MiniAppManifest, payloadName: unknown, data: unknown): string {
  if (typeof payloadName !== 'string') {
    fail('sendData payload name must be a string')
  }
  const schema: Record<string, string> | undefined = manifest.outboundSchema[payloadName]
  if (!schema) {
    fail(`sendData payload "${payloadName}" is not declared in data_schema.outbound`)
  }
  if (!isRecord(data)) fail('sendData data must be an object')
  for (const [key, value] of Object.entries(data)) {
    const expected = schema[key]
    if (expected === undefined) fail(`sendData field "${key}" is not declared for payload "${payloadName}"`)
    if (typeof value !== expected) fail(`sendData field "${key}" must be a ${expected}`)
  }
  for (const key of Object.keys(schema)) {
    if (!(key in data)) fail(`sendData field "${key}" is required for payload "${payloadName}"`)
  }
  return payloadName
}
