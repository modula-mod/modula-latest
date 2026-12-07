/**
 * Community Notes DTOs (P15, migration 152).
 *
 * A note is SHOWN only when raters across viewpoints agree it is
 * helpful — see services/greenfield-api/src/domains/community-notes/
 * bridging.ts for the ranking code and docs/community-notes/
 * OPEN-DATA.md for the open dataset. Ratings are account-private:
 * only the rater sees their own rating (viewerRating); everyone
 * sees the aggregate counts.
 */
export type CommunityNoteStatus = 'needs_more_ratings' | 'helpful' | 'not_helpful'

export type CommunityNoteRatingValue = 'helpful' | 'somewhat_helpful' | 'not_helpful'

export type CommunityNoteDto = {
  id: string
  postId: string
  authorActorId: string
  body: string
  sources: string[]
  status: CommunityNoteStatus
  /** Worst-pole bridging prediction, or null until 5 ratings exist. */
  bridgingScore: number | null
  helpfulCount: number
  somewhatHelpfulCount: number
  notHelpfulCount: number
  totalRatings: number
  viewerRating: CommunityNoteRatingValue | null
  version: number
  createdAt: string
  updatedAt: string
}

export type CommunityNoteSummaryDto = {
  total: number
  helpful: number
  needsMoreRatings: number
  notHelpful: number
}

/**
 * The note display data: the single note a reader should see under
 * the post (the top helpful note, or null when none is helpful),
 * plus the summary counts.
 */
export type CommunityNoteDisplayDto = {
  postId: string
  note: CommunityNoteDto | null
  summary: CommunityNoteSummaryDto
}

export type CommunityNoteEligibilityDto = {
  canContribute: boolean
  /** Machine-readable reasons: account-not-active, account-too-new. */
  reasons: string[]
  accountAgeDays: number
  minimumAccountAgeDays: number
}

export type CommunityNoteOpenDataNoteDto = {
  id: string
  postId: string
  authorActorId: string
  body: string
  sources: string[]
  status: CommunityNoteStatus
  bridgingScore: number | null
  helpfulCount: number
  somewhatHelpfulCount: number
  notHelpfulCount: number
  createdAt: string
  updatedAt: string
}

export type CommunityNoteOpenDataRatingDto = {
  noteId: string
  /** SHA-256 pseudonym of the rater actor id (never the raw id). */
  raterId: string
  rating: CommunityNoteRatingValue
  createdAt: string
}

export type CommunityNoteOpenDataDto = {
  generatedAt: string
  algorithm: {
    name: string
    version: string
    minRatings: number
    helpfulThreshold: number
    notHelpfulThreshold: number
    source: string
  }
  notes: CommunityNoteOpenDataNoteDto[]
  ratings: CommunityNoteOpenDataRatingDto[]
}
