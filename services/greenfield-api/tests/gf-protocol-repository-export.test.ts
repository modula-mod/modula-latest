import {describe, expect, it} from 'vitest'
import {
  GREENFIELD_PROTOCOL_VERSION,
  createRepositoryExport,
} from '@modula/greenfield-protocol'

const input = {
  repositoryId: 'repo-1',
  accountId: 'account-1',
  exportedAt: '2026-12-17T10:06:00.000Z',
  records: [],
  events: [],
  checkpoints: [],
}

describe('Greenfield repository export', () => {
  it('stamps the protocol version this code actually writes', () => {
    expect(createRepositoryExport(input)).toEqual({
      protocolVersion: GREENFIELD_PROTOCOL_VERSION,
      ...input,
    })
  })

  it('cannot be relabelled by a protocolVersion smuggled in at runtime', () => {
    // TypeScript omits the field, but an untyped or JSON-derived caller can
    // still carry one. A migration export mislabelled as another protocol
    // version would be read under rules its contents were not written to.
    for (const protocolVersion of ['9.9', '', null, 1]) {
      const smuggled = {...input, protocolVersion} as typeof input
      expect(createRepositoryExport(smuggled).protocolVersion).toBe(
        GREENFIELD_PROTOCOL_VERSION,
      )
    }
  })
})
