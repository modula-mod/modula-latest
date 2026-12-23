import {describe, expect, it} from 'vitest'
import {
  checkRenewalCandidateChain,
  decideManifestRenewal,
  ManifestRenewalError,
} from '../../../packages/greenfield-federation-delivery/src/manifest-renewal.js'
import {
  manifestDigest,
  type NodeManifest,
} from '../../../packages/greenfield-federation-delivery/src/peer.js'

/**
 * Manifest renewal decision (slice S3): pure decision logic over a
 * manifest's issued_at / expires_at, an injected clock and a renewal
 * window, plus the hash-chain coherence a future re-issue needs. No
 * signing, no issuance, no database, no socket — the manifests here are
 * plain fixtures and only their timing and chain fields are exercised.
 */

const NOW = new Date('2026-12-22T12:00:00.000Z')
const HOUR = 3600_000
const DAY = 24 * HOUR
const WINDOW = DAY

function makeManifest(overrides: {
  issuedAt?: Date
  expiresAt?: Date
  previousManifestHash?: string | null
} = {}): NodeManifest {
  const issuedAt = overrides.issuedAt ?? new Date(NOW.getTime() - DAY)
  const expiresAt = overrides.expiresAt ?? new Date(NOW.getTime() + 3 * DAY)
  return {
    protocol_version: 'greenfield-node-manifest/1.0',
    node_id: 'gf-node:123e4567-e89b-77d3-a456-426614174000',
    short_name: 'renewal-fixture',
    key_id: 'node-identity-1',
    operator: {name: 'Fixture Operator', contact: 'ops@example.invalid'},
    api_base_url: 'https://node.example.invalid',
    tls_fingerprint: null,
    key_directory: {keys: []},
    capabilities: {
      protocol_versions: ['greenfield-federation/1.0'],
      domains: [],
      max_envelope_bytes: 1024,
      relay_supported: false,
      mailbox: false,
      live_streaming: false,
    },
    release_sha: '0'.repeat(40),
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    previous_manifest_hash: overrides.previousManifestHash ?? null,
    local_proof: false,
    digest: 'fixture-digest',
    signature: 'fixture-signature',
  } as unknown as NodeManifest
}

describe('decideManifestRenewal temporal decision', () => {
  it('is current well inside validity', () => {
    const manifest = makeManifest()
    const decision = decideManifestRenewal({manifest, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('current')
    expect(decision.msUntilExpiry).toBe(3 * DAY)
    expect(decision.renewalDueAt).toBe(new Date(NOW.getTime() + 2 * DAY).toISOString())
    expect(decision.nodeId).toBe(manifest.node_id)
  })

  it('is renewal-due inside the renewal window', () => {
    const manifest = makeManifest({
      issuedAt: new Date(NOW.getTime() - 2 * DAY),
      expiresAt: new Date(NOW.getTime() + 12 * HOUR),
    })
    const decision = decideManifestRenewal({manifest, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('renewal-due')
    expect(decision.msUntilExpiry).toBe(12 * HOUR)
  })

  it('is expired-refuse past expiry', () => {
    const manifest = makeManifest({
      issuedAt: new Date(NOW.getTime() - 3 * DAY),
      expiresAt: new Date(NOW.getTime() - HOUR),
    })
    const decision = decideManifestRenewal({manifest, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.status).toBe('expired-refuse')
    expect(decision.msUntilExpiry).toBe(-HOUR)
  })

  it('is renewal-due exactly at the window edge and current one millisecond before it', () => {
    const atEdge = makeManifest({
      issuedAt: new Date(NOW.getTime() - 2 * DAY),
      expiresAt: new Date(NOW.getTime() + WINDOW),
    })
    expect(decideManifestRenewal({manifest: atEdge, now: NOW, renewalWindowMs: WINDOW}).status).toBe(
      'renewal-due',
    )
    const justOutside = makeManifest({
      issuedAt: new Date(NOW.getTime() - 2 * DAY),
      expiresAt: new Date(NOW.getTime() + WINDOW + 1),
    })
    expect(
      decideManifestRenewal({manifest: justOutside, now: NOW, renewalWindowMs: WINDOW}).status,
    ).toBe('current')
  })

  it('is expired-refuse exactly at expiry and renewal-due one millisecond before it', () => {
    const atExpiry = makeManifest({
      issuedAt: new Date(NOW.getTime() - 2 * DAY),
      expiresAt: NOW,
    })
    expect(decideManifestRenewal({manifest: atExpiry, now: NOW, renewalWindowMs: WINDOW}).status).toBe(
      'expired-refuse',
    )
    const justBefore = makeManifest({
      issuedAt: new Date(NOW.getTime() - 2 * DAY),
      expiresAt: new Date(NOW.getTime() + 1),
    })
    expect(
      decideManifestRenewal({manifest: justBefore, now: NOW, renewalWindowMs: WINDOW}).status,
    ).toBe('renewal-due')
  })
})

describe('decideManifestRenewal hash-chain inputs', () => {
  it('treats a manifest with no previous hash as a first manifest', () => {
    const manifest = makeManifest({previousManifestHash: null})
    const decision = decideManifestRenewal({manifest, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.chain.isFirstManifest).toBe(true)
    expect(decision.chain.previousManifestHash).toBeNull()
    expect(decision.chain.currentManifestHash).toBe(manifestDigest(manifest))
    expect(decision.chain.nextPreviousManifestHash).toBe(manifestDigest(manifest))
  })

  it('carries the previous hash of a renewal manifest and chains onward to its own hash', () => {
    const first = makeManifest()
    const firstHash = manifestDigest(first)
    const renewal = makeManifest({
      issuedAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() + 3 * DAY),
      previousManifestHash: firstHash,
    })
    const decision = decideManifestRenewal({manifest: renewal, now: NOW, renewalWindowMs: WINDOW})
    expect(decision.chain.isFirstManifest).toBe(false)
    expect(decision.chain.previousManifestHash).toBe(firstHash)
    expect(decision.chain.nextPreviousManifestHash).toBe(manifestDigest(renewal))
    expect(decision.chain.nextPreviousManifestHash).not.toBe(firstHash)
  })
})

describe('checkRenewalCandidateChain coherence', () => {
  it('accepts a first manifest candidate with no previous hash', () => {
    expect(
      checkRenewalCandidateChain({currentManifestHash: null, candidatePreviousManifestHash: null}),
    ).toEqual({previousManifestHash: null})
  })

  it('refuses a first-manifest candidate that carries a previous hash', () => {
    expect(() =>
      checkRenewalCandidateChain({
        currentManifestHash: null,
        candidatePreviousManifestHash: 'a'.repeat(64),
      }),
    ).toThrow(ManifestRenewalError)
  })

  it('accepts a renewal candidate chained to the current manifest hash', () => {
    const current = makeManifest()
    const currentHash = manifestDigest(current)
    expect(
      checkRenewalCandidateChain({
        currentManifestHash: currentHash,
        candidatePreviousManifestHash: currentHash,
      }),
    ).toEqual({previousManifestHash: currentHash})
  })

  it('refuses a renewal candidate with a mismatched previous hash', () => {
    const currentHash = manifestDigest(makeManifest())
    expect(() =>
      checkRenewalCandidateChain({
        currentManifestHash: currentHash,
        candidatePreviousManifestHash: 'b'.repeat(64),
      }),
    ).toThrow(/BROKEN_CHAIN/)
  })

  it('refuses a renewal candidate with an absent previous hash', () => {
    const currentHash = manifestDigest(makeManifest())
    expect(() =>
      checkRenewalCandidateChain({currentManifestHash: currentHash, candidatePreviousManifestHash: null}),
    ).toThrow(/BROKEN_CHAIN/)
    expect(() =>
      checkRenewalCandidateChain({
        currentManifestHash: currentHash,
        candidatePreviousManifestHash: undefined as unknown as null,
      }),
    ).toThrow(ManifestRenewalError)
  })
})

describe('decideManifestRenewal fail-closed inputs', () => {
  it('refuses malformed dates, inverted lifetimes and over-long lifetimes', () => {
    const badDates = makeManifest()
    ;(badDates as unknown as Record<string, unknown>).issued_at = 'not-a-date'
    expect(() => decideManifestRenewal({manifest: badDates, now: NOW, renewalWindowMs: WINDOW})).toThrow(
      /MALFORMED_INPUT/,
    )
    const inverted = makeManifest({
      issuedAt: new Date(NOW.getTime() - HOUR),
      expiresAt: new Date(NOW.getTime() - 2 * HOUR),
    })
    expect(() => decideManifestRenewal({manifest: inverted, now: NOW, renewalWindowMs: WINDOW})).toThrow(
      /MALFORMED_INPUT/,
    )
    const overLong = makeManifest({
      issuedAt: new Date(NOW.getTime() - 8 * DAY),
      expiresAt: new Date(NOW.getTime() + DAY),
    })
    expect(() => decideManifestRenewal({manifest: overLong, now: NOW, renewalWindowMs: WINDOW})).toThrow(
      /MALFORMED_INPUT/,
    )
  })

  it('refuses a manifest issued in the future and a malformed previous hash', () => {
    const future = makeManifest({
      issuedAt: new Date(NOW.getTime() + HOUR),
      expiresAt: new Date(NOW.getTime() + 3 * DAY),
    })
    expect(() => decideManifestRenewal({manifest: future, now: NOW, renewalWindowMs: WINDOW})).toThrow(
      /NOT_YET_VALID/,
    )
    const badHash = makeManifest({previousManifestHash: 'xyz'})
    expect(() => decideManifestRenewal({manifest: badHash, now: NOW, renewalWindowMs: WINDOW})).toThrow(
      /MALFORMED_INPUT/,
    )
  })

  it('refuses a malformed clock or renewal window', () => {
    const manifest = makeManifest()
    expect(() =>
      decideManifestRenewal({manifest, now: new Date('nope'), renewalWindowMs: WINDOW}),
    ).toThrow(/MALFORMED_INPUT/)
    for (const window of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(
        () => decideManifestRenewal({manifest, now: NOW, renewalWindowMs: window}),
        String(window),
      ).toThrow(/MALFORMED_INPUT/)
    }
  })
})
