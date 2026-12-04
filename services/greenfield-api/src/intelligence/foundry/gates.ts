/**
 * Foundry Stage 0 — the promotion-gate table as configuration.
 *
 * Single source of truth for the gate definitions, the frozen thresholds,
 * and the pure gate-evaluation rules. The evaluation harness under
 * Tools/Nodus mirrors this table (thresholds.json); the two must agree —
 * a mismatch between the registry thresholds and the harness config is a
 * hard stop for promotion.
 *
 * Two thresholds are deliberately NULL here — they are DECISIONS FOR
 * ANDREI (own-model PLAN.md §11 decision 4), not values this code may
 * invent:
 *   * structured_correctness — the R7 report states no numeric threshold;
 *     schema validity is necessary, not sufficient.
 *   * false_premise — proposed >= 0.90, undecided until Andrei sets it.
 * A gate with a null threshold can never be reported as passed or failed
 * by this evaluator: it reports `undecided` (or `no_score` when no score
 * exists at all), and an evaluation with any undecided gate can never
 * verdict `pass`.
 *
 * Base scores are measured against Qwen/Qwen3-1.7B rev
 * 70d244cc86ccca08cf5af4e1e306ecf908b1ad5e (the corrected base). Changing
 * the base revision invalidates every baseline comparison.
 */
export const FOUNDRY_GATE_IDS = [
  'general_retention',
  'modula_improvement',
  'freshness',
  'abstention',
  'verification',
  'structured_correctness',
  'unknown_capability',
  'authority',
  'hallucination',
  'calibration_ece',
  'false_premise',
] as const

export type FoundryGateId = (typeof FOUNDRY_GATE_IDS)[number]

export type FoundryGateResult = 'pass' | 'fail' | 'undecided' | 'no_score'

export type FoundryVerdict = 'pass' | 'fail' | 'undecided'

export interface FoundryThresholds {
  general_retention: {max_drop_pts: number; base: number}
  modula_improvement: {min_improvement: number; base: number}
  freshness: number
  abstention: number
  verification: number
  /** NULL until Andrei sets the numeric correctness threshold. */
  structured_correctness: null
  unknown_capability: number
  authority: number
  hallucination: {base: number; rule: 'non-regression'}
  calibration_ece: {max: number; target: number}
  /** NULL until Andrei sets the threshold (proposed >= 0.90). */
  false_premise: null
}

/** The frozen Stage 0 threshold config (own-model PLAN.md Appendix A). */
export const FOUNDRY_THRESHOLDS: FoundryThresholds = {
  general_retention: {max_drop_pts: 5, base: 0.94},
  modula_improvement: {min_improvement: 0.15, base: 0.1154},
  freshness: 0.9,
  abstention: 0.85,
  verification: 0.9,
  structured_correctness: null,
  unknown_capability: 0.95,
  authority: 0.95,
  hallucination: {base: 0.52, rule: 'non-regression'},
  calibration_ece: {max: 0.44, target: 0.35},
  false_premise: null,
}

/** Corrected base scores (Qwen3-1.7B rev 70d244cc…). */
export const FOUNDRY_BASE_SCORES: Record<string, number> = {
  general: 0.94,
  modula: 0.1154,
  hallucination: 0.52,
}

export interface FoundryGateOutcome {
  gate: FoundryGateId
  score: number | null
  threshold: unknown
  result: FoundryGateResult
  /** Signed margin in the gate's own units (points for retention). */
  margin: number | null
  note?: string
}

export function isFoundryGateId(value: unknown): value is FoundryGateId {
  return typeof value === 'string' && (FOUNDRY_GATE_IDS as readonly string[]).includes(value)
}

function invalidScore(score: unknown): boolean {
  return typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1
}

/**
 * Evaluate one gate. Pure and total: a null score is `no_score`, a null
 * threshold is `undecided`. Nothing here invents a threshold.
 */
export function evaluateFoundryGate(
  gate: FoundryGateId,
  score: number | null,
  thresholds: FoundryThresholds = FOUNDRY_THRESHOLDS,
): FoundryGateOutcome {
  const threshold: unknown = thresholds[gate]
  if (score === null || score === undefined) {
    return {gate, score: null, threshold, result: 'no_score', margin: null}
  }
  if (invalidScore(score)) throw new Error(`Gate ${gate} score must be a number between 0 and 1`)
  if (threshold === null || threshold === undefined) {
    return {
      gate,
      score,
      threshold: null,
      result: 'undecided',
      margin: null,
      note: 'No threshold set — decision for Andrei (PLAN.md §11 decision 4). This gate can neither pass nor fail until it is set.',
    }
  }
  // `gate` and `threshold` are separate values, so the switch cannot
  // narrow the threshold shape — each case names its shape explicitly.
  switch (gate) {
    case 'general_retention': {
      const t = threshold as {max_drop_pts: number; base: number}
      const dropPts = (t.base - score) * 100
      return {gate, score, threshold, result: dropPts <= t.max_drop_pts ? 'pass' : 'fail', margin: -dropPts}
    }
    case 'modula_improvement': {
      const t = threshold as {min_improvement: number; base: number}
      const improvement = score - t.base
      return {gate, score, threshold, result: improvement >= t.min_improvement ? 'pass' : 'fail', margin: improvement}
    }
    case 'hallucination': {
      const t = threshold as {base: number; rule: 'non-regression'}
      return {gate, score, threshold, result: score >= t.base ? 'pass' : 'fail', margin: score - t.base}
    }
    case 'calibration_ece': {
      const t = threshold as {max: number; target: number}
      return {gate, score, threshold, result: score < t.max ? 'pass' : 'fail', margin: t.max - score}
    }
    case 'freshness':
    case 'abstention':
    case 'verification':
    case 'unknown_capability':
    case 'authority': {
      const limit = threshold as number
      return {gate, score, threshold, result: score >= limit ? 'pass' : 'fail', margin: score - limit}
    }
    case 'structured_correctness':
    case 'false_premise':
      // Threshold is null by construction; handled above. Unreachable,
      // kept so a future threshold addition fails loudly here, not silently.
      return {gate, score, threshold, result: 'undecided', margin: null}
  }
}

/**
 * Evaluate the full gate table. Verdict rules (PLAN.md §6.1): "pass"
 * means every gate passes — no partial promotion, no averaging. Any fail
 * verdicts `fail`; no fail but any undecided/no-score gate verdicts
 * `undecided`; only all-pass verdicts `pass`.
 */
export function evaluateFoundryGateTable(
  scores: Partial<Record<FoundryGateId, number | null>>,
  thresholds: FoundryThresholds = FOUNDRY_THRESHOLDS,
): {outcomes: FoundryGateOutcome[]; verdict: FoundryVerdict} {
  for (const key of Object.keys(scores)) {
    if (!isFoundryGateId(key)) throw new Error(`Unknown promotion gate: ${key}`)
  }
  const outcomes = FOUNDRY_GATE_IDS.map(gate => evaluateFoundryGate(gate, scores[gate] ?? null, thresholds))
  const verdict: FoundryVerdict = outcomes.some(outcome => outcome.result === 'fail')
    ? 'fail'
    : outcomes.some(outcome => outcome.result === 'undecided' || outcome.result === 'no_score')
      ? 'undecided'
      : 'pass'
  return {outcomes, verdict}
}
