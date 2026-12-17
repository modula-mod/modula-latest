import {execFileSync, spawnSync} from 'node:child_process'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterEach, describe, expect, it} from 'vitest'

const nodeDirPath = fileURLToPath(new URL('../../../ops/node/', import.meta.url))
const read = (name: string) => readFileSync(join(nodeDirPath, name), 'utf8')
const state = (...args: string[]) =>
  spawnSync(process.execPath, [join(nodeDirPath, 'node-state.mjs'), ...args], {encoding: 'utf8'})

const temps: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'gf-node-test-'))
  temps.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, {recursive: true, force: true})
})

const envKeys = (path: string) =>
  readFileSync(path, 'utf8').split('\n')
    .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
    .filter((key): key is string => Boolean(key))

function fakeNode(dir: string, nodeId: string) {
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, 'node.json'), JSON.stringify({
    node_id: nodeId, short_name: 'test-node', api_port: 44999,
    expected_migration: '187_old_tip',
  }) + '\n')
  writeFileSync(join(dir, 'node-manifest.json'), JSON.stringify({node_id: nodeId}) + '\n')
  for (const service of ['postgres', 'api', 'worker', 'migrate']) {
    writeFileSync(join(dir, service + '.env'), 'MODULA_EXPECTED_MIGRATION=187_old_tip\n')
  }
}

describe('GreenField Child node package invariants', () => {
  it('is loopback/private by default and publishes no database', () => {
    const compose = read('compose.node.yml')
    expect(compose).toContain("'127.0.0.1:${NODE_API_PORT:-44020}:4020'")
    expect(compose).not.toContain('5432:5432')
    expect(compose).not.toMatch(/0\.0\.0\.0:\d+:4020/)
    expect(compose).toContain('greenfield-api.Dockerfile')
    expect(compose).toContain('greenfield-worker.Dockerfile')
    expect(compose).toContain('healthcheck:')
    expect(compose).toContain('internal: true')
    // Per-node image tags: one node update cannot change another node.
    expect(compose).toContain('${NODE_PROJECT:-modula-node}-api:local')
    expect(compose).toContain('${NODE_PROJECT:-modula-node}-worker:local')
    // One env file per service, never the old shared file.
    for (const service of ['postgres', 'api', 'worker', 'migrate']) {
      expect(compose).toContain('/' + service + '.env')
    }
    expect(compose).not.toContain('/node.env')
  })

  it('generates secrets locally, closes registration, and refuses overwrite', () => {
    const init = read('init-node.mjs')
    expect(init).toContain('randomBytes')
    expect(init).toContain('0o600')
    expect(init).toContain('process.umask(0o077)')
    expect(init).toContain("MODULA_REGISTRATION_MODE: 'closed'")
    expect(init).toContain("MODULA_PREVIEW_WRITES_ENABLED: 'false'")
    expect(init).toContain('Refusing to overwrite')
    expect(init).not.toContain('console.log(env')
  })

  it('tiers shared hosting honestly and static export copies no keys', () => {
    const readme = read('README.md')
    expect(readme).toContain('Full Child')
    expect(readme).toContain('Not built')
    expect(readme).toContain('Static')
    const staticExport = read('static-identity.mjs')
    expect(staticExport).not.toContain('.pem')
    expect(staticExport).not.toContain('.env')
  })

  it('re-pins the migration after a moved tip, in api.env and node.json', () => {
    const dir = temp()
    const node = join(dir, 'node')
    fakeNode(node, 'gf-node:aaaaaaaa')
    const migrations = join(dir, 'migrations')
    mkdirSync(migrations)
    for (const file of ['187_old_tip.sql', '188_new_thing.sql', '188_new_thing.down.sql']) {
      writeFileSync(join(migrations, file), '-- test\n')
    }
    const result = state('refresh-pin', node, migrations)
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(join(node, 'api.env'), 'utf8'))
      .toContain('MODULA_EXPECTED_MIGRATION=188_new_thing')
    expect(JSON.parse(readFileSync(join(node, 'node.json'), 'utf8')).expected_migration)
      .toBe('188_new_thing')
    expect(statSync(join(node, 'api.env')).mode & 0o777).toBe(0o600)
    // The script only calls it inside migrate_and_pin, after migrate ran.
    const script = read('node.sh')
    expect(script.indexOf('run --rm migrate')).toBeLessThan(script.indexOf('refresh-pin'))
  })

  it('refuses production-like project names', () => {
    for (const name of ['modula-production', 'production', 'modula-prod', 'prod-node', 'modula']) {
      expect(state('check-project', name).status, name).not.toBe(0)
    }
    for (const name of ['modula-node', 'child-01', 'product-test-node']) {
      expect(state('check-project', name).status, name).toBe(0)
    }
  })

  it('splits a shared node.env so no service holds another service secret', () => {
    const dir = temp()
    const values: Record<string, string> = {
      POSTGRES_PASSWORD: 'fake-db', NODE_ENV: 'development',
      MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '0.0.0.0',
      MODULA_API_PORT: '4020', MODULA_PUBLIC_API_URL: 'http://127.0.0.1:44999',
      MODULA_PUBLIC_WEB_URL: 'http://127.0.0.1:44999',
      MODULA_ALLOWED_ORIGINS: 'http://127.0.0.1:44999',
      MODULA_DATABASE_URL: 'postgres://fake', MODULA_EXPECTED_MIGRATION: '187_old_tip',
      MODULA_MEDIA_ROOT: '/media', MODULA_REGISTRATION_MODE: 'closed',
      MODULA_MAIL_TRANSPORT: 'disabled', MODULA_MAIL_PROVISIONER_MODE: 'disabled',
      MODULA_MAIL_REQUIRED: 'false', MODULA_WORKER_INGEST_ENABLED: 'false',
      MODULA_NEWS_SOURCES: '', MODULA_WORKER_ID: 'worker-test',
      MODULA_SESSION_PEPPER: 'fake-pepper',
      MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY: 'fake-atproto',
      MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: 'fake-connector',
      MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY: 'fake-ai',
      MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY: 'fake-mailbox',
    }
    // A value missing for a later service must refuse before any
    // per-service secret file is written, not leave a partial split.
    const incomplete = temp()
    const withoutMailbox = {...values}
    delete withoutMailbox.MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY
    writeFileSync(join(incomplete, 'node.env'),
      Object.entries(withoutMailbox).map(([k, v]) => k + '=' + v).join('\n') + '\n')
    const refused = state('ensure-env', incomplete)
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY')
    expect(existsSync(join(incomplete, 'node.env'))).toBe(true)
    for (const service of ['postgres', 'api', 'worker', 'migrate']) {
      expect(existsSync(join(incomplete, service + '.env')), service).toBe(false)
    }
    writeFileSync(join(dir, 'node.env'),
      Object.entries(values).map(([k, v]) => k + '=' + v).join('\n') + '\n')
    const result = state('ensure-env', dir)
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(join(dir, 'node.env'))).toBe(false)
    expect(envKeys(join(dir, 'postgres.env'))).toEqual(['POSTGRES_PASSWORD'])
    const api = envKeys(join(dir, 'api.env'))
    const worker = envKeys(join(dir, 'worker.env'))
    const migrate = envKeys(join(dir, 'migrate.env'))
    expect(api).not.toContain('MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY')
    expect(api).not.toContain('POSTGRES_PASSWORD')
    expect(api).toContain('MODULA_PREVIEW_WRITES_ENABLED')
    expect(worker).toContain('MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY')
    expect(worker).not.toContain('MODULA_SESSION_PEPPER')
    expect(worker).not.toContain('MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY')
    expect(worker).not.toContain('MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY')
    expect(migrate.filter((k) => k.includes('ENCRYPTION_KEY') || k.includes('PEPPER'))).toEqual([])
    expect(migrate).not.toContain('MODULA_EXPECTED_MIGRATION')
    for (const service of ['postgres', 'api', 'worker', 'migrate']) {
      expect(statSync(join(dir, service + '.env')).mode & 0o777).toBe(0o600)
    }
    expect(result.stdout + result.stderr).not.toContain('fake-')
  })

  it('backs up private and quiesced, refuses another node, restores media before the API', () => {
    const dir = temp()
    const node = join(dir, 'node')
    fakeNode(node, 'gf-node:aaaaaaaa')
    // A real media tar, and a fake docker that records every call.
    const staging = join(dir, 'staging')
    mkdirSync(join(staging, 'greenfield-media'), {recursive: true})
    writeFileSync(join(staging, 'greenfield-media', 'file.txt'), 'media\n')
    const mediaTar = join(dir, 'media.tar')
    execFileSync('tar', ['-C', staging, '-cf', mediaTar, 'greenfield-media'])
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'docker'), [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "$*" >> "$FAKE_DOCKER_LOG"',
      'case "$*" in',
      '  *"ps --services"*) printf "api\\nworker\\n" ;;',
      '  *pg_dump*) printf "%s\\n" "-- fake dump" ;;',
      '  *"-cf - greenfield-media"*) cat "$FAKE_MEDIA_TAR" ;;',
      '  *psql*|*"find /var/lib"*) cat > /dev/null ;;',
      'esac',
      '',
    ].join('\n'))
    chmodSync(join(bin, 'docker'), 0o755)
    const log = join(dir, 'docker.log')
    writeFileSync(log, '')
    const run = (...args: string[]) => spawnSync('bash', [join(nodeDirPath, 'node.sh'), ...args], {
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        PATH: bin + ':' + (process.env.PATH ?? ''),
        NODE_DIR: node,
        NODE_PROJECT: 'gf-node-test',
        MODULA_MODULE_STANDARD_DIR: dir,
        FAKE_DOCKER_LOG: log,
        FAKE_MEDIA_TAR: mediaTar,
      },
    })
    const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)

    const backup = join(dir, 'backup')
    const backed = run('backup', backup)
    expect(backed.status, backed.stderr).toBe(0)
    expect(statSync(backup).mode & 0o777).toBe(0o700)
    for (const file of ['database.sql.gz', 'media.tar', 'node.json', 'node-manifest.json', 'SHA256SUMS']) {
      expect(statSync(join(backup, file)).mode & 0o777, file).toBe(0o600)
    }
    const backupCalls = lines()
    const stopAt = backupCalls.findIndex((l) => l.includes('stop api worker'))
    const dumpAt = backupCalls.findIndex((l) => l.includes('pg_dump'))
    expect(stopAt).toBeGreaterThanOrEqual(0)
    expect(stopAt).toBeLessThan(dumpAt)
    expect(backupCalls.at(-1)).toContain('up -d api worker')

    // Another node backup: refused before Docker is touched at all.
    const wrong = join(dir, 'wrong')
    mkdirSync(wrong)
    for (const file of ['database.sql.gz', 'media.tar', 'SHA256SUMS']) {
      writeFileSync(join(wrong, file), readFileSync(join(backup, file)))
    }
    writeFileSync(join(wrong, 'node.json'), JSON.stringify({node_id: 'gf-node:bbbbbbbb'}) + '\n')
    writeFileSync(join(wrong, 'node-manifest.json'), JSON.stringify({node_id: 'gf-node:bbbbbbbb'}) + '\n')
    const before = lines().length
    const refused = run('restore', wrong, '--yes')
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('Refusing to restore another node')
    expect(lines().length).toBe(before)

    const restored = run('restore', backup, '--yes')
    expect(restored.status, restored.stderr).toBe(0)
    const restoreCalls = lines().slice(before)
    const mediaAt = restoreCalls.findIndex((l) => l.includes('find /var/lib/modula/greenfield-media -mindepth 1 -delete'))
    const apiAt = restoreCalls.findIndex((l) => l.includes('up -d api worker'))
    expect(mediaAt).toBeGreaterThanOrEqual(0)
    expect(mediaAt).toBeLessThan(apiAt)
  })
})
