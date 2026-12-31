import {describe, expect, it} from 'vitest'
import {computeEventHash, createEventEnvelope} from '@modula/greenfield-protocol'

const input = {
  eventId: 'event-1',
  repositoryId: 'repository-1',
  accountId: 'account-1',
  recordId: 'record-1',
  collection: 'modula.social.post',
  operation: 'create' as const,
  revision: 1,
  occurredAt: '2026-12-16T22:45:00.000Z',
  previousEventHash: null,
}

describe('Greenfield record event hash', () => {
  it('computes the hash when none is supplied', async () => {
    await expect(createEventEnvelope(input)).resolves.toMatchObject({
      eventHash: await computeEventHash(input),
    })
  })

  it('accepts a supplied hash only when it matches the event fields', async () => {
    const eventHash = await computeEventHash(input)
    await expect(createEventEnvelope({...input, eventHash})).resolves.toMatchObject({eventHash})
  })

  it('refuses a well-formed hash for different event fields', async () => {
    const eventHash = await computeEventHash({...input, revision: 2})
    await expect(createEventEnvelope({...input, eventHash})).rejects.toThrow(
      'eventHash does not match the Greenfield record event fields',
    )
  })

  it('refuses an empty supplied hash instead of publishing it', async () => {
    await expect(createEventEnvelope({...input, eventHash: ''})).rejects.toThrow(
      'eventHash does not match the Greenfield record event fields',
    )
  })
})
