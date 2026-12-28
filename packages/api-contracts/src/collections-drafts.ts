import type {
  CreateArticleInput,
  CreatePostContentInput,
  FeedMode,
  PostAudience,
  PostDisclosures,
  PostReplyPermission,
  SocialPostDto,
  UnpublishedPostKind,
} from './posts.js'

export type SavedCollectionDto = {
  id: string
  name: string
  itemCount: number
  version: number
  createdAt: string
  updatedAt: string
}

export type SavedCollectionItemDto = {
  id: string
  collectionId: string
  postId: string
  position: number
  available: boolean
  post: SocialPostDto | null
  version: number
  addedAt: string
  updatedAt: string
}

export type PostDraftState = 'editing' | 'published'

export type PostDraftDto = {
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
   * A-S1: the draft's long-form shape. `'article'` drafts carry the full
   * article payload in `article` and publish into a real article post;
   * `'long'` drafts publish as long posts (text cap 10,000).
   */
  kind: UnpublishedPostKind
  /** The full article payload; present exactly when `kind` is `'article'`. */
  article?: CreateArticleInput
  state: PostDraftState
  publishedPostId: string | null
  version: number
  createdAt: string
  updatedAt: string
}

export type CreatePostDraftInput = {
  idempotencyKey?: string
  text: string
  feed?: FeedMode
  audience?: PostAudience
  replyPermission?: PostReplyPermission
  disclosures?: PostDisclosures
  content?: CreatePostContentInput[]
  publishToAtproto?: boolean
  /**
   * A-S1 long post: `'long'` raises the draft text cap from 5,000 to
   * 10,000 characters, mirroring CreatePostInput. Only `'long'` is
   * client-selectable; `'article'` is derived when `article` is present.
   */
  kind?: 'long'
  /**
   * A-S1 article: when present the draft is an article draft and `text`
   * must be empty — the article body is the content, exactly as on
   * POST /v1/posts. Publishing the draft publishes a real article post.
   */
  article?: CreateArticleInput
}

export type UpdatePostDraftInput = Partial<Omit<CreatePostDraftInput, 'idempotencyKey'>> & {
  expectedVersion: number
  /**
   * A-S1: the long-form shape (`kind` / `article`) is patched as a pair —
   * sending either replaces both. Pass `article: null` to turn an article
   * draft back into a text (or, with `kind: 'long'`, long) draft.
   */
  article?: CreateArticleInput | null
}

/** Find 135: the full ordered set of live item ids, plus the version seen. */
export type ReorderSavedCollectionItemsInput = {
  expectedVersion: number
  itemIds: string[]
}

export type ReorderSavedCollectionItemsResult = {
  collection: SavedCollectionDto
  itemIds: string[]
}

/**
 * Find 135: atomic multi-item move/copy between the caller's own saved
 * collections. Items keep the order sent and land at `targetIndex`
 * (default: the end); a stale version on either side, a post the target
 * already holds, or an item that is not in the source changes nothing.
 */
export type TransferSavedCollectionItemsInput = {
  targetCollectionId: string
  itemIds: string[]
  mode: 'move' | 'copy'
  expectedSourceVersion: number
  expectedTargetVersion: number
  targetIndex?: number
}

export type TransferSavedCollectionItemsResult = {
  mode: 'move' | 'copy'
  source: SavedCollectionDto
  target: SavedCollectionDto
  transferredItemIds: string[]
}
