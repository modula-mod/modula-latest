#!/usr/bin/env node
/**
 * First-boot init for a GreenField Child node (ops/node).
 *
 * Reuses the D04 bootstrap CLI for the part that must never be reinvented
 * (node id, NODE_IDENTITY + IDENTITY_DELEGATION Ed25519 keys generated on
 * this host at 0600, signed self-verified manifest), then writes the
 * complete env the current API/worker actually require. The D04 generated
 * compose/env are removed: they predate the current config and role
 * requirements and cannot boot today's code (verified 2026-12-14).
 *
 * Secrets are generated locally, written 0600, never printed. Refuses to
 * overwrite an existing node: losing keys/env means losing the node.
 */
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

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
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error('init-node: --port must be 1024..65535')
  process.exit(1)
}
if (existsSync(join(out, 'node.env')) || existsSync(join(out, 'keys'))) {
  console.error(`init-node: ${out} already holds a node. Refusing to overwrite keys/secrets.`)
  process.exit(1)
}
const migrations = readdirSync(join(REPO, 'services/greenfield-api/migrations'))
  .filter((f) => f.endsWith('.sql') && !f.includes('.down.'))
  .sort()
const tip = migrations.at(-1).replace(/\.sql$/, '')
mkdirSync(out, {recursive: true})
execFileSync(process.execPath, [
  join(REPO, 'tools/node-bootstrap/bootstrap-node.mjs'),
  '--name', name, '--project', 'modula-node',
  '--api-port', String(port), '--pg-port', String(port + 1),
  '--media-dir', join(out, 'media'), '--out', out,
  '--expected-migration', tip, '--local-proof', '--force',
], {stdio: ['ignore', 'pipe', 'inherit']})
// D04's compose/env cannot boot current code; this package owns both.
rmSync(join(out, 'docker-compose.node.yml'), {force: true})
const manifest = JSON.parse(readFileSync(join(out, 'node-manifest.json'), 'utf8'))
const hex = (n = 32) => randomBytes(n).toString('hex')
const b64 = () => randomBytes(32).toString('base64')
const dbPassword = hex()
const env = [
  '# GreenField Child node secrets, generated locally on first boot.',
  '# NEVER commit, print, or copy production values into this file.',
  `NODE_ID=${manifest.node_id}`,
  `NODE_SHORT_NAME=${name}`,
  `POSTGRES_PASSWORD=${dbPassword}`,
  'NODE_ENV=development',
  'MODULA_ENVIRONMENT=development',
  'MODULA_API_HOST=0.0.0.0',
  'MODULA_API_PORT=4020',
  `MODULA_PUBLIC_API_URL=http://127.0.0.1:${port}`,
  `MODULA_PUBLIC_WEB_URL=http://127.0.0.1:${port}`,
  `MODULA_ALLOWED_ORIGINS=http://127.0.0.1:${port}`,
  `MODULA_DATABASE_URL=postgres://modula:${dbPassword}@postgres:5432/modula`,
  `MODULA_EXPECTED_MIGRATION=${tip}`,
  'MODULA_MEDIA_ROOT=/var/lib/modula/greenfield-media',
  'MODULA_REGISTRATION_MODE=closed',
  'MODULA_MAIL_TRANSPORT=disabled',
  'MODULA_MAIL_PROVISIONER_MODE=disabled',
  'MODULA_MAIL_REQUIRED=false',
  'MODULA_WORKER_INGEST_ENABLED=false',
  'MODULA_NEWS_SOURCES=',
  `MODULA_WORKER_ID=greenfield-worker-${name}`,
  `MODULA_SESSION_PEPPER=${hex()}`,
  `MODULA_ATPROTO_OAUTH_ENCRYPTION_KEY=${b64()}`,
  `MODULA_CONNECTOR_CREDENTIAL_ENCRYPTION_KEY=${b64()}`,
  `MODULA_AI_PROVIDER_CREDENTIAL_ENCRYPTION_KEY=${b64()}`,
  `MODULA_MAILBOX_CREDENTIAL_ENCRYPTION_KEY=${b64()}`,
  '',
].join('\n')
writeFileSync(join(out, 'node.env'), env, {mode: 0o600})
chmodSync(join(out, 'node.env'), 0o600)
writeFileSync(join(out, 'node.json'), JSON.stringify({
  node_id: manifest.node_id, short_name: name, api_port: port,
  expected_migration: tip, tier: 'full-child', network: 'testnet-private',
  local_proof: true,
}, null, 2) + '\n')
console.log(`Node initialised: ${manifest.node_id} (${name}), loopback port ${port}, migration tip ${tip}`)
console.log('Keys and secrets stay in ' + out + ' (0600). They were not printed.')
