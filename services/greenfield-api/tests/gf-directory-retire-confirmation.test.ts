import {describe, expect, it} from 'vitest'
import {retireHttp, type DirectoryService} from '@modula/greenfield-directory'

/**
 * Retirement confirmation provenance: the note is the operator's input,
 * but who confirmed and when are server facts. The authenticated actor
 * passed by the route adapter is the only identity the retirement record
 * may name, and the timestamp is taken here, never accepted from the body.
 */

type Captured = {
  nodeId: string
  reason: string
  actor: string
  input: {
    attestation: unknown
    emergencyPlanId: string | null
    operatorConfirmation: {confirmedBy: string; confirmedAt: string; note: string}
  }
}

function recordingService() {
  const calls: Captured[] = []
  const service = {
    retireNode: async (nodeId: string, reason: string, actor: string, input: Captured['input']) => {
      calls.push({nodeId, reason, actor, input})
      return {record: {node_id: nodeId}, retirement: {node_id: nodeId}}
    },
  } as unknown as DirectoryService
  return {calls, service}
}

describe('directory retirement confirmation provenance', () => {
  it('ignores body-supplied confirmedBy and confirmedAt', async () => {
    const {calls, service} = recordingService()
    const before = Date.now()
    const result = await retireHttp(
      service,
      'node-1',
      {
        reason: 'operator leaving',
        attestation: {accounts: []},
        operatorConfirmation: {
          confirmedBy: 'someone-else',
          confirmedAt: 'not-a-date',
          note: 'checked the account list out of band',
        },
      },
      'authenticated-operator',
    )
    const after = Date.now()

    expect(result.status).toBe(200)
    expect(calls).toHaveLength(1)
    const confirmation = calls[0]!.input.operatorConfirmation
    expect(confirmation.confirmedBy).toBe('authenticated-operator')
    expect(confirmation.note).toBe('checked the account list out of band')
    const confirmedAt = Date.parse(confirmation.confirmedAt)
    expect(Number.isNaN(confirmedAt)).toBe(false)
    expect(confirmedAt).toBeGreaterThanOrEqual(before)
    expect(confirmedAt).toBeLessThanOrEqual(after)
    expect(new Date(confirmedAt).toISOString()).toBe(confirmation.confirmedAt)
  })

  it('stamps the actor and server time for the note-only body the route accepts', async () => {
    const {calls, service} = recordingService()
    const result = await retireHttp(
      service,
      'node-1',
      {
        reason: 'operator leaving',
        attestation: {accounts: []},
        operatorConfirmationNote: 'checked',
      },
      'authenticated-operator',
    )

    expect(result.status).toBe(200)
    expect(calls[0]!.input.operatorConfirmation.confirmedBy).toBe('authenticated-operator')
    expect(Number.isNaN(Date.parse(calls[0]!.input.operatorConfirmation.confirmedAt))).toBe(false)
  })
})
