import {describe, expect, it} from 'vitest'
import type {DirectoryRecord} from '../../../packages/greenfield-federation-delivery/src/peer.js'
import {
  decidePeerSelection,
  PeerSelectionError,
} from '../../../packages/greenfield-federation-delivery/src/peer-selection.js'

/**
 * Directory peer selection verdict: pure decision logic over a short
 * name, its candidate directory records and an injected clock. No
 * directory document, no signature verification, no database, no
 * socket -- the records here are plain fixtures shaped like the
 * DirectoryRecord values peer.ts defines.
 */

const NOW = new Date('2026-12-23T12:00:00.000Z')
const HOUR = 3600_000
const DAY = 24 * HOUR
const SHORT_NAME = 'alice-node'
const NODE_A = 'gf-node:123e4567-e89b-77d3-a456-426614174000'
const NODE_B = 'gf-node:223e4567-e89b-77d3-a456-426614174001'
const NODE_C = 'gf-node:323e4567-e89b-77d3-a456-426614174002'
const DIGEST = `sha256:${'a'.repeat(64)}`

function makeRecord(overrides: Partial<DirectoryRecord> = {}): DirectoryRecord {
  const registeredAt = overrides.registered_at ?? new Date(NOW.getTime() - DAY).toISOString()
  return {
    node_id: overrides.node_id ?? NODE_A,
    short_name: overrides.short_name ?? SHORT_NAME,
    manifest_digest: overrides.manifest_digest ?? DIGEST,
    manifest_expires_at:
      overrides.manifest_expires_at ?? new Date(NOW.getTime() + DAY).toISOString(),
    status: overrides.status ?? 'certified',
    trust_level: overrides.trust_level ?? 'certified',
    operator: overrides.operator ?? {name: 'Alice Operator', contact: 'ops@example.test'},
    api_base_url: overrides.api_base_url ?? 'https://alice-node.example.test',
    capabilities: overrides.capabilities ?? {
      protocol_versions: ['greenfield/1'],
      domains: ['example.test'],
      max_envelope_bytes: 65536,
      relay_supported: false,
      mailbox: true,
      live_streaming: false,
    },
    registered_at: registeredAt,
    certified_at: 'certified_at' in overrides ? overrides.certified_at : registeredAt,
    suspended_at: overrides.suspended_at ?? null,
    suspension_reason: overrides.suspension_reason ?? null,
    revoked_at: overrides.revoked_at ?? null,
    revocation_reason: overrides.revocation_reason ?? null,
    retired_at: overrides.retired_at ?? null,
    record_expires_at:
      overrides.record_expires_at ?? new Date(NOW.getTime() + DAY).toISOString(),
  }
}

function expectError(fn: () => unknown, reason: string) {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PeerSelectionError)
    expect((error as PeerSelectionError).reason).toBe(reason)
    return
  }
  throw new Error(`expected PeerSelectionError (${reason}), but nothing was thrown`)
}

describe('decidePeerSelection selected', () => {
  it('selects the single certified, unexpired, certified-trust record', () => {
    const verdict = decidePeerSelection({shortName: SHORT_NAME, records: [makeRecord()], now: NOW})
    expect(verdict.status).toBe('selected')
    expect(verdict.shortName).toBe(SHORT_NAME)
    expect(verdict.now).toBe(NOW.toISOString())
    expect(verdict.candidateCount).toBe(1)
    expect(verdict.selectedNodeId).toBe(NODE_A)
    expect(verdict.selectedManifestDigest).toBe(DIGEST)
    expect(verdict.selectedApiBaseUrl).toBe('https://alice-node.example.test')
    expect(verdict.selectedRecordExpiresAt).toBe(new Date(NOW.getTime() + DAY).toISOString())
    expect(verdict.selectedManifestExpiresAt).toBe(new Date(NOW.getTime() + DAY).toISOString())
    expect(verdict.eligibleNodeIds).toEqual([NODE_A])
    expect(verdict.conflictingNodeIds).toEqual([])
    expect(verdict.refusals).toEqual([])
  })

  it('selects the one eligible record and explains the records passed over', () => {
    const expired = makeRecord({
      node_id: NODE_B,
      record_expires_at: new Date(NOW.getTime() - HOUR).toISOString(),
      manifest_expires_at: new Date(NOW.getTime() - HOUR).toISOString(),
    })
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [expired, makeRecord()],
      now: NOW,
    })
    expect(verdict.status).toBe('selected')
    expect(verdict.selectedNodeId).toBe(NODE_A)
    expect(verdict.refusals).toEqual([
      {nodeId: NODE_B, shortName: SHORT_NAME, reasons: ['RECORD_EXPIRED', 'MANIFEST_EXPIRED']},
    ])
  })

  it('selects a certified record one millisecond before its record expiry', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({record_expires_at: new Date(NOW.getTime() + 1).toISOString()})],
      now: NOW,
    })
    expect(verdict.status).toBe('selected')
  })

  it('selects when a second certified record is suspended', () => {
    const suspended = makeRecord({
      node_id: NODE_B,
      status: 'suspended',
      suspended_at: new Date(NOW.getTime() - HOUR).toISOString(),
      suspension_reason: 'abuse report',
    })
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord(), suspended],
      now: NOW,
    })
    expect(verdict.status).toBe('selected')
    expect(verdict.selectedNodeId).toBe(NODE_A)
    expect(verdict.conflictingNodeIds).toEqual([])
    expect(verdict.refusals).toEqual([
      {nodeId: NODE_B, shortName: SHORT_NAME, reasons: ['PEER_SUSPENDED']},
    ])
  })
})

describe('decidePeerSelection dual-authority', () => {
  it('fails closed with both node ids named when two live certified records claim one name', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({node_id: NODE_B}), makeRecord({node_id: NODE_A})],
      now: NOW,
    })
    expect(verdict.status).toBe('dual-authority')
    expect(verdict.selectedNodeId).toBeNull()
    expect(verdict.selectedManifestDigest).toBeNull()
    expect(verdict.conflictingNodeIds).toEqual([NODE_A, NODE_B])
    expect(verdict.eligibleNodeIds).toEqual([NODE_A, NODE_B])
    expect(verdict.refusals).toEqual([])
  })

  it('names all three offending node ids when three live certified records claim one name', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({node_id: NODE_C}), makeRecord(), makeRecord({node_id: NODE_B})],
      now: NOW,
    })
    expect(verdict.status).toBe('dual-authority')
    expect(verdict.conflictingNodeIds).toEqual([NODE_A, NODE_B, NODE_C])
  })

  it('is not dual authority when one of two certified records is expired', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [
        makeRecord(),
        makeRecord({
          node_id: NODE_B,
          record_expires_at: new Date(NOW.getTime() - 1).toISOString(),
        }),
      ],
      now: NOW,
    })
    expect(verdict.status).toBe('selected')
    expect(verdict.selectedNodeId).toBe(NODE_A)
  })
})

describe('decidePeerSelection no-peer', () => {
  it('returns no-peer for an empty candidate set', () => {
    const verdict = decidePeerSelection({shortName: SHORT_NAME, records: [], now: NOW})
    expect(verdict.status).toBe('no-peer')
    expect(verdict.candidateCount).toBe(0)
    expect(verdict.selectedNodeId).toBeNull()
    expect(verdict.eligibleNodeIds).toEqual([])
    expect(verdict.conflictingNodeIds).toEqual([])
    expect(verdict.refusals).toEqual([])
  })

  it('refuses a record expiring exactly at now as expired, matching resolvePeer', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({record_expires_at: NOW.toISOString()})],
      now: NOW,
    })
    expect(verdict.status).toBe('no-peer')
    expect(verdict.refusals).toEqual([
      {nodeId: NODE_A, shortName: SHORT_NAME, reasons: ['RECORD_EXPIRED']},
    ])
  })

  it('refuses a record whose manifest expires exactly at now', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({manifest_expires_at: NOW.toISOString()})],
      now: NOW,
    })
    expect(verdict.status).toBe('no-peer')
    expect(verdict.refusals[0]?.reasons).toEqual(['MANIFEST_EXPIRED'])
  })

  it('gives the exact refusal reason for each ineligible status', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [
        makeRecord({node_id: NODE_A, status: 'pending', certified_at: null}),
        makeRecord({
          node_id: NODE_B,
          status: 'revoked',
          revoked_at: new Date(NOW.getTime() - HOUR).toISOString(),
          revocation_reason: 'key compromise',
        }),
        makeRecord({
          node_id: NODE_C,
          status: 'retired',
          retired_at: new Date(NOW.getTime() - HOUR).toISOString(),
        }),
      ],
      now: NOW,
    })
    expect(verdict.status).toBe('no-peer')
    expect(verdict.refusals).toEqual([
      {nodeId: NODE_A, shortName: SHORT_NAME, reasons: ['PEER_NOT_CERTIFIED']},
      {nodeId: NODE_B, shortName: SHORT_NAME, reasons: ['PEER_REVOKED']},
      {nodeId: NODE_C, shortName: SHORT_NAME, reasons: ['PEER_RETIRED']},
    ])
  })

  it('refuses a certified-status record whose trust level is unverified', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({trust_level: 'unverified'})],
      now: NOW,
    })
    expect(verdict.status).toBe('no-peer')
    expect(verdict.refusals[0]?.reasons).toEqual(['PEER_NOT_TRUSTED'])
  })

  it('refuses a pending unverified record with both reasons, in order', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({status: 'pending', trust_level: 'unverified', certified_at: null})],
      now: NOW,
    })
    expect(verdict.refusals[0]?.reasons).toEqual(['PEER_NOT_CERTIFIED', 'PEER_NOT_TRUSTED'])
  })

  it('refuses a record claiming a different short name', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [makeRecord({short_name: 'other-node'})],
      now: NOW,
    })
    expect(verdict.status).toBe('no-peer')
    expect(verdict.refusals).toEqual([
      {nodeId: NODE_A, shortName: 'other-node', reasons: ['SHORT_NAME_MISMATCH']},
    ])
  })

  it('refuses a record registered in the future as not yet valid', () => {
    const future = new Date(NOW.getTime() + HOUR)
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [
        makeRecord({
          registered_at: future.toISOString(),
          certified_at: future.toISOString(),
          record_expires_at: new Date(NOW.getTime() + 2 * DAY).toISOString(),
        }),
      ],
      now: NOW,
    })
    expect(verdict.status).toBe('no-peer')
    expect(verdict.refusals[0]?.reasons).toEqual(['RECORD_NOT_YET_VALID'])
  })

  it('accumulates every applicable refusal reason for one record', () => {
    const verdict = decidePeerSelection({
      shortName: SHORT_NAME,
      records: [
        makeRecord({
          short_name: 'other-node',
          status: 'suspended',
          trust_level: 'unverified',
          suspended_at: new Date(NOW.getTime() - HOUR).toISOString(),
          record_expires_at: new Date(NOW.getTime() - HOUR).toISOString(),
        }),
      ],
      now: NOW,
    })
    expect(verdict.refusals[0]?.reasons).toEqual([
      'SHORT_NAME_MISMATCH',
      'RECORD_EXPIRED',
      'PEER_SUSPENDED',
      'PEER_NOT_TRUSTED',
    ])
  })
})

describe('decidePeerSelection fail-closed inputs', () => {
  it('throws on an empty short name, a non-array records field or an invalid clock', () => {
    expectError(
      () => decidePeerSelection({shortName: '', records: [], now: NOW}),
      'MALFORMED_INPUT',
    )
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: undefined as unknown as DirectoryRecord[],
          now: NOW,
        }),
      'MALFORMED_INPUT',
    )
    expectError(
      () =>
        decidePeerSelection({shortName: SHORT_NAME, records: [], now: new Date('not a date')}),
      'MALFORMED_INPUT',
    )
    expectError(
      () => decidePeerSelection(null as unknown as {shortName: string; records: []; now: Date}),
      'MALFORMED_INPUT',
    )
  })

  it('throws on a record with an unknown status or trust level', () => {
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: [makeRecord({status: 'banned' as DirectoryRecord['status']})],
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: [makeRecord({trust_level: 'gold' as DirectoryRecord['trust_level']})],
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })

  it('throws on a record whose expiry is before or at its issuance', () => {
    const registered = new Date(NOW.getTime() - DAY)
    for (const expires of [registered, new Date(registered.getTime() - 1)]) {
      expectError(
        () =>
          decidePeerSelection({
            shortName: SHORT_NAME,
            records: [makeRecord({record_expires_at: expires.toISOString()})],
            now: NOW,
          }),
        'INCOHERENT_RECORD',
      )
    }
  })

  it('throws on unparsable record timestamps', () => {
    for (const overrides of [
      {registered_at: 'not a date'},
      {record_expires_at: 'not a date'},
      {manifest_expires_at: 'not a date'},
      {certified_at: 'not a date'},
    ]) {
      expectError(
        () =>
          decidePeerSelection({shortName: SHORT_NAME, records: [makeRecord(overrides)], now: NOW}),
        'INCOHERENT_RECORD',
      )
    }
  })

  it('throws on a status timestamp before registration', () => {
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: [makeRecord({certified_at: new Date(NOW.getTime() - 2 * DAY).toISOString()})],
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })

  it('throws when a status record is missing the timestamp its status requires', () => {
    const cases: Partial<DirectoryRecord>[] = [
      {status: 'certified', certified_at: null},
      {status: 'suspended', suspended_at: null},
      {status: 'revoked', revoked_at: null},
      {status: 'retired', retired_at: null},
      {status: 'pending'},
    ]
    for (const overrides of cases) {
      expectError(
        () =>
          decidePeerSelection({shortName: SHORT_NAME, records: [makeRecord(overrides)], now: NOW}),
        'INCOHERENT_RECORD',
      )
    }
  })

  it('throws on empty node id, short name, manifest digest or api base url', () => {
    for (const overrides of [
      {node_id: ''},
      {short_name: ''},
      {manifest_digest: ''},
      {api_base_url: ''},
    ]) {
      expectError(
        () =>
          decidePeerSelection({shortName: SHORT_NAME, records: [makeRecord(overrides)], now: NOW}),
        'INCOHERENT_RECORD',
      )
    }
  })

  it('throws when the same node id appears twice in the candidate set', () => {
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: [makeRecord(), makeRecord()],
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })

  it('throws on a non-object record rather than skipping it', () => {
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: [makeRecord(), 'junk' as unknown as DirectoryRecord],
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })

  it('lets one incoherent record poison an otherwise selectable set', () => {
    expectError(
      () =>
        decidePeerSelection({
          shortName: SHORT_NAME,
          records: [
            makeRecord(),
            makeRecord({node_id: NODE_B, status: 'mystery' as DirectoryRecord['status']}),
          ],
          now: NOW,
        }),
      'INCOHERENT_RECORD',
    )
  })
})
