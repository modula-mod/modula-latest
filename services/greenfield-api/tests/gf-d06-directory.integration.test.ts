import {createHash, generateKeyPairSync} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {GreenfieldSessionService} from '../src/sessions/service.js'
import {createDirectoryService} from '../src/directory/store.js'
import {
  canonicalSignableBytes,
  ed25519Sign,
  mintNodeId,
  publicKeyDerBase64,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'
import type {NodeManifest} from '@modula/greenfield-federation-delivery'
import {createProofDatabase, dropProofDatabase} from './gf-d06-federation-proof-helpers.js'

/**
 * GF-D06-01 directory HTTP proof (Child A wiring): the directory routes
 * registered in the API serve the full registration → proof → certify →
 * lifecycle surface end to end against a disposable database.
 *
 * - AC2: a signed production manifest passes all 10 verification steps
 *   (202 + PoP challenge); a bad manifest is rejected with the failing
 *   step named (step 6 BAD_SIGNATURE, step 8 EXPIRED).
 * - AC2: the PoP nonce challenge, answered with the NODE_IDENTITY key,
 *   creates the record `pending` / trust `unverified` with the short name
 *   held (a second node cannot take it, 409).
 * - AC2: certify against the D04 §5 checklist → `certified` with
 *   certified_at set; operator routes are admin-gated (401/403).
 * - AC3/U6: suspend stops the record being served for new discovery
 *   (getRecordForDiscovery → null) while direct fetch still returns it
 *   explicitly; reinstate restores certification and discovery.
 *   A quarantined peer 404s on direct fetch; a suspended peer does not.
 *
 * Skipped without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL.
 * Runs in CI via the migration-validation job's D06 proof step with the
 * zero-skip guard — NOT via the plain `pnpm api:test` job, which has no
 * database. Test identities only: test.modula.* hosts and contacts.
 */

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

type NodeKey = {
  pair: ReturnType<typeof generateKeyPairSync>
  descriptor: GreenfieldKeyDescriptor
}

function makeKey(keyId: string): NodeKey {
  const pair = generateKeyPairSync('ed25519')
  const descriptor: GreenfieldKeyDescriptor = {
    keyId,
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
  }
  return {pair, descriptor}
}

/** A production manifest (local_proof: false, HTTPS, TLS fingerprint) — the only kind that can be certified. */
function buildProductionManifest(
  nodeId: string,
  key: NodeKey,
  overrides: {shortName?: string; operatorContact?: string; issuedAt?: Date; expiresAt?: Date} = {},
): NodeManifest {
  const issuedAt = overrides.issuedAt ?? new Date(Date.now() - 3600_000)
  const expiresAt = overrides.expiresAt ?? new Date(issuedAt.getTime() + 7 * 24 * 3600_000 - 3600_000)
  const payload = {
    protocol_version: 'greenfield-node-manifest/1.0' as const,
    node_id: nodeId,
    short_name: overrides.shortName ?? `proof-${nodeId.slice(-4)}`,
    key_id: key.descriptor.keyId,
    operator: {name: 'Test Operator', contact: overrides.operatorContact ?? 'operator@test.modula'},
    api_base_url: 'https://node.test.modula',
    tls_fingerprint: sha256Hex('test-tls-leaf'),
    key_directory: {nodeId, keys: [key.descriptor]},
    capabilities: {
      protocol_versions: ['gf-fed-1.0'],
      domains: ['profile', 'posts', 'follows'],
      max_envelope_bytes: 1048576,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0000000000000000000000000000000000000000',
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    previous_manifest_hash: null,
    local_proof: false,
  }
  const digest = sha256Hex(canonicalJsonStringify(payload))
  const signature = ed25519Sign(key.pair.privateKey, canonicalSignableBytes(payload))
  return {...payload, digest, signature}
}

function signNonce(key: NodeKey, nonce: string): string {
  return ed25519Sign(key.pair.privateKey, Buffer.from(nonce, 'utf8'))
}

const FULL_CHECKLIST = {
  operatorIdentity: true,
  certifiedRelease: true,
  tls: true,
  keysOnNode: true,
  backupsRestoreDrill: true,
  abuseContact: true,
}

describeIfDb.sequential('GF-D06-01 directory HTTP proof (registration, certify, lifecycle)', () => {
  let db: ModulaDb | undefined
  let dbName = ''
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  let root = ''
  let adminToken = ''
  let userToken = ''
  const suffix = Math.random().toString(36).slice(2, 10)
  const adminHandle = `gfd06admin${suffix}`.slice(0, 24)
  const userHandle = `gfd06user${suffix}`.slice(0, 24)

  const nodeAId = mintNodeId()
  const nodeAKey = makeKey('d06-dir-node-a-key')
  const nodeAManifest = buildProductionManifest(nodeAId, nodeAKey, {operatorContact: 'operator-a@test.modula'})
  const nodeBId = mintNodeId()
  const nodeBKey = makeKey('d06-dir-node-b-key')
  const nodeBManifest = buildProductionManifest(nodeBId, nodeBKey, {operatorContact: 'operator-b@test.modula'})
  let nodeANonce = ''

  async function seedIdentity(value: {accountId: string; actorId: string; profileId: string; handle: string}) {
    const now = new Date()
    await db!
      .insertInto('greenfield_accounts')
      .values({account_id: value.accountId, primary_handle: value.handle, status: 'active', created_at: now, updated_at: now})
      .execute()
    await db!
      .insertInto('actors')
      .values({id: value.actorId, account_id: value.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1})
      .execute()
    await db!
      .insertInto('profiles')
      .values({
        id: value.profileId, actor_id: value.actorId, handle: value.handle, display_name: value.handle, kind: 'person', bio: '',
        avatar_url: null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
        website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available',
        focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', module_count: 0,
        featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
      })
      .execute()
  }

  const post = (url: string, body: unknown, token?: string) =>
    server!.app.inject({
      method: 'POST',
      url,
      payload: body,
      headers: token ? {authorization: `Bearer ${token}`} : {},
    })
  const get = (url: string, token?: string) =>
    server!.app.inject({method: 'GET', url, headers: token ? {authorization: `Bearer ${token}`} : {}})

  beforeAll(async () => {
    const created = await createProofDatabase(adminDatabaseUrl!, baseDatabaseUrl!, 'directory')
    db = created.db
    dbName = created.name
    const ddl = readFileSync(
      new URL('../../../packages/greenfield-directory/sql/003_greenfield_directory.sql', import.meta.url),
      'utf8',
    )
    await sql.raw(ddl).execute(db)
    root = await mkdtemp(join(tmpdir(), 'modula-gf-d06-directory-'))
    const config = loadConfig({
      NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_API_HOST: '127.0.0.1', MODULA_API_PORT: '4029',
      MODULA_PUBLIC_API_URL: 'https://api.example.test', MODULA_DATABASE_URL: created.url,
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital', MODULA_MEDIA_ROOT: root,
      MODULA_PREVIEW_WRITES_ENABLED: 'true', MODULA_RATE_LIMIT_ENABLED: 'false',
      MODULA_ADMIN_HANDLES: adminHandle,
    })
    const greenfieldSessions = new GreenfieldSessionService(db, config)
    const admin = {accountId: `gfd06-admin-account-${suffix}`, actorId: `gfd06-admin-actor-${suffix}`, profileId: `gfd06-admin-profile-${suffix}`, handle: adminHandle}
    const user = {accountId: `gfd06-user-account-${suffix}`, actorId: `gfd06-user-actor-${suffix}`, profileId: `gfd06-user-profile-${suffix}`, handle: userHandle}
    await seedIdentity(admin)
    await seedIdentity(user)
    // Directory operator routes authenticate through GreenfieldSessionService
    // (greenfield_sessions / greenfield_session_tokens), so issue the tokens
    // with the same config object the server resolves them with.
    adminToken = (await greenfieldSessions.issue(admin.accountId)).accessToken
    userToken = (await greenfieldSessions.issue(user.accountId)).accessToken
    server = await createServer(config)
    await server.app.ready()
  }, 300_000)

  afterAll(async () => {
    await server?.app.close()
    await server?.db.destroy()
    if (db) await dropProofDatabase(adminDatabaseUrl!, db, dbName)
    if (root) await rm(root, {recursive: true, force: true})
  })

  it('AC2 — a signed manifest passes all 10 verification steps: 202 with the PoP challenge', async () => {
    const res = await post('/v1/directory/registrations', nodeAManifest)
    expect(res.statusCode, res.body).toBe(202)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.data).toMatchObject({status: 'challenge', nodeId: nodeAId, shortName: nodeAManifest.short_name, reissue: false})
    expect(typeof body.data.nonce).toBe('string')
    expect(body.data.nonce.length).toBeGreaterThan(0)
    expect(typeof body.data.challengeExpiresAt).toBe('string')
    nodeANonce = body.data.nonce
  })

  it('AC2 — a bad manifest names the failing verification step (step 6: bad signature)', async () => {
    // Only the signature is tampered with: every earlier step (shape,
    // node match, key resolution, purpose, key state) still passes, so the
    // rejection names step 6. The signature check runs before the digest
    // check (step 7), so the stale digest never matters here.
    const bad = {...nodeAManifest, signature: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='}
    const res = await post('/v1/directory/registrations', bad)
    expect(res.statusCode, res.body).toBe(400)
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.message).toMatch(/signature/i)
  })

  it('AC2 — a bad manifest names the failing verification step (step 8: expired)', async () => {
    const expired = buildProductionManifest(mintNodeId(), makeKey('d06-dir-expired-key'), {
      operatorContact: 'operator-expired@test.modula',
      issuedAt: new Date(Date.now() - 8 * 24 * 3600_000),
      expiresAt: new Date(Date.now() - 24 * 3600_000),
    })
    const res = await post('/v1/directory/registrations', expired)
    expect(res.statusCode, res.body).toBe(400)
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.message).toMatch(/expired/i)
  })

  it('AC2 — answering the PoP nonce challenge creates the record pending/unverified with the short name held', async () => {
    const wrong = await post('/v1/directory/registrations/proof', {
      nodeId: nodeAId, nonce: nodeANonce, signature: signNonce(nodeBKey, nodeANonce),
    })
    expect(wrong.statusCode, wrong.body).toBe(400)
    expect(wrong.json().error.message).toMatch(/nonce signature does not verify/i)

    const res = await post('/v1/directory/registrations/proof', {
      nodeId: nodeAId, nonce: nodeANonce, signature: signNonce(nodeAKey, nodeANonce),
    })
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.data.reissued).toBe(false)
    expect(body.data.record).toMatchObject({
      node_id: nodeAId, short_name: nodeAManifest.short_name, status: 'pending', trust_level: 'unverified',
    })
    expect(body.data.record.certified_at).toBeNull()

    // The challenge is single-use: answering it again is a 404, not a replay.
    const replay = await post('/v1/directory/registrations/proof', {
      nodeId: nodeAId, nonce: nodeANonce, signature: signNonce(nodeAKey, nodeANonce),
    })
    expect(replay.statusCode, replay.body).toBe(404)
  })

  it('AC2 — the short name is held: a second node cannot take it (409)', async () => {
    const squat = buildProductionManifest(nodeBId, nodeBKey, {
      shortName: nodeAManifest.short_name,
      operatorContact: 'operator-squat@test.modula',
    })
    const res = await post('/v1/directory/registrations', squat)
    expect(res.statusCode, res.body).toBe(409)
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('CONFLICT')
    expect(body.error.message).toMatch(/already held/i)
  })

  it('AC2 — certify against the checklist: certified with certified_at set (admin-gated)', async () => {
    const unauthenticated = await post(`/v1/directory/nodes/${encodeURIComponent(nodeAId)}/certify`, {checklist: FULL_CHECKLIST})
    expect(unauthenticated.statusCode).toBe(401)
    const forbidden = await post(`/v1/directory/nodes/${encodeURIComponent(nodeAId)}/certify`, {checklist: FULL_CHECKLIST}, userToken)
    expect(forbidden.statusCode).toBe(403)

    const incomplete = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeAId)}/certify`,
      {checklist: {...FULL_CHECKLIST, tls: false, abuseContact: false}},
      adminToken,
    )
    expect(incomplete.statusCode, incomplete.body).toBe(409)
    expect(incomplete.json().error.message).toMatch(/tls, abuseContact/)

    const res = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeAId)}/certify`,
      {checklist: FULL_CHECKLIST},
      adminToken,
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    expect(body.data.record).toMatchObject({node_id: nodeAId, status: 'certified', trust_level: 'certified'})
    expect(typeof body.data.record.certified_at).toBe('string')
    expect(body.data.certification).toMatchObject({node_id: nodeAId, checklist: FULL_CHECKLIST})
  })

  it('AC2 — fetch the record by node_id and by short name', async () => {
    const byId = await get(`/v1/directory/records/${encodeURIComponent(nodeAId)}`)
    expect(byId.statusCode, byId.body).toBe(200)
    expect(byId.json().data.record).toMatchObject({node_id: nodeAId, short_name: nodeAManifest.short_name, status: 'certified'})

    const byName = await get(`/v1/directory/records?short_name=${encodeURIComponent(nodeAManifest.short_name)}`)
    expect(byName.statusCode, byName.body).toBe(200)
    expect(byName.json().data.record).toMatchObject({node_id: nodeAId, short_name: nodeAManifest.short_name})

    const missing = await get(`/v1/directory/records/${encodeURIComponent(mintNodeId())}`)
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('NOT_FOUND')
  })

  it('AC3 — suspend stops the record being served for new discovery; reinstate restores it', async () => {
    const directory = createDirectoryService(db!)
    const servedBefore = await directory.getRecordForDiscovery(nodeAId, new Date())
    expect(servedBefore?.node_id).toBe(nodeAId)

    const suspended = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeAId)}/suspend`,
      {reason: 'abuse report under review'},
      adminToken,
    )
    expect(suspended.statusCode, suspended.body).toBe(200)
    expect(suspended.json().data.record).toMatchObject({node_id: nodeAId, status: 'suspended'})
    expect(typeof suspended.json().data.record.suspended_at).toBe('string')

    // Suspended is not served for new discovery…
    const servedWhileSuspended = await directory.getRecordForDiscovery(nodeAId, new Date())
    expect(servedWhileSuspended).toBeNull()
    // …but direct fetch still returns it explicitly (not a silent 404).
    const direct = await get(`/v1/directory/records/${encodeURIComponent(nodeAId)}`)
    expect(direct.statusCode, direct.body).toBe(200)
    expect(direct.json().data.record).toMatchObject({node_id: nodeAId, status: 'suspended'})

    const reinstated = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeAId)}/reinstate`,
      {reason: 'abuse report cleared'},
      adminToken,
    )
    expect(reinstated.statusCode, reinstated.body).toBe(200)
    expect(reinstated.json().data.record).toMatchObject({node_id: nodeAId, status: 'certified'})

    const servedAfter = await directory.getRecordForDiscovery(nodeAId, new Date())
    expect(servedAfter?.node_id).toBe(nodeAId)
    expect(servedAfter?.status).toBe('certified')
  })

  it('AC3 — the transitions list enumerates the lifecycle (admin only)', async () => {
    const forbidden = await get(`/v1/directory/nodes/${encodeURIComponent(nodeAId)}/transitions`, userToken)
    expect(forbidden.statusCode).toBe(403)
    const res = await get(`/v1/directory/nodes/${encodeURIComponent(nodeAId)}/transitions`, adminToken)
    expect(res.statusCode, res.body).toBe(200)
    const transitions = res.json().data.transitions as Array<{from_status: string | null; to_status: string}>
    expect(transitions.map(t => t.to_status)).toEqual(['pending', 'certified', 'suspended', 'certified'])
    expect(transitions.map(t => t.from_status)).toEqual([null, 'pending', 'certified', 'suspended'])
  })

  it('U6 — a quarantined peer 404s on direct fetch while a suspended peer is still returned explicitly', async () => {
    // Node B: register → proof → certify → suspend.
    const challenge = await post('/v1/directory/registrations', nodeBManifest)
    expect(challenge.statusCode, challenge.body).toBe(202)
    const proof = await post('/v1/directory/registrations/proof', {
      nodeId: nodeBId, nonce: challenge.json().data.nonce, signature: signNonce(nodeBKey, challenge.json().data.nonce),
    })
    expect(proof.statusCode, proof.body).toBe(201)
    const certified = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeBId)}/certify`,
      {checklist: FULL_CHECKLIST},
      adminToken,
    )
    expect(certified.statusCode, certified.body).toBe(200)
    const suspended = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeBId)}/suspend`,
      {reason: 'peer under investigation'},
      adminToken,
    )
    expect(suspended.statusCode, suspended.body).toBe(200)

    // Node A: quarantine.
    const quarantined = await post(
      `/v1/directory/nodes/${encodeURIComponent(nodeAId)}/quarantine`,
      {reason: 'key compromise suspected'},
      adminToken,
    )
    expect(quarantined.statusCode, quarantined.body).toBe(200)
    expect(quarantined.json().data.record).toMatchObject({node_id: nodeAId, status: 'quarantined'})

    // Quarantined: direct fetch and short-name fetch both 404, same shape as missing (U11 anti-enumeration).
    const quarantinedFetch = await get(`/v1/directory/records/${encodeURIComponent(nodeAId)}`)
    expect(quarantinedFetch.statusCode, quarantinedFetch.body).toBe(404)
    expect(quarantinedFetch.json().error.code).toBe('NOT_FOUND')
    const quarantinedByName = await get(`/v1/directory/records?short_name=${encodeURIComponent(nodeAManifest.short_name)}`)
    expect(quarantinedByName.statusCode, quarantinedByName.body).toBe(404)

    // Suspended: direct fetch still returns the record explicitly.
    const suspendedFetch = await get(`/v1/directory/records/${encodeURIComponent(nodeBId)}`)
    expect(suspendedFetch.statusCode, suspendedFetch.body).toBe(200)
    expect(suspendedFetch.json().data.record).toMatchObject({node_id: nodeBId, status: 'suspended'})
  })
})
