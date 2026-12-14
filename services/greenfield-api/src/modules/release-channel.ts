import {moduleError} from './module-errors.js'

export type GreenfieldReleaseChannel = 'stable' | 'beta' | 'rc' | 'dev'

/**
 * The one channel vocabulary. Forge codegen and MPS manifests declare
 * `development`; the registry stores that as `dev`. `stable` is only ever
 * the result of a package or caller declaring `stable` exactly -- a missing
 * or unknown channel is a validation failure, never a default, and no
 * mapping here promotes a release.
 */
export function parseReleaseChannel(value: unknown): GreenfieldReleaseChannel {
  if (value === 'development') return 'dev'
  if (value === 'stable' || value === 'beta' || value === 'rc' || value === 'dev') return value
  throw moduleError('VALIDATION_FAILED', 'Release channel must be declared exactly as stable, beta, rc, dev, or development')
}

/**
 * Channel for a direct registry import. An explicit caller channel wins,
 * then a channel declared on the manifest itself; both are validated
 * strictly. A caller that states nothing gets `dev`, the least-privileged
 * channel -- never the database column's historical `stable` default.
 * Production callers (GitHub sync, Forge, the admin import route) all state
 * the channel explicitly; this fallback only keeps an unstated import from
 * being silently promoted.
 */
export function importReleaseChannel(explicit: unknown, manifest: Record<string, unknown>): GreenfieldReleaseChannel {
  if (explicit !== undefined) return parseReleaseChannel(explicit)
  const declared = (manifest.release as {channel?: unknown} | undefined)?.channel
  if (declared !== undefined) return parseReleaseChannel(declared)
  return 'dev'
}
