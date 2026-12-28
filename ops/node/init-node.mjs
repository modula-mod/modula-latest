#!/usr/bin/env node
/**
 * First-boot init for a GreenField Child node (ops/node).
 *
 * Reuses the D04 bootstrap CLI for the part that must never be reinvented
 * (node id, NODE_IDENTITY + IDENTITY_DELEGATION Ed25519 keys generated on
 * this host at 0600, signed self-verified manifest), then writes the
 * per-service env files the current code actually requires (node-state.mjs
 * owns which secret reaches which service). The D04 generated
 * compose/env are removed: they predate the current config and role
 * requirements and cannot boot today's code (verified 2026-12-14).
 *
 * Secrets are generated locally, written 0600, never printed. Refuses to
 * overwrite an existing node: losing keys/env means losing the node.
 */
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {migrationTip, writeServiceEnvFiles} from './node-state.mjs'

// Private from birth, including the D04 child process: no window where a
// key or env file exists at the default umask before a chmod catches up.
process.umask(0o077)

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const args = process.argv.slice(2)
const get = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const name = get('name', 'child-01')
const port = Number(get('port', '44020'))
const out = resolve(get('out', join(HERE, '.node')))
// Bootstrap is handed --port + 1 as its Postgres port, so the top of the
// port range can never boot a node: 65535 would derive 65536. Refuse it
// here, before the output directory is created, instead of letting the
// bootstrap child fail with a stack trace over a half-made node directory.
if (!Number.isInteger(port) || port < 1024 || port > 65534) {
  console.error('init-node: --port must be 1024..65534 (the node bootstrap uses --port + 1 for Postgres)')
  process.exit(1)
}
if (existsSync(join(out, 'api.env')) || existsSync(join(out, 'node.env')) || existsSync(join(out, 'keys'))) {
  console.error(`init-node: ${out} already holds a node. Refusing to overwrite keys/secrets.`)
  process.exit(1)
}
const tip = migrationTip()
mkdirSync(out, {recursive: true, mode: 0o700})
chmodSync(out, 0o700)
execFileSync(process.execPath, [
  join(REPO, 'tools/node-bootstrap/bootstrap-node.mjs'),
  '--name', name, '--project', 'modula-node',
  '--api-port', String(port), '--pg-port', String(port + 1),
  '--media-dir', join(out, 'media'), '--out', out,
  '--expected-migration', tip, '--local-proof', '--force',
], {stdio: ['ignore', 'pipe', 'inherit']})
// D04's compose/env cannot boot current code; this package owns both.
rmSync(join(out, 'docker-compose.node.yml'), {force: true})
rmSync(join(out, 'node.env'), {force: true})
if (existsSync(join(out, 'keys'))) chmodSync(join(out, 'keys'), 0o700)
const manifest = JSON.parse(readFileSync(join(out, 'node-manifest.json'), 'utf8'))
const hex = (n = 32) => randomBytes(n).toString('hex')
const b64 = () => randomBytes(32).toString('base64')
const dbPassword = hex()
writeServiceEnvFiles(out, {
  POSTGRES_PASSWORD: dbPassword,
  NODE_ENV: 'development',
  MODULA_ENVIRONMENT: 'development',
  MODULA_API_HOST: '0.0.0.0',
  MODULA_API_PORT: '4020',
  MODULA_PUBLIC_API_URL: `http://127.0.0.1:${port}`,
  MODULA_PUBLIC_WEB_URL: `http://127.0.0.1:${port}`,
  MODULA_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`,
  MODULA_DATABASE_URL: `postgres://modula:${dbPassword}@postgres:5432/modula`,
  MODULA_EXPECTED_MIGRATION: tip,
  MODULA_MEDIA_ROOT: '/var/lib/modula/greenfield-media',
  MODULA_REGISTRATION_MODE: 'closed',
  // Development mode would otherwise leave writes implicitly on. A
  // private node starts read-only; opening writes is the operator
  // decision documented in the README, made in api.env.
  MODULA_PREVIEW_WRITES_ENABLED: 'false',
  MODULA_MAIL_TRANSPORT: 'disabled',
  MODULA_MAIL_PROVISIONER_MODE: 'disabled',
  MODULA_MAIL_REQUIRED: 'false',
  MODULA_WORKER_INGEST_ENABLED: 'false',
  MODULA_NEWS_SOURCES: '',
  MODULA_WORKER_ID: `greenfield-worker-${name}`,
  MODULA_SESSION_PEPPER: hex(),
  MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY: b64(),
  MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: b64(),
  MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY: b64(),
  MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY: b64(),
})
writeFileSync(join(out, 'node.json'), JSON.stringify({
  node_id: manifest.node_id, short_name: name, api_port: port,
  expected_migration: tip, tier: 'full-child', network: 'testnet-private',
  local_proof: true,
}, null, 2) + '\n', {mode: 0o600})
console.log(`Node initialised: ${manifest.node_id} (${name}), loopback port ${port}, migration tip ${tip}`)
console.log('Keys and secrets stay in ' + out + ' (0600). They were not printed.')
