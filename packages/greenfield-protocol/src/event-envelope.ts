import type {GreenfieldRecordEvent, GreenfieldRecordOperation} from '@modula/greenfield-contracts'

import {hashCanonicalJson} from './hashing.js'

export type GreenfieldEventEnvelope = GreenfieldRecordEvent

/** Fields included in the event hash — excludes sensitive record bodies. */
export type GreenfieldEventHashPayload = {
  eventId: string
  repositoryId: string
  accountId: string
  recordId: string
  collection: string
  operation: GreenfieldRecordOperation
  revision: number
  occurredAt: string
  previousEventHash: string | null
}

export async function computeEventHash(payload: GreenfieldEventHashPayload): Promise<string> {
  return hashCanonicalJson(payload)
}

export async function createEventEnvelope(
  input: Omit<GreenfieldRecordEvent, 'eventHash'> & {eventHash?: string},
): Promise<GreenfieldEventEnvelope> {
  const hashPayload: GreenfieldEventHashPayload = {
    eventId: input.eventId,
    repositoryId: input.repositoryId,
    accountId: input.accountId,
    recordId: input.recordId,
    collection: input.collection,
    operation: input.operation,
    revision: input.revision,
    occurredAt: input.occurredAt,
    previousEventHash: input.previousEventHash,
  }
  // A supplied hash is a claim about these fields, never a substitute for
  // computing it: repository history that carries another event's hash
  // (or none) must fail here rather than travel as if it were chained.
  const eventHash = await computeEventHash(hashPayload)
  if (input.eventHash !== undefined && input.eventHash !== eventHash) {
    throw new Error('eventHash does not match the Greenfield record event fields')
  }
  return {...input, eventHash}
}
