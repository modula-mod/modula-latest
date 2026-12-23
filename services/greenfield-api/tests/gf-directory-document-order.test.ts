import {describe, expect, it} from 'vitest'
import {
  DirectoryService,
  MemoryDirectoryStore,
  type MasterSigner,
} from '@modula/greenfield-directory'

/**
 * A published directory document is selected as "latest" by issued_at.
 * Accepting a document older than the current latest therefore reports
 * success for a document that will never be served, hiding a stale
 * operator submission or a clock that moved backwards.
 *
 * The signer here is a deterministic stub: this suite exercises
 * publication ordering only, not signature production or verification.
 */

const T0 = new Date('2026-12-17T10:00:00.000Z')
const T1 = new Date('2026-12-17T10:01:00.000Z')
const T2 = new Date('2026-12-17T10:02:00.000Z')

function stubSigner(signature: string): MasterSigner {
  return {
    keyId: 'master-test-ordering',
    publicKeyDerBase64: 'not-a-real-key',
    sign: () => signature,
  }
}

function storedDocument(issued_at: string, signature: string) {
  return {
    protocol_version: 'greenfield-directory-document/1.0' as const,
    records: [],
    issued_at,
    expires_at: '2026-12-18T10:00:00.000Z',
    digest: '0'.repeat(64),
    signature,
  }
}

describe('directory document publication ordering', () => {
  it('refuses a document older than the published latest', async () => {
    const service = new DirectoryService(new MemoryDirectoryStore())
    const current = await service.publishRecordSet(stubSigner('signature-current'), T1)

    await expect(
      service.publishRecordSet(stubSigner('signature-older'), T0),
    ).rejects.toMatchObject({reason: 'INVALID_TRANSITION', status: 409})
    expect(await service.getLatestPublishedDocument()).toEqual(current)

    // Same-timestamp and newer publication keep working.
    await service.publishRecordSet(stubSigner('signature-current'), T1)
    const newer = await service.publishRecordSet(stubSigner('signature-newer'), T2)
    expect(newer.issued_at).toBe(T2.toISOString())
    expect(await service.getLatestPublishedDocument()).toEqual(newer)

    // The guard follows the new latest, not the first document.
    await expect(
      service.publishRecordSet(stubSigner('signature-current'), T1),
    ).rejects.toMatchObject({reason: 'INVALID_TRANSITION', status: 409})
  })

  it('selects the memory latest by instant, not timestamp spelling', async () => {
    const store = new MemoryDirectoryStore()
    // 12:00+02:00 is 10:00Z, so the 10:30Z document is newer even
    // though its raw issued_at string sorts earlier.
    await store.storePublishedDocument(
      storedDocument('2026-12-17T12:00:00.000+02:00', 'signature-offset'),
    )
    const newer = storedDocument('2026-12-17T10:30:00.000Z', 'signature-newer')
    await store.storePublishedDocument(newer)
    expect(await store.getLatestPublishedDocument()).toEqual(newer)

    // Same instant in different spellings: the last stored document wins.
    const tied = new MemoryDirectoryStore()
    await tied.storePublishedDocument(
      storedDocument('2026-12-17T12:30:00.000+02:00', 'signature-offset'),
    )
    await tied.storePublishedDocument(newer)
    expect(await tied.getLatestPublishedDocument()).toEqual(newer)
  })

  it('guard follows the true latest after an offset-format document', async () => {
    const store = new MemoryDirectoryStore()
    await store.storePublishedDocument(
      storedDocument('2026-12-17T12:00:00.000+02:00', 'signature-offset'),
    )
    const service = new DirectoryService(store)
    const newer = await service.publishRecordSet(
      stubSigner('signature-newer'),
      new Date('2026-12-17T10:30:00.000Z'),
    )
    expect(await service.getLatestPublishedDocument()).toEqual(newer)
    await expect(
      service.publishRecordSet(
        stubSigner('signature-older'),
        new Date('2026-12-17T10:15:00.000Z'),
      ),
    ).rejects.toMatchObject({reason: 'INVALID_TRANSITION', status: 409})
  })

  it('does not silently skip a stored document with an unparseable issued_at', async () => {
    const store = new MemoryDirectoryStore()
    await store.storePublishedDocument(
      storedDocument('2026-12-17T10:30:00.000Z', 'signature-valid'),
    )
    const corrupt = storedDocument('not-a-timestamp', 'signature-corrupt')
    await store.storePublishedDocument(corrupt)
    expect(await store.getLatestPublishedDocument()).toEqual(corrupt)
    const service = new DirectoryService(store)
    await expect(
      service.publishRecordSet(stubSigner('signature-newer'), T2),
    ).rejects.toMatchObject({reason: 'MALFORMED'})
  })
})
