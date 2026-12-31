/**
 * Handle rules and relocation (GF-D02-01).
 *
 * This answers the handle question the migration report left open (§4) and
 * V2 left open ("may need qualification or collision resolution; not
 * guaranteed globally unchanged"):
 *
 * - A handle is node-scoped and Greenfield-owned (ADR-007: handles may
 *   change; account IDs never change). The GLOBAL identity is the
 *   principal_id, never the handle. A handle is a human name on one node.
 * - On relocation the destination attempts to claim the same handle, at
 *   PREFLIGHT — before consent (V2 workflow step 2 already lists "handle
 *   conflict" in preflight), so the user knows before committing whether
 *   their handle survives.
 * - If the handle is free on the destination and not reserved: preserved.
 * - If it is taken by another principal: first-come-first-served on the
 *   destination wins. The mover must choose a new handle. There is no
 *   reservation right for movers.
 * - If it is reserved on the destination: the mover must choose a new handle.
 * - The old handle is released on the source ONLY after cutover completes
 *   (no handle squatting during migration), and becomes a redirect alias
 *   pointing at the principal for a bounded period (proposed 90 days), so
 *   old links keep working.
 * - Node qualification (`handle@node-short-name`) is a DISPLAY form for
 *   disambiguating two principals with the same handle on different nodes in
 *   cross-node contexts. It is not a claim and not a new handle.
 * - The @modula.digital EMAIL address is NOT a handle and is unaffected by
 *   any of this: it is principal-bound and guaranteed portable by the
 *   founder decision of 2026-12-03 (see contact-bindings.ts). Even when a
 *   handle changes, the email address does not.
 *
 * The handle character rule below is copied verbatim from the runtime source
 * of truth, services/greenfield-api/src/accounts/handle.ts
 * ("3–30 chars, lowercase, letters/numbers/single separators"). The API
 * remains authoritative at runtime; this package pins the same rule for the
 * federation contract. D09/M1 should extract it to a shared contract rather
 * than keeping two copies.
 */

export class HandleError extends Error {
  constructor(
    readonly code: 'INVALID_HANDLE' | 'INVALID_NODE_SHORT_NAME',
    message: string,
  ) {
    super(message)
    this.name = 'HandleError'
  }
}

/** 3–30 chars, lowercase, letters/numbers/single separators, no leading/trailing/consecutive separators. */
const HANDLE_PATTERN =
  /^[a-z0-9](?:[a-z0-9]|[._-](?![._-])){1,28}[a-z0-9]$|^[a-z0-9]{3}$/

export function canonicalHandle(value: string): string {
  return value.trim().toLowerCase()
}

/** Validate a handle; returns the canonical (lowercase, trimmed) form. */
export function validateHandle(value: string): string {
  const handle = canonicalHandle(value)
  if (handle.length < 3 || handle.length > 30 || !HANDLE_PATTERN.test(handle)) {
    throw new HandleError(
      'INVALID_HANDLE',
      'Handle must be 3–30 lowercase characters with letters, numbers, and single separators',
    )
  }
  if (
    /[._-]{2,}/.test(handle) ||
    handle.startsWith('.') ||
    handle.startsWith('_') ||
    handle.startsWith('-')
  ) {
    throw new HandleError('INVALID_HANDLE', 'Handle separators are invalid')
  }
  return handle
}

export function isHandle(value: string): boolean {
  try {
    validateHandle(value)
    return true
  } catch {
    return false
  }
}

export type HandleRelocationOutcome =
  | {
      outcome: 'preserved'
      handle: string
      note: string
    }
  | {
      outcome: 'collision'
      handle: string
      recommendedAction: 'choose-new-handle'
      note: string
    }
  | {
      outcome: 'reserved'
      handle: string
      recommendedAction: 'choose-new-handle'
      note: string
    }

/**
 * Resolve a mover's handle against the destination's taken and reserved
 * handles. Pure function: the caller supplies the destination's handle sets.
 * No database access here. The caller must build `destinationReservedHandles`
 * by merging BOTH reserved sources the API checks:
 * `greenfield_reserved_identifiers` (rows with applies_to `handle`) AND the
 * legacy `greenfield_reserved_handles` table — a handle reserved in either
 * source is reserved on the destination.
 */
export function resolveHandleOnRelocation(input: {
  handle: string
  destinationTakenHandles: ReadonlySet<string>
  destinationReservedHandles: ReadonlySet<string>
}): HandleRelocationOutcome {
  const handle = validateHandle(input.handle)
  // Compare destination evidence in the same canonical form as the mover.
  // Those sets are assembled from several stores: the API matches profile
  // and bot handles case-insensitively and the reserved tables are plain
  // TEXT, so an exact Set lookup would let a row stored as Alice or with
  // surrounding whitespace read as free here and only refuse at claim time,
  // after preflight had promised the handle survives. The exact lookup
  // stays as the fast path for already-canonical sets.
  const destinationHas = (handles: ReadonlySet<string>): boolean => {
    if (handles.has(handle)) return true
    for (const candidate of handles) {
      if (canonicalHandle(candidate) === handle) return true
    }
    return false
  }
  if (destinationHas(input.destinationReservedHandles)) {
    return {
      outcome: 'reserved',
      handle,
      recommendedAction: 'choose-new-handle',
      note: 'Handle is reserved on the destination node; the mover must choose a new handle.',
    }
  }
  if (destinationHas(input.destinationTakenHandles)) {
    return {
      outcome: 'collision',
      handle,
      recommendedAction: 'choose-new-handle',
      note: 'Handle is taken by another principal on the destination node (first-come-first-served); the mover must choose a new handle. The old handle becomes a redirect alias on the source node (see createHandleRedirectAlias).',
    }
  }
  return {
    outcome: 'preserved',
    handle,
    note: 'Handle is free on the destination node; it is claimed unchanged.',
  }
}

/**
 * Qualified display form for cross-node disambiguation: `handle@node`.
 * The node short name is the destination node's registered short name
 * (operator-chosen, validated like a handle, unique in the node registry).
 * This is a display/routing form only — it never creates a handle claim.
 */
export function qualifiedHandle(handle: string, nodeShortName: string): string {
  const canonical = validateHandle(handle)
  const shortName = canonicalHandle(nodeShortName)
  if (!isHandle(shortName)) {
    throw new HandleError(
      'INVALID_NODE_SHORT_NAME',
      'Node short name must follow the handle rule',
    )
  }
  return `${canonical}@${shortName}`
}

/** Source-side redirect alias for a handle left behind by a move. */
export type HandleRedirectAlias = {
  sourceHandle: string
  principalId: string
  /** The mover's new handle on the destination, when known. */
  targetHandle: string | null
  /** Alias expiry (proposed: cutover + 90 days). After this, old links stop resolving. */
  validUntil: string
}

/** Proposed redirect-alias lifetime after cutover. */
export const HANDLE_REDIRECT_ALIAS_TTL_MS = 90 * 24 * 60 * 60 * 1000

export function createHandleRedirectAlias(input: {
  sourceHandle: string
  principalId: string
  targetHandle?: string | null
  cutoverAt: Date
}): HandleRedirectAlias {
  return {
    sourceHandle: validateHandle(input.sourceHandle),
    principalId: input.principalId,
    targetHandle:
      input.targetHandle == null ? null : validateHandle(input.targetHandle),
    validUntil: new Date(
      input.cutoverAt.getTime() + HANDLE_REDIRECT_ALIAS_TTL_MS,
    ).toISOString(),
  }
}
