import {describe, expect, it} from 'vitest'

import {
  canonicalWardrobeAssetMetadataJson,
  digestWardrobeAssetMetadataV1,
  DIMON_EXTERNAL_ADAPTER_STATUS,
  parseWardrobeAssetMetadataV1,
  WardrobeAssetMetadataError,
  type ExternalAssetAdapter,
  type ExternalAssetRef,
  type LinkAddressRequest,
  type LinkAddressResult,
  type MintEditionCopyRequest,
  type MintEditionCopyResult,
  type ReadOwnershipRequest,
  type ReadOwnershipResult,
  type ReconcileRequest,
  type ReconcileResult,
  type TransferCopyRequest,
  type TransferCopyResult,
  type WardrobeAssetMetadataV1,
} from '@modula/dimon-contracts'
import {canonicalJsonStringify} from '@modula/greenfield-protocol'

/**
 * DIMON slices 5-6, inactive preparation. No database, no network, no token,
 * no wallet and no value: a synthetic metadata document (not a catalogue
 * piece, and no server row can satisfy the schema yet) and a fake adapter
 * that exists only in this file.
 */

const fixture = {
  schema: 'modula.moliboo.wardrobe-asset-metadata.v1',
  assetKind: 'wardrobe-cosmetic-edition-copy',
  registryId: 'synthetic-copy-1',
  editionRegistryId: 'synthetic-edition-1',
  catalogueId: 'modula:moliboo:wardrobe:moliboo.item.synthetic_test_scarf',
  name: 'Café Scarf',
  slot: 'outerwear',
  copyNumber: 7,
  supplyCap: 100,
  creator: {kind: 'creator', publicRegistryId: 'synthetic-creator-1'},
  art: {sha256: 'a'.repeat(64), mediaType: 'image/png'},
  traits: [
    {key: 'palette', value: 'dawn'},
    {key: 'fabric', value: 'wool'},
  ],
  royalty: {platformBasisPoints: 1000, creatorBasisPoints: 1000},
  licence: {reference: 'modula:licence:wardrobe-art:v1', sha256: 'b'.repeat(64)},
  editionIssuance: {numberingAuthority: 'modula-registry', reviewed: true, supplyCapBinding: true},
  competitiveEffects: 'none',
} as const

const GOLDEN_CANONICAL =
  '{"art":{"mediaType":"image/png","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"assetKind":"wardrobe-cosmetic-edition-copy","catalogueId":"modula:moliboo:wardrobe:moliboo.item.synthetic_test_scarf","competitiveEffects":"none","copyNumber":7,"creator":{"kind":"creator","publicRegistryId":"synthetic-creator-1"},"editionIssuance":{"numberingAuthority":"modula-registry","reviewed":true,"supplyCapBinding":true},"editionRegistryId":"synthetic-edition-1","licence":{"reference":"modula:licence:wardrobe-art:v1","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"name":"Café Scarf","registryId":"synthetic-copy-1","royalty":{"creatorBasisPoints":1000,"platformBasisPoints":1000},"schema":"modula.moliboo.wardrobe-asset-metadata.v1","slot":"outerwear","supplyCap":100,"traits":[{"key":"fabric","value":"wool"},{"key":"palette","value":"dawn"}]}'
const GOLDEN_DIGEST = '5092e49aa361341c7686b558a17969f4322efda3a0e45fe556ac59a7600edf82'

function changed(patch: Record<string, unknown>): Record<string, unknown> {
  return {...structuredClone(fixture), ...patch}
}

describe('slice 5 — canonical wardrobe asset metadata v1', () => {
  it('pins the golden canonical document, digest and canonicaliser', async () => {
    const result = await digestWardrobeAssetMetadataV1(fixture)
    expect(result.canonicalJson).toBe(GOLDEN_CANONICAL)
    expect(result.digest).toBe(GOLDEN_DIGEST)
    expect(result.algorithm).toBe('sha256')
    expect(result.canonicaliser).toBe('@modula/greenfield-protocol canonicalMutationJsonStringify')
    expect(result.schema).toBe('modula.moliboo.wardrobe-asset-metadata.v1')
  })

  it('is independent of key order and trait order', async () => {
    const reordered: Record<string, unknown> = Object.fromEntries(Object.entries(structuredClone(fixture)).reverse())
    reordered.traits = [...fixture.traits].reverse()
    expect(canonicalWardrobeAssetMetadataJson(reordered)).toBe(GOLDEN_CANONICAL)
    expect((await digestWardrobeAssetMetadataV1(reordered)).digest).toBe(GOLDEN_DIGEST)
  })

  it('uses the strict canonicaliser, not the historical one', async () => {
    // NFD and NFC spellings of the same name are one document under the strict
    // canonicaliser and two under the historical certificate canonicaliser.
    // That disagreement is why the choice is recorded in the schema.
    const nfd = changed({name: fixture.name.normalize('NFD')})
    expect(fixture.name.normalize('NFD')).not.toBe(fixture.name)
    expect((await digestWardrobeAssetMetadataV1(nfd)).digest).toBe(GOLDEN_DIGEST)
    expect(canonicalJsonStringify(nfd)).not.toBe(canonicalJsonStringify(fixture))
    // -0 folds to 0 rather than minting a second digest for one royalty.
    const zero = changed({royalty: {platformBasisPoints: 1000, creatorBasisPoints: 0}})
    const negativeZero = changed({royalty: {platformBasisPoints: 1000, creatorBasisPoints: -0}})
    expect(canonicalWardrobeAssetMetadataJson(negativeZero)).toBe(canonicalWardrobeAssetMetadataJson(zero))
  })

  it('changes the digest when anything the document claims changes', async () => {
    for (const patch of [
      {copyNumber: 8},
      {supplyCap: 101},
      {art: {sha256: 'c'.repeat(64), mediaType: 'image/png'}},
      {royalty: {platformBasisPoints: 1000, creatorBasisPoints: 1500}},
      {licence: {reference: 'modula:licence:wardrobe-art:v1', sha256: 'd'.repeat(64)}},
      {traits: [{key: 'fabric', value: 'linen'}]},
    ]) {
      expect((await digestWardrobeAssetMetadataV1(changed(patch))).digest).not.toBe(GOLDEN_DIGEST)
    }
  })

  it('refuses everything that is not a reviewed, registry-numbered cosmetic copy', () => {
    const refusals: Record<string, unknown>[] = [
      // Bonded, characters and canon have no kind, slot or catalogue id here.
      {assetKind: 'genesis-personal'},
      {assetKind: 'character-edition-copy'},
      {slot: 'character'},
      {catalogueId: 'modula:moliboo:wardrobe:moliboo.010'},
      {catalogueId: 'modula:moliboo:wardrobe:moliboo.101'},
      {catalogueId: 'sprite-client-only-42'},
      // Effects, prices, holders and certificates are not metadata.
      {competitiveEffects: 'friendship-xp'},
      {priceAmountMinor: 500},
      {holderAccountId: 'someone'},
      {certificateRegistryId: 'MLB-CERT-synthetic'},
      {traits: [{key: 'fabric', value: 'wool', buffId: 'moliboo.buff.x'}]},
      // Self-issued scarcity, unreviewed runs and caps that can rise.
      {editionIssuance: {numberingAuthority: 'creator', reviewed: true, supplyCapBinding: true}},
      {editionIssuance: {numberingAuthority: 'modula-registry', reviewed: false, supplyCapBinding: true}},
      {editionIssuance: {numberingAuthority: 'modula-registry', reviewed: true, supplyCapBinding: false}},
      {copyNumber: 101},
      {copyNumber: 0},
      {supplyCap: 7.5},
      // Royalty bounds as accepted, and no external creator on an official piece.
      {royalty: {platformBasisPoints: 500, creatorBasisPoints: 1000}},
      {royalty: {platformBasisPoints: 1000, creatorBasisPoints: 1501}},
      {creator: {kind: 'official'}},
      // Digests and documents must be exact.
      {art: {sha256: 'A'.repeat(64), mediaType: 'image/png'}},
      {art: {sha256: 'icon_key_only', mediaType: 'image/png'}},
      {schema: 'modula.moliboo.wardrobe-asset-metadata.v2'},
      {traits: [{key: 'fabric', value: 'wool'}, {key: 'fabric', value: 'linen'}]},
      {name: '  Café Scarf'},
    ]
    for (const patch of refusals) {
      expect(() => parseWardrobeAssetMetadataV1(changed(patch)), JSON.stringify(patch)).toThrow(
        WardrobeAssetMetadataError,
      )
    }
    const missing = structuredClone(fixture) as Record<string, unknown>
    delete missing.art
    expect(() => parseWardrobeAssetMetadataV1(missing)).toThrow(WardrobeAssetMetadataError)
    // An official piece with no creator royalty is the one other shape.
    expect(
      parseWardrobeAssetMetadataV1(
        changed({creator: {kind: 'official'}, royalty: {platformBasisPoints: 1000, creatorBasisPoints: 0}}),
      ).creator,
    ).toEqual({kind: 'official'})
  })
})

/**
 * The only adapter implementation anywhere, and it is a test fake: in-memory
 * maps, a fixed clock, no network and no state beyond one test. It proves the
 * interface shapes compose and that the inherited rules are expressible.
 */
class FakeExternalAssetAdapter implements ExternalAssetAdapter {
  readonly status = DIMON_EXTERNAL_ADAPTER_STATUS
  writes = 0
  private readonly submissions = new Map<string, {payload: string; result: MintEditionCopyResult}>()
  private readonly holdings = new Map<string, {holder: string; digest: string; ref: ExternalAssetRef}>()
  private sequence = 0

  private now(): string {
    return '2026-12-13T15:30:00.000Z'
  }

  async linkAddress(request: LinkAddressRequest): Promise<LinkAddressResult> {
    if (request.proofOfControlRef.startsWith('unverified')) {
      return {status: 'refused', reason: 'proof-not-accepted'}
    }
    return {
      status: 'linked',
      networkId: request.networkId,
      address: request.address,
      subjectRef: request.subjectRef,
      linkedAt: this.now(),
    }
  }

  async mintEditionCopy(request: MintEditionCopyRequest): Promise<MintEditionCopyResult> {
    const recomputed = await digestWardrobeAssetMetadataV1(request.metadata)
    if (recomputed.digest !== request.metadataDigest) {
      return {status: 'refused', reason: 'metadata-digest-mismatch'}
    }
    const payload = `${recomputed.canonicalJson}|${request.networkId}|${request.recipientAddress}`
    const seen = this.submissions.get(request.idempotencyKey)
    if (seen) return seen.payload === payload ? seen.result : {status: 'refused', reason: 'idempotency-conflict'}
    const existing = this.holdings.get(request.metadata.registryId)
    if (existing) return {status: 'already-mirrored', ref: existing.ref}

    this.writes += 1
    this.sequence += 1
    const ref: ExternalAssetRef = {
      refId: `fake-ref-${this.sequence}`,
      registryId: request.metadata.registryId,
      networkId: request.networkId,
      contractRef: 'fake-contract',
      tokenRef: `fake-token-${this.sequence}`,
      transactionRef: `fake-tx-${this.sequence}`,
      confirmationState: 'final',
      metadataSchema: request.metadata.schema,
      metadataDigest: request.metadataDigest,
      source: 'adapter-submission',
      supersedesRefId: null,
      observedAt: this.now(),
    }
    this.holdings.set(ref.registryId, {holder: request.recipientAddress, digest: request.metadataDigest, ref})
    const result: MintEditionCopyResult = {status: 'submitted', ref}
    this.submissions.set(request.idempotencyKey, {payload, result})
    return result
  }

  async transferCopy(request: TransferCopyRequest): Promise<TransferCopyResult> {
    const holding = this.holdings.get(request.ref.registryId)
    if (!holding || holding.holder !== request.fromAddress) return {status: 'refused', reason: 'not-current-holder'}
    this.writes += 1
    this.sequence += 1
    const ref: ExternalAssetRef = {
      ...holding.ref,
      refId: `fake-ref-${this.sequence}`,
      transactionRef: `fake-tx-${this.sequence}`,
      source: 'adapter-submission',
      supersedesRefId: holding.ref.refId,
      observedAt: this.now(),
    }
    this.holdings.set(ref.registryId, {...holding, holder: request.toAddress, ref})
    return {status: 'submitted', ref}
  }

  async readOwnership(request: ReadOwnershipRequest): Promise<ReadOwnershipResult> {
    const holding = this.holdings.get(request.ref.registryId)
    if (!holding) return {status: 'not-found', registryId: request.ref.registryId, observedAt: this.now()}
    return {
      status: 'found',
      registryId: request.ref.registryId,
      holderAddress: holding.holder,
      confirmationState: holding.ref.confirmationState,
      metadataDigest: holding.digest,
      observedAt: this.now(),
    }
  }

  async reconcile(request: ReconcileRequest): Promise<ReconcileResult> {
    const read = await this.readOwnership({ref: request.ref})
    if (read.status !== 'found') {
      return {status: 'unknown', registryId: request.registryId, action: 'fail-closed', detail: 'not-found', observedAt: this.now()}
    }
    if (read.metadataDigest !== request.expectedMetadataDigest) {
      return {status: 'mismatch', registryId: request.registryId, action: 'fail-closed', detail: 'metadata-digest-differs', observedAt: this.now()}
    }
    if (read.holderAddress !== request.expectedHolderAddress) {
      return {status: 'mismatch', registryId: request.registryId, action: 'fail-closed', detail: 'holder-differs', observedAt: this.now()}
    }
    return {status: 'match', registryId: request.registryId, action: 'none', observedAt: this.now()}
  }
}

describe('slice 6 — chain-agnostic adapter seam, fake in tests only', () => {
  it('links, mirrors once, reads, transfers and reconciles fail-closed', async () => {
    const adapter = new FakeExternalAssetAdapter()
    expect(adapter.status).toBe('inactive-interface-only')
    const metadata: WardrobeAssetMetadataV1 = parseWardrobeAssetMetadataV1(fixture)

    expect(
      await adapter.linkAddress({
        idempotencyKey: 'link-1',
        networkId: 'fake-network',
        address: 'fake-address-a',
        subjectRef: 'opaque-subject-1',
        proofOfControlRef: 'unverified-proof',
      }),
    ).toEqual({status: 'refused', reason: 'proof-not-accepted'})
    expect(
      (
        await adapter.linkAddress({
          idempotencyKey: 'link-2',
          networkId: 'fake-network',
          address: 'fake-address-a',
          subjectRef: 'opaque-subject-1',
          proofOfControlRef: 'verified-proof-1',
        })
      ).status,
    ).toBe('linked')

    const request: MintEditionCopyRequest = {
      idempotencyKey: 'mirror-1',
      networkId: 'fake-network',
      metadata,
      metadataDigest: GOLDEN_DIGEST,
      metadataReference: 'modula:wardrobe-asset-metadata:synthetic-copy-1',
      recipientAddress: 'fake-address-a',
    }
    expect(await adapter.mintEditionCopy({...request, idempotencyKey: 'bad', metadataDigest: 'e'.repeat(64)})).toEqual({
      status: 'refused',
      reason: 'metadata-digest-mismatch',
    })

    const first = await adapter.mintEditionCopy(request)
    expect(first.status).toBe('submitted')
    if (first.status === 'refused') throw new Error('unreachable')
    // Same key and payload replays the first result; a different payload under
    // the same key refuses; a new key finds the copy already mirrored. One write.
    expect(await adapter.mintEditionCopy(request)).toEqual(first)
    expect(await adapter.mintEditionCopy({...request, recipientAddress: 'fake-address-b'})).toEqual({
      status: 'refused',
      reason: 'idempotency-conflict',
    })
    expect((await adapter.mintEditionCopy({...request, idempotencyKey: 'mirror-2'})).status).toBe('already-mirrored')
    expect(adapter.writes).toBe(1)

    expect(await adapter.readOwnership({ref: first.ref})).toMatchObject({
      status: 'found',
      holderAddress: 'fake-address-a',
      metadataDigest: GOLDEN_DIGEST,
    })
    expect(
      await adapter.reconcile({
        registryId: metadata.registryId,
        ref: first.ref,
        expectedHolderAddress: 'fake-address-a',
        expectedMetadataDigest: GOLDEN_DIGEST,
      }),
    ).toMatchObject({status: 'match', action: 'none'})
    // The registry stays authoritative: any disagreement fails closed.
    expect(
      await adapter.reconcile({
        registryId: metadata.registryId,
        ref: first.ref,
        expectedHolderAddress: 'fake-address-someone-else',
        expectedMetadataDigest: GOLDEN_DIGEST,
      }),
    ).toMatchObject({status: 'mismatch', action: 'fail-closed', detail: 'holder-differs'})
    expect(
      await adapter.reconcile({
        registryId: metadata.registryId,
        ref: {...first.ref, registryId: 'synthetic-copy-absent'},
        expectedHolderAddress: null,
        expectedMetadataDigest: GOLDEN_DIGEST,
      }),
    ).toMatchObject({status: 'unknown', action: 'fail-closed'})

    expect(
      await adapter.transferCopy({
        idempotencyKey: 'transfer-bad',
        ref: first.ref,
        fromAddress: 'fake-address-b',
        toAddress: 'fake-address-a',
      }),
    ).toEqual({status: 'refused', reason: 'not-current-holder'})
    const moved = await adapter.transferCopy({
      idempotencyKey: 'transfer-1',
      ref: first.ref,
      fromAddress: 'fake-address-a',
      toAddress: 'fake-address-b',
    })
    expect(moved.status).toBe('submitted')
    if (moved.status === 'refused') throw new Error('unreachable')
    // Append-only: the new observation supersedes, never edits, the old one.
    expect(moved.ref.supersedesRefId).toBe(first.ref.refId)
    expect(moved.ref.tokenRef).toBe(first.ref.tokenRef)
    expect(await adapter.readOwnership({ref: moved.ref})).toMatchObject({holderAddress: 'fake-address-b'})
  })
})
