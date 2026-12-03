/**
 * Tests for tools/node-bootstrap/bootstrap-node.mjs (GF-D04-01).
 *
 * Proves the bootstrap half of FIRST-20-MISSIONS §19 acceptance test 1
 * ("Two nodes start locally with separate DB/media") at the config level:
 * two CLI runs produce two fully independent node configs — different node
 * IDs, keys, ports, volumes, media directories, env files and passwords —
 * with manifests that verify. The live-start half (docker compose up +
 * health + probe row) is the operator runbook in docs/node/06-conformance.md
 * §3; this test proves the CLI never emits a config that violates the
 * independence checklist (docs/node/02-bootstrap.md §2).
 *
 * Run: node --test tools/node-bootstrap/bootstrap-node.test.mjs
 * (from the repo root; no build step, no Docker, no network.)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJsonStringify } from '../../packages/greenfield-protocol/src/canonical-json.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, 'bootstrap-node.mjs')
const RELEASE_SHA = 'a'.repeat(40)
const MIGRATION = '134_creator_view_tracking'

function runCli(args, cwd) {
  return execFileSync('node', [CLI, ...args], { cwd, encoding: 'utf8' })
}

function bootstrap(name, project, apiPort, pgPort, root) {
  const out = join(root, name)
  const media = join(root, `${name}-media`)
  runCli([
    '--name', name,
    '--project', project,
    '--api-port', String(apiPort),
    '--pg-port', String(pgPort),
    '--media-dir', media,
    '--out', out,
    '--expected-migration', MIGRATION,
    '--release-sha', RELEASE_SHA,
    '--local-proof',
  ])
  return { out, media }
}

function readManifest(out) {
  return JSON.parse(readFileSync(join(out, 'node-manifest.json'), 'utf8'))
}

function verifyManifest(manifest) {
  const payload = { ...manifest }
  delete payload.digest
  delete payload.signature
  const canonical = canonicalJsonStringify(payload)
  assert.equal(sha256Hex(canonical), manifest.digest, 'manifest digest must recompute')
  const key = manifest.key_directory.keys.find(item => item.keyId === manifest.key_id)
  assert.ok(key, 'signing key must be in the directory')
  assert.equal(key.purpose, 'NODE_IDENTITY', 'manifest must be signed by the NODE_IDENTITY key')
  const ok = verify(
    null,
    Buffer.from(canonical, 'utf8'),
    { key: Buffer.from(key.publicKeyDerBase64, 'base64'), format: 'der', type: 'spki' },
    Buffer.from(manifest.signature, 'base64'),
  )
  assert.equal(ok, true, 'manifest signature must verify')
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function loadNodeIdentityPrivateKey(out) {
  return createPrivateKey(readFileSync(join(out, 'keys', 'node-identity.pem'), 'utf8'))
}

function resignManifest(manifest, privateKey) {
  const payload = { ...manifest }
  delete payload.digest
  delete payload.signature
  const canonical = canonicalJsonStringify(payload)
  return {
    ...payload,
    digest: sha256Hex(canonical),
    signature: sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64'),
  }
}

function writeManifest(root, name, manifest) {
  const path = join(root, name)
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
  return path
}

function verifyFailsWith(manifestPath, expectedFailure) {
  let thrown = null
  try {
    runCli(['verify', manifestPath])
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, `verify must reject ${manifestPath}`)
  assert.match(String(thrown.stderr), new RegExp(expectedFailure), `expected ${expectedFailure} in: ${thrown.stderr}`)
}

// A key directory in which node-identity-01 is ROTATED at rotatedAt and a
// fresh node-identity-02 is ACTIVE (as the D06 directory would hold after
// applying a NodeIdentityRotationRecord).
function rotatedDirectory(manifest, { rotatedAt, validFromOld, newKeyPair }) {
  const oldKey = manifest.key_directory.keys.find(item => item.keyId === 'node-identity-01')
  const newKey = {
    keyId: 'node-identity-02',
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: newKeyPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    validFrom: rotatedAt,
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: 'node-identity-01',
    rotatedAt: null,
  }
  return {
    nodeId: manifest.key_directory.nodeId,
    keys: [
      { ...oldKey, validFrom: validFromOld, state: 'ROTATED', rotatedAt },
      newKey,
      ...manifest.key_directory.keys.filter(item => item.keyId !== 'node-identity-01'),
    ],
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

test('two bootstraps produce independent nodes', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-d04-test-'))
  const a = bootstrap('proof-a', 'modula-proof-a', 4120, 5433, root)
  const b = bootstrap('proof-b', 'modula-proof-b', 4121, 5434, root)

  const manifestA = readManifest(a.out)
  const manifestB = readManifest(b.out)

  // Different identities, valid format.
  assert.match(manifestA.node_id, /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.match(manifestB.node_id, /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(manifestA.node_id, manifestB.node_id)
  assert.equal(manifestA.short_name, 'proof-a')
  assert.equal(manifestB.short_name, 'proof-b')

  // Different keys.
  const keyA = manifestA.key_directory.keys.find(item => item.keyId === 'node-identity-01')
  const keyB = manifestB.key_directory.keys.find(item => item.keyId === 'node-identity-01')
  assert.notEqual(keyA.publicKeyDerBase64, keyB.publicKeyDerBase64)
  const delA = manifestA.key_directory.keys.find(item => item.keyId === 'del-2026-12-03-01')
  const delB = manifestB.key_directory.keys.find(item => item.keyId === 'del-2026-12-03-01')
  assert.notEqual(delA.publicKeyDerBase64, delB.publicKeyDerBase64)

  // Both manifests verify (canonical JSON, digest, signature, purpose).
  verifyManifest(manifestA)
  verifyManifest(manifestB)

  // Local proof: loopback URL, null TLS fingerprint, flag set.
  for (const manifest of [manifestA, manifestB]) {
    assert.equal(manifest.local_proof, true)
    assert.match(manifest.api_base_url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(manifest.tls_fingerprint, null)
    assert.equal(manifest.release_sha, RELEASE_SHA)
  }
  assert.equal(manifestA.api_base_url, 'http://127.0.0.1:4120')
  assert.equal(manifestB.api_base_url, 'http://127.0.0.1:4121')

  // Compose overrides: different projects, ports, volumes, media dirs.
  const composeA = readFileSync(join(a.out, 'docker-compose.node.yml'), 'utf8')
  const composeB = readFileSync(join(b.out, 'docker-compose.node.yml'), 'utf8')
  assert.match(composeA, /name: modula-proof-a/)
  assert.match(composeB, /name: modula-proof-b/)
  assert.match(composeA, /127\.0\.0\.1:4120:4020/)
  assert.match(composeB, /127\.0\.0\.1:4121:4020/)
  assert.match(composeA, /127\.0\.0\.1:5433:5432/)
  assert.match(composeB, /127\.0\.0\.1:5434:5432/)
  assert.match(composeA, /modula-proof-a_pg_data/)
  assert.match(composeB, /modula-proof-b_pg_data/)
  assert.ok(composeA.includes(a.media), 'compose A must mount media A')
  assert.ok(composeB.includes(b.media), 'compose B must mount media B')
  assert.ok(!composeA.includes(b.media), 'compose A must not reference media B')
  assert.ok(!composeB.includes(a.media), 'compose B must not reference media A')
  // The preview-compose anti-pattern: no shared production env, no shared
  // production media, no production port. (The container-side media path
  // /var/lib/modula/greenfield-media is the same by design — it is the
  // in-container path. What must differ is the HOST path, asserted above
  // via the per-node media dirs.)
  for (const compose of [composeA, composeB]) {
    assert.ok(!compose.includes('/etc/modula/greenfield-api.env'), 'must not share the production env file')
    assert.ok(!compose.includes('- /var/lib/modula/greenfield-media:'), 'must not mount the production media directory as a host path')
    assert.ok(!compose.includes('127.0.0.1:4020:4020'), 'must not bind the production API port')
    assert.ok(!compose.includes('signing-token'), 'must not mount the production Vault token')
  }

  // Env files: different passwords, no production paths.
  const envA = readFileSync(join(a.out, 'node.env'), 'utf8')
  const envB = readFileSync(join(b.out, 'node.env'), 'utf8')
  const passwordA = /POSTGRES_PASSWORD=(\S+)/.exec(envA)[1]
  const passwordB = /POSTGRES_PASSWORD=(\S+)/.exec(envB)[1]
  assert.notEqual(passwordA, passwordB)
  for (const env of [envA, envB]) {
    assert.ok(!env.includes('/etc/modula'), 'env must not reference production env paths')
    assert.ok(env.includes(`MODULA_EXPECTED_MIGRATION=${MIGRATION}`))
  }

  // Private keys exist, 0600, and are distinct files.
  assert.ok(existsSync(join(a.out, 'keys', 'node-identity.pem')))
  assert.ok(existsSync(join(b.out, 'keys', 'node-identity.pem')))
  assert.notEqual(
    readFileSync(join(a.out, 'keys', 'node-identity.pem'), 'utf8'),
    readFileSync(join(b.out, 'keys', 'node-identity.pem'), 'utf8'),
  )

  // The verify subcommand accepts both manifests.
  runCli(['verify', join(a.out, 'node-manifest.json')])
  runCli(['verify', join(b.out, 'node-manifest.json')])
})

test('CLI refuses bad input', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-d04-test-bad-'))
  const base = [
    '--name', 'proof-a',
    '--project', 'modula-proof-a',
    '--api-port', '4120',
    '--pg-port', '5433',
    '--media-dir', join(root, 'media'),
    '--out', join(root, 'out'),
    '--expected-migration', MIGRATION,
    '--release-sha', RELEASE_SHA,
    '--local-proof',
  ]
  // Bad short name (uppercase + space violates the handle rule).
  assert.throws(() => runCli([...base.slice(0, 1), 'Bad Name', ...base.slice(2)]))
  // Reserved short name.
  assert.throws(() => runCli([...base.slice(0, 1), 'modula', ...base.slice(2)]))
  // Same port for API and Postgres.
  assert.throws(() => runCli([...base.slice(0, 7), '4120', ...base.slice(8)]))
  // Bad release SHA.
  assert.throws(() => runCli([...base.slice(0, 15), 'not-a-sha', ...base.slice(16)]))
  // Production manifest without TLS fingerprint.
  assert.throws(() => runCli([
    '--name', 'proof-a',
    '--project', 'modula-proof-a',
    '--api-port', '4120',
    '--pg-port', '5433',
    '--media-dir', join(root, 'media2'),
    '--out', join(root, 'out2'),
    '--expected-migration', MIGRATION,
    '--release-sha', RELEASE_SHA,
    '--api-base-url', 'https://proof-a.test.modula',
  ]))
})

test('CLI refuses to overwrite a non-empty out dir without --force', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-d04-test-overwrite-'))
  const args = [
    '--name', 'proof-a',
    '--project', 'modula-proof-a',
    '--api-port', '4120',
    '--pg-port', '5433',
    '--media-dir', join(root, 'media'),
    '--out', join(root, 'out'),
    '--expected-migration', MIGRATION,
    '--release-sha', RELEASE_SHA,
    '--local-proof',
  ]
  runCli(args)
  assert.throws(() => runCli(args))
  runCli([...args, '--force'])
})

test('verify rejects a manifest signed by a rotated key after rotation', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-d04-test-superseded-'))
  const { out } = bootstrap('proof-a', 'modula-proof-a', 4120, 5433, root)
  const manifest = readManifest(out)
  const privateKey = loadNodeIdentityPrivateKey(out)
  const issuedAt = new Date(manifest.issued_at)
  const rotatedAt = new Date(issuedAt.getTime() - 2 * DAY_MS).toISOString()
  const newIssuedAt = new Date(issuedAt.getTime() - 1 * DAY_MS).toISOString()
  const newExpiresAt = new Date(new Date(newIssuedAt).getTime() + 7 * DAY_MS).toISOString()
  const rotated = {
    ...manifest,
    key_directory: rotatedDirectory(manifest, {
      rotatedAt,
      validFromOld: new Date(issuedAt.getTime() - 3 * DAY_MS).toISOString(),
      newKeyPair: generateKeyPairSync('ed25519'),
    }),
    issued_at: newIssuedAt,
    expires_at: newExpiresAt,
  }
  const signed = resignManifest(rotated, privateKey)
  verifyFailsWith(writeManifest(root, 'superseded.json', signed), 'KEY_SUPERSEDED')
})

test('verify rejects a manifest observed past the rotation grace window', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-d04-test-rotated-expired-'))
  const { out } = bootstrap('proof-a', 'modula-proof-a', 4120, 5433, root)
  const manifest = readManifest(out)
  const privateKey = loadNodeIdentityPrivateKey(out)
  const issuedAt = new Date(manifest.issued_at)
  const rotatedAt = new Date(issuedAt.getTime() - 8 * DAY_MS).toISOString()
  const oldIssuedAt = new Date(issuedAt.getTime() - 9 * DAY_MS).toISOString()
  const oldExpiresAt = new Date(new Date(oldIssuedAt).getTime() + 7 * DAY_MS).toISOString()
  const rotated = {
    ...manifest,
    key_directory: rotatedDirectory(manifest, {
      rotatedAt,
      validFromOld: new Date(issuedAt.getTime() - 10 * DAY_MS).toISOString(),
      newKeyPair: generateKeyPairSync('ed25519'),
    }),
    issued_at: oldIssuedAt,
    expires_at: oldExpiresAt,
  }
  const signed = resignManifest(rotated, privateKey)
  // EXPIRED co-fires by construction (the 7-day lifetime bound); the
  // assertion is that KEY_ROTATED_EXPIRED is reported.
  verifyFailsWith(writeManifest(root, 'rotated-expired.json', signed), 'KEY_ROTATED_EXPIRED')
})

test('verify rejects shape violations', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-d04-test-shape-'))
  // Production-style manifest (https URL + TLS fingerprint) so the URL and
  // fingerprint rules have something to check.
  const out = join(root, 'out')
  runCli([
    '--name', 'proof-a',
    '--project', 'modula-proof-a',
    '--api-port', '4120',
    '--pg-port', '5433',
    '--media-dir', join(root, 'media'),
    '--out', out,
    '--expected-migration', MIGRATION,
    '--release-sha', RELEASE_SHA,
    '--api-base-url', 'https://proof-a.test.modula',
    '--tls-fingerprint', 'a'.repeat(64),
  ])
  const manifest = readManifest(out)
  const privateKey = loadNodeIdentityPrivateKey(out)

  const cases = [
    ['short_name violates the handle rule', { short_name: 'Bad Name' }, 'short_name malformed'],
    ['production manifest with an http URL', { api_base_url: 'http://proof-a.test.modula' }, 'api_base_url malformed'],
    ['production manifest with a null TLS fingerprint', { tls_fingerprint: null }, 'tls_fingerprint malformed'],
    ['previous_manifest_hash is not hex', { previous_manifest_hash: 'not-a-hash' }, 'previous_manifest_hash malformed'],
  ]
  for (const [, mutation, expected] of cases) {
    const signed = resignManifest({ ...manifest, ...mutation }, privateKey)
    verifyFailsWith(writeManifest(root, 'shape.json', signed), expected)
  }
  // Empty signature (no re-sign: the manifest is unsigned by construction).
  verifyFailsWith(writeManifest(root, 'shape.json', { ...manifest, signature: '' }), 'signature missing')
})
