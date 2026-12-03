#!/usr/bin/env node
/**
 * Bootstrap a second, independent GreenField node (GF-D04-01).
 *
 * Generates everything a new node needs and nothing else:
 *  - a node ID (gf-node:<uuidv7>, docs/node/01-node-identity.md),
 *  - NODE_IDENTITY + IDENTITY_DELEGATION Ed25519 keypairs, generated on this
 *    host (private keys written 0600, never transmitted, never committed),
 *  - node-scoped secrets (Postgres/Redis/role passwords, fresh random),
 *  - a node env file and a Docker Compose override (own project, ports,
 *    volumes, network, media directory — no shared state with any other
 *    node, and no reference to /etc/modula production files),
 *  - the signed node manifest (docs/node/03-node-manifest.md), self-verified
 *    with the core peer checks before the CLI finishes (the hash-chain
 *    check lives in the directory verifier, D06).
 *
 * The CLI never starts Docker, never writes into the repo checkout or into
 * /etc/modula, never touches production, and never provisions a host. The
 * operator starts the node with the printed `docker compose` command, runs
 * migrations with the same command the deploy uses, and submits the manifest
 * to the Master directory (docs/node/02-bootstrap.md §3).
 *
 * Usage:
 *   node tools/node-bootstrap/bootstrap-node.mjs \
 *     --name <short-name> --project <compose-project> \
 *     --api-port <port> --pg-port <port> --media-dir <path> \
 *     --out <dir> --expected-migration <migration-id> \
 *     [--local-proof] [--release-sha <40-hex>] \
 *     [--operator-name <name>] [--operator-contact <contact>] \
 *     [--api-base-url <url>] [--tls-fingerprint <hex>] [--force]
 *
 *   node tools/node-bootstrap/bootstrap-node.mjs verify <manifest.json>
 *     Verifies a manifest file with the core peer checks (docs/node/03-node-manifest.md §5)
 *     and exits 0 only if it verifies (cryptographically) — reporting
 *     LOCAL_PROOF separately when the manifest is a local proof.
 *
 * --local-proof marks the manifest as a disposable local proof (loopback
 * api_base_url, null TLS fingerprint). A production manifest requires
 * --api-base-url (https) and --tls-fingerprint (SHA-256 hex of the TLS leaf
 * SPKI DER). --release-sha defaults to the checkout's HEAD (git rev-parse).
 * --expected-migration is required: the API refuses to start if the DB tip
 * does not match it (see ops/deploy/greenfield-production.sh).
 */
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJsonStringify } from '../../packages/greenfield-protocol/src/canonical-json.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const SHORT_NAME_RE = /^[a-z0-9]+([._-][a-z0-9]+)*$/
const RESERVED_SHORT_NAMES = new Set(['modula', 'master', 'greenfield', 'system', 'relay', 'test'])
const NODE_ID_RE = /^gf-node:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA40_RE = /^[0-9a-f]{40}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const MAX_MANIFEST_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

function fail(message) {
  console.error('bootstrap-node: ' + message)
  process.exit(1)
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    if (key === 'local-proof' || key === 'force') {
      args[key] = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) fail(`--${key} requires a value`)
    args[key] = value
    i += 1
  }
  return args
}

function mintUuidv7(now = Date.now()) {
  const bytes = randomBytes(16)
  const ms = BigInt(now)
  bytes[0] = Number((ms >> 40n) & 0xffn)
  bytes[1] = Number((ms >> 32n) & 0xffn)
  bytes[2] = Number((ms >> 24n) & 0xffn)
  bytes[3] = Number((ms >> 16n) & 0xffn)
  bytes[4] = Number((ms >> 8n) & 0xffn)
  bytes[5] = Number(ms & 0xffn)
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function mintNodeId() {
  return `gf-node:${mintUuidv7()}`
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function spkiDerBase64(keyObject) {
  return keyObject.export({ format: 'der', type: 'spki' }).toString('base64')
}

function gitHeadSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

// The rotation grace window (docs/node/03-node-manifest.md §5 step 5): a
// manifest signed by a ROTATED key verifies only inside it.
const MAX_ROTATION_GRACE_MS = 7 * 24 * 60 * 60 * 1000

function isValidApiBaseUrl(url, localProof) {
  try {
    const parsed = new URL(url)
    if (localProof) {
      return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    }
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

// checkManifest runs the core peer checks (docs/node/03-node-manifest.md
// §5) — everything except the hash-chain check (step 9), which needs the
// previous manifest and lives in the directory verifier (D06). Unlike a
// peer it reports ALL failures at once rather than first-failure-wins, so
// a bad manifest shows everything wrong with it in one run. The key
// directory is the one embedded in the manifest; a peer checks against
// the directory record instead.
function checkManifest(manifest, now = new Date()) {
  const failures = []
  const payload = { ...manifest }
  delete payload.digest
  delete payload.signature
  const localProof = manifest.local_proof === true
  // 1. Shape.
  if (manifest.protocol_version !== 'greenfield-node-manifest/1.0') failures.push('protocol_version mismatch')
  if (typeof manifest.node_id !== 'string' || !NODE_ID_RE.test(manifest.node_id)) failures.push('node_id malformed')
  if (
    typeof manifest.short_name !== 'string' ||
    manifest.short_name.length < 3 ||
    manifest.short_name.length > 30 ||
    !SHORT_NAME_RE.test(manifest.short_name) ||
    RESERVED_SHORT_NAMES.has(manifest.short_name)
  ) {
    failures.push('short_name malformed')
  }
  if (!isValidApiBaseUrl(manifest.api_base_url, localProof)) failures.push('api_base_url malformed')
  if (localProof) {
    if (manifest.tls_fingerprint !== null) failures.push('tls_fingerprint malformed')
  } else if (typeof manifest.tls_fingerprint !== 'string' || !SHA256_HEX_RE.test(manifest.tls_fingerprint)) {
    failures.push('tls_fingerprint malformed')
  }
  if (
    manifest.previous_manifest_hash !== null &&
    (typeof manifest.previous_manifest_hash !== 'string' || !SHA256_HEX_RE.test(manifest.previous_manifest_hash))
  ) {
    failures.push('previous_manifest_hash malformed')
  }
  if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) failures.push('signature missing')
  if (typeof manifest.key_id !== 'string' || manifest.key_id.length === 0) failures.push('key_id malformed')
  // 2. Node match.
  if (manifest.key_directory?.nodeId !== manifest.node_id) failures.push('key directory nodeId mismatch')
  // 3. Key resolution.
  const key = (manifest.key_directory?.keys ?? []).find(item => item.keyId === manifest.key_id) ?? null
  if (key === null) failures.push('UNKNOWN_KEY')
  // 4. Purpose — checked BEFORE the signature.
  if (key !== null && key.purpose !== 'NODE_IDENTITY') failures.push('WRONG_KEY_PURPOSE')
  // 5. Key state — REVOKED never verifies; ROTATED verifies only inside the
  // 7-day grace window (issued before the rotation, observed within 7 days
  // after it). Issued after the rotation -> KEY_SUPERSEDED; observed past
  // the window -> KEY_ROTATED_EXPIRED. A ROTATED key with a missing or
  // unparseable rotatedAt fails closed as KEY_ROTATED_EXPIRED: no grace
  // window can be established.
  const issuedAt = new Date(manifest.issued_at).getTime()
  const expiresAt = new Date(manifest.expires_at).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) failures.push('issued_at/expires_at malformed')
  if (key !== null && key.state === 'REVOKED') failures.push('KEY_REVOKED')
  if (key !== null && key.state === 'ROTATED') {
    const rotatedMs = key.rotatedAt ? new Date(key.rotatedAt).getTime() : Number.NaN
    if (Number.isNaN(rotatedMs) || Number.isNaN(issuedAt)) {
      failures.push('KEY_ROTATED_EXPIRED')
    } else if (issuedAt >= rotatedMs) {
      failures.push('KEY_SUPERSEDED')
    } else if (now.getTime() > rotatedMs + MAX_ROTATION_GRACE_MS) {
      failures.push('KEY_ROTATED_EXPIRED')
    }
  }
  // 6. Signature (spec order: signature before digest).
  const canonical = canonicalJsonStringify(payload)
  if (key !== null && key.purpose === 'NODE_IDENTITY') {
    try {
      const publicKey = { key: Buffer.from(key.publicKeyDerBase64, 'base64'), format: 'der', type: 'spki' }
      const ok = verify(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(manifest.signature, 'base64'))
      if (!ok) failures.push('signature mismatch')
    } catch {
      failures.push('signature verification threw')
    }
  }
  // 7. Digest.
  if (sha256Hex(canonical) !== manifest.digest) failures.push('digest mismatch')
  // 8. Time.
  if (!Number.isNaN(issuedAt) && issuedAt > now.getTime()) failures.push('NOT_YET_VALID')
  if (!Number.isNaN(expiresAt) && expiresAt <= now.getTime()) failures.push('EXPIRED')
  if (!Number.isNaN(issuedAt) && !Number.isNaN(expiresAt) && expiresAt - issuedAt > MAX_MANIFEST_LIFETIME_MS) failures.push('TTL_EXCEEDED')
  // 9. Hash chain — NOT run here: it needs the previous manifest, which the
  // CLI does not have. Lives in the directory verifier (D06).
  return { failures, localProof }
}

function verifyCommand(manifestPath) {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    fail(`cannot read manifest ${manifestPath}: ${error.message}`)
  }
  const result = checkManifest(manifest)
  if (result.failures.length > 0) {
    console.error('Manifest DOES NOT VERIFY: ' + result.failures.join('; '))
    process.exit(1)
  }
  if (result.localProof) {
    console.log(`Manifest verifies cryptographically for node ${manifest.node_id}, but is a LOCAL PROOF (local_proof: true) — certification-ineligible.`)
  } else {
    console.log(`Manifest verifies for node ${manifest.node_id}.`)
  }
}

function bootstrapCommand(args) {
  const required = ['name', 'project', 'api-port', 'pg-port', 'media-dir', 'out', 'expected-migration']
  for (const key of required) {
    if (!args[key]) fail(`--${key} is required`)
  }
  const shortName = args.name
  if (shortName.length < 3 || shortName.length > 30 || !SHORT_NAME_RE.test(shortName)) {
    fail(`--name must be 3-30 chars, lowercase letters/numbers/single separators (the handle rule): got ${JSON.stringify(shortName)}`)
  }
  if (RESERVED_SHORT_NAMES.has(shortName)) fail(`--name ${JSON.stringify(shortName)} is reserved and cannot be registered`)
  const apiPort = Number(args['api-port'])
  const pgPort = Number(args['pg-port'])
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) fail(`--api-port must be a port number: got ${args['api-port']}`)
  if (!Number.isInteger(pgPort) || pgPort < 1 || pgPort > 65535) fail(`--pg-port must be a port number: got ${args['pg-port']}`)
  if (apiPort === pgPort) fail('--api-port and --pg-port must differ')
  const outDir = resolve(args.out)
  if (existsSync(outDir) && readdirSync(outDir).length > 0 && !args.force) {
    fail(`--out ${outDir} exists and is not empty (pass --force to overwrite)`)
  }
  const localProof = args['local-proof'] === true
  let apiBaseUrl
  let tlsFingerprint
  if (localProof) {
    apiBaseUrl = `http://127.0.0.1:${apiPort}`
    tlsFingerprint = null
    if (args['api-base-url'] || args['tls-fingerprint']) fail('--api-base-url / --tls-fingerprint are not allowed with --local-proof (loopback proof uses a null fingerprint)')
  } else {
    apiBaseUrl = args['api-base-url']
    tlsFingerprint = args['tls-fingerprint']
    if (!apiBaseUrl || !apiBaseUrl.startsWith('https://')) fail('a production manifest requires --api-base-url (https)')
    if (!tlsFingerprint || !SHA256_HEX_RE.test(tlsFingerprint)) fail('a production manifest requires --tls-fingerprint (lowercase hex SHA-256 of the TLS leaf SPKI DER)')
  }
  let releaseSha = args['release-sha']
  if (releaseSha === undefined) {
    releaseSha = gitHeadSha()
    if (releaseSha === null) fail('cannot determine the release SHA from git; pass --release-sha <40-hex>')
  }
  if (!SHA40_RE.test(releaseSha)) fail(`--release-sha must be 40 lowercase hex chars: got ${releaseSha}`)
  const operatorName = args['operator-name'] ?? 'Node Operator'
  const operatorContact = args['operator-contact'] ?? 'operator@example.invalid'

  const issuedAt = new Date()
  const expiresAt = new Date(issuedAt.getTime() + MAX_MANIFEST_LIFETIME_MS)
  const nodeId = mintNodeId()
  const nodeIdentity = generateKeyPairSync('ed25519')
  const delegation = generateKeyPairSync('ed25519')
  const keyDirectory = {
    nodeId,
    keys: [
      {
        keyId: 'node-identity-01',
        purpose: 'NODE_IDENTITY',
        algorithm: 'Ed25519',
        publicKeyDerBase64: spkiDerBase64(nodeIdentity.publicKey),
        validFrom: issuedAt.toISOString(),
        validUntil: null,
        state: 'ACTIVE',
        rotatedFromKeyId: null,
        rotatedAt: null,
      },
      {
        keyId: 'del-2026-12-03-01',
        purpose: 'IDENTITY_DELEGATION',
        algorithm: 'Ed25519',
        publicKeyDerBase64: spkiDerBase64(delegation.publicKey),
        validFrom: issuedAt.toISOString(),
        validUntil: null,
        state: 'ACTIVE',
        rotatedFromKeyId: null,
        rotatedAt: null,
      },
    ],
  }
  const manifestPayload = {
    protocol_version: 'greenfield-node-manifest/1.0',
    node_id: nodeId,
    short_name: shortName,
    key_id: 'node-identity-01',
    operator: { name: operatorName, contact: operatorContact },
    api_base_url: apiBaseUrl,
    tls_fingerprint: tlsFingerprint,
    key_directory: keyDirectory,
    capabilities: {
      protocol_versions: ['gf-fed-1.0'],
      domains: ['profile', 'posts', 'follows'],
      max_envelope_bytes: 1048576,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: releaseSha,
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    previous_manifest_hash: null,
    local_proof: localProof,
  }
  const canonical = canonicalJsonStringify(manifestPayload)
  const manifest = {
    ...manifestPayload,
    digest: sha256Hex(canonical),
    signature: sign(null, Buffer.from(canonical, 'utf8'), nodeIdentity.privateKey).toString('base64'),
  }

  // Self-verification with the core peer checks (no hash-chain check: the
  // CLI has no previous manifest; D06). Refuse to finish on any failure.
  const check = checkManifest(manifest)
  if (check.failures.length > 0) {
    fail('self-verification of the generated manifest failed: ' + check.failures.join('; '))
  }

  const mediaDir = resolve(args['media-dir'])
  const project = args.project
  const postgresPassword = randomBytes(32).toString('hex')
  const redisPassword = randomBytes(32).toString('hex')
  const migratorPassword = randomBytes(32).toString('hex')
  const apiPassword = randomBytes(32).toString('hex')
  const readonlyPassword = randomBytes(32).toString('hex')
  const backupPassword = randomBytes(32).toString('hex')

  const envFile = [
    '# Node env file generated by tools/node-bootstrap/bootstrap-node.mjs.',
    '# Node-scoped secrets. NEVER copy production env files here and NEVER',
    '# commit this file: it holds live passwords for this node only.',
    `NODE_ID=${nodeId}`,
    `NODE_SHORT_NAME=${shortName}`,
    'POSTGRES_DB=modula',
    'POSTGRES_USER=modula_admin',
    `POSTGRES_PASSWORD=${postgresPassword}`,
    `MODULA_MIGRATOR_PASSWORD=${migratorPassword}`,
    `MODULA_API_PASSWORD=${apiPassword}`,
    `MODULA_READONLY_PASSWORD=${readonlyPassword}`,
    `MODULA_BACKUP_PASSWORD=${backupPassword}`,
    `REDIS_PASSWORD=${redisPassword}`,
    `MODULA_RELEASE_SHA=${releaseSha}`,
    `MODULA_EXPECTED_MIGRATION=${args['expected-migration']}`,
    `MODULA_WORKER_ID=greenfield-worker-${shortName}-${releaseSha.slice(0, 8)}`,
    'MODULA_ONLINE_SIGNING_ENABLED=false',
    '',
  ].join('\n')

  const composeFile = [
    `# Docker Compose override for GreenField node ${shortName} (${nodeId}).`,
    '# Generated by tools/node-bootstrap/bootstrap-node.mjs. It differs from',
    '# ops/docker/compose.production.yml in exactly the independence-checklist',
    '# items (docs/node/02-bootstrap.md §2): own project, ports, volumes,',
    '# network, media directory, env file — and no signing-vault mount,',
    '# because online signing stays disabled until this node has its own Vault.',
    `# Start with: docker compose -p ${project} -f ${join(outDir, 'docker-compose.node.yml')} up -d`,
    `name: ${project}`,
    '',
    'services:',
    '  greenfield-postgres:',
    '    image: postgres:16.9-alpine',
    '    restart: unless-stopped',
    '    mem_limit: 8g',
    '    cpus: 4',
    '    environment:',
    '      POSTGRES_DB: modula',
    '      POSTGRES_USER: modula_admin',
    '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}',
    '      MODULA_MIGRATOR_PASSWORD: ${MODULA_MIGRATOR_PASSWORD}',
    '      MODULA_API_PASSWORD: ${MODULA_API_PASSWORD}',
    '      MODULA_READONLY_PASSWORD: ${MODULA_READONLY_PASSWORD}',
    '      MODULA_BACKUP_PASSWORD: ${MODULA_BACKUP_PASSWORD}',
    '    env_file:',
    `      - ${join(outDir, 'node.env')}`,
    '    volumes:',
    `      - ${project}_pg_data:/var/lib/postgresql/data`,
    `      - ${join(REPO_ROOT, 'ops', 'docker', 'postgres', 'init-roles.sh')}:/docker-entrypoint-initdb.d/10-init-roles.sh:ro`,
    '    ports:',
    `      - '127.0.0.1:${pgPort}:5432'`,
    '    networks:',
    '      - node_internal',
    '    healthcheck:',
    '      test: [\'CMD-SHELL\', \'pg_isready -U modula_admin -d modula\']',
    '      interval: 10s',
    '      timeout: 5s',
    '      retries: 10',
    '',
    '  greenfield-redis:',
    '    image: redis:7.4-alpine',
    '    restart: unless-stopped',
    '    mem_limit: 512m',
    '    cpus: 1',
    '    command:',
    '      - sh',
    '      - -ceu',
    '      - exec redis-server --appendonly no --save "" --requirepass "$$REDIS_PASSWORD"',
    '    env_file:',
    `      - ${join(outDir, 'node.env')}`,
    '    networks:',
    '      - node_internal',
    '    healthcheck:',
    '      test: [\'CMD-SHELL\', \'redis-cli -a "$$REDIS_PASSWORD" ping | grep -q PONG\']',
    '      interval: 10s',
    '      timeout: 5s',
    '      retries: 10',
    '',
    '  greenfield-api:',
    '    build:',
    `      context: ${REPO_ROOT}`,
    '      dockerfile: ops/docker/greenfield-api.Dockerfile',
    '      additional_contexts:',
    '        modula-module-standard: /root/modula-mod/modula-module-standard',
    `    image: modula-greenfield-api-${shortName}-${releaseSha.slice(0, 8)}`,
    '    restart: unless-stopped',
    '    init: true',
    '    stop_grace_period: 45s',
    '    mem_limit: 2g',
    '    cpus: 4',
    '    env_file:',
    `      - ${join(outDir, 'node.env')}`,
    '    environment:',
    `      MODULA_RELEASE_SHA: ${releaseSha}`,
    `      MODULA_EXPECTED_MIGRATION: ${args['expected-migration']}`,
    `      MODULA_WORKER_ID: greenfield-worker-${shortName}-${releaseSha.slice(0, 8)}`,
    '    volumes:',
    `      - ${mediaDir}:/var/lib/modula/greenfield-media`,
    '    ports:',
    `      - '127.0.0.1:${apiPort}:4020'`,
    '    depends_on:',
    '      greenfield-postgres:',
    '        condition: service_healthy',
    '      greenfield-redis:',
    '        condition: service_healthy',
    '    networks:',
    '      - node_internal',
    '    healthcheck:',
    '      test: [\'CMD\', \'node\', \'-e\', "fetch(\'http://127.0.0.1:4020/v1/health/live\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]',
    '      interval: 15s',
    '      timeout: 5s',
    '      retries: 10',
    '    security_opt:',
    '      - no-new-privileges:true',
    '',
    '  greenfield-worker:',
    '    build:',
    `      context: ${REPO_ROOT}`,
    '      dockerfile: ops/docker/greenfield-worker.Dockerfile',
    '      additional_contexts:',
    '        modula-module-standard: /root/modula-mod/modula-module-standard',
    `    image: modula-greenfield-worker-${shortName}-${releaseSha.slice(0, 8)}`,
    '    restart: unless-stopped',
    '    init: true',
    '    stop_grace_period: 45s',
    '    mem_limit: 2g',
    '    cpus: 4',
    '    env_file:',
    `      - ${join(outDir, 'node.env')}`,
    '    environment:',
    `      MODULA_RELEASE_SHA: ${releaseSha}`,
    `      MODULA_EXPECTED_MIGRATION: ${args['expected-migration']}`,
    `      MODULA_WORKER_ID: greenfield-worker-${shortName}-${releaseSha.slice(0, 8)}`,
    '    volumes:',
    `      - ${mediaDir}:/var/lib/modula/greenfield-media`,
    '    depends_on:',
    '      greenfield-postgres:',
    '        condition: service_healthy',
    '      greenfield-redis:',
    '        condition: service_healthy',
    '      greenfield-api:',
    '        condition: service_healthy',
    '    networks:',
    '      - node_internal',
    '    security_opt:',
    '      - no-new-privileges:true',
    '',
    'networks:',
    '  node_internal:',
    '    driver: bridge',
    '',
    'volumes:',
    `  ${project}_pg_data:`,
    '',
  ].join('\n')

  mkdirSync(join(outDir, 'keys'), { recursive: true })
  writeFileSync(join(outDir, 'keys', 'node-identity.pem'), nodeIdentity.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  chmodSync(join(outDir, 'keys', 'node-identity.pem'), 0o600)
  writeFileSync(join(outDir, 'keys', 'identity-delegation.pem'), delegation.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  chmodSync(join(outDir, 'keys', 'identity-delegation.pem'), 0o600)
  writeFileSync(join(outDir, 'node.env'), envFile)
  writeFileSync(join(outDir, 'docker-compose.node.yml'), composeFile)
  writeFileSync(join(outDir, 'node-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

  console.log(`Node bootstrapped: ${nodeId} (${shortName})`)
  console.log(`  out:            ${outDir}`)
  console.log(`  manifest:       ${join(outDir, 'node-manifest.json')} (digest ${manifest.digest.slice(0, 16)}…, self-verified)`)
  console.log(`  api:            ${apiBaseUrl} (host port ${apiPort})`)
  console.log(`  postgres:       127.0.0.1:${pgPort} (volume ${project}_pg_data)`)
  console.log(`  media:          ${mediaDir}`)
  console.log(`  local proof:    ${localProof}`)
  console.log('Next steps (docs/node/02-bootstrap.md §3):')
  console.log(`  1. Apply migrations: node dist/scripts/db-migrate.js (from the repo checkout, against this node'"'"'s database)`)
  console.log(`  2. Start the node: docker compose -p ${project} -f ${join(outDir, 'docker-compose.node.yml')} up -d`)
  console.log(`  3. Health: curl http://127.0.0.1:${apiPort}/v1/health/live ; curl http://127.0.0.1:${apiPort}/v1/version`)
  console.log(`  4. Verify the manifest: node tools/node-bootstrap/bootstrap-node.mjs verify ${join(outDir, 'node-manifest.json')}`)
  console.log('  5. Register: submit the manifest to the Master directory (docs/node/04-node-directory.md §2).')
}

function main() {
  const argv = process.argv.slice(2)
  if (argv[0] === 'verify') {
    if (!argv[1]) fail('usage: bootstrap-node.mjs verify <manifest.json>')
    verifyCommand(argv[1])
    return
  }
  bootstrapCommand(parseArgs(argv))
}

main()
