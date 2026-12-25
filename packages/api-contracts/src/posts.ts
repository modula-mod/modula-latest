import type {ModulaProfileDto} from './profiles.js'

export type PostReactionType = 'like' | 'love' | 'laugh' | 'fire' | 'celebrate' | 'insightful' | 'support' | 'curious'

export type PostKind = 'text' | 'media' | 'link' | 'module' | 'long' | 'article'
export type FeedMode = 'following' | 'forYou' | 'modules'
export type PostAudience = 'public' | 'followers' | 'private'
export type PostReplyPermission = 'everyone' | 'followers' | 'mentioned' | 'none'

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
  /**
   * A-S6 co-authoring (migration 198): the article byline — ACCEPTED
   * co-authors only, in acceptance order. Pending (invited) and declined
   * invitees never appear here. Empty when the article has no accepted
   * co-authors; the post author is `SocialPostDto.author`, not an entry.
   */
  coAuthors: ArticleAuthorIdentityDto[]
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

/**
 * Article co-authoring (A-S6, migration 198). The compact identity shape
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
