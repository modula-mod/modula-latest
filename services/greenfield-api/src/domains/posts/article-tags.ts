import {normalizeHashtag} from '../discovery/hashtag-utils.js'

/**
 * Article tags (A-S2, migration 194): author-supplied tags stored as a
 * real field on the article (greenfield_post_article_tags), distinct
 * from the hashtags derived from the body text. Normalisation follows
 * the codebase's existing hashtag convention exactly — the shared
 * `normalizeHashtag` (optional leading '#' stripped, lowercased, 1..80
 * letters / numbers / underscores / hyphens) — so a tag and the same
 * word written as a hashtag in the body are the same token.
 *
 * Caps: at most ARTICLE_TAGS_MAX tags per article; duplicates collapse
 * after normalisation (`#Photo` and `photo` are one tag).
 */
export const ARTICLE_TAGS_MAX = 10

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/** Validate + normalise a raw tags value from an article create/patch payload. Undefined means "no tags". */
export function normalizeArticleTags(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw domainError('VALIDATION_FAILED', 'article.tags must be an array of tag strings')
  }
  if (value.length > ARTICLE_TAGS_MAX) {
    throw domainError('VALIDATION_FAILED', `An article supports at most ${ARTICLE_TAGS_MAX} tags`)
  }
  const tags = value.map(entry => normalizeHashtag(entry))
  return [...new Set(tags)]
}

/** Validate + normalise a single tag from a query parameter (the by-tag listing). */
export function normalizeArticleTagQuery(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw domainError('VALIDATION_FAILED', 'A tag query parameter is required')
  }
  return normalizeHashtag(value)
}
