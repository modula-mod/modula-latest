/**
 * Community Notes bridging algorithm (P15, migration 152).
 *
 * X Community Notes model, Modula way: a note is SHOWN only when
 * raters across viewpoints agree it is helpful. This file is the
 * ranking code, kept open in-repo and documented in
 * docs/community-notes/OPEN-DATA.md — no closed scoring service, no
 * hidden weights.
 *
 * Model — one-factor matrix factorisation, in the spirit of X's
 * open-source bridging algorithm (which factorises the rater x note
 * helpfulness matrix into rater/note intercepts plus rater/note
 * factors). Each rating is a number:
 *
 *   helpful = 1, somewhat helpful = 0.5, not helpful = 0
 *
 * and the model predicts it as
 *
 *   predicted(u, i) = mu + b_u + b_i + f_u * g_i
 *
 * where mu is the global mean, b_u / b_i are rater / note intercepts
 * (how generous a rater is, how helpful a note is on average) and
 * f_u / g_i are the single latent "viewpoint" factor of a rater and
 * the "polarising" loading of a note. The fit is plain gradient
 * descent with L2 regularisation, deterministic: zero
 * initialisation (except mu = the mean rating), a fixed iteration
 * count, and ratings visited in a fixed sorted order, so the same
 * ratings always produce the same scores.
 *
 * Scoring — the bridging score of a note is its WORST-POLE
 * prediction: the predicted rating from a rater at each end of the
 * viewpoint spectrum (f = -1 and f = +1), clamped to [0, 1], taking
 * the minimum:
 *
 *   polePlus  = clamp(mu + b_i + g_i)
 *   poleMinus = clamp(mu + b_i - g_i)
 *   bridgingScore = min(polePlus, poleMinus)
 *
 * A note one viewpoint loves and another hates has a low worst-pole
 * score however high its average is, so it is never shown. A note
 * both poles would rate highly scores highly. That is the whole
 * bridging idea: agreement across disagreement, not majority rule.
 *
 * Statuses:
 * - needs_more_ratings: fewer than MIN_RATINGS ratings (score null).
 * - helpful: bridgingScore >= HELPFUL_THRESHOLD.
 * - not_helpful: bridgingScore < HELPFUL_THRESHOLD and the BEST-pole
 *   prediction <= NOT_HELPFUL_THRESHOLD (even the friendliest
 *   viewpoint would not find it helpful).
 * - otherwise needs_more_ratings: raters disagree across viewpoints,
 *   or the evidence is mixed — the note stays unshown either way.
 *
 * Scale note: the service refits the model over all ratings on every
 * rating write (see service.ts). That is exact and cheap at this
 * scale; when ratings grow past comfortable per-write refits, the
 * fit moves to a worker that recomputes affected notes in batch —
 * the pure functions here do not change, only the caller.
 */

export type CommunityNoteRatingValue = 'helpful' | 'somewhat_helpful' | 'not_helpful'

export const NOTE_RATING_SCORES: Record<CommunityNoteRatingValue, number> = {
  helpful: 1,
  somewhat_helpful: 0.5,
  not_helpful: 0,
}

export type BridgingRatingInput = {
  noteId: string
  raterId: string
  value: CommunityNoteRatingValue
}

export type CommunityNoteBridgingStatus = 'needs_more_ratings' | 'helpful' | 'not_helpful'

export type NoteBridgingOutcome = {
  status: CommunityNoteBridgingStatus
  /** Worst-pole prediction, or null until MIN_RATINGS ratings exist. */
  bridgingScore: number | null
  ratingCount: number
  /** Pole predictions, or null until MIN_RATINGS ratings exist. */
  polePredictions: {positive: number; negative: number} | null
}

/** A note needs this many ratings before it can be shown at all. */
export const MIN_RATINGS = 5
/** Worst-pole prediction at or above this: shown as helpful. */
export const HELPFUL_THRESHOLD = 0.6
/** Best-pole prediction at or below this: settled as not helpful. */
export const NOT_HELPFUL_THRESHOLD = 0.4

/** Gradient-descent hyperparameters (fixed: the fit is deterministic). */
const ITERATIONS = 300
const LEARNING_RATE = 0.05
const REG_BIAS = 0.02
const REG_FACTOR = 0.05
const FACTOR_INIT = 0.1

export type BridgingModel = {
  mu: number
  noteIntercepts: Map<string, number>
  noteFactors: Map<string, number>
  raterIntercepts: Map<string, number>
  raterFactors: Map<string, number>
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function sortedRatings(ratings: readonly BridgingRatingInput[]): BridgingRatingInput[] {
  return [...ratings].sort((a, b) =>
    a.noteId === b.noteId
      ? a.raterId < b.raterId ? -1 : a.raterId > b.raterId ? 1 : 0
      : a.noteId < b.noteId ? -1 : 1,
  )
}

/**
 * Fit the one-factor model over every rating. Deterministic: zero
 * initialisation, fixed iteration count, fixed rating order.
 */
export function fitBridgingModel(ratings: readonly BridgingRatingInput[]): BridgingModel {
  const ordered = sortedRatings(ratings)
  const scores = ordered.map(rating => NOTE_RATING_SCORES[rating.value])
  const mu = scores.length === 0 ? 0.5 : scores.reduce((sum, score) => sum + score, 0) / scores.length
  const model: BridgingModel = {
    mu,
    noteIntercepts: new Map(),
    noteFactors: new Map(),
    raterIntercepts: new Map(),
    raterFactors: new Map(),
  }
  // Factors start at a small non-zero value, not zero: with zero
  // factors the gradient through the f_u * g_i product is zero, so
  // the fit can never break symmetry and no viewpoint ever separates
  // (the intercepts absorb everything). A uniform 0.1 keeps the fit
  // deterministic while letting the data pull the poles apart.
  for (const rating of ordered) {
    if (!model.noteIntercepts.has(rating.noteId)) {
      model.noteIntercepts.set(rating.noteId, 0)
      model.noteFactors.set(rating.noteId, FACTOR_INIT)
    }
    if (!model.raterIntercepts.has(rating.raterId)) {
      model.raterIntercepts.set(rating.raterId, 0)
      model.raterFactors.set(rating.raterId, FACTOR_INIT)
    }
  }
  for (let step = 0; step < ITERATIONS; step++) {
    for (let index = 0; index < ordered.length; index++) {
      const rating = ordered[index]!
      const score = scores[index]!
      const bU = model.raterIntercepts.get(rating.raterId)!
      const bI = model.noteIntercepts.get(rating.noteId)!
      const fU = model.raterFactors.get(rating.raterId)!
      const gI = model.noteFactors.get(rating.noteId)!
      const predicted = mu + bU + bI + fU * gI
      const error = score - predicted
      model.raterIntercepts.set(rating.raterId, bU + LEARNING_RATE * (error - REG_BIAS * bU))
      model.noteIntercepts.set(rating.noteId, bI + LEARNING_RATE * (error - REG_BIAS * bI))
      model.raterFactors.set(rating.raterId, fU + LEARNING_RATE * (error * gI - REG_FACTOR * fU))
      model.noteFactors.set(rating.noteId, gI + LEARNING_RATE * (error * fU - REG_FACTOR * gI))
    }
  }
  return model
}

function polePredictions(model: BridgingModel, noteId: string): {positive: number; negative: number} {
  const bI = model.noteIntercepts.get(noteId) ?? 0
  const gI = model.noteFactors.get(noteId) ?? 0
  return {
    positive: clamp01(model.mu + bI + gI),
    negative: clamp01(model.mu + bI - gI),
  }
}

/**
 * Evaluate one note against the model fitted over all ratings. The
 * model is fitted here (not passed in) so callers cannot score a
 * note against a stale or partial fit.
 */
export function evaluateNoteBridging(
  ratings: readonly BridgingRatingInput[],
  noteId: string,
): NoteBridgingOutcome {
  const noteRatings = ratings.filter(rating => rating.noteId === noteId)
  const ratingCount = noteRatings.length
  if (ratingCount < MIN_RATINGS) {
    return {status: 'needs_more_ratings', bridgingScore: null, ratingCount, polePredictions: null}
  }
  const model = fitBridgingModel(ratings)
  const poles = polePredictions(model, noteId)
  const bridgingScore = Math.min(poles.positive, poles.negative)
  const bestPole = Math.max(poles.positive, poles.negative)
  if (bridgingScore >= HELPFUL_THRESHOLD) {
    return {status: 'helpful', bridgingScore, ratingCount, polePredictions: poles}
  }
  if (bestPole <= NOT_HELPFUL_THRESHOLD) {
    return {status: 'not_helpful', bridgingScore, ratingCount, polePredictions: poles}
  }
  return {status: 'needs_more_ratings', bridgingScore, ratingCount, polePredictions: poles}
}
