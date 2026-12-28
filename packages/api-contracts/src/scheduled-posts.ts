import type {
  CreateArticleInput,
  CreatePostContentInput,
  FeedMode,
  PostAudience,
  PostDisclosures,
  PostReplyPermission,
  UnpublishedPostKind,
} from './posts.js'

/**
 * Post scheduling + edit history (P13, migration 151).
 *
 * Drafts already exist end to end (migration 087, `collections-drafts.ts`,
 * `/v1/me/drafts`); a scheduled post is the same payload as a draft plus a
 * `publishAt`. The worker publishes it through the background_jobs fabric
 * (job type `scheduled-post.publish`, `available_at = publishAt`).
 */
export type ScheduledPostState = 'pending' | 'publishing' | 'sent' | 'failed' | 'cancelled'

export type ScheduledPostDto = {
  id: string
  idempotencyKey: string | null
  text: string
  feed: FeedMode
  audience: PostAudience
  replyPermission: PostReplyPermission
  disclosures: PostDisclosures
  content: CreatePostContentInput[]
  publishToAtproto: boolean
  /**
   * A-S1: the scheduled post's long-form shape. `'article'` rows carry
   * the full article payload in `article` and publish as a real article
   * post when they fire; `'long'` rows publish as long posts (text cap
   * 10,000).
   */
  kind: UnpublishedPostKind
  /** The full article payload; present exactly when `kind` is `'article'`. */
  article?: CreateArticleInput
  publishAt: string
  state: ScheduledPostState
  publishedPostId: string | null
  failureReason: string | null
  attempts: number
  version: number
  createdAt: string
  updatedAt: string
}

export type CreateScheduledPostInput = {
  idempotencyKey?: string
  text: string
  feed?: FeedMode
  audience?: PostAudience
  replyPermission?: PostReplyPermission
  disclosures?: PostDisclosures
  content?: CreatePostContentInput[]
  publishToAtproto?: boolean
  /**
   * A-S1 long post: `'long'` raises the scheduled text cap from 5,000 to
   * 10,000 characters, mirroring CreatePostInput. Only `'long'` is
   * client-selectable; `'article'` is derived when `article` is present.
   */
  kind?: 'long'
  /**
   * A-S1 article: when present the scheduled post is an article and
   * `text` must be empty — the article body is the content, exactly as
   * on POST /v1/posts. When it fires it publishes a real article post.
   */
  article?: CreateArticleInput
  /** ISO 8601 publish time: 1 minute to 30 days in the future. */
  publishAt: string
}

export type UpdateScheduledPostInput = Partial<
  Omit<CreateScheduledPostInput, 'idempotencyKey' | 'publishAt'>
> & {
  publishAt?: string
  expectedVersion: number
  /**
   * A-S1: the long-form shape (`kind` / `article`) is patched as a pair —
   * sending either replaces both. Pass `article: null` to turn a
   * scheduled article back into a text (or, with `kind: 'long'`, long)
   * scheduled post.
   */
  article?: CreateArticleInput | null
}

/**
 * Find 179: queue a failed scheduled post again. `publishAt` absent means
 * as soon as the worker claims it; present, it must satisfy the same
 * 1-minute to 30-day lead window as a new schedule. Only a `failed` row
 * can be retried, its attachments are re-validated before it is queued,
 * and a stale `expectedVersion` answers REVISION_CONFLICT so a client can
 * tell "it changed" apart from a dead attachment or the pending cap.
 */
export type RetryScheduledPostInput = {
  expectedVersion: number
  publishAt?: string
}

/** One run of a word-level text change (finds 105/288). */
export type TextChangeSegmentDto = {type: 'unchanged' | 'added' | 'removed'; text: string}

/**
 * Word-level changes between two recorded texts. Segments reconstruct both
 * sides exactly (unchanged + removed = previous, unchanged + added =
 * next). A change whose rewritten middle is too large to diff exactly on a
 * request path says so instead of carrying a coarser, misleading diff.
 */
export type TextChangesDto =
  | {available: true; segments: TextChangeSegmentDto[]}
  | {available: false; reason: 'too-large'}

/** One entry of a post's edit history (GET /v1/posts/:postId/edits). */
export type PostEditDto = {
  id: string
  postId: string
  editorActorId: string
  /** Only the author can edit post text today; anything else in an old row
   * is named 'other', never silently presented as the author. */
  editorRole: 'author' | 'other'
  previousText: string
  newText: string
  changes: TextChangesDto
  editNumber: number
  createdAt: string
}

/**
 * GET /v1/posts/:postId/edits (finds 105/288): the recorded text history,
 * the correction limits exactly as the write path enforces them, and what
 * this history does not include. `windowOpen` and `editsRemaining` are
 * facts about the window and cap, not a promise that a write will be
 * accepted: authorship, version and community membership are rechecked
 * by the edit itself.
 *
 * Article posts are the second shape. They are edited through
 * PATCH /v1/posts/:postId/article, which records no revision rows and
 * enforces neither the 1-hour window nor the 5-edit cap, so their text
 * history is stated unavailable rather than presented as an empty,
 * complete one. There the nulls mean no window and no cap are enforced
 * (`windowOpen` has no window to be open or closed) and the edit count is
 * not recorded -- never zero used, never a closed correction window.
 */
export type PostEditHistoryDto =
  | {
      edits: PostEditDto[]
      correction: {
        viewerIsAuthor: boolean
        windowEndsAt: string
        windowOpen: boolean
        maxEdits: number
        editsUsed: number
        editsRemaining: number
      }
      /** Text revisions are the only revisions recorded; the rest is stated
       * unavailable rather than left to look unchanged. */
      included: {text: true; audience: false; media: false; replyPermission: false}
      unavailableReason?: never
    }
  | {
      /** Always empty, and `included.text: false` says why: article
       * revisions are not recorded, so this is not a complete history. */
      edits: []
      correction: {
        viewerIsAuthor: boolean
        windowEndsAt: null
        windowOpen: null
        maxEdits: null
        editsUsed: null
        editsRemaining: null
      }
      included: {text: false; audience: false; media: false; replyPermission: false}
      unavailableReason: 'article-revisions-not-recorded'
    }

/** Limits the native composer reads from GET /v1/composer/capabilities. */
export type ComposerCapabilitiesDto = {
  scheduledPosts: {enabled: true; minLeadSeconds: number; maxLeadDays: number; maxPending: number}
  drafts: {enabled: true}
  postEdits: {enabled: true; windowSeconds: number; maxEdits: number}
}
