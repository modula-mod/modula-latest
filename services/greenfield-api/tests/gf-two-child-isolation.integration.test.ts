import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createServer as createHttpServer, request as httpRequest, type Server} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  FEDERATION_INBOX_PATH,
  TRANSPORT_NONCE_HEADER,
  createFederationInboxHandler,
  createFederationInboxHttpHandler,
  loadFederationNodeState,
  parseFederationNodeConfig,
  verifyManifest,
  type FederationNodeState,
  type NodeManifest,
} from '@modula/greenfield-federation-delivery'
import {federationEligibility} from '@modula/greenfield-federation'
import {mintPrincipalId, uuidv7} from '@modula/greenfield-identity'
import type {ModulaDb} from '../src/database/client.js'
import {FederationDeliveryEngine} from '../src/federation/delivery-engine.js'
import {FederationDeliveryStore} from '../src/federation/delivery-store.js'
import {FederationInboxStore} from '../src/federation/inbox-store.js'
import {FederationOutboxStore} from '../src/federation/outbox-store.js'
import {createSafePeerPost, type PostFrame} from '../src/federation/peer-post.js'
import {
  applyFederationDdl,
  buildDirectoryDocument,
  buildDiscoveryRecord,
  buildRecord,
  createProofDatabase,
  dropProofDatabase,
  makeKey,
} from './gf-d06-federation-proof-helpers.js'

/**
 * Two communicating Children, in isolation (2026-12-15).
 *
 * This joins the pieces the earlier proofs left separate, and only those
 * pieces. Both Children are initialised by the real ops/node first-boot
 * path (init-node.mjs over the D04 bootstrap CLI: own node id, own
 * Ed25519 keys at 0600, own signed local-proof manifest, own per-service
 * env), each gets its own fully migrated Postgres database and its own
 * media directory, and each loads itself through the node runtime seam
 * (parseFederationNodeConfig -> loadFederationNodeState: verified
 * manifest, pinned roots, Master-signed snapshot, own-identity binding).
 * Delivery runs the real D05 engine and safe peer POST over loopback HTTP
 * into a proof harness whose only job is to hand bytes to the seam's
 * inbox handler in front of the real D05 inbox store.
 *
 * The trust domain is disposable and test-only: local-proof manifests are
 * certification-ineligible, so the directory here is signed by a throwaway
 * key pinned by this test and local proof is allowed explicitly on both
 * nodes, exactly as docs/node/07-runtime-seam.md requires. Principals are
 * minted by the test because no account has one yet. The harness is NOT a
 * mounted API route, the federation tables are proof DDL, and nothing
 * here lets anyone migrate an account. See
 * docs/node/08-two-child-isolation.md for the honest limits.
 *
 * Skipped without MODULA_TEST_DATABASE_URL + MODULA_TEST_ADMIN_DATABASE_URL;
 * CI runs it with the zero-skip guard and an exact count.
 */

const baseDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const adminDatabaseUrl = process.env.MODULA_TEST_ADMIN_DATABASE_URL
const describeIfDb = baseDatabaseUrl && adminDatabaseUrl ? describe : describe.skip
const REPO = fileURLToPath(new URL('../../..', import.meta.url))

type Child = {
  label: 'a' | 'b'
  dir: string
  mediaDir: string
  port: number
  manifest: NodeManifest
  db: ModulaDb
  dbName: string
  state: FederationNodeState
  inbox: FederationInboxStore
  principalId: string
  server?: Server
}

/** Ask the kernel for a free loopback port, then hand it back for the manifest. */
async function freePort(): Promise<number> {
  const probe = createHttpServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (!address || typeof address === 'string') throw new Error('probe did not bind')
  const port = address.port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

describeIfDb.sequential('two communicating Children in isolation', () => {
  const root = mkdtempSync(join(tmpdir(), 'gf-two-children-'))
  const testMaster = makeKey('two-child-test-master')
  const discoveries = new Map<string, ReturnType<typeof buildDiscoveryRecord>>()
  let a: Child
  let b: Child

  function configFor(dir: string, allowLocalProof: boolean) {
    return parseFederationNodeConfig({
      MODULA_FEDERATION_ENABLED: 'true',
      MODULA_FEDERATION_NODE_DIR: dir,
      MODULA_FEDERATION_DIRECTORY_SNAPSHOT: join(root, 'directory-snapshot.json'),
      MODULA_FEDERATION_TRUST_ROOTS: join(root, 'trust-roots.json'),
      MODULA_FEDERATION_ALLOW_LOCAL_PROOF: allowLocalProof ? 'true' : 'false',
    })
  }

  /**
   * Loopback HTTP through the real bounded edge adapter (inbox-http.ts):
   * exact route, declared/chunked body cap from this node's own manifest,
   * whole-body deadline, then the seam handler. It holds no peer key and
   * makes no trust decision of its own. Still not a mounted API route.
   */
  async function startInbox(child: Child): Promise<void> {
    const handler = createFederationInboxHandler({
      identity: child.state.identity,
      snapshot: child.state.snapshot,
      receiver: child.inbox,
      allowLocalProof: child.state.allowLocalProof,
    })
    const edge = createFederationInboxHttpHandler({
      handler,
      maxEnvelopeBytes: child.state.identity.maxEnvelopeBytes,
    })
    const server = createHttpServer((req, res) => void edge(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(child.port, '127.0.0.1', resolve)
    })
    child.server = server
  }

  async function stopInbox(child: Child): Promise<void> {
    if (!child.server) return
    child.server.closeAllConnections?.()
    await new Promise<void>(resolve => child.server!.close(() => resolve()))
    child.server = undefined
  }

  /** Fresh socket every time (agent: false): a pooled keep-alive socket to a restarted Child is a test artifact, not federation behaviour. */
  function postRaw(child: Child, body: string, headers: Record<string, string>): Promise<{status: number; body: {reason: string}}> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {host: '127.0.0.1', port: child.port, method: 'POST', path: FEDERATION_INBOX_PATH, headers, agent: false},
        res => {
          const parts: Buffer[] = []
          res.on('data', chunk => parts.push(chunk as Buffer))
          res.on('end', () => resolve({status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString('utf8')) as {reason: string}}))
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  }

  function engineFor(child: Child, postFrame: PostFrame = createSafePeerPost()) {
    return new FederationDeliveryEngine({
      db: child.db,
      deliveryStore: new FederationDeliveryStore(),
      // The sender resolves peers from the same pinned snapshot the seam
      // loaded for this node, never from anything a peer supplied.
      loadPeerDirectory: () => ({
        document: child.state.snapshot.document,
        manifests: child.state.snapshot.manifests,
        trustRoots: child.state.snapshot.trustRoots,
      }),
      discoverHomeNode: principalId => discoveries.get(principalId) ?? null,
      postFrame,
      retryDelayMs: () => 0,
    })
  }

  /**
   * Sign one follow from a Child's own outbox, through the seam loader's
   * narrow signing closures (`envelopeSigner` + `payloadBindingSigner` on
   * the loaded identity). The private key never leaves the loader: this
   * test no longer reads any node's 0600 identity key from disk to sign.
   * The flow below is the D05 path the `signFollow` helper proved with a
   * raw key — eligibility check, per-aggregate sequence allocation,
   * envelope row and payload binding in one transaction — with the two
   * signatures now produced by the closures instead of a caller-held key.
   * The proof's claims do not change.
   */
  async function signFrom(sender: Child, target: Child, aggregateId: string) {
    const identity = sender.state.identity
    const payload = {
      type: 'notification.follow',
      actor_principal_id: sender.principalId,
      target_principal_id: target.principalId,
      followed_at: new Date().toISOString(),
    }
    const eligibility = federationEligibility('notification.follow', 'public')
    if (!eligibility.eligible) throw new Error(eligibility.detail)
    return sender.db.transaction().execute(async trx => {
      const outboxEventId = `outbox-${uuidv7()}`
      await trx
        .insertInto('outbox_events')
        .values({
          id: outboxEventId,
          event_type: 'notification.follow',
          aggregate_type: 'test-aggregate',
          aggregate_id: aggregateId,
          payload,
          created_at: new Date(),
          published_at: null,
          attempt_count: 0,
          last_error: null,
        })
        .execute()
      const sequenceRow = await sql<{sequence: number}>`
        INSERT INTO federation_outbox_sequences (aggregate_id, next_sequence)
        VALUES (${aggregateId}, 2)
        ON CONFLICT (aggregate_id) DO UPDATE
          SET next_sequence = federation_outbox_sequences.next_sequence + 1
        RETURNING next_sequence - 1 AS sequence
      `.execute(trx)
      const sequence = sequenceRow.rows[0]?.sequence
      if (!sequence) throw new Error(`Failed to allocate a federation sequence for aggregate ${aggregateId}`)
      const envelope = identity.envelopeSigner({
        eventId: uuidv7(),
        principalId: sender.principalId,
        aggregateId,
        sequence,
        privacyClassification: 'public',
      })
      await sql`
        INSERT INTO federation_outbox_envelopes
          (event_id, outbox_event_id, origin_node_id, principal_id, aggregate_id, sequence, digest, signature, key_id, expiry, privacy_classification)
        VALUES (${envelope.event_id}, ${outboxEventId}, ${envelope.origin_node_id}, ${envelope.principal_id},
          ${envelope.aggregate_id}, ${envelope.sequence_or_clock}, ${envelope.digest}, ${envelope.signature},
          ${identity.keyDescriptor.keyId}, ${envelope.expiry}, ${envelope.privacy_classification})
      `.execute(trx)
      // Payload binding, mirroring FederationDeliveryStore.bindPayload's
      // writes, with the signature from the loader closure instead of the
      // raw key bindPayload takes.
      const binding = identity.payloadBindingSigner({eventId: envelope.event_id, payload})
      const updated = await sql`
        UPDATE federation_outbox_envelopes
        SET payload_digest = ${binding.payloadDigest}, payload_signature = ${binding.payloadSignature}
        WHERE event_id = ${envelope.event_id}
      `.execute(trx)
      if (updated.numAffectedRows !== 1n) {
        throw new Error(`No signed envelope row for event ${envelope.event_id}; the envelope insert must run first`)
      }
      await sql`
        INSERT INTO federation_delivery_state (event_id, status)
        VALUES (${envelope.event_id}, 'pending')
        ON CONFLICT (event_id) DO NOTHING
      `.execute(trx)
      return {envelope, payload}
    })
  }

  async function applied(child: Child, aggregateId: string) {
    const result = await sql<{event_id: string; sequence: number}>`
      SELECT event_id, sequence FROM federation_inbox_applied WHERE aggregate_id = ${aggregateId} ORDER BY sequence ASC
    `.execute(child.db)
    return result.rows
  }

  beforeAll(async () => {
    const partials: Array<Omit<Child, 'state' | 'inbox'>> = []
    for (const label of ['a', 'b'] as const) {
      const port = await freePort()
      const dir = join(root, `child-${label}`)
      execFileSync(
        process.execPath,
        [join(REPO, 'ops/node/init-node.mjs'), '--out', dir, '--port', String(port), '--name', `child-${label}-proof`],
        {stdio: ['ignore', 'pipe', 'inherit']},
      )
      const manifest = JSON.parse(readFileSync(join(dir, 'node-manifest.json'), 'utf8')) as NodeManifest
      const created = await createProofDatabase(adminDatabaseUrl!, baseDatabaseUrl!, `twochild${label}`)
      await applyFederationDdl(created.db)
      const mediaDir = join(root, `child-${label}-media`)
      mkdirSync(mediaDir, {recursive: true})
      partials.push({
        label,
        dir,
        mediaDir,
        port,
        manifest,
        db: created.db,
        dbName: created.name,
        principalId: mintPrincipalId(),
      })
    }
    // One disposable test directory naming both Children, pinned by a
    // throwaway root. A real directory must never certify local proof.
    const document = buildDirectoryDocument(
      partials.map(child => buildRecord(child.manifest.node_id, child.manifest, {operator: child.manifest.operator})),
      testMaster,
    )
    writeFileSync(
      join(root, 'directory-snapshot.json'),
      JSON.stringify({
        protocol_version: 'greenfield-directory-snapshot/1.0',
        directory_document: document,
        manifests: partials.map(child => child.manifest),
      }),
      {mode: 0o600},
    )
    writeFileSync(
      join(root, 'trust-roots.json'),
      JSON.stringify({
        protocol_version: 'greenfield-pinned-trust-roots/1.0',
        roots: [{keyId: testMaster.descriptor.keyId, publicKeyDerBase64: testMaster.descriptor.publicKeyDerBase64}],
      }),
      {mode: 0o600},
    )
    const children = partials.map(partial => {
      const state = loadFederationNodeState(configFor(partial.dir, true))
      if (!state) throw new Error('enabled federation config loaded no state')
      const inbox = new FederationInboxStore(partial.db, new FederationOutboxStore(), {
        maxEnvelopeBytes: state.identity.maxEnvelopeBytes,
        ackSigner: state.identity.ackSigner,
      })
      return {...partial, state, inbox} as Child
    })
    a = children[0]!
    b = children[1]!
    for (const child of children) {
      discoveries.set(
        child.principalId,
        buildDiscoveryRecord(child.principalId, child.manifest.node_id, child.manifest, testMaster),
      )
      await startInbox(child)
    }
  }, 240_000)

  afterAll(async () => {
    for (const child of [a, b]) {
      if (!child) continue
      await stopInbox(child).catch(() => undefined)
      await dropProofDatabase(adminDatabaseUrl!, child.db, child.dbName).catch(() => undefined)
    }
    rmSync(root, {recursive: true, force: true})
  })

  it('exchanges real ops/node manifests, verifies both, and rejects tampering and unallowed local proof', () => {
    expect(a.manifest.node_id).not.toBe(b.manifest.node_id)
    expect(a.manifest.key_directory.keys[0]!.publicKeyDerBase64).not.toBe(
      b.manifest.key_directory.keys[0]!.publicKeyDerBase64,
    )
    for (const child of [a, b]) {
      expect(child.manifest.local_proof).toBe(true)
      expect(child.manifest.api_base_url).toBe(`http://127.0.0.1:${child.port}`)
      expect(verifyManifest(child.manifest, {previousManifest: null, now: new Date()}).valid).toBe(true)
      // Each node loaded itself, bound to its own snapshot record.
      expect(child.state.identity.nodeId).toBe(child.manifest.node_id)
      expect([...child.state.snapshot.manifests.keys()].sort()).toEqual(
        [a.manifest.node_id, b.manifest.node_id].sort(),
      )
      // Without the explicit allowance the same directory refuses to load.
      expect(() => loadFederationNodeState(configFor(child.dir, false))).toThrow(/LOCAL_PROOF_REFUSED/)
    }
    // A manifest edited after signing never verifies, whoever presents it.
    const tampered = {...b.manifest, api_base_url: 'http://127.0.0.1:9'}
    expect(verifyManifest(tampered, {previousManifest: null, now: new Date()}).valid).toBe(false)
    // Neither Child holds the other identity key.
    expect(readFileSync(join(a.dir, 'keys', 'node-identity.pem'), 'utf8')).not.toBe(
      readFileSync(join(b.dir, 'keys', 'node-identity.pem'), 'utf8'),
    )
  })

  it('keeps accounts, media and secrets on the Child that owns them', async () => {
    for (const [owner, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const now = new Date()
      await owner.db
        .insertInto('greenfield_accounts')
        .values({
          account_id: `two-child-account-${owner.label}`,
          primary_handle: `child-${owner.label}-only.test`,
          status: 'active',
          date_of_birth: null,
          created_at: now,
          updated_at: now,
        })
        .execute()
      writeFileSync(join(owner.mediaDir, `only-on-${owner.label}.txt`), `media of child ${owner.label}\n`)
      const seen = await other.db
        .selectFrom('greenfield_accounts')
        .select('account_id')
        .where('account_id', '=', `two-child-account-${owner.label}`)
        .execute()
      expect(seen).toHaveLength(0)
      expect(existsSync(join(other.mediaDir, `only-on-${owner.label}.txt`))).toBe(false)
    }
    expect(a.dbName).not.toBe(b.dbName)
    expect(readFileSync(join(a.dir, 'api.env'), 'utf8')).not.toBe(readFileSync(join(b.dir, 'api.env'), 'utf8'))
    expect(readFileSync(join(a.dir, 'postgres.env'), 'utf8')).not.toBe(
      readFileSync(join(b.dir, 'postgres.env'), 'utf8'),
    )
  })

  it('delivers a signed envelope A to B through the seam, acked and applied once, only on B', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFrom(a, b, aggregateId)
    const results = await engineFor(a).deliverBatch(10)
    expect(results.find(result => result.eventId === envelope.event_id)?.outcome).toBe('acked')
    expect((await applied(b, aggregateId)).map(row => row.event_id)).toEqual([envelope.event_id])
    expect(await applied(a, aggregateId)).toHaveLength(0)
    expect((await b.inbox.getReceived(envelope.event_id))?.status).toBe('applied')
  }, 60_000)

  it('delivers B to A as well: both Children send and both receive', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFrom(b, a, aggregateId)
    const results = await engineFor(b).deliverBatch(10)
    expect(results.find(result => result.eventId === envelope.event_id)?.outcome).toBe('acked')
    expect((await applied(a, aggregateId)).map(row => row.event_id)).toEqual([envelope.event_id])
    expect(await applied(b, aggregateId)).toHaveLength(0)
  }, 60_000)

  it('rejects a payload tampered in transit before application', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFrom(a, b, aggregateId)
    const tampering: PostFrame = async (peer, body, nonce) => {
      const parsed = JSON.parse(body) as {payload: Record<string, unknown>}
      parsed.payload = {...parsed.payload, actor_principal_id: mintPrincipalId()}
      return createSafePeerPost()(peer, JSON.stringify(parsed), nonce)
    }
    const results = await engineFor(a, tampering).deliverBatch(10)
    const result = results.find(item => item.eventId === envelope.event_id)
    expect(result?.outcome).toBe('dead')
    expect(result?.detail).toMatch(/PAYLOAD_DIGEST_MISMATCH/)
    expect(await applied(b, aggregateId)).toHaveLength(0)
    expect(await b.inbox.getReceived(envelope.event_id)).toBeNull()
  }, 60_000)

  it('queues while the peer is down, then retries to exactly one application', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFrom(a, b, aggregateId)
    await stopInbox(b)
    try {
      const failed = await engineFor(a).deliverBatch(10)
      expect(failed.find(result => result.eventId === envelope.event_id)?.outcome).toBe('retried')
      expect(await applied(b, aggregateId)).toHaveLength(0)
    } finally {
      await startInbox(b)
    }
    const retried = await engineFor(a).deliverBatch(10)
    expect(retried.find(result => result.eventId === envelope.event_id)?.outcome).toBe('acked')
    expect(await engineFor(a).deliverBatch(10)).toHaveLength(0)
    expect((await applied(b, aggregateId)).map(row => row.event_id)).toEqual([envelope.event_id])
  }, 60_000)

  it('refuses an exact replay after the receiving Child restarts and reloads its identity', async () => {
    const aggregateId = uuidv7()
    const {envelope} = await signFrom(a, b, aggregateId)
    let captured: {body: string; nonce: string} | undefined
    const capturing: PostFrame = async (peer, body, nonce) => {
      captured = {body, nonce}
      return createSafePeerPost()(peer, body, nonce)
    }
    const results = await engineFor(a, capturing).deliverBatch(10)
    expect(results.find(result => result.eventId === envelope.event_id)?.outcome).toBe('acked')
    expect(captured).toBeDefined()
    // Restart means new process state, not just a new socket: reload the
    // identity and snapshot from disk and rebuild the inbox store. Only
    // the database (applied rows, durable nonces) carries over.
    await stopInbox(b)
    const reloaded = loadFederationNodeState(configFor(b.dir, true))
    if (!reloaded) throw new Error('reloaded federation config loaded no state')
    b.state = reloaded
    b.inbox = new FederationInboxStore(b.db, new FederationOutboxStore(), {
      maxEnvelopeBytes: reloaded.identity.maxEnvelopeBytes,
      ackSigner: reloaded.identity.ackSigner,
    })
    await startInbox(b)
    const replay = await postRaw(b, captured!.body, {
      'content-type': 'application/json',
      [TRANSPORT_NONCE_HEADER]: captured!.nonce,
    })
    expect(replay.status).toBe(400)
    expect(replay.body.reason).toBe('TRANSPORT_NONCE_REPLAY')
    expect((await applied(b, aggregateId)).map(row => row.event_id)).toEqual([envelope.event_id])
  }, 60_000)

  it('refuses a body past the receiving manifest cap at the edge, applying nothing', async () => {
    const cap = b.state.identity.maxEnvelopeBytes
    const response = await postRaw(b, 'x'.repeat(cap + 1), {'content-type': 'application/json'})
    expect(response.status).toBe(413)
    expect(response.body.reason).toBe('OVERSIZED')
  }, 60_000)
})
