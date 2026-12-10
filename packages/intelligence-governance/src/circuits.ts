/**
 * Pure Circuit Memory rules: the state machine and the definition validator.
 *
 * The validator is deterministic and fail-closed. It runs the same
 * denied-intent scan every planner runs over a mission objective (exported
 * from gaia.ts, never copied regexes), so a Circuit cannot retain an
 * objective a mission would decline outright. Expected families are
 * informational only and still bounded to the known family vocabulary,
 * never financial and never destructive. Content is data: nothing here
 * derives permission, scope, state or authority from definition text.
 *
 * Live checks (cited claims in scope and validated or canonical, cited
 * missions owned) belong to the server service, which can actually read
 * them; this file decides only what the definition itself proves.
 */
import type {CircuitDefinition, CircuitState, CircuitValidation} from '@modula/intelligence-contracts'
import {deniedGaiaIntent} from './gaia.js'
import {classifyActionRisk} from './risk.js'

/** Identical to the migration 177 transition guard: code and PostgreSQL
 * agree. Deprecated is terminal; quarantined returns only to draft or
 * deprecated. Same-state updates are allowed by the guard. */
export const CIRCUIT_TRANSITIONS: Record<CircuitState, readonly CircuitState[]> = {
  draft: ['validating', 'deprecated', 'quarantined'],
  validating: ['active', 'draft', 'quarantined', 'deprecated'],
  active: ['deprecated', 'quarantined'],
  quarantined: ['draft', 'deprecated'],
  deprecated: [],
}

export function canTransitionCircuit(from: CircuitState, to: CircuitState): boolean {
  return from === to || CIRCUIT_TRANSITIONS[from].includes(to)
}

/** The known family vocabulary, exactly the families classifyActionRisk
 * names. Sentinel declined families (shell.command, module.absent,
 * capability.unavailable) are planner outcomes, not retainable families. */
export const KNOWN_CIRCUIT_FAMILIES = [
  'record.query', 'record.read', 'module.read', 'settings.read',
  'record.create', 'record.update', 'settings.update',
  'record.delete', 'record.purge',
  'connector.invoke', 'share',
  'module.configure', 'module.install', 'function.invoke',
] as const

const DEFINITION_FIELDS = ['version', 'objective', 'description', 'expectedFamilies', 'claimIds'] as const

/**
 * Closed-shape parse of a client or stored definition. Returns the typed
 * definition, or null with stable reason codes. Unknown fields are refused,
 * including any input, capability, permission, credential or grant a client
 * tries to retain: a Circuit carries none of those by construction.
 */
export function parseCircuitDefinition(
  value: unknown,
): {definition: CircuitDefinition | null; reasonCodes: string[]} {
  const reasonCodes: string[] = []
  const add = (code: string) => { if (!reasonCodes.includes(code)) reasonCodes.push(code) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {definition: null, reasonCodes: ['DEFINITION_NOT_OBJECT']}
  }
  const input = value as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!(DEFINITION_FIELDS as readonly string[]).includes(key)) add('DEFINITION_UNKNOWN_FIELD')
  }
  if (input.version !== 1) add('DEFINITION_VERSION_UNSUPPORTED')
  const objective = typeof input.objective === 'string' ? input.objective.trim() : ''
  if (objective.length < 1 || objective.length > 8000) add('OBJECTIVE_INVALID')
  let description: string | undefined
  if (input.description !== undefined) {
    if (typeof input.description !== 'string' || input.description.trim().length < 1 || input.description.length > 2000) {
      add('DESCRIPTION_INVALID')
    } else {
      description = input.description
    }
  }
  const expectedFamilies = stringList(input.expectedFamilies, 8, 100, 'EXPECTED_FAMILIES_INVALID', add)
  const claimIds = stringList(input.claimIds, 20, 200, 'CLAIM_IDS_INVALID', add)
  if (reasonCodes.length) return {definition: null, reasonCodes}
  return {
    definition: {
      version: 1,
      objective,
      ...(description !== undefined ? {description} : {}),
      ...(expectedFamilies !== undefined ? {expectedFamilies} : {}),
      ...(claimIds !== undefined ? {claimIds} : {}),
    },
    reasonCodes,
  }
}

function stringList(
  value: unknown, maxItems: number, maxLength: number, code: string, add: (code: string) => void,
): string[] | undefined {
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) || value.length > maxItems ||
    value.some(item => typeof item !== 'string' || item.trim().length < 1 || item.length > maxLength) ||
    new Set(value).size !== value.length
  ) {
    add(code)
    return undefined
  }
  return value as string[]
}

/**
 * Deterministic definition validation: closed shape, the planner denied-
 * intent scan over the objective, and expected families known, never
 * financial, never destructive. Eligible here means only that the definition
 * itself may be retained; the server still checks cited claims and missions
 * live, activation is an explicit human act, and every reuse re-enters full
 * mission governance.
 */
export function validateCircuitDefinition(value: unknown): CircuitValidation {
  const {definition, reasonCodes} = parseCircuitDefinition(value)
  if (!definition) return {eligible: false, reasonCodes}
  const denied = deniedGaiaIntent(definition.objective)
  if (denied) reasonCodes.push(denied.reasonCode)
  for (const family of definition.expectedFamilies ?? []) {
    const {risk} = classifyActionRisk(family)
    if (risk === 'financial') {
      if (!reasonCodes.includes('FINANCIAL_FAMILY_DENIED')) reasonCodes.push('FINANCIAL_FAMILY_DENIED')
    } else if (!(KNOWN_CIRCUIT_FAMILIES as readonly string[]).includes(family)) {
      if (!reasonCodes.includes('FAMILY_UNKNOWN')) reasonCodes.push('FAMILY_UNKNOWN')
    } else if (risk === 'write_irreversible') {
      if (!reasonCodes.includes('DESTRUCTIVE_FAMILY_DENIED')) reasonCodes.push('DESTRUCTIVE_FAMILY_DENIED')
    }
  }
  return {eligible: reasonCodes.length === 0, reasonCodes}
}
