import {describe, expect, it} from 'vitest'

import {canonicalJson, contrastRatio, diagnoseDeclaredSurface, draftFingerprint} from '../src/domains/release-truth/diagnostics.js'
import {COMPATIBILITY_LABELS, summarisePlayTimes, summarisePlayTimeStats} from '../src/domains/release-truth/game-length.js'

describe('find 473 declared-surface diagnostic', () => {
  it('crawls declared sections, names accessibility findings and never claims a device run', () => {
    const result = diagnoseDeclaredSurface({
      name: 'Quiet Timer',
      description: 'A calm timer',
      blocks: [
        {id: 'start', type: 'button', height: 32},
        {id: 'start', type: 'image', imageUrl: 'timer.png'},
        {type: 'text', text: 'Hello', color: '#777777', backgroundColor: '#888888'},
      ],
      cards: [],
      password: {title: 'must not be crawled'},
    })

    expect(result.diagnosticNotApproval).toBe(true)
    expect(result.certified).toBe(false)
    expect(result.runtimeExecuted).toBe(false)
    expect(result.deviceScreenshotsCaptured).toBe(false)
    expect(result.coverage.sections).toEqual(['blocks', 'cards'])
    expect(result.findings.map(finding => finding.id)).toEqual(expect.arrayContaining([
      'missing-accessible-name',
      'small-touch-target',
      'duplicate-declared-id',
      'image-missing-alt-text',
      'low-declared-contrast',
      'blank-declared-section',
      'manifest-not-generated',
    ]))
    expect(result.snapshots[0].captureKind).toBe('declared-surface-render')
    expect(result.snapshots[0].deviceScreenshot).toBe(false)
    expect(result.snapshots.map(snapshot => snapshot.svg).join('')).not.toContain('must not be crawled')
    expect(result.limitations.join(' ')).toContain('not approval, certification, signing')
  })

  it('escapes draft text in renders and fingerprints the exact draft independent of key order', () => {
    const result = diagnoseDeclaredSurface({name: '<Timer & Co>', blocks: [{type: 'text', text: '<script>no</script>'}]}, {})
    expect(result.snapshots.map(snapshot => snapshot.svg).join('')).not.toContain('<script>')
    expect(result.snapshots.map(snapshot => snapshot.svg).join('')).toContain('&lt;script&gt;')
    expect(draftFingerprint({b: 2, a: 1}, null)).toBe(draftFingerprint({a: 1, b: 2}, null))
    expect(draftFingerprint({a: 1}, null)).not.toBe(draftFingerprint({a: 2}, null))
  })

  it('computes declared contrast only for complete hex colours', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21)
    expect(contrastRatio('red', '#ffffff')).toBeNull()
  })
})

describe('find 474 compatibility wording', () => {
  it('keeps Not tested yet as a first-class outcome', () => {
    expect(COMPATIBILITY_LABELS.not_tested_yet).toBe('Not tested yet')
    expect(Object.values(COMPATIBILITY_LABELS)).not.toContain('Verified')
    expect(Object.values(COMPATIBILITY_LABELS).join(' ')).not.toMatch(/certified/i)
  })
})

describe('find 480 game length', () => {
  it('shows no estimate below the minimum sample', () => {
    expect(summarisePlayTimes([60, 120, 180, 240], 300)).toMatchObject({
      available: false,
      sampleCount: 4,
      medianMinutes: null,
      typicalRangeMinutes: null,
      fitsYourWeek: null,
    })
  })

  it('uses median and interquartile range, not one player extremes', () => {
    const result = summarisePlayTimes([60, 120, 180, 240, 60000], 90)
    expect(result).toMatchObject({
      available: true,
      sampleCount: 5,
      medianMinutes: 180,
      typicalRangeMinutes: {from: 120, to: 240},
      fitsYourWeek: {weeklyMinutes: 90, estimatedWeeks: 2, fitsInOneWeek: false},
    })
  })

  it('ignores invalid times rather than manufacturing a sample', () => {
    expect(summarisePlayTimes([0, -1, 1.5, 60, 120]).sampleCount).toBe(2)
  })
})

describe('review 6342972547 hardening', () => {
  it('bounds a pathological flat primitive array', () => {
    const result = diagnoseDeclaredSurface({name: 'X', blocks: Array.from({length: 500000}, (_, i) => i)})
    expect(result.coverage.truncated).toBe(true)
  })
  it('refuses an exact fingerprint above budget instead of truncating it', () => {
    expect(() => canonicalJson(Array.from({length: 100001}, () => 1))).toThrow(/too large/)
    expect(canonicalJson({b: 1, a: [2]})).toBe('{"a":[2],"b":1}')
  })
  it('SQL stats and row summaries agree', () => {
    expect(summarisePlayTimeStats({sampleCount: 5, median: 180, q1: 120, q3: 240}, 90))
      .toEqual(summarisePlayTimes([60, 120, 180, 240, 60000], 90))
    expect(summarisePlayTimeStats({sampleCount: 4, median: 1, q1: 1, q3: 1}).available).toBe(false)
  })
})
