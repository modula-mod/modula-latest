import type {GreenfieldRecordVisibility} from '@modula/greenfield-contracts'

export const GREENFIELD_RECORD_VISIBILITIES: readonly GreenfieldRecordVisibility[] = [
  'public',
  'followers',
  'teams',
  'private',
  'system',
] as const

export function isPublicBridgeEligible(visibility: GreenfieldRecordVisibility): boolean {
  return visibility === 'public'
}

/**
 * Private and system records must never enter public event streams or
 * bridges. This is an allowlist of the known classifications that may
 * appear, not a denylist: an unrecognised runtime value (a JavaScript
 * caller, a database row, a node speaking a newer vocabulary) has not
 * been shown to be safe to publish, so it is excluded too.
 */
export function mustExcludeFromPublicStreams(visibility: GreenfieldRecordVisibility): boolean {
  return visibility !== 'public' && visibility !== 'followers' && visibility !== 'teams'
}
