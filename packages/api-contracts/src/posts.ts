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

export type PostPollOptionDto = {
  id: string
  position: number
  text: string
  voteCount: number | null
}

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
  /** Owned, ready image attachment used as the header image. */
  headerImageAttachmentId?: string
  body: ArticleBlock[]
}

/**
 * Feed / profile card summary for an article post. The full body lives
 * behind GET /v1/posts/:postId/article; `SocialPostDto.text` for an
 * article post is this same excerpt, so existing clients degrade to a
 * card with a title instead of a 100,000-character body.
 */
export type PostArticleSummaryDto = {
  title: string
  headerImageUrl?: string
  excerpt: string
  readingTimeMinutes: number
  wordCount: number
}

export type PostArticleDto = PostArticleSummaryDto & {
  postId: string
  body: ArticleBlock[]
  /** Find 414: every postEmbed block, resolved for this viewer at read time. */
  embeds: ArticleEmbedDto[]
  /** Server-rendered from the blocks (escaped, http(s) links only). */
  renderedHtml: string
  version: number
  createdAt: string
  updatedAt: string
}

export type PostArticlePatchInput = {
  expectedVersion: number
  title?: string
  /** Pass null to clear the header image. */
  headerImageAttachmentId?: string | null
  body?: ArticleBlock[]
}
