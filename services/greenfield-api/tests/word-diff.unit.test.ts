import {describe, expect, it} from 'vitest'
import {wordChanges, WORD_DIFF_MAX_MIDDLE_TOKENS} from '../src/lib/word-diff.js'

// Finds 105/288: the diff behind post and message edit history. The load-
// bearing property is exact reconstruction of both sides, whitespace and
// all, so a client can render history without the server summarising it.
describe('wordChanges', () => {
  const sides = (previous: string, next: string) => {
    const changes = wordChanges(previous, next)
    if (!changes.available) throw new Error('expected an available diff')
    return {
      segments: changes.segments,
      before: changes.segments.filter(s => s.type !== 'added').map(s => s.text).join(''),
      after: changes.segments.filter(s => s.type !== 'removed').map(s => s.text).join(''),
    }
  }

  it('names the words that changed and keeps the rest unchanged', () => {
    const {segments, before, after} = sides('the quick brown fox', 'the quick red fox jumps')
    expect(before).toBe('the quick brown fox')
    expect(after).toBe('the quick red fox jumps')
    expect(segments.filter(s => s.type === 'removed').map(s => s.text)).toEqual(['brown'])
    expect(segments.filter(s => s.type === 'added').map(s => s.text)).toEqual(['red', ' jumps'])
  })

  it('reconstructs both sides exactly across whitespace, newlines and repeats', () => {
    const cases: Array<[string, string]> = [
      ['a  b\nc', 'a b\n\nd c'],
      ['same same same', 'same other same'],
      ['one two three four', 'four three two one'],
      ['  leading and trailing  ', 'leading and trailing'],
      ['punctuation, stays! attached?', 'punctuation stays attached?'],
      ['identical text', 'identical text'],
      ['', 'from nothing'],
      ['to nothing', ''],
      ['', ''],
    ]
    for (const [previous, next] of cases) {
      const {before, after} = sides(previous, next)
      expect(before, JSON.stringify(previous)).toBe(previous)
      expect(after, JSON.stringify(next)).toBe(next)
    }
  })

  it('an identical text is one unchanged segment, an empty one none', () => {
    expect(wordChanges('still here', 'still here')).toEqual({available: true, segments: [{type: 'unchanged', text: 'still here'}]})
    expect(wordChanges('', '')).toEqual({available: true, segments: []})
  })

  it('a large purely additive middle stays exact', () => {
    const added = Array.from({length: 2000}, (_, i) => `w${i}`).join(' ')
    const {before, after, segments} = sides('start end', `start ${added} end`)
    expect(before).toBe('start end')
    expect(after).toBe(`start ${added} end`)
    expect(segments.some(s => s.type === 'removed')).toBe(false)
  })

  it('a rewritten middle past the bound is unavailable, never a coarser diff', () => {
    const words = (prefix: string, n: number) => Array.from({length: n}, (_, i) => `${prefix}${i}`).join(' ')
    // Tokens alternate word/space, so the bound in words is about half.
    const big = WORD_DIFF_MAX_MIDDLE_TOKENS
    expect(wordChanges(words('a', big), words('b', big))).toEqual({available: false, reason: 'too-large'})
    // A long shared prefix and suffix do not count against the bound.
    const shared = words('s', big)
    const {before, after} = sides(`${shared} old ${shared}`, `${shared} new ${shared}`)
    expect(before).toBe(`${shared} old ${shared}`)
    expect(after).toBe(`${shared} new ${shared}`)
  })
})
