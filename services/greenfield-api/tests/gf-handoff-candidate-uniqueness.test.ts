import {describe, expect, it} from 'vitest'
import {
  HandoffError,
  prepareHandoff,
  transferContractProblems,
  type TransferContract,
} from '@modula/greenfield-federation'

/**
 * A reinstall candidate names one catalogue module and at most one version
 * preference. Repeating a catalogue_id - above all with a different
 * preference - leaves the destination two answers for one module and no
 * rule to choose between them, the same ambiguity the contract already
 * refuses for repeated domains.
 */

const NOW = '2026-12-16T11:28:00.000Z'

function contract(overrides: Partial<TransferContract> = {}): TransferContract {
  return {
    migration_id: 'mig-candidate-0001',
    principal_id: 'gf-principal:019fedc4-5678-700d-8def-abcdef123456',
    source_node_id: 'gf-node:019feda2-9968-700b-a23d-e4981023eda0',
    destination_node_id: 'gf-node:019fedb3-1234-700c-b456-123456789abc',
    authority_epoch: 2,
    protocol_version: 'gf-fed-1.0',
    selected_domains: ['profile', 'module_data'],
    excluded_domains: ['module_licences'],
    manifest_digest: 'sha256:' + 'a'.repeat(64),
    consent_proof_ref: 'consent-1',
    state: 'DRAFT',
    checkpoint_ref: null,
    receipt_ref: null,
    created_at: NOW,
    updated_at: NOW,
    module_reinstall_candidates: [
      {catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'},
    ],
    eligible_module_data_manifest_refs: ['manifest-1'],
    mailbox_plan_ref: null,
    module_reinstall_result_ref: null,
    mailbox_result_ref: null,
    ...overrides,
  }
}

describe('handoff reinstall candidate uniqueness', () => {
  it('accepts distinct catalogue ids', () => {
    const value = contract({
      module_reinstall_candidates: [
        {catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'},
        {catalogue_id: 'digital.modula.tasks'},
      ],
    })
    expect(transferContractProblems(value)).toEqual([])
  })

  it('refuses one catalogue id carrying two version preferences', () => {
    const value = contract({
      module_reinstall_candidates: [
        {catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'},
        {catalogue_id: 'digital.modula.vault-notes', version_preference: '<2.0.0'},
      ],
    })
    expect(transferContractProblems(value)).toEqual([
      'module_reinstall_candidates must not repeat a catalogue_id (digital.modula.vault-notes)',
    ])
    expect(() =>
      prepareHandoff(value, {nodeId: value.source_node_id, epoch: 1}),
    ).toThrow(HandoffError)
  })

  it('refuses an exact repeat and a repeat with the preference dropped', () => {
    for (const second of [
      {catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'},
      {catalogue_id: 'digital.modula.vault-notes'},
    ]) {
      const value = contract({
        module_reinstall_candidates: [
          {catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'},
          second,
        ],
      })
      expect(transferContractProblems(value)).toHaveLength(1)
    }
  })

  it('names each repeated catalogue id once, however often it repeats', () => {
    const value = contract({
      module_reinstall_candidates: [
        {catalogue_id: 'a.module'},
        {catalogue_id: 'b.module'},
        {catalogue_id: 'a.module'},
        {catalogue_id: 'a.module', version_preference: '>=1.0.0'},
        {catalogue_id: 'b.module'},
      ],
    })
    expect(transferContractProblems(value)).toEqual([
      'module_reinstall_candidates must not repeat a catalogue_id (a.module)',
      'module_reinstall_candidates must not repeat a catalogue_id (b.module)',
    ])
  })

  it('refuses a whitespace-padded variant that would evade uniqueness', () => {
    const value = contract({
      module_reinstall_candidates: [
        {catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'},
        {catalogue_id: ' digital.modula.vault-notes ', version_preference: '<2.0.0'},
      ],
    })
    expect(transferContractProblems(value)).toEqual([
      'module reinstall candidate catalogue_id must not contain whitespace',
    ])
    expect(() =>
      prepareHandoff(value, {nodeId: value.source_node_id, epoch: 1}),
    ).toThrow(HandoffError)
  })

  it('refuses whitespace-only and internally spaced catalogue ids', () => {
    for (const catalogue_id of [' ', 'digital.modula. vault-notes', 'digital.modula.vault-notes\n']) {
      const value = contract({module_reinstall_candidates: [{catalogue_id}]})
      expect(transferContractProblems(value)).toEqual([
        'module reinstall candidate catalogue_id must not contain whitespace',
      ])
    }
  })
})
