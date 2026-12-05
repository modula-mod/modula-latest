import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {OutboxRepository} from '../outbox/repository.js'
import {storyItemLiveCutoff, type StoryService} from './service.js'

/**
 * P8 Stories+ interactive stickers (migration 146).
 *
 * One sticker per kind per story item (poll, quiz, question, addYours).
 * A poll sticker reuses the P6 post-poll rules (migration 137): 2-4
 * options of at most 25 characters, open between 5 minutes and 7 days,
 * one vote per actor, changeable when allowVoteChanges, results
 * visibility always / afterVote / afterClose. A quiz sticker is a poll
 * with a correct option; the correct answer is revealed after the viewer
 * answers or the quiz closes (always to the owner). Question replies are
 * private to the story owner; Add Yours replies form a public chain
 * visible to anyone who can view the story. One response per actor per
 * sticker. Options live in the sticker payload JSONB, not a separate
 * table, so a sticker is one row; option ids are validated against the
 * payload at response time.
 *
 * Music is a payload reference only (see normalizeMusic): no audio is
 * stored or served, and licensing is explicitly out of scope — the
 * client resolves the track against its own licensed catalogue.
 */

export const STORY_EDIT_WINDOW_MS = 15 * 60 * 1000
export const STICKERS_MAX_PER_ITEM = 4
const POLL_MIN_DURATION_MS = 5 * 60 * 1000
const POLL_MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000

export type StoryStickerKind = 'poll' | 'quiz' | 'question' | 'addYours'
export type StoryStickerPosition = {x: number; y: number}
export type StoryMusic = {
  provider: string
  trackId: string
  title: string
  artist: string
  startsAtMs?: number
  durationMs?: number
}

export type StickerOption = {id: string; position: number; text: string}
export type StickerOptionResult = StickerOption & {voteCount: number | null}

export type PollStickerPayload = {
  question: string | null
  options: StickerOption[]
  closesAt: string
  allowVoteChanges: boolean
  resultsVisibility: 'always' | 'afterVote' | 'afterClose'
}
export type QuizStickerPayload = {
  question: string | null
  options: StickerOption[]
  correctOptionId: string
  closesAt: string
}
export type QuestionStickerPayload = {prompt: string}
export type AddYoursStickerPayload = {prompt: string}
export type StoryStickerPayload =
  | PollStickerPayload
  | QuizStickerPayload
  | QuestionStickerPayload
  | AddYoursStickerPayload

export type PollStickerDtoPayload = Omit<PollStickerPayload, 'options'> & {
  options: StickerOptionResult[]
  closed: boolean
  viewerOptionId: string | null
  totalVotes: number | null
}
export type QuizStickerDtoPayload = Omit<QuizStickerPayload, 'options' | 'correctOptionId'> & {
  options: StickerOptionResult[]
  /** Null until the viewer has answered or the quiz closed (always set for the owner). */
  correctOptionId: string | null
  closed: boolean
  viewerOptionId: string | null
  totalVotes: number | null
}
export type QuestionStickerDtoPayload = QuestionStickerPayload & {responseCount: number}
export type AddYoursStickerDtoPayload = AddYoursStickerPayload & {responseCount: number}
export type StoryStickerDtoPayload =
  | PollStickerDtoPayload
  | QuizStickerDtoPayload
  | QuestionStickerDtoPayload
  | AddYoursStickerDtoPayload

export type StoryStickerDto = {
  stickerId: string
  itemId: string
  kind: StoryStickerKind
  position: StoryStickerPosition
  payload: StoryStickerDtoPayload
  createdAt: string
  updatedAt: string
}

export type StoryStickerResponseDto = {
  responseId: string
  stickerId: string
  actorId: string
  profileId: string
  handle: string
  displayName: string
  avatarUrl: string | null
  optionId: string | null
  text: string | null
  createdAt: string
  updatedAt: string
}

export type StoryStickerInput = {
  kind: StoryStickerKind
  position?: StoryStickerPosition
  question?: string | null
  options?: string[]
  correctOptionIndex?: number
  closesAt?: string
  allowVoteChanges?: boolean
  resultsVisibility?: 'always' | 'afterVote' | 'afterClose'
  prompt?: string
}

export type NormalizedSticker = {
  kind: StoryStickerKind
  position: StoryStickerPosition
  payload: StoryStickerPayload
}

function fail(code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', message: string, reason?: string): never {
  throw Object.assign(new Error(message), {code, ...(reason ? {details: {reason}} : {})})
}

export function assertWithinEditWindow(createdAt: Date, now: Date = new Date()): void {
  if (now.getTime() - createdAt.getTime() > STORY_EDIT_WINDOW_MS) {
    fail('CONFLICT', 'A story can only be edited within 15 minutes of posting', 'edit-window-closed')
  }
}

/**
 * Music is a track reference, not audio: provider + catalogue track id +
 * display metadata. No bytes are stored or served and no licence is
 * granted or checked here — licensing is out of scope for this PR.
 */
export function normalizeMusic(value: unknown): StoryMusic | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION_FAILED', 'Story music must be an object')
  const music = value as Record<string, unknown>
  const text = (field: string, max: number): string => {
    const raw = music[field]
    if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > max) {
      fail('VALIDATION_FAILED', `Story music ${field} must be 1-${max} characters`)
    }
    return raw.trim()
  }
  const optionalMs = (field: string, min: number, max: number): number | undefined => {
    const raw = music[field]
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
      fail('VALIDATION_FAILED', `Story music ${field} is outside policy`)
    }
    return raw
  }
  if (Object.keys(music).some(key => !['provider', 'trackId', 'title', 'artist', 'startsAtMs', 'durationMs'].includes(key))) {
    fail('VALIDATION_FAILED', 'Unknown story music field')
  }
  const startsAtMs = optionalMs('startsAtMs', 0, 600_000)
  const durationMs = optionalMs('durationMs', 1_000, 300_000)
  return {
    provider: text('provider', 64),
    trackId: text('trackId', 200),
    title: text('title', 200),
    artist: text('artist', 200),
    ...(startsAtMs !== undefined ? {startsAtMs} : {}),
    ...(durationMs !== undefined ? {durationMs} : {}),
  }
}

function normalizePosition(value: unknown): StoryStickerPosition {
  if (value === undefined || value === null) return {x: 0.5, y: 0.5}
  if (typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION_FAILED', 'Sticker position must be an object')
  const position = value as Record<string, unknown>
  if (Object.keys(position).some(key => key !== 'x' && key !== 'y')) fail('VALIDATION_FAILED', 'Sticker position has unknown fields')
  const axis = (raw: unknown, name: string): number => {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      fail('VALIDATION_FAILED', `Sticker position ${name} must be between 0 and 1`)
    }
    return raw
  }
  return {x: axis(position.x ?? 0.5, 'x'), y: axis(position.y ?? 0.5, 'y')}
}

function normalizeQuestion(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') fail('VALIDATION_FAILED', 'Sticker question must be text')
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > 200) fail('VALIDATION_FAILED', 'Sticker question must contain 1-200 characters')
  return text
}

/** P6 X model: 2-4 options, each 1-25 characters, unique (case-insensitive). */
function normalizeOptions(values: unknown): string[] {
  if (!Array.isArray(values) || values.length < 2 || values.length > 4) {
    fail('VALIDATION_FAILED', 'Sticker polls require between 2 and 4 options')
  }
  const options = values.map(value => {
    if (typeof value !== 'string') fail('VALIDATION_FAILED', 'Sticker option is required')
    const text = value.normalize('NFKC').trim()
    if (!text || text.length > 25) fail('VALIDATION_FAILED', 'Sticker option must contain 1-25 characters')
    return text
  })
  if (new Set(options.map(value => value.toLocaleLowerCase())).size !== options.length) {
    fail('VALIDATION_FAILED', 'Sticker options must be unique')
  }
  return options
}

/** P6 X model: open between 5 minutes and 7 days from now. */
function parseStickerClosesAt(value: unknown): Date {
  if (typeof value !== 'string') fail('VALIDATION_FAILED', 'closesAt must be an ISO date-time')
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) fail('VALIDATION_FAILED', 'closesAt must be an ISO date-time')
  const now = Date.now()
  if (parsed.getTime() <= now + POLL_MIN_DURATION_MS) fail('VALIDATION_FAILED', 'closesAt must be at least 5 minutes in the future')
  if (parsed.getTime() > now + POLL_MAX_DURATION_MS) fail('VALIDATION_FAILED', 'closesAt must be at most 7 days in the future')
  return parsed
}

function normalizePrompt(value: unknown, field: string): string {
  if (typeof value !== 'string') fail('VALIDATION_FAILED', `Sticker ${field} is required`)
  const text = value.normalize('NFKC').trim()
  if (!text || text.length > 200) fail('VALIDATION_FAILED', `Sticker ${field} must contain 1-200 characters`)
  return text
}

export function normalizeStickerInput(value: unknown): NormalizedSticker {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('VALIDATION_FAILED', 'Sticker must be an object')
  }
  const input = value as Record<string, unknown>
  const kind = input.kind
  if (kind !== 'poll' && kind !== 'quiz' && kind !== 'question' && kind !== 'addYours') {
    fail('VALIDATION_FAILED', 'Sticker kind is not supported')
  }
  const allowedByKind: Record<StoryStickerKind, string[]> = {
    poll: ['kind', 'position', 'question', 'options', 'closesAt', 'allowVoteChanges', 'resultsVisibility'],
    quiz: ['kind', 'position', 'question', 'options', 'correctOptionIndex', 'closesAt'],
    question: ['kind', 'position', 'prompt'],
    addYours: ['kind', 'position', 'prompt'],
  }
  if (Object.keys(input).some(key => !allowedByKind[kind].includes(key))) {
    fail('VALIDATION_FAILED', 'Sticker has an unknown field for its kind')
  }
  const position = normalizePosition(input.position)
  if (kind === 'poll') {
    const texts = normalizeOptions(input.options)
    const closesAt = parseStickerClosesAt(input.closesAt)
    const resultsVisibility = input.resultsVisibility ?? 'afterVote'
    if (resultsVisibility !== 'always' && resultsVisibility !== 'afterVote' && resultsVisibility !== 'afterClose') {
      fail('VALIDATION_FAILED', 'Invalid resultsVisibility')
    }
    const allowVoteChanges = input.allowVoteChanges ?? true
    if (typeof allowVoteChanges !== 'boolean') fail('VALIDATION_FAILED', 'allowVoteChanges must be a boolean')
    return {
      kind,
      position,
      payload: {
        question: normalizeQuestion(input.question),
        options: texts.map((text, position) => ({id: randomUUID(), position, text})),
        closesAt: closesAt.toISOString(),
        allowVoteChanges,
        resultsVisibility,
      },
    }
  }
  if (kind === 'quiz') {
    const texts = normalizeOptions(input.options)
    const closesAt = parseStickerClosesAt(input.closesAt)
    if (typeof input.correctOptionIndex !== 'number' || !Number.isSafeInteger(input.correctOptionIndex) || input.correctOptionIndex < 0 || input.correctOptionIndex >= texts.length) {
      fail('VALIDATION_FAILED', 'correctOptionIndex must select one of the options')
    }
    const options = texts.map((text, position) => ({id: randomUUID(), position, text}))
    return {
      kind,
      position,
      payload: {
        question: normalizeQuestion(input.question),
        options,
        correctOptionId: options[input.correctOptionIndex]!.id,
        closesAt: closesAt.toISOString(),
      },
    }
  }
  if (kind === 'question') {
    return {kind, position, payload: {prompt: normalizePrompt(input.prompt, 'prompt')}}
  }
  return {kind, position, payload: {prompt: normalizePrompt(input.prompt, 'prompt')}}
}

export function normalizeStickersInput(value: unknown): NormalizedSticker[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail('VALIDATION_FAILED', 'Stickers must be an array')
  if (value.length > STICKERS_MAX_PER_ITEM) fail('VALIDATION_FAILED', `A story holds at most ${STICKERS_MAX_PER_ITEM} stickers`)
  const stickers = value.map(normalizeStickerInput)
  const kinds = new Set(stickers.map(sticker => sticker.kind))
  if (kinds.size !== stickers.length) fail('VALIDATION_FAILED', 'A story holds at most one sticker of each kind')
  return stickers
}

type StickerRow = {
  sticker_id: string
  item_id: string
  kind: StoryStickerKind
  position: unknown
  payload: unknown
  created_at: Date
  updated_at: Date
}

function parseStoredPosition(value: unknown): StoryStickerPosition {
  const position = value as {x?: unknown; y?: unknown} | null
  if (position && typeof position.x === 'number' && typeof position.y === 'number') return {x: position.x, y: position.y}
  return {x: 0.5, y: 0.5}
}

function parseStoredOptions(payload: Record<string, unknown>): StickerOption[] {
  const options = payload.options
  if (!Array.isArray(options)) return []
  return options.flatMap(option => {
    if (typeof option !== 'object' || option === null) return []
    const row = option as Record<string, unknown>
    if (typeof row.id !== 'string' || typeof row.position !== 'number' || typeof row.text !== 'string') return []
    return [{id: row.id, position: row.position, text: row.text}]
  })
}

export class StoryStickerService {
  constructor(
    private readonly db: ModulaDb,
    private readonly stories: StoryService,
  ) {}

  /** A live, ready item the owner is editing, inside the 15-minute window. */
  private async editableItem(ownerActorId: string, itemId: string) {
    const item = await this.db.selectFrom('greenfield_story_items as i')
      .innerJoin('greenfield_story_groups as g', 'g.group_id', 'i.group_id')
      .select(['i.item_id', 'i.group_id', 'i.status', 'i.created_at', 'g.owner_actor_id', 'g.expires_at', 'g.deleted_at'])
      .where('i.item_id', '=', itemId)
      .where('i.deleted_at', 'is', null)
      .where('i.created_at', '>', storyItemLiveCutoff())
      .executeTakeFirst()
    if (!item || item.deleted_at || item.expires_at <= new Date() || item.status !== 'ready') {
      fail('NOT_FOUND', 'Story item not found')
    }
    // Never confirm that someone else's item exists.
    if (item.owner_actor_id !== ownerActorId) fail('NOT_FOUND', 'Story item not found')
    assertWithinEditWindow(item.created_at)
    return item
  }

  /** A live, ready item any viewer of the story can interact with. */
  private async interactableItem(actorId: string, itemId: string) {
    const item = await this.db.selectFrom('greenfield_story_items as i')
      .innerJoin('greenfield_story_groups as g', 'g.group_id', 'i.group_id')
      .select(['i.item_id', 'i.group_id', 'i.status', 'g.owner_actor_id', 'g.visibility', 'g.expires_at', 'g.deleted_at'])
      .where('i.item_id', '=', itemId)
      .where('i.deleted_at', 'is', null)
      .where('i.created_at', '>', storyItemLiveCutoff())
      .executeTakeFirst()
    if (!item || item.deleted_at || item.expires_at <= new Date() || item.status !== 'ready') {
      fail('NOT_FOUND', 'Story item not found')
    }
    if (!(await this.stories.canViewGroup(actorId, item.owner_actor_id, item.visibility))) {
      fail('NOT_FOUND', 'Story item not found')
    }
    return item
  }

  private async loadSticker(itemId: string, stickerId: string) {
    const row = await this.db.selectFrom('greenfield_story_stickers')
      .selectAll()
      .where('sticker_id', '=', stickerId)
      .where('item_id', '=', itemId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Story sticker not found')
    return row
  }

  async addSticker(ownerActorId: string, itemId: string, input: unknown): Promise<StoryStickerDto> {
    const sticker = normalizeStickerInput(input)
    const item = await this.editableItem(ownerActorId, itemId)
    const existing = await this.db.selectFrom('greenfield_story_stickers')
      .select('sticker_id')
      .where('item_id', '=', itemId)
      .where('kind', '=', sticker.kind)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (existing) fail('CONFLICT', 'This story already has a sticker of this kind')
    const count = await this.db.selectFrom('greenfield_story_stickers')
      .select(eb => eb.fn.countAll<number>().as('count'))
      .where('item_id', '=', itemId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (Number(count?.count ?? 0) >= STICKERS_MAX_PER_ITEM) fail('CONFLICT', 'Story sticker limit reached')
    const stickerId = randomUUID()
    const now = new Date()
    await this.db.insertInto('greenfield_story_stickers').values({
      sticker_id: stickerId,
      item_id: itemId,
      kind: sticker.kind,
      position: sticker.position,
      payload: sticker.payload,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    }).execute()
    const dtos = await this.loadForItems([itemId], ownerActorId, item.owner_actor_id)
    return dtos.get(itemId)?.find(dto => dto.stickerId === stickerId) ?? fail('NOT_FOUND', 'Story sticker not found')
  }

  async removeSticker(ownerActorId: string, itemId: string, stickerId: string): Promise<{removed: boolean}> {
    await this.editableItem(ownerActorId, itemId)
    await this.loadSticker(itemId, stickerId)
    const result = await this.db.updateTable('greenfield_story_stickers')
      .set({deleted_at: new Date(), updated_at: new Date()})
      .where('sticker_id', '=', stickerId)
      .where('item_id', '=', itemId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return {removed: Number(result.numUpdatedRows) > 0}
  }

  async respond(
    actorId: string,
    itemId: string,
    stickerId: string,
    input: {optionId?: unknown; text?: unknown},
  ): Promise<StoryStickerDto> {
    const item = await this.interactableItem(actorId, itemId)
    const row = await this.loadSticker(itemId, stickerId)
    if (item.owner_actor_id === actorId) {
      fail('VALIDATION_FAILED', 'You cannot respond to your own story sticker', 'own-story')
    }
    const payload = (row.payload ?? {}) as Record<string, unknown>
    const kind = row.kind
    const now = new Date()
    let responseId: string = randomUUID()
    let notifyOwner = false
    if (kind === 'poll' || kind === 'quiz') {
      const options = parseStoredOptions(payload)
      const optionId = input.optionId
      if (typeof optionId !== 'string' || !options.some(option => option.id === optionId)) {
        fail('VALIDATION_FAILED', 'Sticker option is invalid')
      }
      if (Object.keys(input).some(key => key !== 'optionId')) fail('VALIDATION_FAILED', 'Invalid sticker response')
      const closesAt = new Date(typeof payload.closesAt === 'string' ? payload.closesAt : '')
      if (Number.isNaN(closesAt.getTime()) || closesAt <= now) fail('CONFLICT', 'This sticker is closed')
      await this.db.transaction().execute(async trx => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`story-sticker-vote:${stickerId}:${actorId}`}, 0))`.execute(trx)
        const existing = await trx.selectFrom('greenfield_story_sticker_responses')
          .select(['response_id'])
          .where('sticker_id', '=', stickerId)
          .where('actor_id', '=', actorId)
          .executeTakeFirst()
        if (existing?.response_id && kind === 'poll' && payload.allowVoteChanges === false) {
          fail('CONFLICT', 'This poll does not allow vote changes')
        }
        if (existing?.response_id && kind === 'quiz') {
          fail('CONFLICT', 'Quiz answers cannot be changed')
        }
        if (existing?.response_id) {
          responseId = existing.response_id
          await trx.updateTable('greenfield_story_sticker_responses')
            .set({option_id: optionId, text: null, updated_at: now})
            .where('response_id', '=', responseId)
            .execute()
        } else {
          await trx.insertInto('greenfield_story_sticker_responses').values({
            response_id: responseId, sticker_id: stickerId, actor_id: actorId,
            option_id: optionId, text: null, created_at: now, updated_at: now,
          }).execute()
        }
      })
    } else {
      if (Object.keys(input).some(key => key !== 'text')) fail('VALIDATION_FAILED', 'Invalid sticker response')
      const text = input.text
      if (typeof text !== 'string') fail('VALIDATION_FAILED', 'Sticker response text is required')
      const normalized = text.normalize('NFKC').trim()
      if (!normalized || normalized.length > 500) fail('VALIDATION_FAILED', 'Sticker response must contain 1-500 characters')
      notifyOwner = true
      await this.db.transaction().execute(async trx => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`story-sticker-vote:${stickerId}:${actorId}`}, 0))`.execute(trx)
        const existing = await trx.selectFrom('greenfield_story_sticker_responses')
          .select(['response_id'])
          .where('sticker_id', '=', stickerId)
          .where('actor_id', '=', actorId)
          .executeTakeFirst()
        if (existing?.response_id) {
          responseId = existing.response_id
          await trx.updateTable('greenfield_story_sticker_responses')
            .set({option_id: null, text: normalized, updated_at: now})
            .where('response_id', '=', responseId)
            .execute()
        } else {
          await trx.insertInto('greenfield_story_sticker_responses').values({
            response_id: responseId, sticker_id: stickerId, actor_id: actorId,
            option_id: null, text: normalized, created_at: now, updated_at: now,
          }).execute()
        }
        if (notifyOwner) {
          await new OutboxRepository(trx).enqueue(trx, {
            eventType: 'notification.create',
            aggregateType: 'story-sticker',
            aggregateId: stickerId,
            payload: {
              type: 'reply',
              actorId,
              recipientActorId: item.owner_actor_id,
              resourceType: 'story',
              resourceId: itemId,
              dedupeKey: `story-sticker-response:${responseId}`,
              deliveryMode: 'idempotent',
              body: kind === 'question' ? 'answered your story question' : 'joined your Add Yours chain',
            },
          })
        }
      })
    }
    const dtos = await this.loadForItems([itemId], actorId, item.owner_actor_id)
    return dtos.get(itemId)?.find(dto => dto.stickerId === stickerId) ?? fail('NOT_FOUND', 'Story sticker not found')
  }

  /** Owner-only text responses (question / Add Yours), newest first. */
  async listResponses(ownerActorId: string, itemId: string, stickerId: string): Promise<{items: StoryStickerResponseDto[]}> {
    const item = await this.db.selectFrom('greenfield_story_items as i')
      .innerJoin('greenfield_story_groups as g', 'g.group_id', 'i.group_id')
      .select(['i.item_id', 'g.owner_actor_id'])
      .where('i.item_id', '=', itemId)
      .where('i.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!item || item.owner_actor_id !== ownerActorId) fail('NOT_FOUND', 'Story item not found')
    const row = await this.loadSticker(itemId, stickerId)
    if (row.kind !== 'question' && row.kind !== 'addYours') {
      fail('VALIDATION_FAILED', 'Only question and Add Yours stickers have text responses')
    }
    const rows = await this.db.selectFrom('greenfield_story_sticker_responses')
      .selectAll()
      .where('sticker_id', '=', stickerId)
      .orderBy('created_at', 'desc')
      .orderBy('response_id', 'desc')
      .limit(100)
      .execute()
    const people = new Map<string, {profileId: string; handle: string; displayName: string; avatarUrl: string | null}>()
    if (rows.length) {
      const profiles = await this.db.selectFrom('profiles')
        .select(['actor_id', 'id', 'handle', 'display_name', 'avatar_url'])
        .where('actor_id', 'in', [...new Set(rows.map(r => r.actor_id))])
        .where('deleted_at', 'is', null)
        .execute()
      for (const profile of profiles) {
        people.set(profile.actor_id, {profileId: profile.id, handle: profile.handle, displayName: profile.display_name, avatarUrl: profile.avatar_url})
      }
    }
    return {
      items: rows.flatMap(r => {
        const person = people.get(r.actor_id)
        if (!person) return []
        return [{
          responseId: r.response_id,
          stickerId: r.sticker_id,
          actorId: r.actor_id,
          profileId: person.profileId,
          handle: person.handle,
          displayName: person.displayName,
          avatarUrl: person.avatarUrl,
          optionId: r.option_id,
          text: r.text,
          createdAt: r.created_at.toISOString(),
          updatedAt: r.updated_at.toISOString(),
        }]
      }),
    }
  }

  /** The public Add Yours chain: anyone who can view the story sees the entries. */
  async listPublicResponses(actorId: string | null, itemId: string, stickerId: string): Promise<{items: StoryStickerResponseDto[]}> {
    const item = await this.db.selectFrom('greenfield_story_items as i')
      .innerJoin('greenfield_story_groups as g', 'g.group_id', 'i.group_id')
      .select(['i.item_id', 'i.status', 'g.owner_actor_id', 'g.visibility', 'g.expires_at', 'g.deleted_at'])
      .where('i.item_id', '=', itemId)
      .where('i.deleted_at', 'is', null)
      .where('i.created_at', '>', storyItemLiveCutoff())
      .executeTakeFirst()
    if (!item || item.deleted_at || item.expires_at <= new Date() || item.status !== 'ready') {
      fail('NOT_FOUND', 'Story item not found')
    }
    if (!(await this.stories.canViewGroup(actorId, item.owner_actor_id, item.visibility))) {
      fail('NOT_FOUND', 'Story item not found')
    }
    const row = await this.loadSticker(itemId, stickerId)
    if (row.kind !== 'addYours') fail('VALIDATION_FAILED', 'Only Add Yours stickers have a public chain')
    return this.listResponses(item.owner_actor_id, itemId, stickerId)
  }

  async deleteResponse(ownerActorId: string, itemId: string, stickerId: string, responseId: string): Promise<{removed: boolean}> {
    const item = await this.db.selectFrom('greenfield_story_items as i')
      .innerJoin('greenfield_story_groups as g', 'g.group_id', 'i.group_id')
      .select(['i.item_id', 'g.owner_actor_id'])
      .where('i.item_id', '=', itemId)
      .where('i.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!item || item.owner_actor_id !== ownerActorId) fail('NOT_FOUND', 'Story item not found')
    await this.loadSticker(itemId, stickerId)
    const result = await this.db.deleteFrom('greenfield_story_sticker_responses')
      .where('response_id', '=', responseId)
      .where('sticker_id', '=', stickerId)
      .executeTakeFirst()
    return {removed: Number(result.numDeletedRows) > 0}
  }

  /**
   * Viewer-aware sticker DTOs for a set of items the caller has already
   * checked the viewer may see. Counts are hidden per the sticker's
   * results-visibility rules; the owner always sees them.
   */
  async loadForItems(itemIds: string[], viewerActorId: string | null, ownerActorId: string): Promise<Map<string, StoryStickerDto[]>> {
    const byItem = new Map<string, StoryStickerDto[]>()
    if (itemIds.length === 0) return byItem
    const rows = (await this.db.selectFrom('greenfield_story_stickers')
      .selectAll()
      .where('item_id', 'in', itemIds)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .execute()) as unknown as StickerRow[]
    if (rows.length === 0) return byItem
    const stickerIds = rows.map(row => row.sticker_id)
    const [counts, viewerResponses] = await Promise.all([
      this.db.selectFrom('greenfield_story_sticker_responses')
        .select(['sticker_id', 'option_id', sql<number>`count(*)::int`.as('count')])
        .where('sticker_id', 'in', stickerIds)
        .where('option_id', 'is not', null)
        .groupBy(['sticker_id', 'option_id'])
        .execute(),
      viewerActorId
        ? this.db.selectFrom('greenfield_story_sticker_responses')
            .select(['sticker_id', 'option_id'])
            .where('sticker_id', 'in', stickerIds)
            .where('actor_id', '=', viewerActorId)
            .execute()
        : Promise.resolve([] as Array<{sticker_id: string; option_id: string | null}>),
    ])
    const totals = new Map<string, number>()
    const byOption = new Map<string, number>()
    for (const count of counts) {
      byOption.set(`${count.sticker_id}:${count.option_id}`, count.count)
      totals.set(count.sticker_id, (totals.get(count.sticker_id) ?? 0) + count.count)
    }
    const viewerOption = new Map(viewerResponses.map(row => [row.sticker_id, row.option_id]))
    const textCounts = new Map<string, number>()
    if (stickerIds.length) {
      const textRows = await this.db.selectFrom('greenfield_story_sticker_responses')
        .select(['sticker_id', sql<number>`count(*)::int`.as('count')])
        .where('sticker_id', 'in', stickerIds)
        .where('text', 'is not', null)
        .groupBy('sticker_id')
        .execute()
      for (const row of textRows) textCounts.set(row.sticker_id, row.count)
    }
    const isOwner = viewerActorId !== null && viewerActorId === ownerActorId
    const now = new Date()
    for (const row of rows) {
      const payload = (row.payload ?? {}) as Record<string, unknown>
      const options = parseStoredOptions(payload)
      const viewerOptionId = viewerOption.get(row.sticker_id) ?? null
      const closed = typeof payload.closesAt === 'string' ? new Date(payload.closesAt) <= now : false
      let dtoPayload: StoryStickerDtoPayload
      if (row.kind === 'poll') {
        const resultsVisibility = payload.resultsVisibility === 'always' || payload.resultsVisibility === 'afterClose'
          ? payload.resultsVisibility
          : 'afterVote'
        const resultsVisible = isOwner
          || resultsVisibility === 'always'
          || (resultsVisibility === 'afterVote' && viewerOptionId !== null)
          || (resultsVisibility === 'afterClose' && closed)
        dtoPayload = {
          question: typeof payload.question === 'string' ? payload.question : null,
          options: options.map(option => ({
            ...option,
            voteCount: resultsVisible ? (byOption.get(`${row.sticker_id}:${option.id}`) ?? 0) : null,
          })),
          closesAt: typeof payload.closesAt === 'string' ? payload.closesAt : '',
          allowVoteChanges: payload.allowVoteChanges !== false,
          resultsVisibility,
          closed,
          viewerOptionId,
          totalVotes: resultsVisible ? (totals.get(row.sticker_id) ?? 0) : null,
        }
      } else if (row.kind === 'quiz') {
        const answered = viewerOptionId !== null
        const resultsVisible = isOwner || answered || closed
        const quizPayload: QuizStickerDtoPayload = {
          question: typeof payload.question === 'string' ? payload.question : null,
          options: options.map(option => ({
            ...option,
            voteCount: resultsVisible ? (byOption.get(`${row.sticker_id}:${option.id}`) ?? 0) : null,
          })),
          correctOptionId: isOwner || answered || closed
            ? (typeof payload.correctOptionId === 'string' ? payload.correctOptionId : null)
            : null,
          closesAt: typeof payload.closesAt === 'string' ? payload.closesAt : '',
          closed,
          viewerOptionId,
          totalVotes: resultsVisible ? (totals.get(row.sticker_id) ?? 0) : null,
        }
        dtoPayload = quizPayload
      } else if (row.kind === 'question') {
        dtoPayload = {
          prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
          responseCount: isOwner ? (textCounts.get(row.sticker_id) ?? 0) : 0,
        }
      } else {
        dtoPayload = {
          prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
          responseCount: textCounts.get(row.sticker_id) ?? 0,
        }
      }
      const list = byItem.get(row.item_id) ?? []
      list.push({
        stickerId: row.sticker_id,
        itemId: row.item_id,
        kind: row.kind,
        position: parseStoredPosition(row.position),
        payload: dtoPayload,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      })
      byItem.set(row.item_id, list)
    }
    return byItem
  }
}
