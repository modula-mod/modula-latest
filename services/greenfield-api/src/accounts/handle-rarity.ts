/**
 * Handle rarity v1 (design 2.4): structure only — length, character mix,
 * patterns — computed by a pure versioned function. No dictionary exists
 * in the repo and bolting one on would import licensing, language bias
 * (English words "rarer" than Romanian ones) and unexplainable results,
 * so a beloved long word is Common and the UI says so openly. Rarity is
 * a description of the string, never a valuation: it reflects length and
 * pattern only, never worth or demand, and it is returned ONLY for
 * available handles — we do not grade other people's names.
 *
 * The factor breakdown is part of the contract so the UI shows its
 * working instead of asking for trust. Rarity never changes for a given
 * string within a version; a reviewed, licensed, multilingual wordlist
 * would be rarityVersion 2, announced — never a silent regrade.
 */

export const HANDLE_RARITY_VERSION = 1

export type HandleRarityTier = 'common' | 'rare' | 'epic' | 'legend'
export type HandleRarityFactor = {code: string; points: number}
export type HandleRarity = {
  tier: HandleRarityTier
  score: number
  rarityVersion: number
  factors: HandleRarityFactor[]
}

const LENGTH_BASE: Record<number, number> = {3: 100, 4: 80, 5: 62, 6: 46, 7: 34, 8: 24, 9: 16, 10: 10, 11: 6, 12: 3}
const PATTERN_CAP = 24

export function handleRarityTier(score: number): HandleRarityTier {
  if (score >= 95) return 'legend'
  if (score >= 72) return 'epic'
  if (score >= 42) return 'rare'
  return 'common'
}

function isFullSequence(handle: string): boolean {
  // No wrap, no separators, one class: `abc`, `1234`, `zyx`.
  if (!/^[a-z]+$/.test(handle) && !/^[0-9]+$/.test(handle)) return false
  const codes = [...handle].map(ch => ch.charCodeAt(0))
  const step = codes[1]! - codes[0]!
  if (step !== 1 && step !== -1) return false
  return codes.every((code, index) => index === 0 || code - codes[index - 1]! === step)
}

function isRepeatedUnit(handle: string): boolean {
  for (let unit = 1; unit <= handle.length / 2; unit += 1) {
    if (handle.length % unit !== 0) continue
    if (handle.slice(0, unit).repeat(handle.length / unit) === handle) return true
  }
  return false
}

/** Score a canonical, valid handle. Callers resolve first; this never sees status. */
export function handleRarity(handle: string): HandleRarity {
  const factors: HandleRarityFactor[] = [{code: 'length', points: LENGTH_BASE[handle.length] ?? 0}]
  const alphanumerics = handle.replace(/[._-]/g, '')
  const hasLetters = /[a-z]/.test(alphanumerics)
  const hasDigits = /[0-9]/.test(alphanumerics)
  if (hasLetters && !hasDigits) factors.push({code: 'letters_only', points: 8})
  else if (hasDigits && !hasLetters) factors.push({code: 'digits_only', points: 2})
  else {
    factors.push({code: 'mixed', points: -6})
    if (/[a-z][0-9]+$/.test(handle)) factors.push({code: 'trailing_digits', points: -6})
  }
  const separators = handle.length - alphanumerics.length
  if (separators > 0) factors.push({code: 'separators', points: -Math.min(14, separators * 7)})

  const allSame = [...handle].every(ch => ch === handle[0])
  if (allSame) {
    // All-same excludes the other pattern bonuses.
    factors.push({code: 'all_same', points: 20})
  } else {
    const patterns: HandleRarityFactor[] = []
    if (isFullSequence(handle)) patterns.push({code: 'sequence', points: 14})
    if (handle.length >= 3 && [...handle].reverse().join('') === handle) patterns.push({code: 'palindrome', points: 10})
    if (isRepeatedUnit(handle)) patterns.push({code: 'repeated_unit', points: 8})
    factors.push(...patterns)
    const patternTotal = patterns.reduce((sum, factor) => sum + factor.points, 0)
    if (patternTotal > PATTERN_CAP) factors.push({code: 'pattern_cap', points: PATTERN_CAP - patternTotal})
  }

  const score = factors.reduce((sum, factor) => sum + factor.points, 0)
  return {tier: handleRarityTier(score), score, rarityVersion: HANDLE_RARITY_VERSION, factors}
}
