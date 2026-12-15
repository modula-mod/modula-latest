import type {CreatePostContentInput, FeedMode, PostAudience, PostDisclosures, PostReplyPermission} from './posts.js'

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
  /** ISO 8601 publish time: 1 minute to 30 days in the future. */
  publishAt: string
}

export type UpdateScheduledPostInput = Partial<
  Omit<CreateScheduledPostInput, 'idempotencyKey' | 'publishAt'>
> & {
  publishAt?: string
  expectedVersion: number
}

/** One entry of a post's edit history (GET /v1/posts/:postId/edits). */
export type PostEditDto = {
  id: string
  postId: string
  editorActorId: string
  previousText: string
  newText: string
  editNumber: number
  createdAt: string
}

/** Limits the native composer reads from GET /v1/composer/capabilities. */
export type ComposerCapabilitiesDto = {
  scheduledPosts: {enabled: true; minLeadSeconds: number; maxLeadDays: number; maxPending: number}
  drafts: {enabled: true}
  postEdits: {enabled: true; windowSeconds: number; maxEdits: number}
}
