/**
 * The canonical reserved DIMON capability list. All inactive: the
 * policy engine denies every dimon.* action and dimon: capability,
 * and no grant path honours these strings. The module-manifest
 * package mirrors this list (build order forbids the import) and
 * an API test pins the two equal.
 */
export type DimonCapability =
  | 'dimon:account:read'
  | 'dimon:account:link'
  | 'dimon:transaction:request'
  | 'dimon:transaction:approve'
  | 'dimon:ledger:audit'
  | 'dimon:asset:read'
  | 'dimon:asset:mint:request'
  | 'dimon:asset:transfer:request'
  | 'dimon:asset:entitlement:read'

export const DIMON_CAPABILITIES: readonly DimonCapability[] = [
  'dimon:account:read',
  'dimon:account:link',
  'dimon:transaction:request',
  'dimon:transaction:approve',
  'dimon:ledger:audit',
  'dimon:asset:read',
  'dimon:asset:mint:request',
  'dimon:asset:transfer:request',
  'dimon:asset:entitlement:read',
] as const
