import type {TextChangeSegmentDto, TextChangesDto} from '@modula/api-contracts'

/**
 * Finds 105/288: word-level changes between two recorded texts.
 *
 * Tokens are words and the whitespace between them, kept verbatim, so the
 * segments always reconstruct both sides exactly: unchanged + removed is
 * the previous text, unchanged + added is the next text. That property is
 * what makes the diff safe to render as history rather than as a summary.
 *
 * The common prefix and suffix are trimmed first; the remaining middle is
 * diffed with an LCS table. A middle larger than the bound on either side
 * answers `available: false` instead of spending quadratic time on a
 * request path or inventing a coarser diff that would misstate what
 * changed. A purely additive or purely destructive middle is always exact,
 * however large.
 */
export const WORD_DIFF_MAX_MIDDLE_TOKENS = 500

function tokenize(text: string): string[] {
  return text.match(/\s+|\S+/g) ?? []
}

function merge(segments: TextChangeSegmentDto[]): TextChangeSegmentDto[] {
  const out: TextChangeSegmentDto[] = []
  for (const segment of segments) {
    if (!segment.text) continue
    const last = out.at(-1)
    if (last && last.type === segment.type) last.text += segment.text
    else out.push({...segment})
  }
  return out
}

export function wordChanges(previous: string, next: string): TextChangesDto {
  const before = tokenize(previous)
  const after = tokenize(next)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let endBefore = before.length
  let endAfter = after.length
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1
    endAfter -= 1
  }
  const middleBefore = before.slice(start, endBefore)
  const middleAfter = after.slice(start, endAfter)
  const segments: TextChangeSegmentDto[] = [
    {type: 'unchanged', text: before.slice(0, start).join('')},
  ]
  if (middleBefore.length === 0 || middleAfter.length === 0) {
    segments.push({type: 'removed', text: middleBefore.join('')})
    segments.push({type: 'added', text: middleAfter.join('')})
  } else if (middleBefore.length > WORD_DIFF_MAX_MIDDLE_TOKENS || middleAfter.length > WORD_DIFF_MAX_MIDDLE_TOKENS) {
    return {available: false, reason: 'too-large'}
  } else {
    const rows = middleBefore.length
    const cols = middleAfter.length
    // lcs[i][j] = longest common subsequence of middleBefore[i:] and middleAfter[j:]
    const lcs: Uint16Array[] = Array.from({length: rows + 1}, () => new Uint16Array(cols + 1))
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        lcs[i]![j] = middleBefore[i] === middleAfter[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < rows && j < cols) {
      if (middleBefore[i] === middleAfter[j]) {
        segments.push({type: 'unchanged', text: middleBefore[i]!})
        i += 1
        j += 1
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
        segments.push({type: 'removed', text: middleBefore[i]!})
        i += 1
      } else {
        segments.push({type: 'added', text: middleAfter[j]!})
        j += 1
      }
    }
    segments.push({type: 'removed', text: middleBefore.slice(i).join('')})
    segments.push({type: 'added', text: middleAfter.slice(j).join('')})
  }
  segments.push({type: 'unchanged', text: before.slice(endBefore).join('')})
  return {available: true, segments: merge(segments)}
}
