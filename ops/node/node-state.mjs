#!/usr/bin/env node
/**
 * Testable state handling for a GreenField Child node (ops/node).
 *
 * node.sh owns Docker; this file owns the decisions that must not be
 * string-matched shell: which secret reaches which service, what the
 * migration pin is after a successful migration, whether a backup
 * belongs to this node, and whether a Compose project name is safe to
 * touch at all. Secret values are moved between 0600 files, never printed.
 */
import {chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
export const DEFAULT_MIGRATIONS = join(REPO, 'services/greenfield-api/migrations')

/**
 * Least privilege per service, from what the code actually reads:
 * - Postgres needs only its own password.
 * - The API never sees MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY (the
 *   worker config documents it as worker-only).
 * - The worker never sees the session pepper or the API credential keys.
 *   The ATProto OAuth key is genuinely read by both, so both get it.
 * - Migrate loads the API config, so it needs the non-secret required
 *   fields plus the database URL, and no encryption keys at all. It
 *   deliberately gets no migration pin: it applies what the code has.
 */
export const SERVICE_ENV = {
  postgres: ['POSTGRES_PASSWORD'],
  api: [
    'NODE_ENV', 'MODULA_ENVIRONMENT', 'MODULA_API_HOST', 'MODULA_API_PORT',
    'MODULA_PUBLIC_API_URL', 'MODULA_PUBLIC_WEB_URL', 'MODULA_ALLOWED_ORIGINS',
    'MODULA_DATABASE_URL', 'MODULA_EXPECTED_MIGRATION', 'MODULA_MEDIA_ROOT',
    'MODULA_REGISTRATION_MODE', 'MODULA_MAIL_PROVISIONER_MODE',
    'MODULA_PREVIEW_WRITES_ENABLED', 'MODULA_SESSION_PEPPER',
    'MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY',
    'MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY',
    'MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY',
  ],
  worker: [
    'NODE_ENV', 'MODULA_ENVIRONMENT', 'MODULA_PUBLIC_WEB_URL',
    'MODULA_DATABASE_URL', 'MODULA_MEDIA_ROOT', 'MODULA_MAIL_TRANSPORT',
    'MODULA_MAIL_PROVISIONER_MODE', 'MODULA_MAIL_REQUIRED',
    'MODULA_WORKER_INGEST_ENABLED', 'MODULA_NEWS_SOURCES', 'MODULA_WORKER_ID',
    'MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY',
    'MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY',
  ],
  migrate: [
    'NODE_ENV', 'MODULA_ENVIRONMENT', 'MODULA_PUBLIC_API_URL',
    'MODULA_PUBLIC_WEB_URL', 'MODULA_ALLOWED_ORIGINS', 'MODULA_DATABASE_URL',
    'MODULA_MEDIA_ROOT',
  ],
}

const fail = (message) => {
  console.error('node-state: ' + message)
  process.exit(1)
}

function writePrivate(path, content) {
  const tmp = path + '.tmp-' + process.pid
  writeFileSync(tmp, content, {mode: 0o600})
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  chmodSync(path, 0o600)
}

export function migrationTip(migrationsDir = DEFAULT_MIGRATIONS) {
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql') && !f.includes('.down.'))
    .sort()
  if (files.length === 0) fail('no migrations found in ' + migrationsDir)
  const tip = files.at(-1).replace(/\.sql$/, '')
  if (!/^\d{3}_[a-z0-9_]+$/.test(tip)) fail('migration tip ' + tip + ' is not a valid pin')
  return tip
}

export function writeServiceEnvFiles(nodeDir, values) {
  // Validate every service before writing any file: a value missing
  // for a later service must not leave a partial set of secret files.
  for (const [service, keys] of Object.entries(SERVICE_ENV)) {
    const missing = keys.filter((key) => !(key in values))
    if (missing.length > 0) {
      fail('cannot write ' + service + '.env, missing: ' + missing.join(', '))
    }
  }
  for (const [service, keys] of Object.entries(SERVICE_ENV)) {
    const lines = [
      '# GreenField Child node, ' + service + ' only. Generated locally.',
      '# NEVER commit, print, or copy production values into this file.',
      ...keys.map((key) => key + '=' + values[key]),
      '',
    ]
    writePrivate(join(nodeDir, service + '.env'), lines.join('\n'))
  }
}

function parseEnv(path) {
  const values = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (match) values[match[1]] = match[2]
  }
  return values
}

/**
 * Nodes initialised before the env split hold one shared node.env. Split
 * it into the per-service files, then remove the shared file so the
 * secrets exist only where they are needed. A missing required value
 * refuses and leaves node.env untouched.
 */
export function ensureServiceEnv(nodeDir) {
  const services = Object.keys(SERVICE_ENV)
  if (services.every((s) => existsSync(join(nodeDir, s + '.env')))) return
  const legacy = join(nodeDir, 'node.env')
  if (!existsSync(legacy)) {
    fail('node env files are incomplete in ' + nodeDir + ' and no node.env exists to split')
  }
  const values = parseEnv(legacy)
  // Development mode used to leave writes implicitly on; a split node
  // gets the explicit private-node default unless the operator set it.
  values.MODULA_PREVIEW_WRITES_ENABLED ??= 'false'
  writeServiceEnvFiles(nodeDir, values)
  rmSync(legacy)
  console.log('Split shared node.env into per-service env files (postgres/api/worker/migrate).')
}

/**
 * Re-pin to the code tip. node.sh calls this only after the migration
 * run has succeeded, so the pin never claims a migration the database
 * does not have, and before the API restarts, so readiness compares
 * the applied tip against the new pin instead of the init-time one.
 */
export function refreshMigrationPin(nodeDir, migrationsDir = DEFAULT_MIGRATIONS) {
  const tip = migrationTip(migrationsDir)
  const apiEnv = join(nodeDir, 'api.env')
  const lines = readFileSync(apiEnv, 'utf8').split('\n')
  let replaced = false
  const next = lines.map((line) => {
    if (line.startsWith('MODULA_EXPECTED_MIGRATION=')) {
      replaced = true
      return 'MODULA_EXPECTED_MIGRATION=' + tip
    }
    return line
  })
  if (!replaced) next.splice(next.length - 1, 0, 'MODULA_EXPECTED_MIGRATION=' + tip)
  writePrivate(apiEnv, next.join('\n'))
  const nodeJsonPath = join(nodeDir, 'node.json')
  const node = JSON.parse(readFileSync(nodeJsonPath, 'utf8'))
  node.expected_migration = tip
  writePrivate(nodeJsonPath, JSON.stringify(node, null, 2) + '\n')
  console.log('Migration pin: ' + tip)
  return tip
}

/**
 * A backup belongs to exactly one node. There is deliberately no
 * override flag: moving data between node identities is a migration
 * feature that does not exist yet, not a restore option.
 */
export function checkRestoreIdentity(nodeDir, backupDir) {
  const read = (path, what) => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      fail('cannot read ' + what + ' at ' + path + '; refusing to restore')
    }
  }
  const current = read(join(nodeDir, 'node.json'), 'this node identity')
  const backup = read(join(backupDir, 'node.json'), 'backup node identity')
  const manifest = read(join(backupDir, 'node-manifest.json'), 'backup manifest')
  if (!current.node_id || typeof current.node_id !== 'string') {
    fail('this node has no node_id; refusing to restore')
  }
  if (backup.node_id !== current.node_id) {
    fail('backup belongs to node ' + (backup.node_id ?? '(none)') +
      ', this node is ' + current.node_id + '. Refusing to restore another node data.')
  }
  if (manifest.node_id !== current.node_id) {
    fail('backup manifest node_id does not match this node. Refusing to restore.')
  }
  console.log('Backup identity matches this node: ' + current.node_id)
}

/** Refuse production-like (and malformed) Compose project names outright. */
export function checkProjectName(name) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name ?? '')) {
    fail('NODE_PROJECT ' + JSON.stringify(name) + ' is not a valid Compose project name')
  }
  const parts = name.split(/[-_]/)
  if (parts.includes('production') || parts.includes('prod') || name === 'modula') {
    fail('NODE_PROJECT ' + name + ' looks like production. This package only runs private nodes; refusing.')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'tip') console.log(migrationTip(rest[0] ? resolve(rest[0]) : undefined))
  else if (command === 'ensure-env') ensureServiceEnv(resolve(rest[0]))
  else if (command === 'refresh-pin') refreshMigrationPin(resolve(rest[0]), rest[1] ? resolve(rest[1]) : undefined)
  else if (command === 'check-restore') checkRestoreIdentity(resolve(rest[0]), resolve(rest[1]))
  else if (command === 'check-project') checkProjectName(rest[0])
  else fail('usage: node-state.mjs tip|ensure-env <dir>|refresh-pin <dir> [migrations]|check-restore <node> <backup>|check-project <name>')
}
