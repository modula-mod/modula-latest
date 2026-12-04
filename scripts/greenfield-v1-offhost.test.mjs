#!/usr/bin/env node
// GF-OPS-02 tests for ops/backup/greenfield-v1-offhost.mjs against a local fake remote (no age, no DB, no network).
import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {AGE_MAGIC, inspectSet, list, parseTarget, probe, prune, pull, push, sshPushCommands} from '../ops/backup/greenfield-v1-offhost.mjs'
import {buildS3Url, s3ConfigFromEnv} from '../ops/backup/greenfield-v1-s3.mjs'

const tool = 'ops/backup/greenfield-v1-offhost.mjs'
const key = randomBytes(32).toString('base64url')
const SET = 'gbv1-recovery-20261113T120000000Z'
const FAKE_S3_ACCESS = 'test-access-key-id'
const FAKE_S3_SECRET = 'test-secret-access-key'

function fixture({payloadBody = AGE_MAGIC + 'ciphertext-bytes', extra, setId = SET, createdAt = '2026-11-13T12:00:00.000Z'} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gf-ops-02-'))
  const dir = join(root, 'local', setId)
  mkdirSync(join(dir, 'payloads'), {recursive: true})
  const files = {'payloads/database-greenfield-core.dump.age': payloadBody, 'payloads/assets-greenfield-media.tar.gz.age': AGE_MAGIC + 'asset-ciphertext'}
  const payloads = Object.entries(files).map(([file, body]) => {
    writeFileSync(join(dir, file), body)
    return {id: file.includes('database') ? 'greenfield-core' : 'greenfield-media', kind: file.includes('database') ? 'DATABASE' : 'ASSETS', file, sha256: createHash('sha256').update(body).digest('hex')}
  })
  const manifest = `${JSON.stringify({format: 'modula.greenfield.recovery.v1', backupSetId: setId, createdAt, sourceRevision: 'a'.repeat(40), encryption: {algorithm: 'age'}, payloads}, null, 2)}\n`
  writeFileSync(join(dir, 'manifest.json'), manifest)
  writeFileSync(join(dir, 'manifest.hmac'), `${createHmac('sha256', key).update(manifest).digest('hex')}\n`)
  writeFileSync(join(dir, 'checksums.sha256'), payloads.map(p => `${p.sha256}  ${p.file}`).join('\n') + '\n')
  if (extra) writeFileSync(join(dir, extra), 'plaintext')
  const remote = join(root, 'offhost', 'greenfield-v1')
  return {root, dir, remote, setId, target: parseTarget(`file://${remote}`), cleanup: () => rmSync(root, {recursive: true, force: true})}
}

test('disabled by default: CLI does nothing without MODULA_OFFHOST_BACKUP_ENABLED=1', () => {
  const f = fixture()
  try {
    const env = {...process.env, MODULA_OFFHOST_BACKUP_TARGET: `file://${f.remote}`}
    delete env.MODULA_OFFHOST_BACKUP_ENABLED
    const result = spawnSync(process.execPath, [tool, 'push', '--backup-dir', f.dir], {env, encoding: 'utf8'})
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /"skipped":"MODULA_OFFHOST_BACKUP_ENABLED is not 1"/)
    assert.equal(existsSync(f.remote), false)
  } finally { f.cleanup() }
})

test('target parsing rejects embedded credentials, unsupported schemes and broad paths', () => {
  assert.throws(() => parseTarget('ssh://u:secret@host/srv/modula/gf'), /must not embed credentials/)
  assert.throws(() => parseTarget('https://host/srv/modula/gf'), /unsupported off-host target scheme/)
  assert.throws(() => parseTarget('file:///tmp'), /dedicated absolute directory/)
  assert.throws(() => parseTarget('file://remote/x/y'), /must be local/)
  assert.throws(() => parseTarget(''), /required/)
  assert.deepEqual(parseTarget('ssh://backup@offhost.example:2222/srv/modula/greenfield-v1'), {kind: 'ssh', host: 'backup@offhost.example', port: '2222', path: '/srv/modula/greenfield-v1', display: 'ssh://backup@offhost.example:2222/srv/modula/greenfield-v1'})
})

test('dry-run validates but writes nothing; push commits receipt last; pull verifies', async () => {
  const f = fixture()
  try {
    const plan = await push(f.dir, f.target, {dryRun: true, signingKey: key})
    assert.equal(plan.dryRun, true)
    assert.equal(plan.fileCount, 5)
    assert.equal(existsSync(f.remote), false)
    const pushed = await push(f.dir, f.target, {signingKey: key})
    assert.equal(pushed.ok, true)
    assert.deepEqual(readdirSync(f.remote).sort(), [SET, `${SET}.receipt.json`])
    const receipt = JSON.parse(readFileSync(join(f.remote, `${SET}.receipt.json`), 'utf8'))
    assert.equal(receipt.manifestSignature, 'valid')
    assert.equal(receipt.files.length, 5)
    assert.deepEqual(await list(f.target), [SET])
    await assert.rejects(push(f.dir, f.target, {signingKey: key}), /already committed/)
    rmSync(f.dir, {recursive: true})
    const restoreStage = join(f.root, 'restore-drill-stage')
    const pulled = await pull(SET, restoreStage, f.target, {signingKey: key})
    assert.equal(pulled.ok, true)
    assert.equal(pulled.manifestSignature, 'valid')
    await assert.rejects(pull(SET, restoreStage, f.target, {signingKey: key}), /must be empty/)
  } finally { f.cleanup() }
})

test('tampered off-host ciphertext is rejected on pull', async () => {
  const f = fixture()
  try {
    await push(f.dir, f.target, {signingKey: key})
    writeFileSync(join(f.remote, SET, 'payloads/database-greenfield-core.dump.age'), AGE_MAGIC + 'tampered')
    await assert.rejects(pull(SET, join(f.root, 'restore-a'), f.target, {signingKey: key}), /payload checksum mismatch/)
  } finally { f.cleanup() }
})

test('uncommitted (no receipt) off-host copy is not pullable', async () => {
  const f = fixture()
  try {
    await push(f.dir, f.target, {signingKey: key})
    rmSync(join(f.remote, `${SET}.receipt.json`))
    assert.deepEqual(await list(f.target), [])
    await assert.rejects(pull(SET, join(f.root, 'restore-b'), f.target, {signingKey: key}), /no committed off-host copy/)
  } finally { f.cleanup() }
})

test('refuses plaintext payloads, undeclared files and bad signatures', async () => {
  const plain = fixture({payloadBody: 'PGDMP plaintext dump'})
  try { await assert.rejects(push(plain.dir, plain.target, {signingKey: key}), /not age ciphertext/) } finally { plain.cleanup() }
  const stray = fixture({extra: 'payloads/notes.txt'})
  try { await assert.rejects(push(stray.dir, stray.target, {signingKey: key}), /not declared by the signed manifest/) } finally { stray.cleanup() }
  const forged = fixture()
  try { await assert.rejects(push(forged.dir, forged.target, {signingKey: randomBytes(32).toString('base64url')}), /signature invalid/) } finally { forged.cleanup() }
})

test('fails closed without a signing key: no unverified manifest is inspected, pushed or pulled', async () => {
  const f = fixture()
  const saved = process.env.MODULA_RECOVERY_SIGNING_KEY
  delete process.env.MODULA_RECOVERY_SIGNING_KEY
  try {
    const refused = /MODULA_RECOVERY_SIGNING_KEY is required: refusing a recovery set whose manifest signature cannot be verified/
    for (const signingKey of [undefined, '', null, 0]) assert.throws(() => inspectSet(f.dir, {signingKey}), refused, String(signingKey))
    assert.throws(() => inspectSet(f.dir), refused)
    await assert.rejects(push(f.dir, f.target), refused)
    await assert.rejects(push(f.dir, f.target, {dryRun: true}), refused)
    assert.equal(existsSync(f.remote), false)
    await push(f.dir, f.target, {signingKey: key})
    await assert.rejects(pull(SET, join(f.root, 'restore-nokey'), f.target), refused)
    assert.equal(existsSync(join(f.root, 'restore-nokey')), false, 'nothing staged without a key')
    const env = {...process.env, MODULA_OFFHOST_BACKUP_ENABLED: '1', MODULA_OFFHOST_BACKUP_TARGET: `file://${f.remote}`}
    delete env.MODULA_RECOVERY_SIGNING_KEY
    for (const args of [['check', '--backup-dir', f.dir], ['pull', '--set', SET, '--to', join(f.root, 'restore-cli')]]) {
      const result = spawnSync(process.execPath, [tool, ...args], {env, encoding: 'utf8'})
      assert.equal(result.status, 1, args[0])
      assert.match(result.stderr, refused, args[0])
    }
    assert.equal(existsSync(join(f.root, 'restore-cli')), false, 'CLI pull staged nothing without a key')
    assert.equal(inspectSet(f.dir, {signingKey: key}).signature, 'valid')
  } finally {
    if (saved === undefined) delete process.env.MODULA_RECOVERY_SIGNING_KEY
    else process.env.MODULA_RECOVERY_SIGNING_KEY = saved
    f.cleanup()
  }
})

test('ssh transport is non-interactive, host-key pinned and credential-free', () => {
  const commands = sshPushCommands('/var/backups/modula/greenfield-v1/' + SET, parseTarget('ssh://backup@offhost.example/srv/modula/greenfield-v1'), SET)
  const flat = commands.map(([cmd, argv]) => [cmd, ...argv].join(' ')).join('\n')
  assert.match(flat, /BatchMode=yes/)
  assert.match(flat, /StrictHostKeyChecking=yes/)
  assert.match(flat, /--checksum --dry-run --itemize-changes/)
  assert.doesNotMatch(flat, /password|secret|AGE-SECRET-KEY/i)
  assert.equal(commands.at(-1)[1].at(-1), `backup@offhost.example:/srv/modula/greenfield-v1/${SET}.receipt.json`)
})

// Forge review of #175: last-success.json must be written after the off-host outcome is known.
test('backup markers: off-host outcome first, last-success.json last, REQUIRED keeps the previous success marker', async () => {
  const {commitBackupRun} = await import('../ops/backup/greenfield-v1-backup-markers.mjs')
  const root = mkdtempSync(join(tmpdir(), 'gf-ops-02-markers-'))
  const read = name => JSON.parse(readFileSync(join(root, name), 'utf8'))
  const previous = {format: 'modula.greenfield.backup-success.v1', completedAt: '2026-11-12T00:00:00.000Z', sourceRevision: 'p'.repeat(40), backupSetId: 'gbv1-recovery-20261112T000000000Z'}
  const marker = {format: 'modula.greenfield.backup-success.v1', completedAt: '2026-11-13T12:00:00.000Z', sourceRevision: 'a'.repeat(40), backupSetId: SET, backupDir: `/x/${SET}`, payloadCount: 2}
  const reset = () => { for (const name of readdirSync(root)) rmSync(join(root, name)); writeFileSync(join(root, 'last-success.json'), JSON.stringify(previous)) }
  const seenAtPush = []
  const ok = () => { seenAtPush.push(read('last-success.json').backupSetId); return {ok: true, report: {backupSetId: SET, target: 'file:///off/gf', fileCount: 4}} }
  const broken = () => { seenAtPush.push(read('last-success.json').backupSetId); return {ok: false, error: 'rsync failed postgres://user:pw@db/x'} }
  const redact = value => String(value).replaceAll(/postgres:\/\/\S+/g, '[redacted-database-url]')
  try {
    reset()
    let calls = 0
    const disabled = commitBackupRun({outputRoot: root, marker, backupDir: marker.backupDir, env: {}, pushOffHost: () => { calls += 1 }, redact})
    assert.equal(calls, 0)
    assert.deepEqual(disabled.offhost, {status: 'disabled'})
    assert.deepEqual(read('last-success.json'), {...marker, offhost: {status: 'disabled'}})
    assert.deepEqual(readdirSync(root).sort(), ['last-success.json'])

    reset()
    const copied = commitBackupRun({outputRoot: root, marker, backupDir: marker.backupDir, env: {MODULA_OFFHOST_BACKUP_ENABLED: '1'}, pushOffHost: ok, redact})
    assert.equal(seenAtPush.at(-1), previous.backupSetId, 'last-success.json must not be updated before the off-host copy finished')
    assert.equal(copied.offhost.status, 'copied')
    assert.equal(read('last-success.json').backupSetId, SET)
    assert.equal(read('last-offhost-success.json').backupSetId, SET)

    reset()
    const failed = commitBackupRun({outputRoot: root, marker, backupDir: marker.backupDir, env: {MODULA_OFFHOST_BACKUP_ENABLED: '1'}, pushOffHost: broken, redact})
    assert.equal(seenAtPush.at(-1), previous.backupSetId)
    assert.equal(failed.offhost.status, 'failed')
    assert.equal(read('last-success.json').offhost.status, 'failed', 'optional off-host: local success is recorded with the failure visible')
    assert.equal(read('last-offhost-failure.json').error, 'rsync failed [redacted-database-url]')

    reset()
    assert.throws(() => commitBackupRun({outputRoot: root, marker, backupDir: marker.backupDir, env: {MODULA_OFFHOST_BACKUP_ENABLED: '1', MODULA_OFFHOST_BACKUP_REQUIRED: '1'}, pushOffHost: broken, redact}), /MODULA_OFFHOST_BACKUP_REQUIRED=1; last-success.json not updated/)
    assert.deepEqual(read('last-success.json'), previous, 'required off-host failure must leave the previous success marker untouched')
    assert.equal(read('last-offhost-failure.json').backupSetId, SET)
    assert.deepEqual(readdirSync(root).filter(name => name.endsWith('.tmp')), [], 'no temp marker left behind')
  } finally { rmSync(root, {recursive: true, force: true}) }
  const wrapper = readFileSync('ops/backup/greenfield-v1-backup.mjs', 'utf8')
  assert.ok(!wrapper.includes("'last-success.json'"), 'the backup wrapper must not write last-success.json itself')
  assert.ok(wrapper.includes('commitBackupRun({'), 'the backup wrapper commits markers through commitBackupRun')
})

// Forge review of #175: restore-drill staging used an unanchored substring check.
test('restore drill staging: resolved-path containment refuses traversal, prefix and symlink tricks', async () => {
  const {resolveDrillStaging} = await import('../ops/backup/greenfield-v1-drill-paths.mjs')
  const {symlinkSync} = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'gf-ops-02-paths-'))
  const root = join(base, 'restore-drill')
  mkdirSync(root)
  mkdirSync(join(base, 'outside'))
  symlinkSync(join(base, 'outside'), join(root, 'escape'))
  const outContained = /must be strictly inside MODULA_RESTORE_DRILL_ROOT/
  try {
    assert.equal(resolveDrillStaging(join(root, 'stage'), {root}), join(root, 'stage'))
    assert.equal(resolveDrillStaging(join(root, 'a', 'b', 'stage'), {root}), join(root, 'a', 'b', 'stage'), 'not-yet-created nested dir is fine')
    assert.equal(resolveDrillStaging(join(root, 'x', '..', 'stage'), {root}), join(root, 'stage'), 'normalised inside root is fine')
    assert.equal(resolveDrillStaging(join(root, '..foo'), {root}), join(root, '..foo'), 'a name that merely starts with .. is still inside')
    for (const bad of [
      root, // the root itself
      `${root}/`,
      join(root, '..'), // parent
      join(root, '..', 'outside', 'stage'), // traversal
      join(root, 'a', '..', '..', 'outside'), // deeper traversal
      `${root}-evil/stage`, // sibling prefix trick
      `${root}evil`, // bare prefix trick
      join(base, 'latest', 'stage'), // old regex accepted any path containing "test"
      join(base, 'drill-but-not-root'), // old regex accepted any path containing "drill"
      '/var/backups/modula/greenfield-v1/restore', // old regex accepted "restore" anywhere
      join(root, 'escape', 'stage'), // symlink inside root pointing outside
    ]) assert.throws(() => resolveDrillStaging(bad, {root}), outContained, bad)
    assert.throws(() => resolveDrillStaging('', {root}), /staging path is required/)
    assert.throws(() => resolveDrillStaging(join(root, 's'), {root: 'relative/restore-drill'}), /must be an absolute path/)
    for (const broad of ['/', '/tmp', '/var/lib/modula', '/var/backups/modula', '/root']) assert.throws(() => resolveDrillStaging(`${broad}/x/stage`, {root: broad}), /dedicated directory/, broad)
    assert.throws(() => resolveDrillStaging(join(base, 'latest', 's'), {root: join(base, 'latest')}), /must identify a restore drill directory/)
    assert.throws(() => resolveDrillStaging(join(root, 'stage'), {root, avoid: [join(root, 'stage', 'offhost')]}), /overlaps a protected path/)
    assert.throws(() => resolveDrillStaging(join(root, 'stage', 'deeper'), {root, avoid: [join(root, 'stage')]}), /overlaps a protected path/)
    assert.equal(resolveDrillStaging(join(root, 'stage'), {root, avoid: [join(base, 'outside'), `${root}-stage`]}), join(root, 'stage'))
  } finally { rmSync(base, {recursive: true, force: true}) }
  const drill = readFileSync('ops/backup/greenfield-v1-restore-drill.mjs', 'utf8')
  assert.ok(drill.includes('resolveDrillStaging(required(\'staging\')'), 'restore drill uses resolved-path containment')
  assert.ok(!/test\(staging\)/.test(drill), 'no substring test on the staging path remains')
})

// M0 (snapshot/restore + exact migration ledger baseline): the restore drill
// accepts a local set (--local-set) and a baseline revision (--source-revision).
// These are CLI-level checks only — no DB, no age, no network. The behaviour
// itself is proven by the M0 drill run, not by these tests.
test('restore drill --local-set/--source-revision: CLI validation fails fast', () => {
  const drill = 'ops/backup/greenfield-v1-restore-drill.mjs'
  const base = mkdtempSync(join(tmpdir(), 'gf-ops-02-drillcli-'))
  const root = join(base, 'restore-drill')
  mkdirSync(root)
  const staging = join(root, 'stage')
  const config = join(base, 'config.json')
  const targets = join(base, 'targets.json')
  writeFileSync(config, '{}\n')
  writeFileSync(targets, '{}\n')
  const env = {...process.env, MODULA_RESTORE_DRILL_ROOT: root}
  delete env.MODULA_RECOVERY_SIGNING_KEY
  const run = args => spawnSync(process.execPath, [drill, ...args], {env, encoding: 'utf8'})
  try {
    // Neither --set nor --local-set.
    let result = run(['--staging', staging, '--config', config, '--targets', targets])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /one of --set <id> or --local-set <dir> is required/)
    // Both --set and --local-set.
    result = run(['--set', SET, '--local-set', join(base, 'set'), '--staging', staging, '--config', config, '--targets', targets])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /--set and --local-set are mutually exclusive/)
    // Malformed --source-revision.
    result = run(['--local-set', join(base, 'set'), '--source-revision', 'not-a-sha', '--staging', staging, '--config', config, '--targets', targets])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /--source-revision must be an exact 40-character Git SHA/)
    // Nonexistent --local-set: validation passes, set inspection fails on the
    // missing dir (with a signing key present so the failure is the missing
    // dir, not the fail-closed key check).
    result = spawnSync(process.execPath, [drill, '--local-set', join(base, 'no-such-set'), '--staging', staging, '--config', config, '--targets', targets], {env: {...env, MODULA_RECOVERY_SIGNING_KEY: key}, encoding: 'utf8'})
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /not a recovery set directory/)
    assert.doesNotMatch(result.stdout, /one of --set|mutually exclusive|40-character Git SHA/)
  } finally { rmSync(base, {recursive: true, force: true}) }
})

test('restore drill --local-set: valid arguments reach set inspection (fail-closed without a signing key)', () => {
  const drill = 'ops/backup/greenfield-v1-restore-drill.mjs'
  const f = fixture()
  try {
    const base = mkdtempSync(join(tmpdir(), 'gf-ops-02-drilllocal-'))
    const root = join(base, 'restore-drill')
    mkdirSync(root)
    const staging = join(root, 'stage')
    const config = join(base, 'config.json')
    const targets = join(base, 'targets.json')
    writeFileSync(config, '{}\n')
    writeFileSync(targets, '{}\n')
    const env = {...process.env, MODULA_RESTORE_DRILL_ROOT: root}
    delete env.MODULA_RECOVERY_SIGNING_KEY
    const result = spawnSync(process.execPath, [drill, '--local-set', f.dir, '--staging', staging, '--config', config, '--targets', targets], {env, encoding: 'utf8'})
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /MODULA_RECOVERY_SIGNING_KEY is required/)
    assert.doesNotMatch(result.stdout, /one of --set|mutually exclusive|40-character Git SHA/)
    assert.equal(existsSync(staging), false, 'nothing staged without a signing key')
    rmSync(base, {recursive: true, force: true})
  } finally { f.cleanup() }
})

// Forge review of #175: the local drill hard-coded SENTINEL workspace paths.
test('local drill is parameterised with safe defaults and refuses non-loopback databases', () => {
  const script = 'docs/audits/GF-OPS-02/local-drill.sh'
  const text = readFileSync(script, 'utf8')
  assert.equal(spawnSync('bash', ['-n', script]).status, 0, 'drill parses')
  assert.ok(!/\/workspace\/|sentinel-gate-01|\/home\//.test(text), 'no machine-specific absolute paths')
  assert.equal([...text.matchAll(/127\.0\.0\.1:55491/g)].length, 2, 'loopback port appears only in the documented default')
  for (const name of ['GF_OPS02_REPO', 'GF_OPS02_PG_ADMIN_URL', 'GF_OPS02_LOG_DIR', 'GF_OPS02_SCRATCH_DIR', 'GF_OPS02_NODE_MODULES', 'GF_OPS02_AGE_BIN_DIR']) assert.ok(text.includes(`\${${name}`), name)
  assert.ok(text.includes('--staging "$MODULA_RESTORE_DRILL_ROOT/stage"'), 'drill stages inside the containment root')
  const scratch = mkdtempSync(join(tmpdir(), 'gf-ops-02-drillparams-'))
  try {
    for (const url of ['postgres://u@db.example.com:5432/postgres', 'postgres://u@10.0.0.5:5432/postgres', 'postgres://u@127.0.0.1.evil.example:5432/postgres']) {
      const run = spawnSync('bash', [script], {encoding: 'utf8', env: {...process.env, GF_OPS02_PG_ADMIN_URL: url, GF_OPS02_SCRATCH_DIR: scratch, GF_OPS02_LOG_DIR: join(scratch, 'logs')}})
      assert.equal(run.status, 2, url)
      assert.match(run.stderr, /REFUSING: GF_OPS02_PG_ADMIN_URL must point at a loopback disposable server/, url)
    }
    const noPg = spawnSync('bash', [script], {encoding: 'utf8', env: {...process.env, GF_OPS02_NODE_MODULES: join(scratch, 'none'), GF_OPS02_SCRATCH_DIR: scratch, GF_OPS02_LOG_DIR: join(scratch, 'logs')}})
    assert.equal(noPg.status, 2)
    assert.match(noPg.stderr, /pg not found under GF_OPS02_NODE_MODULES/)
    assert.deepEqual(readdirSync(scratch), [], 'refused runs create nothing')
  } finally { rmSync(scratch, {recursive: true, force: true}) }
})

// ---- Fake S3: in-process, filesystem-backed, validates SigV4 ----

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}
function canonicalUri(pathname) {
  return pathname.split('/').map(segment => encodeRfc3986(segment)).join('/')
}
function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'}[char]))
}
function decodeXml(value) {
  return String(value).replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"}[name]))
}

function fakeS3SignatureValid(req, url, body, secret, accessKeyId) {
  const match = (req.headers.authorization || '').match(/^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/)
  if (!match) return false
  const [, credential, signedHeadersList, signature] = match
  const parts = credential.split('/')
  if (parts.length !== 5 || parts[0] !== accessKeyId || parts[3] !== 's3' || parts[4] !== 'aws4_request') return false
  const [, dateStamp, region] = parts
  const canonicalQuery = [...url.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`).join('&')
  const signedNames = signedHeadersList.split(';')
  const headers = {}
  for (const name of signedNames) {
    const value = req.headers[name]
    if (value === undefined) return false
    headers[name] = String(value).trim()
  }
  const payloadHash = createHash('sha256').update(body).digest('hex')
  if (headers['x-amz-content-sha256'] !== payloadHash) return false
  const canonicalHeaders = signedNames.slice().sort().map(name => `${name}:${headers[name]}\n`).join('')
  const canonicalRequest = [req.method, canonicalUri(url.pathname), canonicalQuery, canonicalHeaders, signedNames.slice().sort().join(';'), payloadHash].join('\n')
  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', headers['x-amz-date'], scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
  const signingKey = ['AWS4' + secret, dateStamp, region, 's3', 'aws4_request'].reduce((key, value) => createHmac('sha256', key).update(value).digest())
  const expected = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  const a = Buffer.from(signature, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function startFakeS3({secret = FAKE_S3_SECRET, accessKeyId = FAKE_S3_ACCESS, failDeleteMultiple = false} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gf-ops-02-fakes3-'))
  const objectPath = (bucket, key) => {
    const segments = [bucket, ...key.split('/').filter(Boolean)]
    if (segments.some(segment => segment === '..' || segment.includes('\0'))) throw new Error('bad key')
    return join(root, ...segments.map(segment => decodeURIComponent(segment)))
  }
  const collectKeys = bucket => {
    const out = []
    const bucketRoot = join(root, bucket)
    if (!existsSync(bucketRoot)) return out
    ;(function walk(dir) {
      for (const entry of readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else out.push(path.slice(bucketRoot.length + 1).split('/').join('/'))
      }
    })(bucketRoot)
    return out.sort()
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try {
        const body = Buffer.concat(chunks)
        const url = new URL(req.url, 'http://localhost')
        if (!fakeS3SignatureValid(req, url, body, secret, accessKeyId)) {
          res.writeHead(403, {'Content-Type': 'application/xml'})
          res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match the signature you provided.</Message></Error>')
          return
        }
        const parts = url.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment))
        const bucket = parts[0]
        const key = parts.slice(1).join('/')
        if (!bucket) { res.writeHead(400); res.end(); return }
        const xmlError = (status, code, message) => {
          res.writeHead(status, {'Content-Type': 'application/xml'})
          res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`)
        }
        if (req.method === 'HEAD' && !key) { res.writeHead(200); res.end(); return }
        if (req.method === 'HEAD') {
          if (!existsSync(objectPath(bucket, key))) { res.writeHead(404); res.end(); return }
          res.writeHead(200); res.end(); return
        }
        if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
          const prefix = url.searchParams.get('prefix') ?? ''
          const maxKeys = Number(url.searchParams.get('max-keys') ?? '1000')
          const start = Number(url.searchParams.get('continuation-token') ?? '0')
          const all = collectKeys(bucket).filter(name => name.startsWith(prefix))
          const page = all.slice(start, start + maxKeys)
          const truncated = start + maxKeys < all.length
          res.writeHead(200, {'Content-Type': 'application/xml'})
          res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${start + maxKeys}</NextContinuationToken>` : ''}${page.map(name => `<Contents><Key>${escapeXml(name)}</Key></Contents>`).join('')}</ListBucketResult>`)
          return
        }
        if (req.method === 'GET') {
          const path = objectPath(bucket, key)
          if (!existsSync(path)) { xmlError(404, 'NoSuchKey', 'The specified key does not exist.'); return }
          res.writeHead(200, {'ETag': `"${createHash('md5').update(readFileSync(path)).digest('hex')}"`})
          res.end(readFileSync(path))
          return
        }
        if (req.method === 'PUT') {
          const path = objectPath(bucket, key)
          mkdirSync(join(path, '..'), {recursive: true})
          writeFileSync(path, body)
          res.writeHead(200, {'ETag': `"${createHash('md5').update(body).digest('hex')}"`})
          res.end()
          return
        }
        if (req.method === 'DELETE') {
          rmSync(objectPath(bucket, key), {force: true})
          res.writeHead(204)
          res.end()
          return
        }
        if (req.method === 'POST' && url.searchParams.has('delete')) {
          if (failDeleteMultiple) { xmlError(500, 'InternalError', 'We encountered an internal error. Please try again.'); return }
          const text = body.toString('utf8')
          for (const match of text.matchAll(/<Key>(.*?)<\/Key>/gs)) rmSync(objectPath(bucket, decodeXml(match[1])), {force: true})
          res.writeHead(200, {'Content-Type': 'application/xml'})
          res.end('<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>')
          return
        }
        res.writeHead(400)
        res.end()
      } catch (error) {
        res.writeHead(500, {'Content-Type': 'application/xml'})
        res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>${escapeXml(error instanceof Error ? error.message : String(error))}</Message></Error>`)
      }
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address()
      resolve({
        root, url: `http://127.0.0.1:${port}`,
        s3Env: (overrides = {}) => ({...process.env, MODULA_OFFHOST_S3_ENDPOINT: `http://127.0.0.1:${port}`, MODULA_OFFHOST_S3_REGION: 'us-east-1', MODULA_OFFHOST_S3_ACCESS_KEY_ID: FAKE_S3_ACCESS, MODULA_OFFHOST_S3_SECRET_ACCESS_KEY: FAKE_S3_SECRET, ...overrides}),
        target: parseTarget('s3://test-bucket/greenfield-v1'),
        close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => { rmSync(root, {recursive: true, force: true}); done() }) }),
      })
    })
  })
}

// ---- S3 target parsing + client config ----

test('s3 target parsing: valid, rejects credentials/query/fragment, bad buckets and broad prefixes', () => {
  assert.deepEqual(parseTarget('s3://my-bucket/greenfield-v1'), {kind: 's3', bucket: 'my-bucket', prefix: 'greenfield-v1', display: 's3://my-bucket/greenfield-v1'})
  assert.deepEqual(parseTarget('s3://my.bucket-2/a/b/c/'), {kind: 's3', bucket: 'my.bucket-2', prefix: 'a/b/c', display: 's3://my.bucket-2/a/b/c'})
  assert.throws(() => parseTarget('s3://user@bucket/greenfield-v1'), /must not embed credentials/)
  assert.throws(() => parseTarget('s3://user:secret@bucket/greenfield-v1'), /must not embed credentials/)
  assert.throws(() => parseTarget('s3://bucket/greenfield-v1?x=1'), /must not embed credentials, query or fragment/)
  assert.throws(() => parseTarget('s3://bucket/greenfield-v1#frag'), /must not embed credentials, query or fragment/)
  assert.throws(() => parseTarget('s3://UPPER/greenfield-v1'), /DNS-compatible/)
  assert.throws(() => parseTarget('s3://ab/greenfield-v1'), /DNS-compatible/)
  assert.throws(() => parseTarget('s3://192.168.0.1/greenfield-v1'), /DNS-compatible/)
  assert.throws(() => parseTarget('s3://a..b/greenfield-v1'), /DNS-compatible/)
  assert.throws(() => parseTarget('s3://-bad-/greenfield-v1'), /DNS-compatible/)
  assert.throws(() => parseTarget('s3://bucket'), /dedicated absolute directory/)
  assert.throws(() => parseTarget('s3://bucket/'), /dedicated absolute directory/)
  assert.throws(() => parseTarget('s3://bucket/tmp'), /dedicated absolute directory/)
  assert.throws(() => parseTarget('s3://bucket:9000/greenfield-v1'), /must not include a port/)
  assert.throws(() => parseTarget('s3://bucket/my prefix'), /unsupported characters/)
  assert.throws(() => parseTarget('s3:bucket/greenfield-v1'), /must be s3:\/\//)
})

test('s3 client config: env-only credentials, sane defaults, fail-closed validation', () => {
  const base = {MODULA_OFFHOST_S3_ENDPOINT: 'https://s3.example:9000', MODULA_OFFHOST_S3_ACCESS_KEY_ID: 'AKID', MODULA_OFFHOST_S3_SECRET_ACCESS_KEY: 'SECRET'}
  const config = s3ConfigFromEnv(base)
  assert.equal(config.endpoint, 'https://s3.example:9000')
  assert.equal(config.region, 'us-east-1')
  assert.equal(config.pathStyle, true)
  assert.equal(s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_REGION: 'eu-west-2', MODULA_OFFHOST_S3_FORCE_PATH_STYLE: '0'}).pathStyle, false)
  assert.throws(() => s3ConfigFromEnv({}), /MODULA_OFFHOST_S3_ENDPOINT is required/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_ENDPOINT: 'ftp://s3.example'}), /must be http\(s\)/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_ENDPOINT: 'https://user:pw@s3.example'}), /must not embed credentials/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_ENDPOINT: 'https://s3.example/prefix'}), /bare origin/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_ACCESS_KEY_ID: ''}), /required for s3/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_SECRET_ACCESS_KEY: undefined}), /required for s3/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_REGION: 'eu west 2'}), /REGION is invalid/)
  assert.throws(() => s3ConfigFromEnv({...base, MODULA_OFFHOST_S3_FORCE_PATH_STYLE: '2'}), /must be 0 or 1/)
  // URL shapes: path-style by default, virtual-hosted only on explicit opt-out.
  assert.equal(buildS3Url(config, 'bkt', 'a/b/c.age'), 'https://s3.example:9000/bkt/a/b/c.age')
  assert.equal(buildS3Url({...config, pathStyle: false}, 'bkt', 'a/b/c.age'), 'https://bkt.s3.example:9000/a/b/c.age')
  assert.equal(buildS3Url(config, 'bkt', '', {'list-type': '2', 'prefix': 'a/b'}), 'https://s3.example:9000/bkt/?list-type=2&prefix=a%2Fb')
})

// ---- S3 round-trips against the fake server ----

test('s3 round-trip: probe, push with write-back verification, list, pull', async () => {
  const s3 = await startFakeS3()
  const f = fixture()
  try {
    const env = s3.s3Env()
    const probed = await probe(s3.target, {env})
    assert.equal(probed.ok, true)
    assert.equal(probed.bucket, 'test-bucket')
    assert.equal(probed.endpoint, s3.url)
    assert.equal(probed.region, 'us-east-1')
    assert.deepEqual(await list(s3.target, {env}), [])
    const plan = await push(f.dir, s3.target, {dryRun: true, signingKey: key, env})
    assert.equal(plan.dryRun, true)
    assert.deepEqual(await list(s3.target, {env}), [], 'dry-run writes nothing')
    const pushed = await push(f.dir, s3.target, {signingKey: key, env})
    assert.equal(pushed.ok, true)
    assert.equal(pushed.target, 's3://test-bucket/greenfield-v1')
    assert.deepEqual(await list(s3.target, {env}), [SET])
    await assert.rejects(push(f.dir, s3.target, {signingKey: key, env}), /already committed/)
    rmSync(f.dir, {recursive: true})
    const pulled = await pull(SET, join(f.root, 'restore-s3'), s3.target, {signingKey: key, env})
    assert.equal(pulled.ok, true)
    assert.equal(pulled.manifestSignature, 'valid')
  } finally { f.cleanup(); await s3.close() }
})

test('fake S3 rejects a wrong secret: SigV4 signing is actually checked', async () => {
  const s3 = await startFakeS3()
  const f = fixture()
  try {
    const wrongSecret = s3.s3Env({MODULA_OFFHOST_S3_SECRET_ACCESS_KEY: 'wrong-secret'})
    await assert.rejects(probe(s3.target, {env: wrongSecret}), /HTTP 403/)
    await assert.rejects(push(f.dir, s3.target, {signingKey: key, env: wrongSecret}), /HTTP 403/)
    assert.deepEqual(await list(s3.target, {env: s3.s3Env()}), [], 'failed push committed nothing')
  } finally { f.cleanup(); await s3.close() }
})

test('tampered S3 ciphertext is rejected on pull', async () => {
  const s3 = await startFakeS3()
  const f = fixture()
  try {
    const env = s3.s3Env()
    await push(f.dir, s3.target, {signingKey: key, env})
    writeFileSync(join(s3.root, 'test-bucket', 'greenfield-v1', SET, 'payloads/database-greenfield-core.dump.age'), AGE_MAGIC + 'tampered')
    await assert.rejects(pull(SET, join(f.root, 'restore-tampered'), s3.target, {signingKey: key, env}), /payload checksum mismatch/)
  } finally { f.cleanup(); await s3.close() }
})

test('s3 prune safety: newest kept, orphans kept, dry-run writes nothing, invalid receipt fails closed', async () => {
  const s3 = await startFakeS3()
  const fixtures = []
  try {
    const env = s3.s3Env({MODULA_OFFHOST_RETENTION_DAILY: '1', MODULA_OFFHOST_RETENTION_WEEKLY: '0', MODULA_OFFHOST_RETENTION_MONTHLY: '0'})
    const old = fixture({setId: 'gbv1-recovery-20261101T120000000Z', createdAt: '2026-11-01T12:00:00.000Z'})
    const mid = fixture({setId: 'gbv1-recovery-20261108T120000000Z', createdAt: '2026-11-08T12:00:00.000Z'})
    const newest = fixture({setId: 'gbv1-recovery-20261113T120000000Z', createdAt: '2026-11-13T12:00:00.000Z'})
    fixtures.push(old, mid, newest)
    for (const item of fixtures) await push(item.dir, s3.target, {signingKey: key, env})
    // Orphans: a set directory with no receipt, and a stray probe leftover.
    const orphanSet = 'gbv1-recovery-20261105T120000000Z'
    mkdirSync(join(s3.root, 'test-bucket', 'greenfield-v1', orphanSet, 'payloads'), {recursive: true})
    writeFileSync(join(s3.root, 'test-bucket', 'greenfield-v1', orphanSet, 'payloads/x.age'), AGE_MAGIC + 'orphan')
    writeFileSync(join(s3.root, 'test-bucket', 'greenfield-v1', '.offhost-probe-deadbeef'), 'modula-offhost-probe-v1\n')
    const before = await list(s3.target, {env})
    assert.deepEqual(before, ['gbv1-recovery-20261101T120000000Z', 'gbv1-recovery-20261108T120000000Z', 'gbv1-recovery-20261113T120000000Z'])
    const dry = await prune(s3.target, {env})
    assert.equal(dry.mode, 'dry-run')
    assert.deepEqual(dry.kept, ['gbv1-recovery-20261113T120000000Z'])
    assert.deepEqual(dry.removed, ['gbv1-recovery-20261101T120000000Z', 'gbv1-recovery-20261108T120000000Z'])
    assert.ok(dry.orphans.some(name => name.includes(orphanSet)), 'orphan set reported')
    assert.ok(dry.orphans.some(name => name.includes('.offhost-probe-deadbeef')), 'stray probe key reported')
    assert.deepEqual(await list(s3.target, {env}), before, 'dry-run writes nothing')
    assert.equal(existsSync(join(s3.root, 'test-bucket', 'greenfield-v1', orphanSet, 'payloads/x.age')), true)
    const applied = await prune(s3.target, {apply: true, env})
    assert.equal(applied.mode, 'apply')
    assert.deepEqual(applied.removed, dry.removed)
    assert.deepEqual(await list(s3.target, {env}), ['gbv1-recovery-20261113T120000000Z'], 'newest survives --apply')
    assert.equal(existsSync(join(s3.root, 'test-bucket', 'greenfield-v1', orphanSet, 'payloads/x.age')), true, 'orphans are never deleted')
    assert.equal(existsSync(join(s3.root, 'test-bucket', 'greenfield-v1', '.offhost-probe-deadbeef')), true)
    // Zero retention still never prunes the newest (only) set.
    const zero = await prune(s3.target, {env: s3.s3Env({MODULA_OFFHOST_RETENTION_DAILY: '0', MODULA_OFFHOST_RETENTION_WEEKLY: '0', MODULA_OFFHOST_RETENTION_MONTHLY: '0'})})
    assert.deepEqual(zero.removed, [])
    // An unreadable receipt fails the whole prune closed with nothing deleted.
    writeFileSync(join(s3.root, 'test-bucket', 'greenfield-v1', 'gbv1-recovery-20261113T120000000Z.receipt.json'), 'not json')
    await assert.rejects(prune(s3.target, {apply: true, env}), /refusing to prune/)
    assert.deepEqual(await list(s3.target, {env}), ['gbv1-recovery-20261113T120000000Z'])
    await assert.rejects(prune(s3.target, {env: s3.s3Env({MODULA_OFFHOST_RETENTION_DAILY: 'x'})}), /must be a non-negative integer/)
  } finally { for (const item of fixtures) item.cleanup(); await s3.close() }
})

test('s3 CLI spawn: probe and prune with fake credentials only', async () => {
  const s3 = await startFakeS3()
  const f = fixture()
  // Async spawn, NOT spawnSync: the fake S3 server lives in this process,
  // and spawnSync blocks the event loop the server needs to answer on.
  const runCli = (args, env) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [tool, ...args], {env})
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectPromise(new Error(`CLI timed out: ${args.join(' ')}`)) }, 30000)
    child.on('error', error => { clearTimeout(timer); rejectPromise(error) })
    child.on('close', status => { clearTimeout(timer); resolvePromise({status, stdout, stderr}) })
  })
  try {
    const env = {...s3.s3Env(), MODULA_OFFHOST_BACKUP_ENABLED: '1', MODULA_OFFHOST_BACKUP_TARGET: 's3://test-bucket/greenfield-v1', MODULA_RECOVERY_SIGNING_KEY: key}
    const probed = await runCli(['probe'], env)
    assert.equal(probed.status, 0, probed.stderr)
    assert.match(probed.stdout, /"operation":"probe"/)
    assert.doesNotMatch(probed.stdout, /test-secret-access-key/)
    const pushed = await runCli(['push', '--backup-dir', f.dir], env)
    assert.equal(pushed.status, 0, pushed.stderr)
    const pruned = await runCli(['prune'], {...env, MODULA_OFFHOST_RETENTION_DAILY: '0', MODULA_OFFHOST_RETENTION_WEEKLY: '0', MODULA_OFFHOST_RETENTION_MONTHLY: '0'})
    assert.equal(pruned.status, 0, pruned.stderr)
    assert.match(pruned.stdout, /"mode":"dry-run"/)
    assert.match(pruned.stdout, /"removed":\[\]/)
    const badProbe = await runCli(['probe'], {...env, MODULA_OFFHOST_S3_SECRET_ACCESS_KEY: 'wrong-secret'})
    assert.equal(badProbe.status, 1)
    assert.match(badProbe.stderr, /HTTP 403/)
  } finally { f.cleanup(); await s3.close() }
})

test('s3 prune --apply converges when multi-object Delete fails (single-delete fallback)', async () => {
  const s3 = await startFakeS3({failDeleteMultiple: true})
  const fixtures = []
  try {
    const env = s3.s3Env({MODULA_OFFHOST_RETENTION_DAILY: '1', MODULA_OFFHOST_RETENTION_WEEKLY: '0', MODULA_OFFHOST_RETENTION_MONTHLY: '0'})
    const old = fixture({setId: 'gbv1-recovery-20261101T120000000Z', createdAt: '2026-11-01T12:00:00.000Z'})
    const newest = fixture({setId: 'gbv1-recovery-20261113T120000000Z', createdAt: '2026-11-13T12:00:00.000Z'})
    fixtures.push(old, newest)
    for (const item of fixtures) await push(item.dir, s3.target, {signingKey: key, env})
    const applied = await prune(s3.target, {apply: true, env})
    assert.equal(applied.mode, 'apply')
    assert.deepEqual(applied.removed, ['gbv1-recovery-20261101T120000000Z'])
    assert.deepEqual(await list(s3.target, {env}), ['gbv1-recovery-20261113T120000000Z'])
    // S3 has no real directories; the filesystem-backed fake leaves empty
    // parent dirs behind, so assert on objects (files), not the directory.
    const remaining = []
    const setRoot = join(s3.root, 'test-bucket', 'greenfield-v1', 'gbv1-recovery-20261101T120000000Z')
    if (existsSync(setRoot)) {
      ;(function walk(dir) { for (const name of readdirSync(dir, {withFileTypes: true})) { const path = join(dir, name.name); if (name.isDirectory()) walk(path); else remaining.push(path) } })(setRoot)
    }
    assert.deepEqual(remaining, [], 'old set objects fully gone via fallback')
    assert.equal(existsSync(join(s3.root, 'test-bucket', 'greenfield-v1', 'gbv1-recovery-20261101T120000000Z.receipt.json')), false, 'old receipt gone via fallback')
  } finally { for (const item of fixtures) item.cleanup(); await s3.close() }
})
