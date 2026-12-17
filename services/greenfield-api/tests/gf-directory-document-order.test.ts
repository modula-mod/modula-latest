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
})
