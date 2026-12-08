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
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.screens) || value.screens.length === 0) {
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
    const id = raw.id
    const type = raw.type
    const title = raw.title
    if (typeof id !== 'string' || !ACTION_PATTERN.test(id)) fail('declarative screen id must be a snake_case identifier')
    if (ids.has(id)) fail(`duplicate declarative screen id: ${id}`)
    ids.add(id)
    if (type !== 'form' && type !== 'list' && type !== 'choice') fail(`declarative screen ${id} has an unsupported type`)
    if (typeof title !== 'string' || title.trim() === '' || title.length > 120) fail(`declarative screen ${id} needs a title`)
    const screen: DeclarativeScreen = {id, type, title}
    if (type === 'form') {
      if (!Array.isArray(raw.fields) || raw.fields.length === 0) fail(`form screen ${id} needs fields`)
      screen.fields = (raw.fields as unknown[]).map((field) => {
        if (!isRecord(field)) fail(`form screen ${id} has a malformed field`)
        const name = field.name
        const fieldType = field.type
        const label = field.label
        if (typeof name !== 'string' || !ACTION_PATTERN.test(name)) fail(`form screen ${id} has a field with a bad name`)
        if (fieldType !== 'text' && fieldType !== 'number' && fieldType !== 'date' && fieldType !== 'select' && fieldType !== 'textarea') {
          fail(`form screen ${id} field ${name} has an unsupported type`)
        }
        if (typeof label !== 'string' || label.trim() === '') fail(`form screen ${id} field ${name} needs a label`)
        const parsed: NonNullable<DeclarativeScreen['fields']>[number] = {name, type: fieldType, label}
        if (field.required === true) parsed.required = true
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
    if (!isRecord(caps.storage) || typeof caps.storage.quota_kb !== 'number' || !Number.isInteger(caps.storage.quota_kb)
      || caps.storage.quota_kb < 0 || caps.storage.quota_kb > 4096) {
      fail('capabilities.storage.quota_kb must be an integer between 0 and 4096')
    }
    storageQuotaKb = caps.storage.quota_kb
  }

  let networkAllowlist: string[] = []
  if (caps.network !== undefined) {
    if (!isRecord(caps.network) || !Array.isArray(caps.network.allowlist)) {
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
      if (!isRecord(intent) || typeof intent.action !== 'string' || !ACTION_PATTERN.test(intent.action)) {
        fail('each intent needs a snake_case action')
      }
      intents.push({action: intent.action, params: parseParamSchema(intent.params ?? {}, `intents.${intent.action}.params`)})
    }
  }

  let outboundSchema: MiniAppManifest['outboundSchema'] = {}
  if (raw.data_schema !== undefined) {
    if (!isRecord(raw.data_schema)) fail('manifest data_schema must be an object')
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
