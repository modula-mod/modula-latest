import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {
  DirectoryService,
  MemoryDirectoryStore,
  buildRecordSetDocument,
  isServableForDiscovery,
} from '../dist/index.js'
import {
  makeKey,
  manifestDigest,
  mintTestNodeId,
  productionManifest,
  signNonce,
} from './helpers.mjs'

// A directory record must never outlive the manifest it names.
// docs/node/04-node-directory.md: the directory must not serve a record
// whose manifest is expired, and record_expires_at is at most 24h after
// issue. Before this fix buildRecordSetDocument stamped every record
// now+24h, so a record signed one hour before its manifest expired
// claimed a further 23 hours -- and cached-record read checks trust
// record_expires_at alone. The same cap must hold for the stored row
// (registration and re-issue) and on every public read of an
// already-stored row (discovery and direct fetch), or those paths
// hand out the uncapped value the record set no longer does.

const NOW = new Date('2026-12-16T10:00:00.000Z')
const HOUR_MS = 60 * 60 * 1000

function record(manifestExpiresAt, overrides = {}) {
  return {
    node_id: 'gf-node:0190a000-0000-7000-8000-000000000001',
    short_name: 'expiry-proof',
    manifest_digest: 'sha256:' + 'a'.repeat(64),
    manifest_expires_at: manifestExpiresAt,
    status: 'certified',
    trust_level: 'certified',
    operator: {name: 'Proof', contact: 'proof@example.invalid'},
    api_base_url: 'https://node.example.invalid',
    capabilities: {},
    registered_at: '2026-12-01T00:00:00.000Z',
    certified_at: '2026-12-01T00:00:00.000Z',
    suspended_at: null,
    suspension_reason: null,
    revoked_at: null,
    revocation_reason: null,
    retired_at: null,
    record_expires_at: '2026-12-16T10:00:00.000Z',
    ...overrides,
  }
}

const signer = {keyId: 'master-test', sign: () => 'test-signature'}

function at(offsetMs) {
  return new Date(NOW.getTime() + offsetMs)
}

function manifestExpiring(nodeId, key, shortName, {issuedOffsetMs, expiresOffsetMs, previous}) {
  return productionManifest(nodeId, key, {
    shortName,
    issuedAt: at(issuedOffsetMs),
    expiresAt: at(expiresOffsetMs),
    previousManifestHash: previous ? manifestDigest(previous) : null,
  })
}

async function submitAndAnswer(dir, manifest, key) {
  const submission = await dir.submitRegistration(manifest)
  return dir.answerChallenge({
    nodeId: manifest.node_id,
    nonce: submission.challenge.nonce,
    signature: signNonce(key.pair, submission.challenge.nonce),
  })
}

describe('D06-VEC-record-expiry directory record never outlives its manifest', () => {
  it('caps record_expires_at at a manifest expiry inside the 24h document life', () => {
    const manifestExpiresAt = new Date(NOW.getTime() + HOUR_MS).toISOString()
    const doc = buildRecordSetDocument([record(manifestExpiresAt)], signer, NOW)
    assert.equal(doc.records.length, 1)
    assert.equal(doc.records[0].record_expires_at, manifestExpiresAt)
    assert.equal(doc.expires_at, new Date(NOW.getTime() + 24 * HOUR_MS).toISOString())
  })

  it('keeps the 24h record life when the manifest outlives the document', () => {
    const manifestExpiresAt = new Date(NOW.getTime() + 7 * 24 * HOUR_MS).toISOString()
    const doc = buildRecordSetDocument([record(manifestExpiresAt)], signer, NOW)
    assert.equal(doc.records.length, 1)
    assert.equal(doc.records[0].record_expires_at, new Date(NOW.getTime() + 24 * HOUR_MS).toISOString())
  })

  it('never serves a record whose manifest expiry cannot be parsed', () => {
    const bad = record('not-a-timestamp')
    assert.equal(isServableForDiscovery(bad, NOW), false)
    assert.equal(buildRecordSetDocument([bad], signer, NOW).records.length, 0)
  })

  it('serves nothing for discovery on an invalid caller clock', () => {
    const good = record(new Date(NOW.getTime() + HOUR_MS).toISOString())
    assert.equal(isServableForDiscovery(good, new Date(Number.NaN)), false)
  })

  it('still excludes a manifest expiring exactly now', () => {
    assert.equal(isServableForDiscovery(record(NOW.toISOString()), NOW), false)
  })

  it('caps the stored record_expires_at at registration', async () => {
    const dir = new DirectoryService(new MemoryDirectoryStore(), {now: () => NOW})
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const manifest = manifestExpiring(nodeId, key, 'expiry-register', {
      issuedOffsetMs: -HOUR_MS,
      expiresOffsetMs: HOUR_MS,
    })
    const {record: stored, reissued} = await submitAndAnswer(dir, manifest, key)
    assert.equal(reissued, false)
    assert.equal(stored.record_expires_at, at(HOUR_MS).toISOString())
    assert.equal(
      (await dir.getRecordForDiscovery(nodeId, NOW))?.record_expires_at,
      at(HOUR_MS).toISOString(),
    )
  })

  it('re-issue restamps record_expires_at, capped at the new manifest', async () => {
    const dir = new DirectoryService(new MemoryDirectoryStore(), {now: () => NOW})
    const nodeId = mintTestNodeId()
    const key = makeKey('node-identity-01')
    const long = manifestExpiring(nodeId, key, 'expiry-reissue', {
      issuedOffsetMs: -HOUR_MS,
      expiresOffsetMs: 6 * 24 * HOUR_MS,
    })
    const {record: first} = await submitAndAnswer(dir, long, key)
    assert.equal(first.record_expires_at, at(24 * HOUR_MS).toISOString())

    // A short re-issued manifest pulls the stored record expiry in
    // with it; it must not keep the 24h the long manifest earned.
    const short = manifestExpiring(nodeId, key, 'expiry-reissue', {
      issuedOffsetMs: -30 * 60 * 1000,
      expiresOffsetMs: HOUR_MS,
      previous: long,
    })
    const {record: shortened, reissued} = await submitAndAnswer(dir, short, key)
    assert.equal(reissued, true)
    assert.equal(shortened.manifest_expires_at, at(HOUR_MS).toISOString())
    assert.equal(shortened.record_expires_at, at(HOUR_MS).toISOString())

    // And a long re-issue after that refreshes the 24h record life
    // instead of leaving the short manifest's expiry behind.
    const renewed = manifestExpiring(nodeId, key, 'expiry-reissue', {
      issuedOffsetMs: -15 * 60 * 1000,
      expiresOffsetMs: 6 * 24 * HOUR_MS,
      previous: short,
    })
    const {record: refreshed} = await submitAndAnswer(dir, renewed, key)
    assert.equal(refreshed.record_expires_at, at(24 * HOUR_MS).toISOString())
  })

  it('clamps an already-stored uncapped row on discovery and direct fetch', async () => {
    const store = new MemoryDirectoryStore()
    const dir = new DirectoryService(store, {now: () => NOW})
    // Exactly what registration stamped before this fix: manifest
    // expiring in an hour, stored record_expires_at a full day out.
    const legacy = record(at(HOUR_MS).toISOString(), {
      record_expires_at: at(24 * HOUR_MS).toISOString(),
    })
    await store.insertRecord(legacy)
    assert.equal(
      (await dir.getRecordForDiscovery(legacy.node_id, NOW))?.record_expires_at,
      at(HOUR_MS).toISOString(),
    )
    assert.equal(
      (await dir.getRecordForDirectFetch(legacy.node_id))?.record_expires_at,
      at(HOUR_MS).toISOString(),
    )
    // The clamp is on the public view; the stored row is not rewritten
    // by a read.
    assert.equal(
      (await store.getRecordByNodeId(legacy.node_id))?.record_expires_at,
      at(24 * HOUR_MS).toISOString(),
    )

    // A stored expiry already inside the manifest life is served as
    // stored, never extended, and an unparseable one is not invented
    // into a usable timestamp (cached-record checks fail closed on it).
    const shorter = record(at(HOUR_MS).toISOString(), {
      node_id: 'gf-node:0190a000-0000-7000-8000-000000000002',
      short_name: 'expiry-shorter',
      record_expires_at: at(30 * 60 * 1000).toISOString(),
    })
    await store.insertRecord(shorter)
    assert.equal(
      (await dir.getRecordForDiscovery(shorter.node_id, NOW))?.record_expires_at,
      at(30 * 60 * 1000).toISOString(),
    )
    const corrupt = record(at(HOUR_MS).toISOString(), {
      node_id: 'gf-node:0190a000-0000-7000-8000-000000000003',
      short_name: 'expiry-corrupt',
      record_expires_at: 'not-a-timestamp',
    })
    await store.insertRecord(corrupt)
    assert.equal(
      (await dir.getRecordForDirectFetch(corrupt.node_id))?.record_expires_at,
      'not-a-timestamp',
    )
  })

  it('direct fetch stays an explicit status answer without extra record life', async () => {
    const store = new MemoryDirectoryStore()
    const dir = new DirectoryService(store, {now: () => NOW})
    // Suspended, manifest already expired, stored record expiry still
    // in the future. Direct fetch must still answer "suspended", but
    // record_expires_at is a trust TTL, so it stops at the manifest.
    const suspended = record(at(-HOUR_MS).toISOString(), {
      status: 'suspended',
      suspended_at: NOW.toISOString(),
      suspension_reason: 'expiry proof',
      record_expires_at: at(23 * HOUR_MS).toISOString(),
    })
    await store.insertRecord(suspended)
    assert.equal(await dir.getRecordForDiscovery(suspended.node_id, NOW), null)
    const fetched = await dir.getRecordForDirectFetch(suspended.node_id)
    assert.equal(fetched?.status, 'suspended')
    assert.equal(fetched?.record_expires_at, at(-HOUR_MS).toISOString())
  })
})
