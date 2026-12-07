import {describe, expect, it} from 'vitest'
import {
  evaluateNoteBridging,
  fitBridgingModel,
  HELPFUL_THRESHOLD,
  type BridgingRatingInput,
} from '../src/domains/community-notes/bridging.js'

// Community Notes bridging (P15): the pure ranking code. No database
// is needed — the model fits over the ratings passed in, so these
// cases pin the exact behaviour the service persists per note.
describe('Community Notes bridging algorithm', () => {
  const rate = (noteId: string, raterId: string, value: BridgingRatingInput['value']): BridgingRatingInput => ({
    noteId, raterId, value,
  })

  it('shows a note raters unanimously find helpful', () => {
    const ratings = ['a', 'b', 'c', 'd', 'e'].map(rater => rate('note-1', rater, 'helpful'))
    const outcome = evaluateNoteBridging(ratings, 'note-1')
    expect(outcome.status).toBe('helpful')
    expect(outcome.ratingCount).toBe(5)
    expect(outcome.bridgingScore).not.toBeNull()
    expect(outcome.bridgingScore!).toBeGreaterThanOrEqual(HELPFUL_THRESHOLD)
    expect(outcome.polePredictions!.positive).toBeGreaterThanOrEqual(HELPFUL_THRESHOLD)
    expect(outcome.polePredictions!.negative).toBeGreaterThanOrEqual(HELPFUL_THRESHOLD)
  })

  it('settles a note raters unanimously find not helpful', () => {
    const ratings = ['a', 'b', 'c', 'd', 'e'].map(rater => rate('note-1', rater, 'not_helpful'))
    const outcome = evaluateNoteBridging(ratings, 'note-1')
    expect(outcome.status).toBe('not_helpful')
    expect(outcome.bridgingScore).not.toBeNull()
    expect(outcome.bridgingScore!).toBeLessThanOrEqual(0.4)
  })

  it('keeps a note unshown until it has enough ratings', () => {
    const ratings = ['a', 'b', 'c', 'd'].map(rater => rate('note-1', rater, 'helpful'))
    const outcome = evaluateNoteBridging(ratings, 'note-1')
    expect(outcome.status).toBe('needs_more_ratings')
    expect(outcome.bridgingScore).toBeNull()
    expect(outcome.polePredictions).toBeNull()
    expect(outcome.ratingCount).toBe(4)
  })

  it('keeps an evenly split note unshown', () => {
    const ratings = [
      ...['a', 'b', 'c', 'd', 'e'].map(rater => rate('note-1', rater, 'helpful')),
      ...['f', 'g', 'h', 'i', 'j'].map(rater => rate('note-1', rater, 'not_helpful')),
    ]
    const outcome = evaluateNoteBridging(ratings, 'note-1')
    expect(outcome.status).toBe('needs_more_ratings')
    expect(outcome.bridgingScore!).toBeLessThan(HELPFUL_THRESHOLD)
  })

  it('separates rater viewpoints into opposite factors', () => {
    // Two poles: p-raters love note-1 and hate note-2; q-raters the reverse.
    const ratings = [
      ...['p1', 'p2', 'p3', 'p4'].map(rater => rate('note-1', rater, 'helpful')),
      ...['q1', 'q2', 'q3', 'q4'].map(rater => rate('note-1', rater, 'not_helpful')),
      ...['p1', 'p2', 'p3', 'p4'].map(rater => rate('note-2', rater, 'not_helpful')),
      ...['q1', 'q2', 'q3', 'q4'].map(rater => rate('note-2', rater, 'helpful')),
    ]
    const model = fitBridgingModel(ratings)
    const pFactor = model.raterFactors.get('p1')!
    const qFactor = model.raterFactors.get('q1')!
    expect(Math.sign(pFactor)).not.toBe(0)
    expect(Math.sign(qFactor)).toBe(-Math.sign(pFactor))
    // And neither polarised note is shown: one pole loves it, the other hates it.
    expect(evaluateNoteBridging(ratings, 'note-1').status).toBe('needs_more_ratings')
    expect(evaluateNoteBridging(ratings, 'note-1').bridgingScore!).toBeLessThan(HELPFUL_THRESHOLD)
    expect(evaluateNoteBridging(ratings, 'note-2').status).toBe('needs_more_ratings')
  })

  it('shows a note both poles agree is helpful', () => {
    // Poles established by notes 1-2; note-3 is rated helpful by
    // raters from both poles, so its worst-pole prediction stays high.
    const ratings = [
      ...['p1', 'p2', 'p3', 'p4'].map(rater => rate('note-1', rater, 'helpful')),
      ...['q1', 'q2', 'q3', 'q4'].map(rater => rate('note-1', rater, 'not_helpful')),
      ...['p1', 'p2', 'p3', 'p4'].map(rater => rate('note-2', rater, 'not_helpful')),
      ...['q1', 'q2', 'q3', 'q4'].map(rater => rate('note-2', rater, 'helpful')),
      ...['p1', 'p2', 'p3'].map(rater => rate('note-3', rater, 'helpful')),
      ...['q1', 'q2', 'q3'].map(rater => rate('note-3', rater, 'helpful')),
    ]
    const outcome = evaluateNoteBridging(ratings, 'note-3')
    expect(outcome.status).toBe('helpful')
    expect(outcome.bridgingScore!).toBeGreaterThanOrEqual(HELPFUL_THRESHOLD)
  })

  it('does not show a note only one pole finds helpful', () => {
    const ratings = [
      ...['p1', 'p2', 'p3', 'p4'].map(rater => rate('note-1', rater, 'helpful')),
      ...['q1', 'q2', 'q3', 'q4'].map(rater => rate('note-1', rater, 'not_helpful')),
      ...['p1', 'p2', 'p3', 'p4'].map(rater => rate('note-2', rater, 'not_helpful')),
      ...['q1', 'q2', 'q3', 'q4'].map(rater => rate('note-2', rater, 'helpful')),
      ...['p1', 'p2', 'p3'].map(rater => rate('note-4', rater, 'helpful')),
      ...['q1', 'q2'].map(rater => rate('note-4', rater, 'not_helpful')),
    ]
    const outcome = evaluateNoteBridging(ratings, 'note-4')
    expect(outcome.status).toBe('needs_more_ratings')
    expect(outcome.bridgingScore!).toBeLessThan(HELPFUL_THRESHOLD)
  })

  it('is deterministic: the same ratings always give the same outcome', () => {
    const ratings = [
      ...['a', 'b', 'c'].map(rater => rate('note-1', rater, 'helpful')),
      ...['d', 'e'].map(rater => rate('note-1', rater, 'somewhat_helpful')),
      ...['f', 'g'].map(rater => rate('note-2', rater, 'not_helpful')),
    ]
    expect(evaluateNoteBridging(ratings, 'note-1')).toEqual(evaluateNoteBridging(ratings, 'note-1'))
    expect(fitBridgingModel(ratings)).toEqual(fitBridgingModel(ratings))
  })
})
