import {describe, it} from 'node:test'
import assert from 'node:assert/strict'
import {buildRecordSetDocument, isServableForDiscovery} from '../dist/index.js'

// A directory record must never outlive the manifest it names.
// docs/node/04-node-directory.md: the directory must not serve a record
// whose manifest is expired, and record_expires_at is at most 24h after
// issue. Before this fix buildRecordSetDocument stamped every record
// now+24h, so a record signed one hour before its manifest expired
// claimed a further 23 hours -- and cached-record read checks trust
// record_expires_at alone.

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
})
