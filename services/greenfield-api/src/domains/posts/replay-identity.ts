import type {PostDisclosures} from '@modula/api-contracts'
import type {NormalizedArticleInput} from './article-content.js'

/**
 * Direct-post idempotency identity (finds 414/417 review blocker).
 *
 * A replay is only a replay when the stored post is the post the caller
 * asked for. Community and text alone are not enough: the same key and
 * text with aiMade or paidPartnership now true must conflict, never
 * return the undisclosed post as success, and an article whose embeds
 * changed has the same derived text (embeds contribute no body text),
 * so the stored article itself has to be compared. Drafts and scheduled
 * posts already carry disclosures in their payloadIdentity; this is the
 * direct path's equivalent, shared by all three replay lookups in
 * writes.ts so they cannot drift.
 *
 * Scope, honestly: this is the identity those lookups already compared
 * (community, text) plus disclosures and the article. It does not
 * retroactively make audience, feed, media or reply permission part of
 * direct-post idempotency.
 */
export type StoredPostReplayRow = {
  community_id: string | null
  text: string | null
  kind: string
  disclosure_ai_made: boolean
  disclosure_paid_partnership: boolean
}

export type StoredArticleReplayRow = {
  title: string
  header_image_attachment_id: string | null
  body: unknown
}

export type RequestedPostReplay = {
  communityId: string | null
  effectiveText: string
  disclosures: PostDisclosures
  article: NormalizedArticleInput | null
}

export function postReplayMatches(
  stored: StoredPostReplayRow,
  storedArticle: StoredArticleReplayRow | null | undefined,
  requested: RequestedPostReplay,
): boolean {
  if ((stored.community_id ?? null) !== requested.communityId) return false
  if ((stored.text ?? '') !== requested.effectiveText) return false
  if (stored.disclosure_ai_made !== requested.disclosures.aiMade) return false
  if (stored.disclosure_paid_partnership !== requested.disclosures.paidPartnership) return false
  if (!requested.article) {
    // A plain post whose text happens to equal an article's derived
    // body text is a different payload, not a replay of the article.
    return stored.kind !== 'article'
  }
  if (stored.kind !== 'article' || !storedArticle) return false
  return canonicalStringify({
    title: storedArticle.title,
    headerImageAttachmentId: storedArticle.header_image_attachment_id,
    body: storedBody(storedArticle.body),
  }) === canonicalStringify({
    title: requested.article.title,
    headerImageAttachmentId: requested.article.headerImageAttachmentId,
    body: requested.article.body,
  })
}

/** JSONB normally arrives parsed; accept a JSON string rather than guess. */
function storedBody(body: unknown): unknown {
  if (typeof body !== 'string') return body
  try {
    return JSON.parse(body) as unknown
  } catch {
    return body
  }
}

/** JSON.stringify with recursively sorted object keys (JSONB round-trips reorder keys). */
function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalStringify(item)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
