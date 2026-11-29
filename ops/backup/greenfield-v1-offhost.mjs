#!/usr/bin/env node
/**
 * GF-OPS-02: opt-in off-host copy of GreenField recovery sets.
 *
 * Ships a set produced by greenfield-backend-v1-recovery.mjs (age-encrypted
 * payloads + HMAC-signed manifest) to a destination off the VPS, and fetches it
 * back for a restore drill. It never decrypts and never adds plaintext: every
 * payload must already carry the age header and match the signed manifest.
 *
 * Disabled unless MODULA_OFFHOST_BACKUP_ENABLED=1. Destination (no secrets in
 * the URI; SSH keys/known_hosts live in the operator's ssh config outside Git;
 * S3 credentials live in operator env vars only — see greenfield-v1-s3.mjs):
 *   MODULA_OFFHOST_BACKUP_TARGET=file:///mnt/offhost/greenfield-v1      (mounted disk / NFS)
 *   MODULA_OFFHOST_BACKUP_TARGET=ssh://backup@host.example/srv/modula   (rsync over ssh, BatchMode)
 *   MODULA_OFFHOST_BACKUP_TARGET=s3://<bucket>/<prefix>                 (any S3-compatible store)
 *
 * Commands:
 *   push   --backup-dir <set> [--dry-run]   copy set, receipt written last (commit marker)
 *   pull   --set <id> --to <dir>            fetch into an empty isolated dir and verify
 *   list                                    committed set ids at the destination
 *   check  --backup-dir <set>               local pre-flight only (what push validates)
 *   probe                                   enrolment check: endpoint + bucket access (s3: only)
 *   prune  [--apply]                        retention over committed sets (s3: only; dry-run by default)
 */
import {Buffer} from 'node:buffer'
import {createHash, createHmac, timingSafeEqual} from 'node:crypto'
import {closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, relative, resolve, sep} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createS3Client, s3ConfigFromEnv} from './greenfield-v1-s3.mjs'

export const AGE_MAGIC = 'age-encryption.org/v1\n'
export const RECEIPT_FORMAT = 'modula.greenfield.offhost-receipt.v1'
const SET_ID = /^gbv1-recovery-\d{8}T\d{9}Z$/
const META_FILES = new Set(['manifest.json', 'manifest.hmac', 'checksums.sha256'])
const S3_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const IP_LIKE = /^\d+\.\d+\.\d+\.\d+$/
const PATH_CHARSET = /^[A-Za-z0-9._/-]+$/
const RETENTION_DEFAULTS = {daily: 14, weekly: 8, monthly: 12}

export function parseTarget(value) {
  if (!value) fail('MODULA_OFFHOST_BACKUP_TARGET is required when off-host backup is enabled')
  const url = new URL(value)
  if (url.password || url.search || url.hash) fail('off-host target must not embed credentials, query or fragment')
  if (url.protocol === 's3:') {
    if (!value.startsWith('s3://')) fail('s3 target must be s3://<bucket>/<prefix>')
    if (url.username) fail('s3 target must not embed credentials')
    const authority = value.slice('s3://'.length).split('/')[0]
    if (authority.includes(':')) fail('s3 target must not include a port (use MODULA_OFFHOST_S3_ENDPOINT)')
    const bucket = authority
    // new URL() lowercases the host, so an uppercase bucket would pass a
    // post-parse check silently — compare against the raw authority instead.
    if (bucket !== url.hostname || !S3_BUCKET.test(bucket) || bucket.includes('..') || IP_LIKE.test(bucket)) fail('s3 bucket must be DNS-compatible (lowercase letters, digits, hyphen, dot; 3-63 chars; not IP-like)')
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, '')
    if (!path.startsWith('/') || ['/', '/root', '/var', '/tmp', '/home', '/srv', '/mnt'].includes(path)) fail('off-host target path must be a dedicated absolute directory')
    if (!PATH_CHARSET.test(path)) fail('s3 target prefix contains unsupported characters')
    const prefix = path.slice(1)
    return {kind: 's3', bucket, prefix, display: `s3://${bucket}/${prefix}`}
  }
  const path = decodeURIComponent(url.pathname).replace(/\/+$/, '')
  if (!path.startsWith('/') || ['/', '/root', '/var', '/tmp', '/home', '/srv', '/mnt'].includes(path)) fail('off-host target path must be a dedicated absolute directory')
  if (url.protocol === 'file:') {
    if (url.host) fail('file:// target must be local (file:///path)')
    return {kind: 'file', path, display: `file://${path}`}
  }
  if (url.protocol === 'ssh:') {
    if (!url.hostname || !/^[A-Za-z0-9._-]+$/.test(url.hostname)) fail('ssh target host is invalid')
    if (url.username && !/^[a-z_][a-z0-9_-]{0,31}$/.test(url.username)) fail('ssh target user is invalid')
    if (!PATH_CHARSET.test(path)) fail('ssh target path contains unsupported characters')
    const host = `${url.username ? `${url.username}@` : ''}${url.hostname}`
    return {kind: 'ssh', host, port: url.port || '', path, display: `ssh://${host}${url.port ? `:${url.port}` : ''}${path}`}
  }
  fail(`unsupported off-host target scheme: ${url.protocol}`)
}

/**
 * Validate a local set: HMAC-verified manifest, digests, age headers, no stray files.
 * Fails closed: without MODULA_RECOVERY_SIGNING_KEY nothing is pushed or accepted, because an
 * unverified manifest would let a substituted set (or stray files it declares) through. There is
 * deliberately no opt-out; tests pass an ephemeral key.
 */
function requireSigningKey(signingKey) {
  if (typeof signingKey !== 'string' || !signingKey) fail('MODULA_RECOVERY_SIGNING_KEY is required: refusing a recovery set whose manifest signature cannot be verified')
  return signingKey
}

export function inspectSet(backupDir, {signingKey = process.env.MODULA_RECOVERY_SIGNING_KEY} = {}) {
  requireSigningKey(signingKey)
  const dir = resolve(backupDir)
  const setId = basename(dir)
  if (!SET_ID.test(setId)) fail(`not a recovery set directory: ${setId}`)
  for (const name of META_FILES) if (!isFile(join(dir, name))) fail(`recovery set is missing ${name}`)
  const encoded = readFileSync(join(dir, 'manifest.json'))
  const manifest = JSON.parse(encoded.toString('utf8'))
  if (manifest.format !== 'modula.greenfield.recovery.v1' || manifest.backupSetId !== setId || !Array.isArray(manifest.payloads)) fail('unsupported or mismatched recovery manifest')
  if (manifest.encryption?.algorithm !== 'age') fail('recovery set is not age-encrypted')
  const expected = createHmac('sha256', signingKey).update(encoded).digest()
  const provided = Buffer.from(readFileSync(join(dir, 'manifest.hmac'), 'utf8').trim(), 'hex')
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) fail('recovery manifest signature invalid')
  const signature = 'valid'
  const declared = new Map(manifest.payloads.map(payload => [payload.file, payload]))
  const files = listFiles(dir)
  for (const file of files) {
    if (META_FILES.has(file)) continue
    const payload = declared.get(file)
    if (!payload) fail(`file not declared by the signed manifest: ${file}`)
    if (!file.startsWith('payloads/') || !file.endsWith('.age')) fail(`payload is not an .age file: ${file}`)
    if (readHead(join(dir, file), AGE_MAGIC.length) !== AGE_MAGIC) fail(`payload is not age ciphertext: ${file}`)
    if (sha256File(join(dir, file)) !== payload.sha256) fail(`payload checksum mismatch: ${file}`)
  }
  for (const file of declared.keys()) if (!files.includes(file)) fail(`declared payload missing: ${file}`)
  const entries = files.map(file => ({file, sha256: sha256File(join(dir, file)), byteLength: statSync(join(dir, file)).size}))
  return {setId, manifest, signature, entries}
}

export async function push(backupDir, target, {dryRun = false, now = new Date(), signingKey, env = process.env} = {}) {
  const set = inspectSet(backupDir, {signingKey})
  const receipt = {
    format: RECEIPT_FORMAT, backupSetId: set.setId, sourceRevision: set.manifest.sourceRevision,
    manifestCreatedAt: set.manifest.createdAt, pushedAt: now.toISOString(), target: target.display,
    manifestSignature: set.signature, files: set.entries,
  }
  const plan = {ok: true, operation: 'push', dryRun, backupSetId: set.setId, target: target.display, fileCount: set.entries.length, bytes: set.entries.reduce((sum, entry) => sum + entry.byteLength, 0)}
  if (dryRun) return {...plan, commands: target.kind === 'ssh' ? sshPushCommands(resolve(backupDir), target, set.setId) : undefined}
  if (target.kind === 'file') pushFile(resolve(backupDir), target, set, receipt)
  else if (target.kind === 's3') await pushS3(resolve(backupDir), target, set, receipt, env)
  else pushSsh(resolve(backupDir), target, set, receipt)
  return plan
}

/**
 * S3 push: same object layout as the file:// target (<prefix>/<setId>/…
 * + <prefix>/<setId>.receipt.json) and the same write verification as
 * pushFile — each object is fetched back and SHA-256-compared before the
 * receipt is written last. S3 has no rename, so objects go straight to
 * their final keys; a failed push leaves receipt-less orphans that are
 * re-runnable (receipt absent ⇒ not committed) and never auto-deleted.
 */
async function pushS3(source, target, set, receipt, env) {
  const client = createS3Client(s3ConfigFromEnv(env))
  const receiptKey = `${target.prefix}/${set.setId}.receipt.json`
  if (await client.headObject(target.bucket, receiptKey)) fail(`off-host copy already committed: ${set.setId}`)
  for (const entry of set.entries) {
    const key = `${target.prefix}/${set.setId}/${entry.file}`
    await client.putObject(target.bucket, key, readFileSync(join(source, entry.file)))
    const back = await client.getObject(target.bucket, key)
    if (createHash('sha256').update(back).digest('hex') !== entry.sha256) fail(`off-host write verification failed: ${entry.file}`)
  }
  await client.putObject(target.bucket, receiptKey, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8'))
}

export async function pull(setId, destination, target, {signingKey = process.env.MODULA_RECOVERY_SIGNING_KEY, env = process.env} = {}) {
  requireSigningKey(signingKey) // before anything is fetched: an unverifiable copy is never staged
  if (!SET_ID.test(setId)) fail('invalid set id')
  const into = resolve(destination)
  if (existsSync(into) && readdirSync(into).length) fail('pull destination must be empty')
  mkdirSync(into, {recursive: true, mode: 0o700})
  const local = join(into, setId)
  if (target.kind === 'file') {
    const remote = join(target.path, setId)
    if (!isFile(join(target.path, `${setId}.receipt.json`))) fail(`no committed off-host copy for ${setId}`)
    copyTree(remote, local)
    copyFileSync(join(target.path, `${setId}.receipt.json`), join(into, `${setId}.receipt.json`))
  } else if (target.kind === 's3') {
    await pullS3(setId, into, local, target, env)
  } else {
    run('rsync', [...rsyncBase(target), `${target.host}:${target.path}/${setId}.receipt.json`, `${into}/`])
    run('rsync', [...rsyncBase(target), `${target.host}:${target.path}/${setId}/`, `${local}/`])
  }
  const receipt = JSON.parse(readFileSync(join(into, `${setId}.receipt.json`), 'utf8'))
  if (receipt.format !== RECEIPT_FORMAT || receipt.backupSetId !== setId) fail('off-host receipt invalid')
  const set = inspectSet(local, {signingKey})
  const want = new Map(receipt.files.map(entry => [entry.file, entry.sha256]))
  if (want.size !== set.entries.length) fail('off-host copy file count differs from receipt')
  for (const entry of set.entries) if (want.get(entry.file) !== entry.sha256) fail(`off-host copy differs from receipt: ${entry.file}`)
  return {ok: true, operation: 'pull', backupSetId: setId, backupDir: local, fileCount: set.entries.length, manifestSignature: set.signature}
}

async function pullS3(setId, into, local, target, env) {
  const client = createS3Client(s3ConfigFromEnv(env))
  const receiptKey = `${target.prefix}/${setId}.receipt.json`
  if (!await client.headObject(target.bucket, receiptKey)) fail(`no committed off-host copy for ${setId}`)
  const receipt = JSON.parse((await client.getObject(target.bucket, receiptKey)).toString('utf8'))
  if (receipt.format !== RECEIPT_FORMAT || receipt.backupSetId !== setId) fail('off-host receipt invalid')
  mkdirSync(local, {recursive: true, mode: 0o700})
  for (const entry of receipt.files) {
    const object = await client.getObject(target.bucket, `${target.prefix}/${setId}/${entry.file}`)
    const path = join(local, entry.file)
    mkdirSync(dirname(path), {recursive: true, mode: 0o700})
    writeFileSync(path, object, {mode: 0o600})
  }
  writeFileSync(join(into, `${setId}.receipt.json`), `${JSON.stringify(receipt, null, 2)}\n`, {mode: 0o600})
}

export async function list(target, {env = process.env} = {}) {
  if (target.kind === 'file') {
    if (!existsSync(target.path)) return []
    return readdirSync(target.path).filter(name => name.endsWith('.receipt.json')).map(name => name.slice(0, -'.receipt.json'.length)).filter(id => SET_ID.test(id)).sort()
  }
  if (target.kind === 's3') {
    const client = createS3Client(s3ConfigFromEnv(env))
    const keys = await client.listObjects(target.bucket, `${target.prefix}/`)
    return keys.filter(key => key.endsWith('.receipt.json')).map(key => key.slice(target.prefix.length + 1, -'.receipt.json'.length)).filter(id => SET_ID.test(id)).sort()
  }
  const out = run('ssh', [...sshOptions(target), target.host, 'ls', '-1', '--', target.path])
  return out.split('\n').filter(name => name.endsWith('.receipt.json')).map(name => name.slice(0, -'.receipt.json'.length)).filter(id => SET_ID.test(id)).sort()
}

/** Enrolment check (s3: only): endpoint reachability + bucket access. */
export async function probe(target, {env = process.env} = {}) {
  if (target.kind !== 's3') fail('probe is supported only for s3: targets')
  const client = createS3Client(s3ConfigFromEnv(env))
  const result = await client.probe(target.bucket, target.prefix)
  return {ok: true, operation: 'probe', ...result}
}

export function retentionCounts(env = process.env) {
  const counts = {}
  for (const [name, fallback] of [['daily', RETENTION_DEFAULTS.daily], ['weekly', RETENTION_DEFAULTS.weekly], ['monthly', RETENTION_DEFAULTS.monthly]]) {
    const raw = env[`MODULA_OFFHOST_RETENTION_${name.toUpperCase()}`]
    if (raw === undefined || raw === '') { counts[name] = fallback; continue }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 0) fail(`MODULA_OFFHOST_RETENTION_${name.toUpperCase()} must be a non-negative integer`)
    counts[name] = value
  }
  return counts
}

/**
 * Retention over committed S3 sets, mirroring local retention
 * (greenfield-v1-retention.mjs): newest N daily + weekly + monthly
 * buckets keyed on each receipt's manifestCreatedAt. Deliberately NOT
 * wired into the daily backup run — a separate, explicit operator step.
 *
 * Safety: committed sets only (a set counts only if a valid receipt
 * exists); the newest set is never pruned; sets without a receipt are
 * reported as orphans and never deleted; any unreadable or invalid
 * receipt fails the whole prune closed with nothing deleted. Dry-run by
 * default; --apply deletes a set's objects first and its receipt last,
 * so a crash mid-prune never leaves a receipt pointing at a deleted set.
 */
export async function prune(target, {apply = false, env = process.env} = {}) {
  if (target.kind !== 's3') fail('prune is supported only for s3: targets')
  const client = createS3Client(s3ConfigFromEnv(env))
  const counts = retentionCounts(env)
  const keys = await client.listObjects(target.bucket, `${target.prefix}/`)
  const receipts = new Map()
  const orphans = []
  const bySet = new Map()
  for (const key of keys) {
    const rest = key.slice(target.prefix.length + 1)
    const receiptMatch = rest.match(/^(.+)\.receipt\.json$/)
    if (receiptMatch && SET_ID.test(receiptMatch[1])) { receipts.set(receiptMatch[1], key); continue }
    const setMatch = rest.match(/^([^/]+)\//)
    if (setMatch && SET_ID.test(setMatch[1])) {
      if (!bySet.has(setMatch[1])) bySet.set(setMatch[1], [])
      bySet.get(setMatch[1]).push(key)
      continue
    }
    orphans.push(key)
  }
  const sets = []
  for (const [setId, receiptKey] of [...receipts.entries()].sort()) {
    let receipt
    try {
      receipt = JSON.parse((await client.getObject(target.bucket, receiptKey)).toString('utf8'))
    } catch {
      fail(`off-host receipt unreadable, refusing to prune: ${setId}`)
    }
    if (receipt.format !== RECEIPT_FORMAT || receipt.backupSetId !== setId || typeof receipt.manifestCreatedAt !== 'string' || Number.isNaN(Date.parse(receipt.manifestCreatedAt))) fail(`off-host receipt invalid, refusing to prune: ${setId}`)
    sets.push({setId, createdAt: new Date(receipt.manifestCreatedAt), receiptKey, objects: bySet.get(setId) ?? []})
  }
  for (const [setId, objects] of bySet) if (!receipts.has(setId)) orphans.push(...objects)
  sets.sort((a, b) => b.createdAt - a.createdAt)
  const keep = new Set()
  for (const value of sets.slice(0, counts.daily)) keep.add(value.setId)
  keepBuckets(sets.slice(counts.daily), counts.weekly, value => isoWeek(value.createdAt), keep)
  keepBuckets(sets.slice(counts.daily), counts.monthly, value => value.createdAt.toISOString().slice(0, 7), keep)
  if (sets.length) keep.add(sets[0].setId) // the newest set is never pruned
  const remove = sets.filter(value => !keep.has(value.setId))
  if (apply) {
    for (const value of remove) {
      if (value.objects.length) await client.deleteObjects(target.bucket, value.objects)
      await client.deleteObject(target.bucket, value.receiptKey)
    }
  }
  return {ok: true, operation: 'prune', mode: apply ? 'apply' : 'dry-run', target: target.display, counts, total: sets.length, kept: sets.filter(value => keep.has(value.setId)).map(value => value.setId).sort(), removed: remove.map(value => value.setId).sort(), orphans: orphans.sort()}
}

function keepBuckets(values, max, keyFor, keep) {
  const used = new Set()
  for (const value of values) {
    const key = keyFor(value)
    if (used.has(key) || used.size >= max) continue
    used.add(key)
    keep.add(value.setId)
  }
}

function isoWeek(date) {
  const value = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  value.setUTCDate(value.getUTCDate() + 4 - (value.getUTCDay() || 7))
  const yearStart = new Date(Date.UTC(value.getUTCFullYear(), 0, 1))
  return `${value.getUTCFullYear()}-W${String(Math.ceil((((value - yearStart) / 86400000) + 1) / 7)).padStart(2, '0')}`
}

function pushFile(source, target, set, receipt) {
  mkdirSync(target.path, {recursive: true, mode: 0o700})
  const final = join(target.path, set.setId)
  const partial = join(target.path, `.${set.setId}.partial`)
  const receiptPath = join(target.path, `${set.setId}.receipt.json`)
  if (existsSync(receiptPath)) fail(`off-host copy already committed: ${set.setId}`)
  rmSync(partial, {recursive: true, force: true})
  rmSync(final, {recursive: true, force: true})
  copyTree(source, partial)
  for (const entry of set.entries) if (sha256File(join(partial, entry.file)) !== entry.sha256) fail(`off-host write verification failed: ${entry.file}`)
  renameSync(partial, final)
  writeFileSync(`${receiptPath}.partial`, `${JSON.stringify(receipt, null, 2)}\n`, {mode: 0o600})
  renameSync(`${receiptPath}.partial`, receiptPath)
}

export function sshPushCommands(source, target, setId) {
  return [
    ['ssh', [...sshOptions(target), target.host, 'mkdir', '-p', '-m', '700', '--', target.path]],
    ['rsync', [...rsyncBase(target), '--chmod=D700,F600', `${source}/`, `${target.host}:${target.path}/${setId}/`]],
    ['rsync', [...rsyncBase(target), '--checksum', '--dry-run', '--itemize-changes', `${source}/`, `${target.host}:${target.path}/${setId}/`]],
    ['rsync', [...rsyncBase(target), '--chmod=F600', '<receipt>', `${target.host}:${target.path}/${setId}.receipt.json`]],
  ]
}

function pushSsh(source, target, set, receipt) {
  const commands = sshPushCommands(source, target, set.setId)
  run(...commands[0])
  run(...commands[1])
  const drift = run(...commands[2]).trim()
  if (drift) fail('off-host copy differs after transfer')
  const staging = join(dirname(source), `.${set.setId}.receipt.json`)
  writeFileSync(staging, `${JSON.stringify(receipt, null, 2)}\n`, {mode: 0o600})
  try {
    run(commands[3][0], commands[3][1].map(value => value === '<receipt>' ? staging : value))
  } finally {
    rmSync(staging, {force: true})
  }
}

function sshOptions(target) {
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', ...(target.port ? ['-p', target.port] : [])]
}
function rsyncBase(target) {
  return ['--archive', '--protect-args', '-e', ['ssh', ...sshOptions(target)].join(' ')]
}

function copyTree(source, destination) {
  mkdirSync(destination, {recursive: true, mode: 0o700})
  for (const name of readdirSync(source)) {
    const from = join(source, name)
    const to = join(destination, name)
    const info = lstatSync(from)
    if (info.isSymbolicLink()) fail(`refusing symlink in recovery set: ${name}`)
    if (info.isDirectory()) copyTree(from, to)
    else copyFileSync(from, to)
  }
}

function listFiles(root) {
  const out = []
  ;(function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const info = lstatSync(path)
      if (info.isSymbolicLink()) fail(`refusing symlink in recovery set: ${relative(root, path)}`)
      if (info.isDirectory()) walk(path)
      else out.push(relative(root, path).split(sep).join('/'))
    }
  })(root)
  return out
}

function readHead(path, length) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const count = readSync(fd, buffer, 0, length, 0)
    return buffer.subarray(0, count).toString('utf8')
  } finally {
    closeSync(fd)
  }
}
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}
function isFile(path) {
  return existsSync(path) && statSync(path).isFile()
}
function run(command, args) {
  const result = spawnSync(command, args, {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024})
  if (result.status !== 0) fail(`${command} failed: ${String(result.stderr || result.error?.message || '').slice(0, 600).trim()}`)
  return result.stdout
}
function fail(message) {
  throw new Error(message)
}

function argsOf(values) {
  const out = {}
  for (let index = 0; index < values.length; index += 1) {
    const key = values[index]
    if (key === '--dry-run') { out['dry-run'] = true; continue }
    if (key === '--apply') { out.apply = true; continue }
    if (!key.startsWith('--') || values[index + 1] === undefined) usage()
    out[key.slice(2)] = values[index + 1]
    index += 1
  }
  return out
}
function usage() {
  console.error('usage: greenfield-v1-offhost.mjs <push --backup-dir <set> [--dry-run] | pull --set <id> --to <dir> | list | check --backup-dir <set> | probe | prune [--apply]>')
  process.exit(2)
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const args = argsOf(rest)
  if (command === 'check') {
    const set = inspectSet(args['backup-dir'] ?? usage())
    console.log(JSON.stringify({ok: true, operation: 'check', backupSetId: set.setId, fileCount: set.entries.length, manifestSignature: set.signature}))
    return
  }
  if (process.env.MODULA_OFFHOST_BACKUP_ENABLED !== '1') {
    console.log(JSON.stringify({ok: true, operation: command ?? 'none', skipped: 'MODULA_OFFHOST_BACKUP_ENABLED is not 1'}))
    return
  }
  const target = parseTarget(process.env.MODULA_OFFHOST_BACKUP_TARGET)
  if (command === 'push') console.log(JSON.stringify(await push(args['backup-dir'] ?? usage(), target, {dryRun: Boolean(args['dry-run'])})))
  else if (command === 'pull') console.log(JSON.stringify(await pull(args.set ?? usage(), args.to ?? usage(), target)))
  else if (command === 'list') console.log(JSON.stringify({ok: true, operation: 'list', target: target.display, sets: await list(target)}))
  else if (command === 'probe') console.log(JSON.stringify(await probe(target)))
  else if (command === 'prune') console.log(JSON.stringify(await prune(target, {apply: Boolean(args.apply)})))
  else usage()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(JSON.stringify({ok: false, error: error instanceof Error ? error.message : String(error)}))
    process.exit(1)
  }
}
