import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {
  CreateStoryDraftInput,
  StoryDraftDto,
  StoryDraftOverlayDto,
  StoryDraftVisibility,
  UpdateStoryDraftInput,
} from '@modula/api-contracts'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'
import {StoryService} from '../stories/service.js'
import {actorAccountId, assertAttachmentBindable, domainError} from './attachment-binding.js'
import type {DraftRequestContext} from './service.js'

/** Q2 (Andrei, 2026-12-09): at most 100 live Story drafts per actor. */
export const STORY_DRAFT_CAP = 100
/** Q5 (Andrei, 2026-12-09): the overlay document is capped at 32 KiB serialised. */
export const STORY_OVERLAY_MAX_BYTES = 32 * 1024

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

/**
 * Server-backed Story drafts (Drafts Sync S1+S2, migration 173).
 * Mirrors PostDraftService: owner scoping, idempotency-key creates,
 * expectedVersion optimistic concurrency with the current DTO carried
 * on CONFLICT, soft-delete tombstones, audit events, and an atomic
 * publish that hands the media to StoryService inside the publish
 * transaction and flips the draft to `published` in the same commit.
 * The overlay document is stored and returned opaquely; only its size
 * and schemaVersion are validated.
 */
export class StoryDraftService {
  private readonly stories: StoryService

  constructor(private readonly db: ModulaDb, config: AppConfig) {
    this.stories = new StoryService(db, config)
  }

  async list(actorId: string, limit: number, cursor: string | null): Promise<StoryDraftDto[]> {
    const decoded = decodeDraftCursor(cursor)
    let query = this.db.selectFrom('greenfield_story_drafts').selectAll()
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).where('state', '=', 'editing')
      .orderBy('updated_at', 'desc').orderBy('draft_id', 'desc').limit(limit + 1)
    if (decoded) {
      query = query.where(eb => eb.or([
        eb('updated_at', '<', decoded.updatedAt),
        eb.and([eb('updated_at', '=', decoded.updatedAt), eb('draft_id', '<', decoded.id)]),
      ]))
    }
    return Promise.all((await query.execute()).map(row => this.toDto(row)))
  }

  async get(actorId: string, draftId: string): Promise<StoryDraftDto> {
    const row = await this.ownedDraft(actorId, draftId)
    return this.toDto(row)
  }

  async create(actorId: string, input: CreateStoryDraftInput, context: DraftRequestContext = {}): Promise<{draft: StoryDraftDto; created: boolean}> {
    const normalized = normalizeStoryDraft(input)
    if (normalized.idempotencyKey) {
      const existing = await this.db.selectFrom('greenfield_story_drafts').selectAll()
        .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
        .where('deleted_at', 'is', null).executeTakeFirst()
      if (existing) return {draft: await this.assertIdempotentPayload(existing, normalized), created: false}
    }
    const id = randomUUID()
    const now = new Date()
    try {
      await this.db.transaction().execute(async trx => {
        await assertWithinCap(trx, actorId)
        const accountId = await actorAccountId(trx, actorId)
        await assertAttachmentBindable(trx, accountId, normalized.attachmentId, {
          expectedKind: normalized.mediaKind,
          kindMismatchMessage: 'Story attachment media kind mismatch',
          excludeStoryDraftId: id,
        })
        await trx.insertInto('greenfield_story_drafts').values({
          draft_id: id, owner_actor_id: actorId, idempotency_key: normalized.idempotencyKey,
          media_attachment_id: normalized.attachmentId, media_kind: normalized.mediaKind,
          overlay_schema_version: normalized.overlay.schemaVersion,
          overlay_document: jsonb(normalized.overlay.document),
          visibility: normalized.visibility,
          state: 'editing', published_story_id: null, created_at: now, updated_at: now,
          deleted_at: null, version: 1,
        }).execute()
        await new AuditRepository(trx).append('story-draft.created', {mediaKind: normalized.mediaKind},
          {type: 'storyDraft', id, actorId}, auditContext(context))
      })
    } catch (error) {
      if (normalized.idempotencyKey && (error as {code?: string})?.code === '23505') {
        const existing = await this.db.selectFrom('greenfield_story_drafts').selectAll()
          .where('owner_actor_id', '=', actorId).where('idempotency_key', '=', normalized.idempotencyKey)
          .where('deleted_at', 'is', null).executeTakeFirst()
        if (existing) return {draft: await this.assertIdempotentPayload(existing, normalized), created: false}
      }
      if ((error as {code?: string})?.code === '23505') throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
      throw error
    }
    return {draft: await this.get(actorId, id), created: true}
  }

  async update(
    actorId: string,
    draftId: string,
    input: UpdateStoryDraftInput,
    context: DraftRequestContext = {},
  ): Promise<StoryDraftDto> {
    try {
      await this.db.transaction().execute(async trx => {
        const row = await trx.selectFrom('greenfield_story_drafts').selectAll()
          .where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
          .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
        if (!row) throw domainError('Draft not found', 'NOT_FOUND')
        if (row.state !== 'editing') {
          throw domainError('Published drafts cannot be edited', 'CONFLICT', {draft: await this.toDto(row)})
        }
        if (row.version !== input.expectedVersion) {
          throw domainError('Draft version conflict', 'CONFLICT', {draft: await this.toDto(row)})
        }
        const normalized = normalizeStoryDraft({
          media: input.media ?? {attachmentId: row.media_attachment_id, mediaKind: row.media_kind},
          overlay: input.overlay ?? {schemaVersion: row.overlay_schema_version, document: row.overlay_document},
          visibility: input.visibility !== undefined ? input.visibility : row.visibility,
        })
        const accountId = await actorAccountId(trx, actorId)
        await assertAttachmentBindable(trx, accountId, normalized.attachmentId, {
          expectedKind: normalized.mediaKind,
          kindMismatchMessage: 'Story attachment media kind mismatch',
          excludeStoryDraftId: draftId,
        })
        const now = new Date()
        await trx.updateTable('greenfield_story_drafts').set({
          media_attachment_id: normalized.attachmentId, media_kind: normalized.mediaKind,
          overlay_schema_version: normalized.overlay.schemaVersion,
          overlay_document: jsonb(normalized.overlay.document),
          visibility: normalized.visibility,
          updated_at: now, version: row.version + 1,
        }).where('draft_id', '=', draftId).where('version', '=', input.expectedVersion).executeTakeFirstOrThrow()
        await new AuditRepository(trx).append('story-draft.updated', {
          expectedVersion: input.expectedVersion, mediaKind: normalized.mediaKind,
        }, {type: 'storyDraft', id: draftId, actorId}, auditContext(context))
      })
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') throw domainError('An attachment is already reserved by another draft', 'CONFLICT')
      throw error
    }
    return this.get(actorId, draftId)
  }

  async remove(
    actorId: string,
    draftId: string,
    expectedVersion: number,
    context: DraftRequestContext = {},
  ): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('greenfield_story_drafts').selectAll()
        .where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
        .where('deleted_at', 'is', null).forUpdate().executeTakeFirst()
      if (!row) throw domainError('Draft not found', 'NOT_FOUND')
      if (row.version !== expectedVersion) {
        throw domainError('Draft version conflict', 'CONFLICT', {draft: await this.toDto(row)})
      }
      const now = new Date()
      await trx.updateTable('greenfield_story_drafts')
        .set({deleted_at: now, updated_at: now, version: row.version + 1})
        .where('draft_id', '=', draftId).execute()
      await new AuditRepository(trx).append('story-draft.deleted', {expectedVersion},
        {type: 'storyDraft', id: draftId, actorId}, auditContext(context))
    })
  }

  /**
   * Atomic publish (S2): StoryService.create runs the publish inside its
   * own transaction; the internal-only draftFinalize hook flips this
   * draft to `published` in that same transaction, guarded by
   * expectedVersion, and records the created story item id. A second
   * publish on a terminal draft replays the recorded id.
   */
  async publish(
    actorId: string,
    draftId: string,
    expectedVersion: number,
    context: DraftRequestContext = {},
  ): Promise<{draft: StoryDraftDto; storyId: string; groupId: string | null; created: boolean}> {
    const draft = await this.get(actorId, draftId)
    if (draft.state === 'published') {
      if (!draft.publishedStoryId) throw new Error('Published draft is missing its story identity')
      return {draft, storyId: draft.publishedStoryId, groupId: null, created: false}
    }
    if (draft.version !== expectedVersion) {
      throw domainError('Draft version conflict', 'CONFLICT', {draft})
    }
    // Resolved before any write: a draft with no usable audience is
    // rejected here, never published under a default.
    const {visibility, caption} = resolveStoryDraftPublishFields(draft)
    let publishedStoryId: string | null = null
    let publishedGroupId: string | null = null
    let finalized = false
    const group = await this.stories.create(actorId, {
      attachmentId: draft.media.attachmentId,
      mediaKind: draft.media.mediaKind,
      visibility,
      caption,
      idempotencyKey: `story-draft-publish:${draftId}`,
      draftFinalize: async (trx, info) => {
        const now = new Date()
        const updated = await trx.updateTable('greenfield_story_drafts').set({
          state: 'published', published_story_id: info.itemId, updated_at: now, version: expectedVersion + 1,
        }).where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
          .where('state', '=', 'editing').where('deleted_at', 'is', null)
          .where('version', '=', expectedVersion).executeTakeFirst()
        if (updated.numUpdatedRows !== 1n) throw domainError('Draft changed before publication completed', 'CONFLICT')
        await new AuditRepository(trx).append('story-draft.published', {expectedVersion, storyId: info.itemId},
          {type: 'storyDraft', id: draftId, actorId}, auditContext(context))
        publishedStoryId = info.itemId
        publishedGroupId = info.groupId
        finalized = true
      },
    })
    const published = await this.get(actorId, draftId)
    if (!finalized) {
      // Concurrent publish race: this call's finalize lost to the
      // winner's commit, and StoryService.create replayed the winner's
      // story through the publish idempotency key. The draft is already
      // terminal — answer as a replay, never a second story.
      if (published.state === 'published' && published.publishedStoryId) {
        return {draft: published, storyId: published.publishedStoryId, groupId: group.groupId, created: false}
      }
      throw new Error('Draft publication did not commit atomically')
    }
    if (published.state !== 'published' || published.publishedStoryId !== publishedStoryId) {
      throw new Error('Draft publication did not commit atomically')
    }
    return {draft: published, storyId: published.publishedStoryId!, groupId: publishedGroupId ?? group.groupId, created: finalized}
  }

  private async ownedDraft(actorId: string, draftId: string) {
    const row = await this.db.selectFrom('greenfield_story_drafts').selectAll()
      .where('draft_id', '=', draftId).where('owner_actor_id', '=', actorId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('Draft not found', 'NOT_FOUND')
    return row
  }

  private async toDto(row: Database['greenfield_story_drafts']): Promise<StoryDraftDto> {
    return {
      id: row.draft_id, idempotencyKey: row.idempotency_key,
      media: {attachmentId: row.media_attachment_id, mediaKind: row.media_kind},
      overlay: {schemaVersion: row.overlay_schema_version, document: row.overlay_document},
      visibility: row.visibility,
      state: row.state, publishedStoryId: row.published_story_id,
      version: row.version, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    }
  }

  private async assertIdempotentPayload(row: Database['greenfield_story_drafts'], normalized: NormalizedStoryDraft): Promise<StoryDraftDto> {
    const draft = await this.toDto(row)
    const existing = normalizeStoryDraft(draft)
    // The overlay document round-trips through JSONB, which does not
    // preserve object key order — compare canonicalised payloads.
    if (canonicalStringify(payloadIdentity(existing)) !== canonicalStringify(payloadIdentity(normalized))) {
      throw domainError('Draft idempotency key was reused with different content', 'CONFLICT')
    }
    return draft
  }
}

type NormalizedStoryDraft = {
  idempotencyKey: string | null
  attachmentId: string
  mediaKind: 'image' | 'video'
  overlay: StoryDraftOverlayDto
  visibility: StoryDraftVisibility | null
}

function normalizeStoryDraft(input: CreateStoryDraftInput | StoryDraftDto): NormalizedStoryDraft {
  const media = input.media
  if (!media || typeof media.attachmentId !== 'string' || !media.attachmentId) {
    throw domainError('A story draft requires exactly one media attachment', 'VALIDATION_FAILED')
  }
  if (media.mediaKind !== 'image' && media.mediaKind !== 'video') {
    throw domainError('Unsupported story media kind', 'VALIDATION_FAILED')
  }
  const overlay = normalizeOverlay(input.overlay)
  const visibility = normalizeVisibility(input.visibility)
  const idempotencyKey = 'idempotencyKey' in input && typeof input.idempotencyKey === 'string'
    ? input.idempotencyKey.trim() : null
  if (idempotencyKey && idempotencyKey.length > 200) throw domainError('Draft idempotency key is too long', 'VALIDATION_FAILED')
  return {
    idempotencyKey: idempotencyKey || null,
    attachmentId: media.attachmentId, mediaKind: media.mediaKind, overlay, visibility,
  }
}

function normalizeOverlay(input: StoryDraftOverlayDto | undefined): StoryDraftOverlayDto {
  if (input === undefined) return {schemaVersion: 1, document: {}}
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw domainError('Invalid story overlay', 'VALIDATION_FAILED')
  }
  const schemaVersion = input.schemaVersion
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion <= 0) {
    throw domainError('Story overlay schemaVersion must be a positive integer', 'VALIDATION_FAILED')
  }
  const document = input.document === undefined ? {} : input.document
  let serialized: string
  try {
    serialized = JSON.stringify(document) ?? ''
  } catch {
    throw domainError('Story overlay document is not serialisable', 'VALIDATION_FAILED')
  }
  if (Buffer.byteLength(serialized, 'utf8') > STORY_OVERLAY_MAX_BYTES) {
    throw domainError(`Story overlay document exceeds the ${STORY_OVERLAY_MAX_BYTES / 1024} KiB cap`, 'VALIDATION_FAILED')
  }
  return {schemaVersion, document}
}

/**
 * Publish fields for a Story draft, fail closed. The audience is the
 * top-level visibility when set, otherwise the well-known
 * document.visibility the native editor saved before it sent the
 * top-level field (public / followers / close). A draft carrying
 * neither — or an unrecognised document value — is rejected: publish
 * must never fall through to the story service default, which silently
 * widened a Close Friends draft to followers. The caption has no draft
 * column, so the well-known document.caption is carried into the story
 * item instead of being dropped; a present-but-non-text caption is
 * rejected rather than silently discarded. The rest of the overlay
 * document stays opaque.
 */
function resolveStoryDraftPublishFields(draft: StoryDraftDto): {visibility: StoryDraftVisibility; caption: string | null} {
  const document = draft.overlay.document
  const fields = document && typeof document === 'object' && !Array.isArray(document)
    ? document as Record<string, unknown>
    : {}
  let visibility = draft.visibility
  if (!visibility) {
    const saved = fields.visibility
    if (saved !== undefined && saved !== null) {
      if (saved !== 'public' && saved !== 'followers' && saved !== 'close') {
        throw domainError('Story draft document visibility is invalid', 'VALIDATION_FAILED')
      }
      visibility = saved
    }
  }
  if (!visibility) {
    throw domainError('Story draft visibility is required before publishing', 'VALIDATION_FAILED')
  }
  const caption = fields.caption
  if (caption !== undefined && caption !== null && typeof caption !== 'string') {
    throw domainError('Story draft document caption must be text', 'VALIDATION_FAILED')
  }
  return {visibility, caption: typeof caption === 'string' ? caption : null}
}

function normalizeVisibility(input: StoryDraftVisibility | null | undefined): StoryDraftVisibility | null {
  if (input === undefined || input === null) return null
  if (!['public', 'followers', 'close'].includes(input)) {
    throw domainError('Invalid story visibility', 'VALIDATION_FAILED')
  }
  return input
}

async function assertWithinCap(trx: Transaction<Database>, actorId: string): Promise<void> {
  const row = await trx.selectFrom('greenfield_story_drafts')
    .select(eb => eb.fn.countAll<number>().as('count'))
    .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).where('state', '=', 'editing')
    .executeTakeFirst()
  if (Number(row?.count ?? 0) >= STORY_DRAFT_CAP) {
    throw domainError(`Story draft limit reached (${STORY_DRAFT_CAP} drafts per account)`, 'CONFLICT')
  }
}

function payloadIdentity(value: NormalizedStoryDraft) {
  return {
    attachmentId: value.attachmentId, mediaKind: value.mediaKind,
    overlay: value.overlay, visibility: value.visibility,
  }
}

/** JSON.stringify with recursively sorted object keys (JSONB round-trips reorder keys). */
function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalStringify(item)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function decodeDraftCursor(cursor: string | null): {updatedAt: Date; id: string} | null {
  if (!cursor) return null
  const separator = cursor.lastIndexOf('|')
  const updatedAt = new Date(cursor.slice(0, separator))
  const id = cursor.slice(separator + 1)
  if (separator < 1 || Number.isNaN(updatedAt.valueOf()) || !id) throw domainError('Invalid draft cursor', 'VALIDATION_FAILED')
  return {updatedAt, id}
}

function auditContext(context: DraftRequestContext) {
  return {accountId: context.accountId ?? null, requestId: context.requestId ?? null,
    correlationId: context.correlationId ?? context.requestId ?? null}
}
