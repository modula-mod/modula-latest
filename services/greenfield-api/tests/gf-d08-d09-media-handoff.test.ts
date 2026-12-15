import {generateKeyPairSync, type KeyObject} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  HandoffError,
  MediaBlobError,
  acceptMediaBlob,
  createMediaBlobReplayState,
  openMediaBlob,
  prepareHandoff,
  sealMediaBlob,
  tombstoneHandoffSource,
  transferContractDigest,
  transferContractProblems,
  transitionHandoff,
  type HandoffRecord,
  type HandoffState,
  type NodeEncryptionKeyDescriptor,
  type TransferContract,
} from '@modula/greenfield-federation'
import {
  mintNodeId,
  mintPrincipalId,
  publicKeyDerBase64,
  uuidv7,
  type GreenfieldKeyDescriptor,
} from '@modula/greenfield-identity'

/**
 * GF-D08-01 / GF-D09-01 (first slices): sealed media blobs and the handoff
 * contract/state machine. Pure tests, no database, no peers: a blob must
 * open only for the addressed node, context and window, exactly once; a
 * handoff must never skip evidence, switch authority for a stale writer,
 * or roll back after the switch.
 */

const NOW = new Date('2026-12-15T00:00:00.000Z')
const sourceNodeId = mintNodeId(NOW.getTime())
const destinationNodeId = mintNodeId(NOW.getTime() + 1)
const principalId = mintPrincipalId(NOW.getTime())

function nodeIdentityKey(overrides: Partial<GreenfieldKeyDescriptor> = {}) {
  const pair = generateKeyPairSync('ed25519')
  const descriptor: GreenfieldKeyDescriptor = {
    keyId: 'node-key-1',
    purpose: 'NODE_IDENTITY',
    algorithm: 'Ed25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    rotatedFromKeyId: null,
    rotatedAt: null,
    ...overrides,
  }
  return {privateKey: pair.privateKey, descriptor}
}

function encryptionKey(overrides: Partial<NodeEncryptionKeyDescriptor> = {}) {
  const pair = generateKeyPairSync('x25519')
  const descriptor: NodeEncryptionKeyDescriptor = {
    nodeId: destinationNodeId,
    keyId: 'enc-key-1',
    purpose: 'NODE_ENCRYPTION',
    algorithm: 'X25519',
    publicKeyDerBase64: publicKeyDerBase64(pair.publicKey),
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: null,
    state: 'ACTIVE',
    ...overrides,
  }
  return {privateKey: pair.privateKey, descriptor}
}

function sealedFixture(plaintext = Buffer.from('a private photo, node to node')) {
  const sender = nodeIdentityKey()
  const recipient = encryptionKey()
  const sealed = sealMediaBlob(
    {
      plaintext,
      blobId: uuidv7(NOW.getTime()),
      contextId: 'migration-1',
      principalId,
      sourceNodeId,
      recipientKey: recipient.descriptor,
      now: NOW,
    },
    sender.privateKey,
    sender.descriptor,
  )
  const open = (overrides: Record<string, unknown> = {}) =>
    openMediaBlob({
      header: sealed.header,
      ciphertext: sealed.ciphertext,
      senderDirectory: {nodeId: sourceNodeId, keys: [sender.descriptor]},
      recipientKey: recipient.descriptor,
      recipientPrivateKey: recipient.privateKey,
      expectedContextId: 'migration-1',
      observedAt: NOW,
      ...overrides,
    } as Parameters<typeof openMediaBlob>[0])
  return {sender, recipient, sealed, open, plaintext}
}

describe('GF-D08-01 sealed media blobs', () => {
  it('round-trips, with a fresh data key and ephemeral key per blob', () => {
    const {sender, recipient, sealed, open, plaintext} = sealedFixture()
    const opened = open()
    expect(opened.valid).toBe(true)
    if (opened.valid) expect(opened.plaintext).toEqual(plaintext)
    const again = sealMediaBlob(
      {
        plaintext,
        blobId: uuidv7(NOW.getTime() + 2),
        contextId: 'migration-1',
        principalId,
        sourceNodeId,
        recipientKey: recipient.descriptor,
        now: NOW,
      },
      sender.privateKey,
      sender.descriptor,
    )
    expect(again.ciphertext).not.toEqual(sealed.ciphertext)
    expect(again.header.ephemeral_public_key).not.toBe(sealed.header.ephemeral_public_key)
    expect(again.header.wrapped_key).not.toBe(sealed.header.wrapped_key)
    // No plaintext digest or descriptive metadata on the wire.
    expect(Object.keys(sealed.header)).not.toContain('plaintext_sha256')
    expect(Object.keys(sealed.header)).not.toContain('content_type')
  })

  it('rejects tampered ciphertext, header and wrapped key', () => {
    const {sealed, open} = sealedFixture()
    const flipped = Buffer.from(sealed.ciphertext)
    flipped[0] ^= 1
    expect(open({ciphertext: flipped})).toMatchObject({valid: false, reason: 'CIPHERTEXT_MISMATCH'})
    expect(open({header: {...sealed.header, principal_id: mintPrincipalId()}}))
      .toMatchObject({valid: false, reason: 'BAD_SIGNATURE'})
    expect(open({header: {...sealed.header, wrapped_key: Buffer.alloc(48, 7).toString('base64')}}))
      .toMatchObject({valid: false, reason: 'BAD_SIGNATURE'})
    expect(open({header: {...sealed.header, extra: true}})).toMatchObject({valid: false, reason: 'MALFORMED'})
    expect(open({ciphertext: sealed.ciphertext.subarray(0, 8)}))
      .toMatchObject({valid: false, reason: 'CIPHERTEXT_MISMATCH'})
  })

  it('rejects the wrong recipient key, wrong context and wrong node', () => {
    const {recipient, open} = sealedFixture()
    const stranger = encryptionKey()
    // Same descriptor, different private key: decryption itself must fail.
    expect(open({recipientPrivateKey: stranger.privateKey as KeyObject}))
      .toMatchObject({valid: false, reason: 'DECRYPTION_FAILED'})
    expect(open({recipientKey: {...recipient.descriptor, keyId: 'enc-key-2'}}))
      .toMatchObject({valid: false, reason: 'NODE_MISMATCH'})
    expect(open({expectedContextId: 'migration-2'})).toMatchObject({valid: false, reason: 'CONTEXT_MISMATCH'})
  })

  it('enforces expiry, clock skew and key lifecycle', () => {
    const {sender, recipient, sealed, open} = sealedFixture()
    expect(open({observedAt: new Date(NOW.getTime() + 25 * 60 * 60 * 1000)}))
      .toMatchObject({valid: false, reason: 'EXPIRED'})
    expect(open({observedAt: new Date(NOW.getTime() - 60 * 60 * 1000)}))
      .toMatchObject({valid: false, reason: 'NOT_YET_VALID'})
    expect(open({recipientKey: {...recipient.descriptor, state: 'REVOKED'}}))
      .toMatchObject({valid: false, reason: 'KEY_REVOKED'})
    expect(open({
      senderDirectory: {nodeId: sourceNodeId, keys: [{...sender.descriptor, state: 'REVOKED'}]},
    })).toMatchObject({valid: false, reason: 'KEY_REVOKED'})
    // Sealing refuses a rotated recipient key and a non-identity sender key.
    expect(() =>
      sealMediaBlob(
        {
          plaintext: Buffer.from('x'), blobId: uuidv7(), contextId: 'm', principalId,
          sourceNodeId, recipientKey: {...recipient.descriptor, state: 'ROTATED'}, now: NOW,
        },
        sender.privateKey, sender.descriptor,
      ),
    ).toThrowError(MediaBlobError)
    expect(() =>
      sealMediaBlob(
        {
          plaintext: Buffer.from('x'), blobId: uuidv7(), contextId: 'm', principalId,
          sourceNodeId, recipientKey: recipient.descriptor, now: NOW,
        },
        sender.privateKey, {...sender.descriptor, purpose: 'IDENTITY_DELEGATION'},
      ),
    ).toThrowError(/NODE_IDENTITY/)
    expect(sealed.header.version).toBe('gf-media-1.0')
  })

  it('accepts exactly once: replay is a duplicate, reuse with new bytes a conflict', () => {
    const {sender, recipient, sealed} = sealedFixture()
    const state = createMediaBlobReplayState()
    const input = {
      header: sealed.header,
      ciphertext: sealed.ciphertext,
      senderDirectory: {nodeId: sourceNodeId, keys: [sender.descriptor]},
      recipientKey: recipient.descriptor,
      recipientPrivateKey: recipient.privateKey,
      expectedContextId: 'migration-1',
      observedAt: NOW,
    }
    expect(acceptMediaBlob(state, input).outcome).toBe('accepted')
    expect(acceptMediaBlob(state, input)).toMatchObject({outcome: 'duplicate', reason: 'REPLAY'})
    const conflicting = sealMediaBlob(
      {
        plaintext: Buffer.from('different bytes, same id'),
        blobId: sealed.header.blob_id,
        contextId: 'migration-1',
        principalId,
        sourceNodeId,
        recipientKey: recipient.descriptor,
        now: NOW,
      },
      sender.privateKey,
      sender.descriptor,
    )
    expect(acceptMediaBlob(state, {...input, header: conflicting.header, ciphertext: conflicting.ciphertext}))
      .toMatchObject({outcome: 'rejected', reason: 'BLOB_CONFLICT'})
  })
})

const MANIFEST = `sha256:${'a'.repeat(64)}`

function contract(overrides: Partial<TransferContract> = {}): TransferContract {
  return {
    migration_id: uuidv7(NOW.getTime()),
    principal_id: principalId,
    source_node_id: sourceNodeId,
    destination_node_id: destinationNodeId,
    authority_epoch: 2,
    protocol_version: 'gf-fed-1.0',
    selected_domains: ['profile', 'media', 'module_data'],
    excluded_domains: ['module_licences', 'mailbox_credentials'],
    manifest_digest: MANIFEST,
    consent_proof_ref: 'consent-1',
    state: 'DRAFT',
    checkpoint_ref: null,
    receipt_ref: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    module_reinstall_candidates: [{catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'}],
    eligible_module_data_manifest_refs: ['manifest-1'],
    mailbox_plan_ref: null,
    module_reinstall_result_ref: null,
    mailbox_result_ref: null,
    ...overrides,
  }
}

let eventCounter = 0
function move(record: HandoffRecord, to: HandoffState, extra: Record<string, unknown> = {}) {
  eventCounter += 1
  return transitionHandoff(record, {eventId: `event-${eventCounter}`, to, at: NOW, ...extra})
}

function toVerifying() {
  let record = prepareHandoff(contract(), {nodeId: sourceNodeId, epoch: 1})
  record = move(record, 'PREFLIGHTING')
  record = move(record, 'READY')
  record = move(record, 'APPROVED')
  record = move(record, 'SNAPSHOTTING')
  record = move(record, 'TRANSFERRING', {checkpointRef: 'checkpoint-1'})
  record = move(record, 'IMPORTING')
  record = move(record, 'REPLAYING_DELTA')
  return move(record, 'VERIFYING')
}

const goodVerification = {
  manifestDigest: MANIFEST,
  expectedCounts: {posts: 3, media: 2},
  observedCounts: {posts: 3, media: 2},
  mediaBlobsExpected: 2,
  mediaBlobsVerified: 2,
}

function toFinalising() {
  let record = move(toVerifying(), 'FENCING_SOURCE', {verification: goodVerification})
  record = move(record, 'SWITCHING_AUTHORITY', {
    fence: {fencedNodeId: sourceNodeId, fencedEpoch: 1, finalDeltaVerified: true},
  })
  return move(record, 'FINALISING', {expectedAuthority: {nodeId: sourceNodeId, epoch: 1}})
}

describe('GF-D09-01 handoff contract', () => {
  it('recomputes the D01 reference vector digest exactly', () => {
    const vector = {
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
      created_at: '2026-12-03T20:00:00.000Z',
      updated_at: '2026-12-03T20:00:00.000Z',
      module_reinstall_candidates: [{catalogue_id: 'digital.modula.vault-notes', version_preference: '>=2.0.0'}],
      eligible_module_data_manifest_refs: ['manifest-test-0001'],
      mailbox_plan_ref: null,
      module_reinstall_result_ref: null,
      mailbox_result_ref: null,
    } as TransferContract
    expect(transferContractDigest(vector))
      .toBe('dac2084d900b99ad9b8a173dfc23619b08dd49daa3ec136b36b6ac15f9c4cb87')
    expect(transferContractProblems(vector)).toEqual([])
  })

  it('rejects never-transferred domains, licence-shaped candidates and overlap', () => {
    expect(transferContractProblems(contract({selected_domains: ['profile', 'passwords']})))
      .toEqual(expect.arrayContaining([expect.stringContaining('never transferred')]))
    expect(transferContractProblems(contract({selected_domains: ['profile'], excluded_domains: ['profile']})))
      .toEqual(expect.arrayContaining([expect.stringContaining('both selected and excluded')]))
    expect(transferContractProblems(contract({
      module_reinstall_candidates: [{catalogue_id: 'x', licence_id: 'lic-1'} as never],
    }))).toEqual(expect.arrayContaining([expect.stringContaining('extra fields')]))
    expect(transferContractProblems({...contract(), surprise: true})).not.toEqual([])
    expect(() => prepareHandoff(contract({authority_epoch: 1}), {nodeId: sourceNodeId, epoch: 1}))
      .toThrowError(/greater than the current epoch/)
    expect(() => prepareHandoff(contract(), {nodeId: destinationNodeId, epoch: 1}))
      .toThrowError(HandoffError)
  })
})

describe('GF-D09-01 cutover state machine', () => {
  it('walks the whole happy path and tombstones the source', () => {
    let record = toFinalising()
    expect(record.authority).toEqual({nodeId: destinationNodeId, epoch: 2, sourceFenced: false})
    record = move(record, 'COMPLETED', {receiptRef: 'receipt-1', mailboxResultRef: 'mailbox-unsupported-1'})
    expect(record.contract.state).toBe('COMPLETED')
    expect(record.history.length).toBeGreaterThan(10)
    const tombstoned = tombstoneHandoffSource(record, {retentionPolicyRef: 'retention-90d', at: NOW})
    expect(tombstoned.tombstone).toMatchObject({
      sourceNodeId, destinationNodeId, authorityEpoch: 2, retentionPolicyRef: 'retention-90d',
    })
    expect(() => move(record, 'ROLLING_BACK')).toThrowError(/reverse handoff/)
  })

  it('refuses jumps, missing evidence and mismatched verification', () => {
    const draft = prepareHandoff(contract(), {nodeId: sourceNodeId, epoch: 1})
    expect(() => move(draft, 'APPROVED')).toThrowError(/no silent jump/)
    let record = move(draft, 'PREFLIGHTING')
    record = move(record, 'READY')
    record = move(record, 'APPROVED')
    record = move(record, 'SNAPSHOTTING')
    expect(() => move(record, 'TRANSFERRING')).toThrowError(/checkpoint/)
    const verifying = toVerifying()
    expect(() => move(verifying, 'FENCING_SOURCE')).toThrowError(/Verification evidence/)
    expect(() => move(verifying, 'FENCING_SOURCE', {
      verification: {...goodVerification, observedCounts: {posts: 3, media: 1}},
    })).toThrowError(/counts/)
    expect(() => move(verifying, 'FENCING_SOURCE', {
      verification: {...goodVerification, mediaBlobsVerified: 1},
    })).toThrowError(/media blob/)
    expect(() => move(verifying, 'FENCING_SOURCE', {
      verification: {...goodVerification, manifestDigest: 'b'.repeat(64)},
    })).toThrowError(/manifest digest/)
  })

  it('a stale writer cannot switch authority, and completion needs a mailbox outcome', () => {
    let record = move(toVerifying(), 'FENCING_SOURCE', {verification: goodVerification})
    expect(() => move(record, 'SWITCHING_AUTHORITY')).toThrowError(/fence/)
    record = move(record, 'SWITCHING_AUTHORITY', {
      fence: {fencedNodeId: sourceNodeId, fencedEpoch: 1, finalDeltaVerified: true},
    })
    expect(record.authority.sourceFenced).toBe(true)
    expect(() => move(record, 'FINALISING', {expectedAuthority: {nodeId: sourceNodeId, epoch: 0}}))
      .toThrowError(/stale writer/)
    expect(() => move(record, 'PAUSED')).toThrowError(/cannot pause/)
    expect(() => move(record, 'FAILED')).toThrowError(/manual recovery/)
    const finalising = move(record, 'FINALISING', {expectedAuthority: {nodeId: sourceNodeId, epoch: 1}})
    expect(() => move(finalising, 'COMPLETED', {receiptRef: 'r-1'})).toThrowError(/mailbox_result_ref/)
    expect(() => move(finalising, 'ROLLING_BACK')).toThrowError(/never simply reactivated/)
  })

  it('rolls back before the switch, with authority proof once fenced', () => {
    let early = move(toVerifying(), 'ROLLING_BACK')
    expect(() => move(early, 'ROLLED_BACK')).toThrowError(/staging/)
    early = move(early, 'ROLLED_BACK', {stagingDiscarded: true})
    expect(early.authority).toEqual({nodeId: sourceNodeId, epoch: 1, sourceFenced: false})
    expect(() => move(early, 'PREFLIGHTING')).toThrowError(/new contract/)

    let fenced = move(toVerifying(), 'FENCING_SOURCE', {verification: goodVerification})
    fenced = move(fenced, 'SWITCHING_AUTHORITY', {
      fence: {fencedNodeId: sourceNodeId, fencedEpoch: 1, finalDeltaVerified: true},
    })
    expect(() => move(fenced, 'ROLLING_BACK')).toThrowError(/prove which authority/)
    expect(() => move(fenced, 'ROLLING_BACK', {authorityProof: {nodeId: destinationNodeId, epoch: 2}}))
      .toThrowError(/does not still name the source/)
    const rolling = move(fenced, 'ROLLING_BACK', {authorityProof: {nodeId: sourceNodeId, epoch: 1}})
    expect(move(rolling, 'ROLLED_BACK', {stagingDiscarded: true}).authority.sourceFenced).toBe(false)
  })

  it('pauses and resumes only where it left off, and rejects event replay', () => {
    let record = prepareHandoff(contract(), {nodeId: sourceNodeId, epoch: 1})
    record = transitionHandoff(record, {eventId: 'fixed-event', to: 'PREFLIGHTING', at: NOW})
    expect(() => transitionHandoff(record, {eventId: 'fixed-event', to: 'READY', at: NOW}))
      .toThrowError(/already applied/)
    const paused = move(record, 'PAUSED')
    expect(() => move(paused, 'APPROVED')).toThrowError(/not a doc 05 transition/)
    expect(move(paused, 'PREFLIGHTING').contract.state).toBe('PREFLIGHTING')
    expect(() => tombstoneHandoffSource(record, {retentionPolicyRef: 'p'})).toThrowError(/completed/)
  })
})
