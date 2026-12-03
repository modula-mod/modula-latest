#!/usr/bin/env node
/**
 * GF-OPS-02: restore drill from the off-host copy into a disposable host/DB.
 *
 * 1. pull the committed off-host set into an empty isolated staging dir and
 *    verify every file against the off-host receipt and the signed manifest —
 *    or, with --local-set, stage a local set after the same signed-manifest
 *    verification (no receipt exists for a local set, and a local set is NOT
 *    off-host: it proves restore, not survival of host loss);
 * 2. run greenfield-backend-v1-recovery.mjs verify + restore (which refuses
 *    non-empty or non-isolated targets: names must contain restore/recovery/dr/test);
 * 3. check the restored core DB: schema_version and inventory counts equal the
 *    signed manifest coverage, migration ledger has zero pending/unknown against
 *    the baseline revision, and (optional, disposable sources only) every public
 *    table's row count and content digest plus role grants equal a comparison DB.
 *
 * The ledger baseline defaults to the checkout. A backup whose sourceRevision
 * is behind main has an expected forward delta, so --source-revision <sha>
 * evaluates the ledger against that revision's migration files instead; the
 * pending-vs-checkout delta is then recorded in the report as information, not
 * a failure. M0 (snapshot/restore + exact migration ledger baseline) is the
 * first mission to exercise this: production backups lag main between deploys.
 *
 * --staging must resolve strictly inside MODULA_RESTORE_DRILL_ROOT (default
 * /var/lib/modula/restore-drill) and must not overlap the backup output root,
 * a file:// off-host target, a --local-set directory or the checkout
 * (greenfield-v1-drill-paths.mjs).
 *
 * Never point --compare-url-env at production; it is for drills whose source is
 * itself a disposable database. Prints no connection strings.
 *
 *   node ops/backup/greenfield-v1-restore-drill.mjs --set <gbv1-recovery-...> \
 *     --staging /var/lib/modula/restore-drill/stage --config recovery.json \
 *     --targets restore-targets.json [--compare-url-env DRILL_SOURCE_URL] [--report out.json]
 *   node ops/backup/greenfield-v1-restore-drill.mjs --local-set /var/backups/modula/greenfield-v1/<gbv1-recovery-...> \
 *     --staging /var/lib/modula/restore-drill/stage --config recovery.json \
 *     --targets restore-targets.json [--source-revision <40-hex sha>] [--report out.json]
 */
import {copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {inspectSet, parseTarget, pull} from './greenfield-v1-offhost.mjs'
import {DEFAULT_DRILL_ROOT, resolveDrillStaging} from './greenfield-v1-drill-paths.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const args = parseArgs(process.argv.slice(2))
const checks = []
const record = (name, ok, detail = '') => { checks.push({name, ok: Boolean(ok), detail: String(detail)}); return ok }

try {
  const localSetDir = args['local-set'] ? resolve(args['local-set']) : null
  if (localSetDir && args.set) throw new Error('--set and --local-set are mutually exclusive: give one')
  if (!localSetDir && !args.set) throw new Error('one of --set <id> or --local-set <dir> is required')
  const sourceRevision = args['source-revision'] ?? null
  if (sourceRevision && !/^[0-9a-f]{40}$/.test(sourceRevision)) throw new Error('--source-revision must be an exact 40-character Git SHA')
  const setId = localSetDir ? basename(localSetDir) : required('set')
  const target = localSetDir ? null : parseTarget(process.env.MODULA_OFFHOST_BACKUP_TARGET)
  // Resolved-path containment under the dedicated drill root (no substring/prefix matching).
  const staging = resolveDrillStaging(required('staging'), {
    root: process.env.MODULA_RESTORE_DRILL_ROOT || DEFAULT_DRILL_ROOT,
    avoid: [process.env.MODULA_RECOVERY_OUTPUT_ROOT || '/var/backups/modula/greenfield-v1', localSetDir ?? '', target?.kind === 'file' ? target.path : '', repo],
  })
  const config = JSON.parse(readFileSync(resolve(required('config')), 'utf8'))
  const targetsPath = resolve(required('targets'))
  const targets = JSON.parse(readFileSync(targetsPath, 'utf8'))
  const startedAt = new Date().toISOString()

  let backupDir
  let targetDisplay
  if (localSetDir) {
    const staged = stageLocalSet(localSetDir, staging, setId)
    backupDir = staged.backupDir
    targetDisplay = `local:${localSetDir}`
    record('local set staged and matches signed manifest', true, `${staged.set.entries.length} files, signature ${staged.set.signature}`)
  } else {
    const pulled = await pull(setId, staging, target)
    backupDir = pulled.backupDir
    targetDisplay = target.display
    record('off-host copy pulled and matches receipt + signed manifest', pulled.ok, `${pulled.fileCount} files, signature ${pulled.manifestSignature}`)
    if (pulled.manifestSignature !== 'valid') throw new Error('MODULA_RECOVERY_SIGNING_KEY is required so the drill verifies the manifest signature')
  }
  const recoveryTool = join(repo, 'ops/backup/greenfield-backend-v1-recovery.mjs')
  const configPath = resolve(required('config'))
  node(recoveryTool, ['verify', '--config', configPath, '--backup-dir', backupDir])
  record('recovery verify (decrypt + pg_restore --list + archive listing)', true)
  const restored = JSON.parse(node(recoveryTool, ['restore', '--config', configPath, '--backup-dir', backupDir, '--targets', targetsPath]).trim().split('\n').at(-1))
  record('recovery restore into isolated targets', restored.ok === true, restored.restored?.join(','))

  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'))
  const coreId = config.databases.find(item => item.role === 'GREENFIELD_CORE')?.id
  const coreTarget = targets.databases.find(item => item.id === coreId)
  const core = connection(process.env[coreTarget?.urlEnv ?? ''] ?? '')
  const schema = psql(core, "SELECT value FROM schema_metadata WHERE key='schema_version'")
  record('schema_version equals signed manifest coverage', schema === manifest.coverage?.schemaVersion, `${schema} vs ${manifest.coverage?.schemaVersion}`)
  const tables = {accounts: 'greenfield_accounts', registry: 'greenfield_module_releases', installations: 'greenfield_extension_installations', events: 'greenfield_domain_events', jobs: 'background_jobs', entitlements: 'greenfield_entitlements', builds: 'greenfield_developer_builds', accountDataRequests: 'greenfield_account_data_requests'}
  for (const [name, table] of Object.entries(tables)) {
    const exists = psql(core, `SELECT to_regclass('public.${table}') IS NOT NULL`) === 't'
    const count = exists ? Number(psql(core, `SELECT count(*) FROM ${table}`)) : 0
    record(`inventory count ${name} equals manifest`, count === manifest.coverage?.counts?.[name], `${count} vs ${manifest.coverage?.counts?.[name]}`)
  }
  const baselineLabel = sourceRevision ? `source revision ${sourceRevision.slice(0, 8)}` : 'checkout'
  const source = sourceRevision ? migrationFilesAtRevision(sourceRevision) : checkoutMigrationFiles()
  const applied = psql(core, 'SELECT id FROM schema_migrations ORDER BY id').split('\n').filter(Boolean)
  const legacy = new Set([...(/KNOWN_LEGACY_MIGRATIONS\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(readFileSync(join(repo, 'services/greenfield-api/src/database/migrate.ts'), 'utf8'))?.[1] ?? '').matchAll(/'([^']+)'/g)].map(item => item[1]))
  const pending = source.filter(id => !applied.includes(id))
  const unknown = applied.filter(id => !source.includes(id) && !legacy.has(id))
  record(`restored migration ledger: zero pending and unknown vs ${baselineLabel}`, pending.length === 0 && unknown.length === 0, `applied=${applied.length} source=${source.length} pending=${pending.join(',') || 0} unknown=${unknown.join(',') || 0}`)
  record(`restored migration tip equals ${baselineLabel} tip`, applied.filter(id => source.includes(id)).at(-1) === source.at(-1), `${applied.at(-1)} vs ${source.at(-1)}`)
  let forwardDelta = null
  if (sourceRevision) {
    const checkoutSource = checkoutMigrationFiles()
    forwardDelta = {checkoutTip: checkoutSource.at(-1), pending: checkoutSource.filter(id => !applied.includes(id))}
  }

  if (args['compare-url-env']) {
    const compare = connection(process.env[args['compare-url-env']] ?? '')
    const list = "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1"
    const sourceTables = psql(compare, list).split('\n').filter(Boolean)
    const restoredTables = psql(core, list).split('\n').filter(Boolean)
    record('public table set equal to comparison DB', sourceTables.join(',') === restoredTables.join(','), `${restoredTables.length} vs ${sourceTables.length}`)
    let rowMismatch = 0
    let digestMismatch = 0
    let rows = 0
    for (const table of sourceTables) {
      if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error('unexpected table identifier')
      const digest = `SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, E'\\n' ORDER BY t::text)), '') FROM public.${table} t`
      const [a, b] = [psql(compare, digest), psql(core, digest)]
      rows += Number(a.split(':')[0])
      if (a.split(':')[0] !== b.split(':')[0]) rowMismatch += 1
      if (a !== b) digestMismatch += 1
    }
    record('per-table row counts equal comparison DB', rowMismatch === 0, `${sourceTables.length} tables, ${rows} rows, mismatched=${rowMismatch}`)
    record('per-table content digests equal comparison DB', digestMismatch === 0, `mismatched=${digestMismatch}`)
    const grants = "SELECT grantee || ':' || table_name || ':' || privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' AND grantee LIKE 'modula\\_%' ORDER BY 1"
    record('role table grants equal comparison DB (ACL-preserving restore)', psql(compare, grants) === psql(core, grants), `${psql(core, grants).split('\n').filter(Boolean).length} grants`)
  }

  report({ok: checks.every(item => item.ok), operation: 'restore-drill', backupSetId: setId, target: targetDisplay, source: localSetDir ? 'local-set' : 'off-host', sourceRevision: manifest.sourceRevision, sourceRevisionBasis: sourceRevision ?? 'checkout', ...(forwardDelta ? {forwardDeltaVsCheckout: forwardDelta} : {}), startedAt, completedAt: new Date().toISOString(), checks})
} catch (error) {
  record('drill', false, error instanceof Error ? error.message.replaceAll(/postgres(?:ql)?:\/\/[^\s]+/gi, '[redacted-database-url]') : String(error))
  report({ok: false, operation: 'restore-drill', checks})
}

function report(value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  if (args.report) writeFileSync(resolve(args.report), text, {mode: 0o600})
  process.stdout.write(text)
  process.exit(value.ok ? 0 : 1)
}
function node(script, values) {
  const result = spawnSync(process.execPath, [script, ...values], {env: process.env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024})
  if (result.status !== 0) throw new Error(`${values[0]} failed: ${String(result.stderr || result.stdout).slice(0, 800).trim()}`)
  return result.stdout
}
function connection(value) {
  if (!value) throw new Error('database URL environment variable is not set')
  const url = new URL(value)
  return {...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGAPPNAME: 'modula-gbv1-restore-drill', PGCONNECT_TIMEOUT: '10'}
}
function psql(env, sql) {
  const result = spawnSync('psql', ['--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1', '--command', sql], {env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024})
  if (result.status !== 0) throw new Error(`psql failed: ${String(result.stderr).slice(0, 400).trim()}`)
  return result.stdout.trim()
}
function required(name) {
  if (!args[name]) throw new Error(`--${name} is required`)
  return args[name]
}
/** Validate a local set (HMAC, digests, age headers, no stray files — fails closed without the signing key) and copy it into staging. */
function stageLocalSet(localDir, staging, setId) {
  const set = inspectSet(localDir)
  if (set.setId !== setId) throw new Error(`local set id mismatch: ${set.setId} vs ${setId}`)
  if (set.signature !== 'valid') throw new Error('MODULA_RECOVERY_SIGNING_KEY is required so the drill verifies the manifest signature')
  mkdirSync(staging, {recursive: true, mode: 0o700})
  const into = join(staging, setId)
  if (existsSync(into)) throw new Error('drill staging already contains the set: remove it or use a fresh staging directory')
  copyTree(localDir, into)
  return {set, backupDir: into}
}
function copyTree(source, destination) {
  mkdirSync(destination, {recursive: true, mode: 0o700})
  for (const name of readdirSync(source)) {
    const from = join(source, name)
    const to = join(destination, name)
    const info = lstatSync(from)
    if (info.isSymbolicLink()) throw new Error(`refusing symlink in recovery set: ${name}`)
    if (info.isDirectory()) copyTree(from, to)
    else copyFileSync(from, to)
  }
}
/** Migration ids from the checkout's working tree. */
function checkoutMigrationFiles() {
  return readdirSync(join(repo, 'services/greenfield-api/migrations')).filter(file => file.endsWith('.sql') && !file.includes('.down.')).map(file => file.replace(/\.sql$/, '')).sort()
}
/** Migration ids as of a revision (git ls-tree — no checkout needed). */
function migrationFilesAtRevision(sha) {
  const result = spawnSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', sha, '--', 'services/greenfield-api/migrations/'], {encoding: 'utf8'})
  if (result.status !== 0) throw new Error(`git ls-tree failed for ${sha}: ${String(result.stderr || '').slice(0, 300).trim()}`)
  const files = result.stdout.split('\n').filter(name => name.endsWith('.sql') && !name.includes('.down.')).map(name => basename(name).replace(/\.sql$/, '')).sort()
  if (!files.length) throw new Error(`no migration files at revision ${sha}`)
  return files
}
function parseArgs(values) {
  const out = {}
  for (let index = 0; index < values.length; index += 2) {
    if (!values[index]?.startsWith('--') || values[index + 1] === undefined) {
      console.error('usage: greenfield-v1-restore-drill.mjs (--set <id> | --local-set <dir>) --staging <dir> --config <file> --targets <file> [--source-revision <sha>] [--compare-url-env NAME] [--report file]')
      process.exit(2)
    }
    out[values[index].slice(2)] = values[index + 1]
  }
  return out
}
