import {KaizenError} from './service.js'

/**
 * Evolution promotion gates, ported from the Python evolution governor
 * (backend/open_webui/evolution/governor.py).
 *
 * The Python governor validated improvement proposals per domain —
 * ui / logic / agi — against an evidence threshold and a risk limit:
 *
 *   domain   evidence >=   risk <=   promotion posture (Python)
 *   ui       0.3           0.8       auto-promotable
 *   logic    0.7           0.5       admin approval required
 *   agi      0.85          0.3       manual approval mandatory
 *
 * This port keeps the thresholds and the posture, and is explicit
 * about the two things it does NOT do:
 *
 * 1. It never promotes anything. The Python subsystem also had an
 *    autopromote cron that applied winning experiments on a timer;
 *    that is deliberately not ported. The gate returns an evaluation —
 *    `promote_eligible`, `keep_testing`, or `rollback_recommended` —
 *    and any actual change still goes through the existing human
 *    approval flows (on this surface: the kaizen proposal approve
 *    route, which is the owner's deliberate act). `promote_eligible`
 *    means "the thresholds pass and the domain's approval posture is
 *    X", never "applied".
 * 2. Two of the Python governor's checks are not evaluated, because
 *    Greenfield has no equivalent registry to evaluate them against:
 *    whether the improvement key is registered, and whether the
 *    proposed value is within registered bounds. They are reported in
 *    `notEvaluated` on every verdict so no reader mistakes a threshold
 *    pass for the full Python validation.
 *
 * Outcome rules (deterministic, risk first):
 *   riskScore > risk limit          -> rollback_recommended
 *   evidenceScore < evidence floor  -> keep_testing
 *   otherwise                       -> promote_eligible
 */

export type EvolutionDomain = 'ui' | 'logic' | 'agi'
export const EVOLUTION_DOMAINS: readonly EvolutionDomain[] = ['ui', 'logic', 'agi']

export const EVOLUTION_EVIDENCE_THRESHOLDS: Record<EvolutionDomain, number> = {
  ui: 0.3,
  logic: 0.7,
  agi: 0.85,
}

export const EVOLUTION_RISK_LIMITS: Record<EvolutionDomain, number> = {
  ui: 0.8,
  logic: 0.5,
  agi: 0.3,
}

/** The approval posture the Python governor attached to each domain. */
export const EVOLUTION_APPROVAL_POSTURE: Record<EvolutionDomain, 'automatic' | 'admin' | 'manual'> = {
  ui: 'automatic',
  logic: 'admin',
  agi: 'manual',
}

export type EvolutionGateOutcome = 'promote_eligible' | 'keep_testing' | 'rollback_recommended'

export type EvolutionGateEvaluation = {
  domain: EvolutionDomain
  evidenceScore: number
  riskScore: number
  thresholds: {evidenceThreshold: number; riskLimit: number}
  outcome: EvolutionGateOutcome
  /** The domain's approval posture when the outcome is promote_eligible; null otherwise. */
  approval: 'automatic' | 'admin' | 'manual' | null
  checks: Array<{id: 'evidence_threshold' | 'risk_limit'; status: 'pass' | 'fail'; detail: string}>
  /** Python-governor checks this port does not evaluate (see header). */
  notEvaluated: ['key_registration', 'value_bounds']
  reasonCodes: string[]
}

export function isEvolutionDomain(value: unknown): value is EvolutionDomain {
  return value === 'ui' || value === 'logic' || value === 'agi'
}

function score(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new KaizenError('VALIDATION_FAILED', `${field} must be a number between 0 and 1`)
  }
  return value
}

export function parseEvolutionGateInput(body: unknown): {domain: EvolutionDomain; evidenceScore: number; riskScore: number} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new KaizenError('VALIDATION_FAILED', 'Request body must be an object')
  }
  const input = body as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'domain' && key !== 'evidenceScore' && key !== 'riskScore') {
      throw new KaizenError('VALIDATION_FAILED', `Unknown field: ${key}`)
    }
  }
  if (!isEvolutionDomain(input.domain)) {
    throw new KaizenError('VALIDATION_FAILED', `domain must be one of: ${EVOLUTION_DOMAINS.join(', ')}`)
  }
  return {
    domain: input.domain,
    evidenceScore: score(input.evidenceScore, 'evidenceScore'),
    riskScore: score(input.riskScore, 'riskScore'),
  }
}

export function evaluateEvolutionGate(input: {domain: EvolutionDomain; evidenceScore: number; riskScore: number}): EvolutionGateEvaluation {
  const evidenceThreshold = EVOLUTION_EVIDENCE_THRESHOLDS[input.domain]
  const riskLimit = EVOLUTION_RISK_LIMITS[input.domain]
  const evidencePass = input.evidenceScore >= evidenceThreshold
  const riskPass = input.riskScore <= riskLimit
  const checks: EvolutionGateEvaluation['checks'] = [
    {
      id: 'risk_limit',
      status: riskPass ? 'pass' : 'fail',
      detail: riskPass
        ? `risk ${input.riskScore} within limit ${riskLimit} for domain '${input.domain}'`
        : `risk ${input.riskScore} exceeds limit ${riskLimit} for domain '${input.domain}'`,
    },
    {
      id: 'evidence_threshold',
      status: evidencePass ? 'pass' : 'fail',
      detail: evidencePass
        ? `evidence ${input.evidenceScore} meets threshold ${evidenceThreshold} for domain '${input.domain}'`
        : `evidence ${input.evidenceScore} below threshold ${evidenceThreshold} for domain '${input.domain}'`,
    },
  ]
  if (!riskPass) {
    return {
      domain: input.domain,
      evidenceScore: input.evidenceScore,
      riskScore: input.riskScore,
      thresholds: {evidenceThreshold, riskLimit},
      outcome: 'rollback_recommended',
      approval: null,
      checks,
      notEvaluated: ['key_registration', 'value_bounds'],
      reasonCodes: ['RISK_LIMIT_EXCEEDED'],
    }
  }
  if (!evidencePass) {
    return {
      domain: input.domain,
      evidenceScore: input.evidenceScore,
      riskScore: input.riskScore,
      thresholds: {evidenceThreshold, riskLimit},
      outcome: 'keep_testing',
      approval: null,
      checks,
      notEvaluated: ['key_registration', 'value_bounds'],
      reasonCodes: ['EVIDENCE_BELOW_THRESHOLD'],
    }
  }
  return {
    domain: input.domain,
    evidenceScore: input.evidenceScore,
    riskScore: input.riskScore,
    thresholds: {evidenceThreshold, riskLimit},
    outcome: 'promote_eligible',
    approval: EVOLUTION_APPROVAL_POSTURE[input.domain],
    checks,
    notEvaluated: ['key_registration', 'value_bounds'],
    reasonCodes: ['GATE_PASSED'],
  }
}
