import type {ModulaProfileDto} from './profiles.js'

export type PostReactionType = 'like' | 'love' | 'laugh' | 'fire' | 'celebrate' | 'insightful' | 'support' | 'curious'

export type PostKind = 'text' | 'media' | 'link' | 'module' | 'long' | 'article'
export type FeedMode = 'following' | 'forYou' | 'modules'
export type PostAudience = 'public' | 'followers' | 'private'
export type PostReplyPermission = 'everyone' | 'followers' | 'mentioned' | 'none'

/**
 * Find 417: author-declared disclosures, two separate facts, never one
 * combined badge and never a trust/verification signal. `aiMade` means
 * the author declares the content was made with AI; `paidPartnership`
 * means the author declares a paid partnership behind it. Self-declared
 * only: the server stores and carries the declaration, it does not
 * verify it. Both booleans travel together so an update can never
 * silently reset the toggle it did not mention, and every post read
 * (feed, detail, quote, article embed) carries them, so no client skin
 * receives a version of the post with the disclosure removed.
 */
export type PostDisclosures = {aiMade: boolean; paidPartnership: boolean}

export type PostMediaDto = {
  id: string
  kind: 'image'
  url?: string
  title?: string
  colour?: string
  aspectRatio?: number
  altText?: string
}

export type AttachmentKind = 'image' | 'video' | 'audio' | 'pdf' | 'document' | 'unknown'
export type AttachmentStatus = 'created' | 'uploading' | 'uploaded' | 'processing' | 'ready' | 'failed' | 'expired' | 'rejected'

/** Find 856: the point a crop must not lose, chosen by the image's author. Normalised in the image as displayed (orientation applied), (0, 0) top-left, (1, 1) bottom-right. Never detected by the server, and not redaction: the original is unchanged. */
export type AttachmentFocalPointDto = {x: number; y: number}
/**
 * Find 992: a tiny server-generated placeholder carried inline with the
 * attachment, so a card can show a recognisable soft version in the right
 * shape while the real bytes load. Version 1 is width x height pixels
 * (at most 8 on the long edge), row-major from the top-left, each pixel
 * one big-endian RGBA4444 word in base64 `pixels` (red in the top four
 * bits, then green, blue, alpha; a nibble n expands to n * 17). Alpha is
 * kept. `averageColor` is the alpha-weighted mean as #RRGGBB, or null for
 * a fully transparent still. Absence means no placeholder was generated,
 * never a guessed colour; opaque (E2EE) blobs never carry one.
 */
export type AttachmentPlaceholderDto = {
  version: 1
  width: number
  height: number
  averageColor: string | null
  pixels: string
}

export type AttachmentDto = {
  id: string
  kind: AttachmentKind
  mimeType: string
  filename: string
  byteSize: number
  checksum?: string
  status: AttachmentStatus
  width?: number
  height?: number
  duration?: number
  pageCount?: number
  originalURL?: string
  previewURL?: string
  thumbnailURL?: string
  /** Present only on an image whose author set one (find 856). Absence means no chosen point, never a guessed centre. */
  focalPoint?: AttachmentFocalPointDto
  placeholder?: AttachmentPlaceholderDto
}

export type PostContentDto = {
  id: string
  type: Exclude<AttachmentKind, 'unknown'>
  order: number
  caption?: string
  attachment: AttachmentDto
}

export type CreatePostContentInput = {
  type: Exclude<AttachmentKind, 'unknown'>
  attachmentId: string
  caption?: string
}

export type CreatePostMediaInput = {
  localId?: string
  kind: 'image'
  base64: string
  width?: number
  height?: number
  mimeType?: 'image/jpeg' | 'image/jpg' | 'image/png' | 'image/webp'
  altText?: string
}

export type PostLinkDto = {
  domain: string
  title: string
  description: string
  image?: string
}

export type PostModuleDto = {
  name: string
  actionLabel: string
  status: string
}

/**
 * Preview of the parent post for a reply projection (SERVER-REQUIREMENTS
 * §5.1). `author.id` is the parent author's profile id, matching the
 * comment author shape. `text` is truncated to 500 characters.
 */
export type PostParentPreview = {
  id: string
  text: string
  author: {id: string; handle: string; displayName: string; avatarUrl?: string}
}

export type SocialPostDto = {
  id: string
  author: ModulaProfileDto
  createdAt: string
  feed: FeedMode
  text?: string
  liked: boolean
  viewerReaction?: PostReactionType | null
  reactionCount?: number
  saved: boolean
  reposted: boolean
  likeCount: number
  replyCount: number
  repostCount: number
  quoteCount: number
  quotedPost?: SocialPostDto | null
  kind: PostKind
  audience?: PostAudience
  /**
   * Find 150a: who may reply, enforced server-side on every comment path.
   * Exposed so clients can show the lock line before composing; the server
   * gate (not the client) decides, and refusals carry details.reason.
   * On a profile-reply projection this is the parent post's permission.
   */
  replyPermission?: PostReplyPermission
  /**
   * Find 417: always present on a real post. Absent only on the reply
   * (comment) projection, because comments carry no disclosure fields
   * and inventing `false` there would be a claim nobody made.
   */
  disclosures?: PostDisclosures
  version?: number
  /**
   * P13: true once the post has been edited (edited_at/edit_count on the
   * post row, history in greenfield_post_edits). The native composer
   * renders an 'Edited' label from these fields.
   */
  edited?: boolean
  editedAt?: string | null
  editCount?: number
  media?: PostMediaDto[]
  content?: PostContentDto[]
  glowColour?: string
  link?: PostLinkDto
  module?: PostModuleDto
  /**
   * Article posts only (P12): the card summary — title, header image,
   * excerpt, reading time. The full body is behind
   * GET /v1/posts/:postId/article; `text` for an article post is the
   * same excerpt.
   */
  article?: PostArticleSummaryDto
  /**
   * Reply projection only (GET /v1/profiles/:handle/replies): the post this
   * reply was written on. The item `id` is the reply (comment) id, not a
   * post id; open the thread via `parentPostId`.
   */
  parentPostId?: string
  /**
   * Reply projection only: the root post of the thread. In the comments
   * model every reply in a thread belongs to the same post, so this equals
   * `parentPostId`.
   */
  rootPostId?: string
  /** Reply projection only: preview of the parent post. */
  parentPreview?: PostParentPreview | null
  /** Profile-likes listing only (GET /v1/profiles/:handle/likes): when the profile owner liked this post. */
  likedAt?: string
}

export type CreatePostInput = {
  text: string
  feed?: FeedMode
  audience?: PostAudience
  replyPermission?: PostReplyPermission
  /** Find 417: omit for both false; if present, both booleans are required. */
  disclosures?: PostDisclosures
  media?: CreatePostMediaInput[]
  content?: CreatePostContentInput[]
  idempotencyKey?: string
  publishToAtproto?: boolean
  /**
   * P12 long post (Threads Snippets model): `'long'` raises the text cap
   * from 5,000 to 10,000 characters. Only `'long'` is client-selectable;
   * `'article'` is derived when `article` is present, `'text'`/`'media'`
   * are derived as before. AT Protocol publishing is rejected for
   * long-form posts.
   */
  kind?: 'long'
  /**
   * P12 article (X Articles model): when present the post is kind
   * `'article'` and `text` must be empty — the article body is the
   * content. `posts.text` stores the derived plain-text body (search /
   * hashtags / trending); the structured body lives behind
   * GET /v1/posts/:postId/article.
   */
  article?: CreateArticleInput
}

export type UpdatePostInput = {
  expectedVersion: number
  text: string
}

/**
 * Find 150a tightening (PATCH /v1/posts/:postId/reply-permission).
 * Tightening only: everyone -> followers|mentioned|none, and
 * followers|mentioned -> none. Loosening and the lateral
 * followers <-> mentioned move (neither set contains the other) are a
 * product decision, not silently allowed. Existing replies stay.
 */
export type TightenReplyPermissionInput = {
  expectedVersion: number
  replyPermission: PostReplyPermission
}

export type PostPollOptionImageDto = {
  attachmentId: string
  url: string
  altText: string
}

export type PostPollOptionDto = {
  id: string
  position: number
  text: string
  voteCount: number | null
  /** Choice image (find 405); null/absent on text-only choices. */
  image?: PostPollOptionImageDto | null
}

/**
 * Poll choice on create (find 405). The plain string is the original
 * shape and keeps working; the object adds at most one image, which
 * requires 1-500 characters of alt text.
 */
export type PostPollOptionCreateInput =
  | string
  | {text: string; imageAttachmentId?: string | null; imageAltText?: string | null}

export type PostPollResultsVisibility = 'always' | 'afterVote' | 'afterClose'

export type PostPollStatus = 'open' | 'cancelled'

/**
 * Post-level poll (P6, migration 137). X model: 2-4 options of at most
 * 25 characters, open 5 minutes to 7 days. The post text is the poll
 * question, so `question` is null unless the author supplied one
 * (at most 200 characters). Vote counts are null while the results
 * are hidden from the viewer (resultsVisibility / closed rules).
 */
export type PostPollDto = {
  id: string
  postId: string
  creatorActorId: string
  question: string | null
  options: PostPollOptionDto[]
  closesAt: string
  allowVoteChanges: boolean
  resultsVisibility: PostPollResultsVisibility
  status: PostPollStatus
  closed: boolean
  viewerOptionId: string | null
  totalVotes: number | null
  version: number
  createdAt: string
  updatedAt: string
}

/**
 * Long-form posts / Articles (P12, migration 156). X Articles model:
 * a title, a header image, and a structured body of blocks. Blocks are
 * plain data — no raw HTML is accepted anywhere; the server renders
 * `renderedHtml` from the blocks with escaping, so what the reader sees
 * is exactly what the blocks describe.
 */
export type ArticleSpan = {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strikethrough?: boolean
  /** Inline link target. http(s) only; any other scheme is rejected. */
  link?: string
}

export type ArticleBlock =
  | {type: 'heading'; level: 1 | 2 | 3; spans: ArticleSpan[]}
  | {type: 'paragraph'; spans: ArticleSpan[]}
  | {type: 'quote'; spans: ArticleSpan[]}
  | {type: 'list'; ordered: boolean; items: ArticleSpan[][]}
  | {type: 'divider'}
  | {
      type: 'image'
      /** Owned, ready image attachment. Mutually exclusive with `url`. */
      attachmentId?: string
      /** External image. https only. Mutually exclusive with `attachmentId`. */
      url?: string
      altText?: string
      caption?: string
    }
  | {type: 'code'; language?: string; text: string}
  | {
      type: 'video'
      /**
       * Owned, ready video attachment (the attachments pipeline's
       * `video` kind — mp4/mov). Mutually exclusive with `url`.
       * Same source rules as the image block; only the attachment
       * kind check differs.
       */
      attachmentId?: string
      /** External video file. https only. Mutually exclusive with `attachmentId`. */
      url?: string
      caption?: string
    }
  | {
      type: 'linkEmbed'
      /**
       * A link card built ENTIRELY from author-supplied fields. The
       * server never fetches or unfurls `url` — there is no
       * server-side link-preview fetch for article blocks — so the
       * card shows exactly what the author typed, escaped at render.
       * http(s) only.
       */
      url: string
      /** Card title, supplied by the author. */
      title: string
      /** Optional card description, supplied by the author. */
      description?: string
      /** Optional card image. https only, supplied by the author. */
      imageUrl?: string
      /** Optional site name (e.g. "Example News"), supplied by the author. */
      siteName?: string
    }
  /**
   * Find 414: another Modula post embedded in long-form. Only the id is
   * stored; content is resolved at read time for the actual viewer
   * (visibility and blocks rechecked), never copied into the article.
   */
  | {type: 'postEmbed'; postId: string}

/**
 * Find 414: one resolved article embed. `unavailable` is deliberately
 * one tombstone for deleted, private, followers-only and blocked alike:
 * the reader learns the embed cannot be shown, not which rule hid it or
 * whether the post still exists. An available embed is the ordinary
 * post DTO, so its disclosures (find 417) travel with it.
 */
export type ArticleEmbedDto =
  | {postId: string; state: 'available'; post: SocialPostDto}
  | {postId: string; state: 'unavailable'}

export type CreateArticleInput = {
  title: string
  /**
   * A-S1: the article subtitle (at most 280 characters, the native
   * editor's long-standing local limit). Before A-S1 the subtitle was a
   * local-only draft field in the native editor and was never sent on
   * publish; it is now part of the article contract end to end.
   */
  subtitle?: string
  /** Owned, ready image attachment used as the header image. */
  headerImageAttachmentId?: string
  body: ArticleBlock[]
  /**
   * A-S2 (migration 197): author-supplied tags, a real field on the
   * article — distinct from the hashtags derived from the body text.
   * Normalised server-side with the codebase hashtag convention
   * (lowercase, optional leading '#' stripped, 1..80 letters / numbers /
   * underscores / hyphens), deduplicated, at most 10 per article.
   */
  tags?: string[]
}

/**
 * The long-form shape of a post that is not published yet (a server post
 * draft or a scheduled post): `'article'` when an article payload is
 * present, `'long'` for a long post, `'text'` otherwise. Media is still
 * derived from the attachment content at publish, exactly as
 * POST /v1/posts derives it, so it is not a value of this type.
 */
export type UnpublishedPostKind = 'text' | 'long' | 'article'

/**
 * Feed / profile card summary for an article post. The full body lives
 * behind GET /v1/posts/:postId/article; `SocialPostDto.text` for an
 * article post is this same excerpt, so existing clients degrade to a
 * card with a title instead of a 100,000-character body.
 */
export type PostArticleSummaryDto = {
  title: string
  /** A-S1: the article subtitle, when the author set one. */
  subtitle?: string
  headerImageUrl?: string
  excerpt: string
  readingTimeMinutes: number
  wordCount: number
  /**
   * A-S6 co-authoring (migration 204): the article byline — ACCEPTED
   * co-authors only, in acceptance order. Pending (invited) and declined
   * invitees never appear here. Empty when the article has no accepted
   * co-authors; the post author is `SocialPostDto.author`, not an entry.
   */
  coAuthors: ArticleAuthorIdentityDto[]
  /** A-S2: the article's author-supplied tags (normalised). Always present on article posts, empty when the author set none. */
  tags: string[]
  /**
   * A-S2: the series this article belongs to (author structure, not
   * reader bookmarks). Present only when the article is in at least one
   * series. `previousPostId` / `nextPostId` are set only on the full
   * article DTO, where they are computed over the items the viewer may
   * read; the summary carries membership + position only.
   */
  series?: PostArticleSeriesRefDto[]
}

/**
 * A-S2 (migration 197): one series membership of an article — the series
 * id/title and this article's explicit position in the author's order.
 */
export type PostArticleSeriesRefDto = {
  seriesId: string
  title: string
  position: number
  /** Full article DTO only: nearest viewer-readable article before this one in the series, or null. */
  previousPostId?: string | null
  /** Full article DTO only: nearest viewer-readable article after this one in the series, or null. */
  nextPostId?: string | null
}

/**
 * A-S2: an author series — an explicitly ordered collection of the
 * author's own articles. `articleCount` counts only the items the
 * viewer may read, so a series never leaks the existence of
 * followers-only / only-me articles to readers who cannot open them.
 */
export type ArticleSeriesDto = {
  id: string
  authorActorId: string
  title: string
  description?: string
  articleCount: number
  version: number
  createdAt: string
  updatedAt: string
}

/** A-S2: one visible item of a series read, at its author-set position. Items the viewer may not read are omitted, never redacted-in-place. */
export type ArticleSeriesItemDto = {
  position: number
  post: SocialPostDto
}

export type ArticleSeriesDetailDto = ArticleSeriesDto & {
  items: ArticleSeriesItemDto[]
}

export type CreateArticleSeriesInput = {
  title: string
  description?: string
}

export type UpdateArticleSeriesInput = {
  expectedVersion: number
  title?: string
  /** Pass null to clear the description. */
  description?: string | null
}

/**
 * A-S2: replace a series' membership and order in one write. The list
 * is the full ordered set of the author's own article post ids
 * (position = index); an empty list empties the series. At most 100
 * items.
 */
export type SetArticleSeriesItemsInput = {
  postIds: string[]
}

export type PostArticleDto = PostArticleSummaryDto & {
  postId: string
  body: ArticleBlock[]
  /**
   * Find 226: resolved URLs for attachment-backed images (header and
   * in-body), keyed by attachmentId. A side map, never a `url` injected
   * into a block: the input contract is attachmentId XOR url, so blocks
   * must round-trip through a patch unchanged. Omitted when the article
   * has no attachment images. No new disclosure — these are the same
   * URLs `renderedHtml` and `headerImageUrl` already carry, behind the
   * same audience check.
   */
  imageUrls?: Record<string, string>
  /**
   * The video twin of `imageUrls`: resolved URLs for attachment-backed
   * video blocks, keyed by attachmentId, so native block renderers can
   * play them without reading `renderedHtml`. Blocks themselves stay
   * raw (attachmentId XOR url on input). Omitted when the article has
   * no attachment videos. Same disclosure posture as `imageUrls` —
   * these are the same URLs `renderedHtml` already carries, behind the
   * same audience check.
   */
  videoUrls?: Record<string, string>
  /** Find 414: every postEmbed block, resolved for this viewer at read time. */
  embeds: ArticleEmbedDto[]
  /** Server-rendered from the blocks (escaped, http(s) links only). */
  renderedHtml: string
  /**
   * A-S4 (migration 198): total recorded views of this article,
   * deduplicated to one view per viewer per UTC day, with the author's
   * own views never recorded. Present ONLY when the viewer is the
   * article's author — view counts are author-private, unlike the
   * reaction / comment / repost counts on SocialPostDto, which are
   * public. Absent (never null, never zero-filled) for every other
   * viewer, including anonymous readers.
   */
  viewCount?: number
  version: number
  createdAt: string
  updatedAt: string
}

export type PostArticlePatchInput = {
  expectedVersion: number
  title?: string
  /** A-S1: set the subtitle, or pass null to clear it. */
  subtitle?: string | null
  /** Pass null to clear the header image. */
  headerImageAttachmentId?: string | null
  body?: ArticleBlock[]
  /** A-S2: replace the article's tags (normalised like create). Pass an empty array to clear them; omit to leave them unchanged. */
  tags?: string[]
}

/**
 * Article reading progress (A-S5, migration 203). This reverses the
 * finds 425/426 decision not to record reading progress, on Andrei's
 * explicit instruction of 2026-12-25. Signed-in readers only: there is
 * no anonymous progress. A reader can only ever write or read back
 * their OWN progress; authors see aggregates only, never per-reader
 * rows.
 */
export type ArticleReadingProgressInput = {
  /** Furthest progress reached in the article, 0..1. */
  progress: number
  /** Furthest block index reached (0-based). Optional; progress alone is enough. */
  furthestBlockIndex?: number
  /** Reading time to add, in whole seconds (0..3600 per report). */
  readingTimeDeltaSeconds?: number
}

export type ArticleReadingProgressDto = {
  postId: string
  /** Furthest progress reached, 0..1. Only ever moves forward. */
  progress: number
  furthestBlockIndex: number
  /** Block count of the article body as stored server-side. */
  blockCount: number
  /** Finished = progress >= 0.95, or the final block was reached. */
  finished: boolean
  /** First time the read became finished; null until then. */
  finishedAt: string | null
  /** Accumulated reading time in seconds. */
  readingSeconds: number
  createdAt: string
  updatedAt: string
}

/**
 * Author-only reading stats for one article. Aggregates only: counts,
 * a rate and averages over all readers. No reader identity, no
 * per-reader row, ever. The author's own reads are excluded.
 */
export type ArticleReadingStatsDto = {
  postId: string
  uniqueReaders: number
  readsFinished: number
  /** readsFinished / uniqueReaders; 0 when there are no readers. */
  finishRate: number
  averageFurthestProgress: number
  averageReadingSeconds: number
  totalReadingSeconds: number
  /** Earliest recorded progress for this article; null until the first read. */
  progressTrackingSince: string | null
}

/** Author-only reading stats across all of the author's articles. */
export type AuthorArticleReadingStatsDto = {
  articles: ArticleReadingStatsDto[]
  totals: {
    /** Distinct readers across all of the author's articles. */
    uniqueReaders: number
    readsFinished: number
    /** Fraction of distinct readers who finished at least one article. */
    finishRate: number
    averageFurthestProgress: number
    averageReadingSeconds: number
    totalReadingSeconds: number
  }
}

/**
 * Article co-authoring (A-S6, migration 204). The compact identity shape
 * used wherever an article names a person other than the post author —
 * the same fields the parent-post preview uses for its author (profile
 * id is deliberately absent: authorship in this codebase is keyed on the
 * actor id, so `actorId` is the identifier).
 */
export type ArticleAuthorIdentityDto = {
  actorId: string
  handle: string
  displayName: string
  avatarUrl?: string
}

export type ArticleCoAuthorStatus = 'invited' | 'accepted' | 'declined'

/**
 * One co-author row as the owner and the participants see it (the
 * management list). The public byline is the accepted-only projection of
 * this shape onto ArticleAuthorIdentityDto.
 */
export type ArticleCoAuthorDto = ArticleAuthorIdentityDto & {
  postId: string
  status: ArticleCoAuthorStatus
  invitedByActorId: string
  invitedAt: string
  /** When the invitee accepted or declined; null while invited. */
  respondedAt: string | null
}

/** Invite a co-author by handle — the codebase's public identity key. */
export type InviteArticleCoAuthorInput = {
  handle: string
}

/** One pending invitation as the invitee sees it (GET /v1/me/article-co-author-invitations). */
export type ArticleCoAuthorInvitationDto = {
  postId: string
  articleTitle: string
  owner: ArticleAuthorIdentityDto
  invitedAt: string
}
