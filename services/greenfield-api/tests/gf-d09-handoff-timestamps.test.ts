import {describe, expect, it} from 'vitest'
import {
  transferContractProblems,
  type TransferContract,
} from '@modula/greenfield-federation'

/**
 * GF-D09 transfer-contract timestamps. Doc 05 and the schema require ISO
 * 8601 date-time values, but a bare Date.parse check also accepted bare
 * years and dates, prose dates, offset-less strings (read in the host's
 * local zone, so two nodes could disagree on ordering) and impossible
 * calendar dates rolled over into the next month. The runtime validator
 * must refuse all of those while keeping every valid contract valid.
 * Pure tests, no database, no peers.
 */

function contract(overrides: Partial<TransferContract> = {}): TransferContract {
  return {
    migration_id: 'mig-test-0001',
    principal_id: 'principal-test-0001',
    source_node_id: 'test-node-a',
    destination_node_id: 'test-node-b',
    authority_epoch: 7,
    protocol_version: 'gf-fed-1.0',
    selected_domains: ['profile', 'friends', 'module_data'],
    excluded_domains: ['module_licences', 'mailbox_credentials'],
    manifest_digest: `sha256:${'0'.repeat(64)}`,
    consent_proof_ref: 'consent-test-0001',
    state: 'DRAFT',
    checkpoint_ref: null,
    receipt_ref: null,
    created_at: '2026-12-15T00:00:00.000Z',
    updated_at: '2026-12-15T00:00:00.000Z',
    module_reinstall_candidates: [{catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'}],
    eligible_module_data_manifest_refs: ['manifest-test-0001'],
    mailbox_plan_ref: null,
    module_reinstall_result_ref: null,
    mailbox_result_ref: null,
    ...overrides,
  }
}

describe('GF-D09 handoff contract timestamps', () => {
  it('accepts full date-times with Z, fractional seconds and numeric offsets', () => {
    const valid = [
      '2026-12-15T00:00:00Z',
      '2026-12-15T00:00:00.000Z',
      // The D01 reference vector shape.
      '2026-12-03T20:00:00.000Z',
      '2026-12-15T01:00:00+01:00',
      '2026-12-14T19:00:00.123456-05:00',
      '2026-12-15T05:30:00+05:30',
      // A genuine leap day, and a leap century.
      '2024-02-29T12:00:00.000Z',
      '2000-02-29T12:00:00.000Z',
    ]
    for (const timestamp of valid) {
      expect(
        transferContractProblems(contract({created_at: timestamp, updated_at: timestamp})),
        timestamp,
      ).toEqual([])
    }
  })

  it('refuses non-ISO, offset-less and impossible timestamps in both fields', () => {
    const invalid = [
      '2026',
      '2026-12-15',
      'December 15, 2026',
      '2026/12/15 00:00:00',
      // No offset: timezone-ambiguous.
      '2026-12-15T00:00:00',
      '2026-12-15T00:00:00.000',
      // Days that do not exist; Date.parse rolls the first into March.
      '2026-02-30T00:00:00.000Z',
      '2026-02-29T00:00:00.000Z',
      '1900-02-29T00:00:00.000Z',
      '2026-04-31T00:00:00.000Z',
      '2026-13-01T00:00:00.000Z',
      '2026-12-00T00:00:00.000Z',
      '2026-12-15T25:00:00.000Z',
      '2026-12-15T00:60:00.000Z',
      '2026-12-15T00:00:60.000Z',
      '2026-12-15T00:00:00+24:00',
      '2026-12-15T00:00:00+01:60',
      '2026-12-15T00:00Z',
      '2026-12-15 00:00:00.000Z',
      '',
    ]
    for (const timestamp of invalid) {
      // Exactly the format problem: ordering is never judged against an
      // invalid string, so no spurious ordering problem rides beside it.
      expect(
        transferContractProblems(contract({created_at: timestamp})),
        `created_at ${timestamp}`,
      ).toEqual(['created_at must be an ISO 8601 timestamp'])
      expect(
        transferContractProblems(contract({updated_at: timestamp})),
        `updated_at ${timestamp}`,
      ).toEqual(['updated_at must be an ISO 8601 timestamp'])
    }
  })

  it('refuses non-string timestamps without an ordering problem', () => {
    expect(transferContractProblems({...contract(), created_at: 1765756800000}))
      .toEqual(['created_at must be an ISO 8601 timestamp'])
    expect(transferContractProblems({...contract(), updated_at: null}))
      .toEqual(['updated_at must be an ISO 8601 timestamp'])
  })

  it('still refuses updated before created when both are valid', () => {
    expect(transferContractProblems(contract({
      created_at: '2026-12-15T00:00:01.000Z',
      updated_at: '2026-12-15T00:00:00.000Z',
    }))).toEqual(['updated_at must not be before created_at'])
    // Across offsets: 01:00 at +01:00 is 00:00 UTC, so 23:59:59 UTC the
    // previous day is before it however the wall clocks read.
    expect(transferContractProblems(contract({
      created_at: '2026-12-15T01:00:00+01:00',
      updated_at: '2026-12-14T23:59:59.000Z',
    }))).toEqual(['updated_at must not be before created_at'])
  })

  it('compares instants, not wall clocks, across offsets', () => {
    // The same instant written two ways.
    expect(transferContractProblems(contract({
      created_at: '2026-12-15T01:00:00+01:00',
      updated_at: '2026-12-15T00:00:00.000Z',
    }))).toEqual([])
    // An earlier-looking wall clock that is an hour later as an instant.
    expect(transferContractProblems(contract({
      created_at: '2026-12-15T00:00:00.000Z',
      updated_at: '2026-12-14T20:00:00-05:00',
    }))).toEqual([])
  })
})
