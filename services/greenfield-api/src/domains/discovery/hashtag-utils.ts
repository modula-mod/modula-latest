import {moduleError} from '../../modules/module-errors.js'

/**
 * Shared hashtag helpers (P10). Pure functions, no imports from any
 * domain — both the discovery services and PostRepository use them, so
 * they must not create an import cycle.
 *
 * A tag is the text after `#`, lowercased, without the `#`. The pattern is
 * the custom-feeds one (custom-feeds.ts TAG_PATTERN): 1..80 letters,
 * numbers, underscores or hyphens. Tags are matched in post text exactly
 * like listCustomFeed matches them: start of text or whitespace, then
 * `#tag`, then a non-tag character or end of text, case-insensitive — so
 * `#photo` never matches `#photography`.
 */

export const HASHTAG_PATTERN = /^[\p{L}\p{N}_-]{1,80}$/u

function invalid(message: string): Error {
  return moduleError('VALIDATION_FAILED', message)
}

/** Normalize one raw tag (`#Photo` / `photo` / `PHOTO` all become `photo`). */
export function normalizeHashtag(raw: unknown): string {
  if (typeof raw !== 'string') throw invalid('tag must be a string')
  const tag = raw.startsWith('#') ? raw.slice(1) : raw
  const normalized = tag.trim().toLowerCase()
  if (!HASHTAG_PATTERN.test(normalized)) {
    throw invalid('tag must be 1..80 letters, numbers, underscores or hyphens (without #)')
  }
  return normalized
}

/**
 * The Postgres `~*` pattern matching any of the given (already
 * normalized) tags as a `#tag` token. Tags can only carry `-` as a regex
 * metacharacter, and `-` is safe outside a character class.
 */
export function hashtagMatchPattern(tags: string[]): string {
  const alternation = [...new Set(tags)].join('|')
  return `(^|[[:space:]])#(${alternation})([^[:alnum:]_-]|$)`
}
