import type {GreenfieldCheckpoint, GreenfieldRecord, GreenfieldRecordEvent} from '@modula/greenfield-contracts'

import {GREENFIELD_PROTOCOL_VERSION} from './version.js'

export type GreenfieldRepositoryExport = {
  protocolVersion: typeof GREENFIELD_PROTOCOL_VERSION
  repositoryId: string
  accountId: string
  exportedAt: string
  records: GreenfieldRecord[]
  events: GreenfieldRecordEvent[]
  checkpoints: GreenfieldCheckpoint[]
}

export function createRepositoryExport(
  input: Omit<GreenfieldRepositoryExport, 'protocolVersion'>,
): GreenfieldRepositoryExport {
  // The version is stamped after the spread: the input type omits it, but
  // an untyped or JSON-derived caller can still carry one at runtime, and
  // it must not relabel an export this code wrote under the current version.
  return {
    ...input,
    protocolVersion: GREENFIELD_PROTOCOL_VERSION,
  }
}
