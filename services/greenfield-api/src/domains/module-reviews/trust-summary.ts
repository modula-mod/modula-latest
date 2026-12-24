import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {compareSemver} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../../database/client.js'
import {
  aggregateRatingSignals,
  chooseRatingSignals,
  isPublicRelease,
  selectPublicRelease,
  type CanonicalProductRating,
  type RatingSignal,
} from '../../modules/catalogue-truth.js'
import {parseReviewVersion} from './service.js'

/**
 * Finds 67 + 283: a product trust summary from records that already exist.
 *
 * Review trust is derived only from bare ratings and visible, versioned
 * reviews. Lifetime keeps the catalogue's one canonical rating per account
 * (most recent signal wins, a review wins an exact tie); the recent slice
 * applies that same rule to signals updated in the last 30 days; the version
 * slice can only use versioned reviews, because a bare rating records no
 * version. No table records how long anyone used a product, and a review
 * records no entitlement snapshot, so usage bands and purchase/free/beta
 * provenance are explicitly unavailable rather than inferred from a
 * person's current entitlement (which may not be what they held when they
 * reviewed, and free products may have no entitlement row at all).
 *
 * Update activity is derived only from published_at on releases that are
 * public under catalogue-truth rules. Draft or otherwise unpublished work
 * can neither clear nor create the notice, and created_at is never passed
 * off as a publication time. There is no announcement record and no
 * lifecycle/early-access disclosure record, so both are named unavailable:
 * the 365-day notice says exactly what it is based on.
 */
export const TRUST_SUMMARY_RECENT_DAYS = 30
export const TRUST_SUMMARY_STALE_DAYS = 365
export const TRUST_SUMMARY_MINIMUM_SUFFICIENT_SAMPLE = 10

const DAY_MS = 24 * 60 * 60 * 1000

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export type TrustSample = {
  status: 'none' | 'limited' | 'sufficient'
  minimumSufficient: number
}

export type TrustAggregate = CanonicalProductRating & {sample: TrustSample}

export type TrustRelease = {
  version: string
  releaseState: string
  releaseChannel?: string | null
  publishedAt?: Date | string | null
}

export type TrustReviewSignal = RatingSignal & {source: 'review'; version: string}

function withSample(aggregate: CanonicalProductRating): TrustAggregate {
  return {
    ...aggregate,
    sample: {
      status: aggregate.count === 0
        ? 'none'
        : aggregate.count < TRUST_SUMMARY_MINIMUM_SUFFICIENT_SAMPLE ? 'limited' : 'sufficient',
      minimumSufficient: TRUST_SUMMARY_MINIMUM_SUFFICIENT_SAMPLE,
    },
  }
}

function timeOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(time) ? time : null
}

function compareVersionsDesc(left: string, right: string): number {
  try {
    return compareSemver(right, left)
  } catch {
    return left < right ? 1 : left > right ? -1 : 0
  }
}

export function buildProductTrustSummary(input: {
  moduleId: string
  version: string
  publicReleases: TrustRelease[]
  bareRatings: RatingSignal[]
  visibleReviews: TrustReviewSignal[]
  hiddenReviewsExcluded: number
  now: Date
}) {
  const nowMs = input.now.getTime()
  const recentSinceMs = nowMs - TRUST_SUMMARY_RECENT_DAYS * DAY_MS
  const allSignals: RatingSignal[] = [...input.bareRatings, ...input.visibleReviews]
  const lifetimeChosen = chooseRatingSignals(allSignals)
  const recentSignals = allSignals.filter(signal => {
    const updatedAt = timeOf(signal.updatedAt)
    return updatedAt !== null && updatedAt >= recentSinceMs && updatedAt <= nowMs
  })

  const datedReleases = input.publicReleases
    .map(release => ({release, publishedAtMs: timeOf(release.publishedAt)}))
    .filter((item): item is {release: TrustRelease; publishedAtMs: number} => item.publishedAtMs !== null)
    .sort((left, right) => right.publishedAtMs - left.publishedAtMs
      || compareVersionsDesc(left.release.version, right.release.version))
  const latest = datedReleases[0]

  return {
    moduleId: input.moduleId,
    generatedAt: input.now.toISOString(),
    reviews: {
      lifetime: withSample(aggregateRatingSignals(allSignals)),
      recent30Days: {
        windowDays: TRUST_SUMMARY_RECENT_DAYS,
        since: new Date(recentSinceMs).toISOString(),
        ...withSample(aggregateRatingSignals(recentSignals)),
      },
      version: {
        version: input.version,
        basis: 'visibleVersionedReviewsOnly' as const,
        ...withSample(aggregateRatingSignals(
          input.visibleReviews.filter(review => review.version === input.version),
        )),
      },
      provenance: {
        canonicalRule: 'onePerAccountMostRecentSignalReviewWinsExactTie' as const,
        lifetimeChosenSignals: {
          reviews: lifetimeChosen.filter(signal => signal.source === 'review').length,
          bareRatings: lifetimeChosen.filter(signal => signal.source === 'rating').length,
        },
        visibleVersionedReviews: input.visibleReviews.length,
        bareRatingsWithoutVersion: input.bareRatings.length,
        hiddenReviewsExcluded: input.hiddenReviewsExcluded,
        entitlement: {
          status: 'unavailable' as const,
          reason: 'Reviews do not record an entitlement snapshot, so purchase, free or beta provenance cannot be established for a review.',
        },
        usageBands: {
          status: 'unavailable' as const,
          reason: 'No product usage duration is recorded for reviewers.',
        },
      },
    },
    updateActivity: latest
      ? {
          status: 'available' as const,
          basis: 'publicReleasePublishedAtOnly' as const,
          lastPublicReleaseAt: new Date(latest.publishedAtMs).toISOString(),
          lastPublicReleaseVersion: latest.release.version,
          daysSinceLastPublicRelease: Math.floor((nowMs - latest.publishedAtMs) / DAY_MS),
          staleThresholdDays: TRUST_SUMMARY_STALE_DAYS,
          staleNotice: nowMs - latest.publishedAtMs >= TRUST_SUMMARY_STALE_DAYS * DAY_MS,
          announcementActivity: {
            status: 'unavailable' as const,
            reason: 'No product announcement record exists, so announcements cannot clear or create this notice.',
          },
        }
      : {
          status: 'unavailable' as const,
          basis: 'publicReleasePublishedAtOnly' as const,
          lastPublicReleaseAt: null,
          lastPublicReleaseVersion: null,
          daysSinceLastPublicRelease: null,
          staleThresholdDays: TRUST_SUMMARY_STALE_DAYS,
          staleNotice: null,
          reason: 'No public release carries a publication timestamp.',
          announcementActivity: {
            status: 'unavailable' as const,
            reason: 'No product announcement record exists, so announcements cannot clear or create this notice.',
          },
        },
    earlyAccessDisclosure: {
      status: 'unavailable' as const,
      reason: 'No lifecycle state or structured early-access disclosure is recorded for this product.',
    },
  }
}

export class ProductTrustSummaryService {
  constructor(private readonly db: ModulaDb) {}

  async summary(moduleIdInput: string, query: {version?: unknown} = {}, now = new Date()) {
    const moduleId = resolveCanonicalModuleId(moduleIdInput)
    const requestedVersion = query.version === undefined || query.version === null || query.version === ''
      ? null
      : parseReviewVersion(query.version)
    if (query.version !== undefined && query.version !== null && query.version !== '' && !requestedVersion) {
      throw fail('VALIDATION_FAILED', 'version must be a semantic version')
    }

    const releaseRows = await this.db
      .selectFrom('greenfield_module_releases')
      .select(['version', 'release_state', 'release_channel', 'published_at'])
      .where('module_id', 'in', [...moduleIdFamily(moduleId)])
      .execute()
    const publicReleases: TrustRelease[] = releaseRows
      .map(row => ({
        version: row.version,
        releaseState: row.release_state,
        releaseChannel: row.release_channel,
        publishedAt: row.published_at,
      }))
      .filter(release => isPublicRelease(release))
      .sort((left, right) => compareVersionsDesc(left.version, right.version))
    if (!publicReleases.length) throw fail('NOT_FOUND', `Module ${moduleId} not found`)
    if (requestedVersion && !publicReleases.some(release => release.version === requestedVersion)) {
      throw fail('NOT_FOUND', `Module ${moduleId} version ${requestedVersion} not found`)
    }
    const current = selectPublicRelease(publicReleases)
    if (!current) throw fail('NOT_FOUND', `Module ${moduleId} not found`)

    const [ratingRows, reviewRows] = await Promise.all([
      this.db.selectFrom('greenfield_module_ratings')
        .select(['account_id', 'rating', 'updated_at'])
        .where('module_id', '=', moduleId)
        .execute(),
      this.db.selectFrom('greenfield_module_reviews')
        .select(['account_id', 'version', 'rating', 'hidden_at', 'updated_at'])
        .where('module_id', '=', moduleId)
        .execute(),
    ])

    return buildProductTrustSummary({
      moduleId,
      version: requestedVersion ?? current.version,
      publicReleases,
      bareRatings: ratingRows.map(row => ({
        accountId: row.account_id, rating: row.rating, updatedAt: row.updated_at, source: 'rating' as const,
      })),
      visibleReviews: reviewRows
        .filter(row => row.hidden_at === null)
        .map(row => ({
          accountId: row.account_id, rating: row.rating, updatedAt: row.updated_at,
          source: 'review' as const, version: row.version,
        })),
      hiddenReviewsExcluded: reviewRows.filter(row => row.hidden_at !== null).length,
      now,
    })
  }
}
