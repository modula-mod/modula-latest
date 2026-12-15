/**
 * Find 480 — game length from Modula's own opt-in submissions only.
 * No estimate is produced below the minimum sample, and the public range is
 * the interquartile range rather than one person's fastest or slowest time.
 */
export const GAME_LENGTH_MINIMUM_SAMPLE = 5
export const PLAYSTYLES = ['main', 'main_plus_extras', 'completionist', 'retired'] as const
export type Playstyle = typeof PLAYSTYLES[number]

function percentile(sorted: number[], fraction: number): number {
  const index = (sorted.length - 1) * fraction
  const low = Math.floor(index)
  const high = Math.ceil(index)
  const lowValue = sorted[low] as number
  if (low === high) return lowValue
  return Math.round(lowValue + ((sorted[high] as number) - lowValue) * (index - low))
}

export function summarisePlayTimes(minutes: number[], weeklyMinutes?: number | null) {
  const clean = minutes.filter(value => Number.isInteger(value) && value > 0).sort((a, b) => a - b)
  return summarisePlayTimeStats(clean.length >= GAME_LENGTH_MINIMUM_SAMPLE
    ? {sampleCount: stats.sampleCount, median: percentile(clean, 0.5), q1: percentile(clean, 0.25), q3: percentile(clean, 0.75)}
    : {sampleCount: stats.sampleCount, median: null, q1: null, q3: null}, weeklyMinutes)
}

/** Same summary from SQL percentile_cont stats, so aggregates never load every submission. */
export function summarisePlayTimeStats(
  stats: {sampleCount: number; median: number | null; q1: number | null; q3: number | null},
  weeklyMinutes?: number | null,
) {
  if (stats.sampleCount < GAME_LENGTH_MINIMUM_SAMPLE || stats.median === null || stats.q1 === null || stats.q3 === null) {
    return {
      available: false as const,
      sampleCount: stats.sampleCount,
      minimumSample: GAME_LENGTH_MINIMUM_SAMPLE,
      reason: 'Not enough shared Modula times yet, so no estimate is shown.',
      medianMinutes: null,
      typicalRangeMinutes: null,
      fitsYourWeek: null,
    }
  }
  const medianMinutes = Math.round(stats.median)
  const validWeekly = typeof weeklyMinutes === 'number' && Number.isFinite(weeklyMinutes) && weeklyMinutes > 0
    ? Math.min(10080, Math.floor(weeklyMinutes))
    : null
  return {
    available: true as const,
    sampleCount: stats.sampleCount,
    minimumSample: GAME_LENGTH_MINIMUM_SAMPLE,
    reason: null,
    medianMinutes,
    typicalRangeMinutes: {from: Math.round(stats.q1), to: Math.round(stats.q3)},
    fitsYourWeek: validWeekly === null ? null : {
      weeklyMinutes: validWeekly,
      estimatedWeeks: Math.round((medianMinutes / validWeekly) * 10) / 10,
      fitsInOneWeek: medianMinutes <= validWeekly,
    },
  }
}

export const DEVICE_PROFILES = [
  'ios-phone', 'ios-tablet', 'android-phone', 'android-tablet',
  'macos', 'web-desktop', 'web-mobile',
] as const
export type DeviceProfile = typeof DEVICE_PROFILES[number]

export const COMPATIBILITY_LABELS = {
  ready: 'Ready on this device',
  works_with_adjustments: 'Works with adjustments',
  not_for_this_device: 'Not for this device',
  not_tested_yet: 'Not tested yet',
} as const
