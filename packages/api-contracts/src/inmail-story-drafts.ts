/**
 * Drafts Sync contracts (migration 173): server-backed In-Mail and Story
 * drafts, mirroring the post-draft contract in collections-drafts.ts —
 * same `version`/`expectedVersion` optimistic concurrency, same
 * idempotency-key create semantics, same soft-delete.
 */

export type InMailDraftState = 'editing' | 'sent'

export type InMailDraftAttachmentDto = {
  attachmentId: string
  position: number
}

export type InMailDraftDto = {
  id: string
  idempotencyKey: string | null
  /** Addresses/handles as the composer holds them; validated with the send path's rules. */
  recipients: string[]
  subject: string | null
  body: string
  attachments: InMailDraftAttachmentDto[]
  /** Reply context: the thread this draft replies to, when it is a reply draft. */
  threadId: string | null
  replyToMessageId: string | null
  state: InMailDraftState
  sentMessageId: string | null
  version: number
  createdAt: string
  updatedAt: string
}

export type CreateInMailDraftInput = {
  idempotencyKey?: string
  recipients?: string[]
  subject?: string | null
  body?: string
  attachments?: Array<{attachmentId: string}>
  threadId?: string | null
  replyToMessageId?: string | null
}

export type UpdateInMailDraftInput = Partial<Omit<CreateInMailDraftInput, 'idempotencyKey'>> & {
  expectedVersion: number
}

export type StoryDraftState = 'editing' | 'published'

export type StoryDraftVisibility = 'public' | 'followers' | 'close'

export type StoryDraftMediaDto = {
  attachmentId: string
  mediaKind: 'image' | 'video'
}

/**
 * The draft's overlay state (text/stickers/mentions/drawing) as one
 * versioned JSON document. The server stores and returns it opaquely; it
 * validates only the serialised size (32 KiB cap) and that
 * `schemaVersion` is a positive integer. Two well-known keys are read at
 * publish only: `caption` (text, carried into the story item — the draft
 * has no caption column) and `visibility` (public / followers / close,
 * the audience fallback when the top-level visibility is null).
 */
export type StoryDraftOverlayDto = {
  schemaVersion: number
  document: unknown
}

export type StoryDraftDto = {
  id: string
  idempotencyKey: string | null
  media: StoryDraftMediaDto
  overlay: StoryDraftOverlayDto
  /**
   * Audience chosen in the editor, authoritative at publish. Null falls
   * back to the overlay document's well-known visibility; a draft with
   * neither is rejected at publish — there is no default audience.
   */
  visibility: StoryDraftVisibility | null
  state: StoryDraftState
  publishedStoryId: string | null
  version: number
  createdAt: string
  updatedAt: string
}

export type CreateStoryDraftInput = {
  idempotencyKey?: string
  media: StoryDraftMediaDto
  overlay?: StoryDraftOverlayDto
  visibility?: StoryDraftVisibility | null
}

export type UpdateStoryDraftInput = Partial<Omit<CreateStoryDraftInput, 'idempotencyKey'>> & {
  expectedVersion: number
}
