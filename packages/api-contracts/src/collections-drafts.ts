import type {CreatePostContentInput, FeedMode, PostAudience, PostReplyPermission, SocialPostDto} from './posts.js'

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
  content: CreatePostContentInput[]
  publishToAtproto: boolean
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
  content?: CreatePostContentInput[]
  publishToAtproto?: boolean
}

export type UpdatePostDraftInput = Partial<Omit<CreatePostDraftInput, 'idempotencyKey'>> & {
  expectedVersion: number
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
