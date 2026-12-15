import {randomUUID} from 'node:crypto'
import type {
  ReelRemixDto,
  ReelRemixSettingsDto,
  ReelRetentionDto,
  ReelSeriesDto,
  ReelTemplateDto,
  ReelTrialDto,
  ReelViewDto,
} from '@modula/api-contracts'
import {sql, type Transaction} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {GreenfieldEventBus} from '../../events/index.js'
import {AuditRepository} from '../audit/repository.js'
import {DiscoveryRepository} from '../discovery/repository.js'
import {PostRepository} from '../posts/repository.js'
import type {PostWriteContext} from '../posts/writes.js'

type DbTransaction = Transaction<Database>
type RemixRow = Database['greenfield_reel_remixes']
type SeriesRow = Database['greenfield_reel_series']
type TemplateRow = Database['greenfield_reel_templates']
type TrialRow = Database['greenfield_reel_trials']

/**
 * P7 Reels completion (migration 145). A Reel is a public video post
 * (DiscoveryRepository); this service is the completion layer on top:
 *
 * * Remixes — Duet (side-by-side / react), Stitch (a clip window of the
 *   source), Remix (full reuse). A remix reel links one source; the
 *   source creator can opt out per kind (reel settings, default allowed).
 * * Series — a creator groups their own reels into an ordered episodic
 *   hub (YT Shorts Series model).
 * * Templates — reusable clip-timing templates (1-10 clips, 500ms-60s
 *   each, at most 20 minutes total; IG Reels model). Timings are the
 *   template's identity and are immutable after creation.
 * * Trial Reels — a reel published to non-followers only first (IG Trial
 *   Reels model). While a trial is active the API hides the reel from
 *   viewers who follow its author (DiscoveryRepository); the author
 *   promotes it (goes wide) or discards it. The reel itself is never
 *   deleted by a trial ending.
 * * Retention — per-view watch events behind views / unique viewers /
 *   average watch / completion rate / retention curve. View events are
 *   account-private analytics, never replicated, never in the outbox.
 *
 * Replay-as-Reel is a P1 LIVE concern, not built here: when P1 publishes
 * a live replay as a reel it sets ReelItemDto.source 'live-replay' and
 * replayOfLiveStreamId; this service owns no live tables.
 */
export type ReelRequestContext = PostWriteContext & {accountId?: string | null}

const MAX_SERIES_PER_OWNER = 50
const MAX_SERIES_ITEMS = 100
const MAX_TEMPLATE_CLIPS = 10
const MIN_CLIP_MS = 500
const MAX_CLIP_MS = 60_000
const MAX_REEL_MS = 20 * 60 * 1000
const TRIAL_MIN_HOURS = 1
const TRIAL_MAX_HOURS = 72
const TRIAL_DEFAULT_HOURS = 24
const RETENTION_EVENT_CAP = 10_000
const ASPECT_RATIOS = ['9:16', '16:9', '1:1', '4:5'] as const

export class ReelCompletionService {
  private readonly posts: PostRepository
  private readonly discovery: DiscoveryRepository

  constructor(
    private readonly db: ModulaDb,
    config: AppConfig,
  ) {
    this.posts = new PostRepository(db, config.publicApiUrl)
    this.discovery = new DiscoveryRepository(db, config.publicApiUrl)
  }

  // -- Remix settings -------------------------------------------------------

  async getRemixSettings(reelId: string, viewerActorId: string | null): Promise<ReelRemixSettingsDto> {
    await this.loadReel(reelId, viewerActorId)
    const row = await this.db.selectFrom('greenfield_reel_settings').selectAll()
      .where('reel_id', '=', reelId).executeTakeFirst()
    return {
      reelId,
      allowDuet: row?.allow_duet ?? true,
      allowStitch: row?.allow_stitch ?? true,
      allowRemix: row?.allow_remix ?? true,
      updatedAt: row?.updated_at.toISOString() ?? null,
    }
  }

  async updateRemixSettings(
    actorId: string,
    reelId: string,
    input: {allowDuet?: boolean, allowStitch?: boolean, allowRemix?: boolean},
  ): Promise<ReelRemixSettingsDto> {
    await this.requireOwnedReel(actorId, reelId)
    // Partial PATCH: a flag the caller did not send keeps its stored value
    // (same pattern as updateTemplate); only a flag present in the body changes.
    const existing = await this.db.selectFrom('greenfield_reel_settings').selectAll()
      .where('reel_id', '=', reelId).executeTakeFirst()
    const allowDuet = requireBoolean(input.allowDuet, 'allowDuet', existing?.allow_duet ?? true)
    const allowStitch = requireBoolean(input.allowStitch, 'allowStitch', existing?.allow_stitch ?? true)
    const allowRemix = requireBoolean(input.allowRemix, 'allowRemix', existing?.allow_remix ?? true)
    const now = new Date()
    await this.db.insertInto('greenfield_reel_settings').values({
      reel_id: reelId, allow_duet: allowDuet, allow_stitch: allowStitch,
      allow_remix: allowRemix, updated_by_actor_id: actorId, updated_at: now,
    }).onConflict(oc => oc.column('reel_id').doUpdateSet({
      allow_duet: allowDuet, allow_stitch: allowStitch, allow_remix: allowRemix,
      updated_by_actor_id: actorId, updated_at: now,
    })).execute()
    return {reelId, allowDuet, allowStitch, allowRemix, updatedAt: now.toISOString()}
  }

  // -- Remixes --------------------------------------------------------------

  async createRemix(
    actorId: string,
    sourceReelId: string,
    input: {reelId: string, kind: string, layout?: string | null, clipStartMs?: number | null, clipEndMs?: number | null},
    context: ReelRequestContext = {},
  ): Promise<ReelRemixDto> {
    const kind = input.kind
    if (kind !== 'duet' && kind !== 'stitch' && kind !== 'remix') {
      throw domainError('VALIDATION_FAILED', 'kind must be duet, stitch or remix')
    }
    const layout = input.layout ?? (kind === 'duet' ? 'side-by-side' : 'full')
    if (layout !== 'side-by-side' && layout !== 'react' && layout !== 'full') {
      throw domainError('VALIDATION_FAILED', 'layout must be side-by-side, react or full')
    }
    if (kind === 'duet' && layout !== 'side-by-side' && layout !== 'react') {
      throw domainError('VALIDATION_FAILED', 'duet layout must be side-by-side or react')
    }
    if (kind !== 'duet' && layout !== 'full') {
      throw domainError('VALIDATION_FAILED', 'stitch and remix use the full layout')
    }
    let clipStartMs: number | null = null
    let clipEndMs: number | null = null
    if (kind === 'stitch') {
      if (typeof input.clipStartMs !== 'number' || typeof input.clipEndMs !== 'number') {
        throw domainError('VALIDATION_FAILED', 'stitch requires clipStartMs and clipEndMs')
      }
      clipStartMs = input.clipStartMs
      clipEndMs = input.clipEndMs
      if (!Number.isInteger(clipStartMs) || !Number.isInteger(clipEndMs) || clipStartMs < 0 || clipEndMs <= clipStartMs) {
        throw domainError('VALIDATION_FAILED', 'stitch clip window must satisfy 0 <= clipStartMs < clipEndMs')
      }
      if (clipEndMs - clipStartMs < 1000) throw domainError('VALIDATION_FAILED', 'stitch clips must be at least 1 second')
      if (clipEndMs > MAX_REEL_MS) throw domainError('VALIDATION_FAILED', 'stitch clips must end within 20 minutes')
    } else if (input.clipStartMs != null || input.clipEndMs != null) {
      throw domainError('VALIDATION_FAILED', 'only stitch takes a clip window')
    }
    if (typeof input.reelId !== 'string' || input.reelId.length === 0) {
      throw domainError('VALIDATION_FAILED', 'reelId is required')
    }
    if (input.reelId === sourceReelId) {
      throw domainError('VALIDATION_FAILED', 'a reel cannot remix itself')
    }
    await this.loadReel(sourceReelId, actorId)
    if (kind === 'stitch') await this.assertClipFitsSource(sourceReelId, clipEndMs!)
    const settings = await this.getRemixSettings(sourceReelId, actorId)
    const allowed = kind === 'duet' ? settings.allowDuet : kind === 'stitch' ? settings.allowStitch : settings.allowRemix
    if (!allowed) throw domainError('FORBIDDEN', `The creator does not allow ${kind} on this reel`)
    const remixReel = await this.loadReel(input.reelId, actorId)
    if (await this.postAuthorActorId(input.reelId) !== actorId) {
      throw domainError('FORBIDDEN', 'Only your own reels can be linked as a remix')
    }
    const existing = await this.db.selectFrom('greenfield_reel_remixes').select('id')
      .where('remix_reel_id', '=', input.reelId).where('deleted_at', 'is', null).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'This reel is already a remix')
    const id = randomUUID()
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_reel_remixes').values({
        id, source_reel_id: sourceReelId, remix_reel_id: input.reelId, kind, layout,
        clip_start_ms: clipStartMs, clip_end_ms: clipEndMs,
        created_by_actor_id: actorId, created_at: now, deleted_at: null,
      }).execute()
      await new AuditRepository(trx).append('reel.remix-created', {kind, layout}, {
        type: 'reelRemix', id, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.remix-created', aggregateType: 'reelRemix', aggregateId: id,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {sourceReelId, remixReelId: input.reelId, kind, layout}, context,
      })
    })
    const row = await this.db.selectFrom('greenfield_reel_remixes').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    return this.remixDto(row, remixReel)
  }

  async listRemixes(sourceReelId: string, viewerActorId: string | null): Promise<ReelRemixDto[]> {
    await this.loadReel(sourceReelId, viewerActorId)
    const rows = await this.db.selectFrom('greenfield_reel_remixes').selectAll()
      .where('source_reel_id', '=', sourceReelId).where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc').execute()
    const out: ReelRemixDto[] = []
    for (const row of rows) {
      const reel = await this.discovery.getReel(row.remix_reel_id, viewerActorId)
      // Find 427: a remix that is no longer a visible public reel is not
      // listed at all - its id and clip window are not leaked either.
      if (reel) out.push(this.remixDto(row, reel))
    }
    return out
  }

  /**
   * Find 427: a stitch window must fit the source video the server
   * actually probed, not merely a 20-minute ceiling. Exactly one ready
   * video is required, because with several the window would not say
   * which one it reuses. An unprobed duration fails closed: the upload
   * probe and the video-metadata backfill own that number, and inventing
   * one here would let a clip claim footage that may not exist.
   */
  private async assertClipFitsSource(sourceReelId: string, clipEndMs: number): Promise<void> {
    const videos = await this.db.selectFrom('post_content as c')
      .innerJoin('attachments as a', 'a.attachment_id', 'c.attachment_id')
      .select(['a.duration_seconds as duration_seconds'])
      .where('c.post_id', '=', sourceReelId).where('c.content_type', '=', 'video')
      .where('a.status', '=', 'ready').execute()
    if (videos.length !== 1) {
      throw domainError('VALIDATION_FAILED', 'stitch needs a source with exactly one ready video')
    }
    const duration = videos[0]!.duration_seconds
    if (duration === null || !Number.isFinite(duration) || duration <= 0) {
      throw domainError('CONFLICT', 'The source video duration is not known yet, so a clip window cannot be checked')
    }
    if (clipEndMs > Math.round(duration * 1000)) {
      throw domainError('VALIDATION_FAILED', 'stitch clip ends after the source video ends')
    }
  }

  async deleteRemix(actorId: string, sourceReelId: string, remixId: string): Promise<void> {
    const row = await this.db.selectFrom('greenfield_reel_remixes').selectAll()
      .where('id', '=', remixId).where('source_reel_id', '=', sourceReelId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'Remix not found')
    const sourceAuthor = await this.postAuthorActorId(sourceReelId)
    if (row.created_by_actor_id !== actorId && sourceAuthor !== actorId) {
      throw domainError('FORBIDDEN', 'Only the remix creator or the source author can remove a remix')
    }
    await this.db.updateTable('greenfield_reel_remixes').set({deleted_at: new Date()})
      .where('id', '=', remixId).execute()
  }

  // -- Series ---------------------------------------------------------------

  async createSeries(
    actorId: string,
    input: {title: string, description?: string | null},
    context: ReelRequestContext = {},
  ): Promise<ReelSeriesDto> {
    const title = normalizeTitle(input.title)
    const description = normalizeDescription(input.description)
    const count = await this.db.selectFrom('greenfield_reel_series')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null).executeTakeFirstOrThrow()
    if (count.count >= MAX_SERIES_PER_OWNER) {
      throw domainError('CONFLICT', `Series are limited to ${MAX_SERIES_PER_OWNER} per creator`)
    }
    const id = randomUUID()
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_reel_series').values({
        id, owner_actor_id: actorId, title, description, created_at: now, updated_at: now, deleted_at: null,
      }).execute()
      await new AuditRepository(trx).append('reel.series-created', {title}, {
        type: 'reelSeries', id, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.series-created', aggregateType: 'reelSeries', aggregateId: id,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {seriesId: id, title}, context,
      })
    })
    return this.seriesDto((await this.loadSeriesRow(id))!, [], [])
  }

  async getSeries(seriesId: string, viewerActorId: string | null): Promise<ReelSeriesDto> {
    const row = await this.loadSeriesRow(seriesId)
    if (!row) throw domainError('NOT_FOUND', 'Series not found')
    return this.hydrateSeries(row, viewerActorId)
  }

  async listMySeries(actorId: string): Promise<ReelSeriesDto[]> {
    const rows = await this.db.selectFrom('greenfield_reel_series').selectAll()
      .where('owner_actor_id', '=', actorId).where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc').execute()
    const out: ReelSeriesDto[] = []
    for (const row of rows) out.push(await this.hydrateSeries(row, actorId))
    return out
  }

  async updateSeries(
    actorId: string,
    seriesId: string,
    input: {title?: string | null, description?: string | null, reelIds?: string[] | null},
    context: ReelRequestContext = {},
  ): Promise<ReelSeriesDto> {
    const row = await this.requireOwnedSeries(actorId, seriesId)
    const title = input.title == null ? row.title : normalizeTitle(input.title)
    const description = input.description === undefined ? row.description : normalizeDescription(input.description)
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      if (input.reelIds != null) {
        const reelIds = await this.validateOwnedReels(actorId, input.reelIds)
        await trx.deleteFrom('greenfield_reel_series_items').where('series_id', '=', seriesId).execute()
        if (reelIds.length > 0) {
          await trx.insertInto('greenfield_reel_series_items').values(reelIds.map((reelId, position) => ({
            series_id: seriesId, reel_id: reelId, position, added_at: now,
          }))).execute()
        }
      }
      await trx.updateTable('greenfield_reel_series')
        .set({title, description, updated_at: now}).where('id', '=', seriesId).execute()
      await new AuditRepository(trx).append('reel.series-updated', {title}, {
        type: 'reelSeries', id: seriesId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.series-updated', aggregateType: 'reelSeries', aggregateId: seriesId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {seriesId, title}, context,
      })
    })
    return this.getSeries(seriesId, actorId)
  }

  async deleteSeries(actorId: string, seriesId: string): Promise<void> {
    await this.requireOwnedSeries(actorId, seriesId)
    await this.db.updateTable('greenfield_reel_series').set({deleted_at: new Date(), updated_at: new Date()})
      .where('id', '=', seriesId).execute()
  }

  async addSeriesItem(
    actorId: string,
    seriesId: string,
    input: {reelId: string, position?: number | null},
    context: ReelRequestContext = {},
  ): Promise<ReelSeriesDto> {
    await this.requireOwnedSeries(actorId, seriesId)
    await this.validateOwnedReels(actorId, [input.reelId])
    const existing = await this.db.selectFrom('greenfield_reel_series_items').select('reel_id')
      .where('series_id', '=', seriesId).where('reel_id', '=', input.reelId).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'This reel is already in the series')
    const count = await this.db.selectFrom('greenfield_reel_series_items')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('series_id', '=', seriesId).executeTakeFirstOrThrow()
    if (count.count >= MAX_SERIES_ITEMS) {
      throw domainError('CONFLICT', `Series are limited to ${MAX_SERIES_ITEMS} episodes`)
    }
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      let position = input.position ?? null
      if (position != null) {
        if (!Number.isInteger(position) || position < 0) throw domainError('VALIDATION_FAILED', 'position must be a non-negative integer')
        if (position > count.count) position = count.count
        await trx.updateTable('greenfield_reel_series_items')
          .set({position: sql`position + 1`})
          .where('series_id', '=', seriesId).where('position', '>=', position).execute()
      } else {
        position = count.count
      }
      await trx.insertInto('greenfield_reel_series_items').values({
        series_id: seriesId, reel_id: input.reelId, position, added_at: now,
      }).execute()
      await trx.updateTable('greenfield_reel_series').set({updated_at: now}).where('id', '=', seriesId).execute()
      await new AuditRepository(trx).append('reel.series-updated', {reelId: input.reelId}, {
        type: 'reelSeries', id: seriesId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.series-updated', aggregateType: 'reelSeries', aggregateId: seriesId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {seriesId, reelId: input.reelId}, context,
      })
    })
    return this.getSeries(seriesId, actorId)
  }

  async removeSeriesItem(actorId: string, seriesId: string, reelId: string): Promise<ReelSeriesDto> {
    await this.requireOwnedSeries(actorId, seriesId)
    const existing = await this.db.selectFrom('greenfield_reel_series_items').select('reel_id')
      .where('series_id', '=', seriesId).where('reel_id', '=', reelId).executeTakeFirst()
    if (!existing) throw domainError('NOT_FOUND', 'Reel is not in this series')
    await this.db.transaction().execute(async trx => {
      await trx.deleteFrom('greenfield_reel_series_items')
        .where('series_id', '=', seriesId).where('reel_id', '=', reelId).execute()
      const remaining = await trx.selectFrom('greenfield_reel_series_items').select(['reel_id'])
        .where('series_id', '=', seriesId).orderBy('position', 'asc').execute()
      for (let index = 0; index < remaining.length; index += 1) {
        await trx.updateTable('greenfield_reel_series_items').set({position: index})
          .where('series_id', '=', seriesId).where('reel_id', '=', remaining[index]!.reel_id).execute()
      }
      await trx.updateTable('greenfield_reel_series').set({updated_at: new Date()}).where('id', '=', seriesId).execute()
    })
    return this.getSeries(seriesId, actorId)
  }

  // -- Templates ------------------------------------------------------------

  async createTemplate(
    actorId: string,
    input: {title: string, description?: string | null, clipCount: number, clipDurationsMs: number[], aspectRatio?: string | null, isPublic?: boolean},
    context: ReelRequestContext = {},
  ): Promise<ReelTemplateDto> {
    const title = normalizeTitle(input.title)
    const description = normalizeDescription(input.description)
    const durations = normalizeClipDurations(input.clipCount, input.clipDurationsMs)
    const aspectRatio = input.aspectRatio ?? '9:16'
    if (!ASPECT_RATIOS.includes(aspectRatio as (typeof ASPECT_RATIOS)[number])) {
      throw domainError('VALIDATION_FAILED', 'aspectRatio must be 9:16, 16:9, 1:1 or 4:5')
    }
    const id = randomUUID()
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_reel_templates').values({
        id, owner_actor_id: actorId, title, description,
        clip_count: durations.length, clip_durations_ms: durations,
        aspect_ratio: aspectRatio as (typeof ASPECT_RATIOS)[number],
        use_count: 0, is_public: input.isPublic ?? true, created_at: now, updated_at: now, deleted_at: null,
      }).execute()
      await new AuditRepository(trx).append('reel.template-created', {title, clipCount: durations.length}, {
        type: 'reelTemplate', id, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.template-created', aggregateType: 'reelTemplate', aggregateId: id,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {templateId: id, title}, context,
      })
    })
    return this.templateDto((await this.loadTemplateRow(id))!)
  }

  async listTemplates(viewerActorId: string | null, mineOnly: boolean): Promise<ReelTemplateDto[]> {
    if (mineOnly && !viewerActorId) throw domainError('UNAUTHENTICATED', 'Authentication required')
    let query = this.db.selectFrom('greenfield_reel_templates').selectAll()
      .where('deleted_at', 'is', null)
    if (mineOnly) query = query.where('owner_actor_id', '=', viewerActorId!)
    else if (viewerActorId) query = query.where(({eb, or}) => or([eb('is_public', '=', true), eb('owner_actor_id', '=', viewerActorId)]))
    else query = query.where('is_public', '=', true)
    const rows = await query.orderBy('created_at', 'desc').limit(50).execute()
    return rows.map(row => this.templateDto(row))
  }

  async getTemplate(templateId: string, viewerActorId: string | null): Promise<ReelTemplateDto> {
    const row = await this.loadTemplateRow(templateId)
    if (!row) throw domainError('NOT_FOUND', 'Template not found')
    if (!row.is_public && row.owner_actor_id !== viewerActorId) throw domainError('NOT_FOUND', 'Template not found')
    return this.templateDto(row)
  }

  async updateTemplate(
    actorId: string,
    templateId: string,
    input: {title?: string | null, description?: string | null, isPublic?: boolean},
  ): Promise<ReelTemplateDto> {
    const row = await this.requireOwnedTemplate(actorId, templateId)
    const title = input.title == null ? row.title : normalizeTitle(input.title)
    const description = input.description === undefined ? row.description : normalizeDescription(input.description)
    const isPublic = input.isPublic ?? row.is_public
    await this.db.updateTable('greenfield_reel_templates')
      .set({title, description, is_public: isPublic, updated_at: new Date()})
      .where('id', '=', templateId).execute()
    return this.templateDto((await this.loadTemplateRow(templateId))!)
  }

  async deleteTemplate(actorId: string, templateId: string): Promise<void> {
    await this.requireOwnedTemplate(actorId, templateId)
    await this.db.updateTable('greenfield_reel_templates').set({deleted_at: new Date(), updated_at: new Date()})
      .where('id', '=', templateId).execute()
  }

  async useTemplate(
    actorId: string,
    templateId: string,
    context: ReelRequestContext = {},
  ): Promise<ReelTemplateDto> {
    const row = await this.loadTemplateRow(templateId)
    if (!row) throw domainError('NOT_FOUND', 'Template not found')
    if (!row.is_public && row.owner_actor_id !== actorId) throw domainError('NOT_FOUND', 'Template not found')
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_reel_templates')
        .set({use_count: sql`use_count + 1`, updated_at: new Date()})
        .where('id', '=', templateId).execute()
      await new AuditRepository(trx).append('reel.template-used', {templateId}, {
        type: 'reelTemplate', id: templateId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.template-used', aggregateType: 'reelTemplate', aggregateId: templateId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {templateId}, context,
      })
    })
    return this.templateDto((await this.loadTemplateRow(templateId))!)
  }

  // -- Trial Reels ----------------------------------------------------------

  async startTrial(
    actorId: string,
    reelId: string,
    input: {durationHours?: number | null},
    context: ReelRequestContext = {},
  ): Promise<ReelTrialDto> {
    await this.requireOwnedReel(actorId, reelId)
    const hours = input.durationHours ?? TRIAL_DEFAULT_HOURS
    if (!Number.isInteger(hours) || hours < TRIAL_MIN_HOURS || hours > TRIAL_MAX_HOURS) {
      throw domainError('VALIDATION_FAILED', `durationHours must be an integer between ${TRIAL_MIN_HOURS} and ${TRIAL_MAX_HOURS}`)
    }
    const now = new Date()
    const existing = await this.db.selectFrom('greenfield_reel_trials').selectAll()
      .where('reel_id', '=', reelId).executeTakeFirst()
    if (existing?.status === 'trial' && existing.trial_ends_at > now) {
      throw domainError('CONFLICT', 'This reel already has an active trial')
    }
    if (existing?.status === 'promoted') {
      throw domainError('CONFLICT', 'This reel already went wide; it cannot trial again')
    }
    const endsAt = new Date(now.getTime() + hours * 60 * 60 * 1000)
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      if (existing) {
        await trx.updateTable('greenfield_reel_trials')
          .set({status: 'trial', trial_started_at: now, trial_ends_at: endsAt, promoted_at: null, discarded_at: null})
          .where('reel_id', '=', reelId).execute()
      } else {
        await trx.insertInto('greenfield_reel_trials').values({
          reel_id: reelId, author_actor_id: actorId, status: 'trial',
          trial_started_at: now, trial_ends_at: endsAt, promoted_at: null, discarded_at: null,
        }).execute()
      }
      await new AuditRepository(trx).append('reel.trial-started', {durationHours: hours}, {
        type: 'reelTrial', id: reelId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.trial-started', aggregateType: 'reelTrial', aggregateId: reelId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {reelId, durationHours: hours}, context,
      })
    })
    return this.trialDto((await this.loadTrialRow(reelId))!, actorId)
  }

  async listMyTrials(actorId: string): Promise<ReelTrialDto[]> {
    const rows = await this.db.selectFrom('greenfield_reel_trials').selectAll()
      .where('author_actor_id', '=', actorId).orderBy('trial_started_at', 'desc').execute()
    const out: ReelTrialDto[] = []
    for (const row of rows) out.push(await this.trialDto(row, actorId))
    return out
  }

  async promoteTrial(actorId: string, reelId: string, context: ReelRequestContext = {}): Promise<ReelTrialDto> {
    await this.requireOwnedReel(actorId, reelId)
    const row = await this.requireActiveTrial(reelId)
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_reel_trials')
        .set({status: 'promoted', promoted_at: now}).where('reel_id', '=', reelId).execute()
      await new AuditRepository(trx).append('reel.trial-promoted', {}, {
        type: 'reelTrial', id: reelId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.trial-promoted', aggregateType: 'reelTrial', aggregateId: reelId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {reelId}, context,
      })
    })
    return this.trialDto((await this.loadTrialRow(reelId))!, actorId)
  }

  async discardTrial(actorId: string, reelId: string, context: ReelRequestContext = {}): Promise<ReelTrialDto> {
    await this.requireOwnedReel(actorId, reelId)
    await this.requireActiveTrial(reelId)
    const now = new Date()
    const accountId = context.accountId ?? await this.accountIdForActor(actorId)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('greenfield_reel_trials')
        .set({status: 'discarded', discarded_at: now}).where('reel_id', '=', reelId).execute()
      await new AuditRepository(trx).append('reel.trial-discarded', {}, {
        type: 'reelTrial', id: reelId, actorId,
      }, auditContext(context, accountId))
      await this.publish(trx, {
        eventType: 'reel.trial-discarded', aggregateType: 'reelTrial', aggregateId: reelId,
        actorId, accountId, version: 1, visibility: 'public',
        payload: {reelId}, context,
      })
    })
    return this.trialDto((await this.loadTrialRow(reelId))!, actorId)
  }

  // -- Retention ------------------------------------------------------------

  async recordView(
    reelId: string,
    viewerActorId: string | null,
    input: {watchMs: number, durationMs: number},
  ): Promise<ReelViewDto> {
    await this.loadReel(reelId, viewerActorId)
    const {watchMs, durationMs} = input
    if (!Number.isInteger(watchMs) || watchMs < 0) throw domainError('VALIDATION_FAILED', 'watchMs must be a non-negative integer')
    if (!Number.isInteger(durationMs) || durationMs <= 0) throw domainError('VALIDATION_FAILED', 'durationMs must be a positive integer')
    if (watchMs > durationMs) throw domainError('VALIDATION_FAILED', 'watchMs cannot exceed durationMs')
    const now = new Date()
    await this.db.insertInto('greenfield_reel_views').values({
      id: randomUUID(), reel_id: reelId, viewer_actor_id: viewerActorId,
      watch_ms: watchMs, duration_ms: durationMs, completed: watchMs >= durationMs, created_at: now,
    }).execute()
    return {reelId, watchMs, durationMs, completed: watchMs >= durationMs, recordedAt: now.toISOString()}
  }

  async getRetention(actorId: string, reelId: string): Promise<ReelRetentionDto> {
    await this.requireOwnedReel(actorId, reelId)
    return this.retentionFor(reelId)
  }

  // -- Internals ------------------------------------------------------------

  private async loadReel(reelId: string, viewerActorId: string | null) {
    const reel = await this.discovery.getReel(reelId, viewerActorId)
    if (!reel) throw domainError('NOT_FOUND', 'Reel not found')
    return reel
  }

  private async postAuthorActorId(reelId: string): Promise<string | null> {
    const row = await this.db.selectFrom('posts').select('author_actor_id')
      .where('id', '=', reelId).where('deleted_at', 'is', null).executeTakeFirst()
    return row?.author_actor_id ?? null
  }

  private async requireOwnedReel(actorId: string, reelId: string) {
    await this.loadReel(reelId, actorId)
    if (await this.postAuthorActorId(reelId) !== actorId) {
      throw domainError('FORBIDDEN', 'Only the reel author can do this')
    }
  }

  private async accountIdForActor(actorId: string): Promise<string> {
    const row = await this.db.selectFrom('actors').select('account_id')
      .where('id', '=', actorId).executeTakeFirst()
    if (!row?.account_id) throw domainError('UNAUTHENTICATED', 'Active actor account is required')
    return row.account_id
  }

  private async publish(trx: DbTransaction, input: {
    eventType: string
    aggregateType: string
    aggregateId: string
    actorId: string
    accountId: string
    version?: number
    visibility: 'public' | 'private' | 'internal'
    payload: Record<string, unknown>
    context: ReelRequestContext
  }): Promise<void> {
    await new GreenfieldEventBus(trx).publish({
      eventType: input.eventType,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      aggregateVersion: input.version ?? null,
      accountId: input.accountId,
      actorId: input.actorId,
      requestId: input.context.requestId ?? null,
      correlationId: input.context.correlationId ?? input.context.requestId ?? null,
      visibility: input.visibility === 'private' ? 'actor' : input.visibility,
      classification: input.visibility === 'private' ? 'private' : 'internal',
      payload: input.payload,
      metadata: {source: 'greenfield.reels'},
    })
  }

  private async loadSeriesRow(seriesId: string): Promise<SeriesRow | undefined> {
    return this.db.selectFrom('greenfield_reel_series').selectAll()
      .where('id', '=', seriesId).where('deleted_at', 'is', null).executeTakeFirst()
  }

  private async requireOwnedSeries(actorId: string, seriesId: string): Promise<SeriesRow> {
    const row = await this.loadSeriesRow(seriesId)
    if (!row) throw domainError('NOT_FOUND', 'Series not found')
    if (row.owner_actor_id !== actorId) throw domainError('FORBIDDEN', 'Only the series owner can change it')
    return row
  }

  private async hydrateSeries(row: SeriesRow, viewerActorId: string | null): Promise<ReelSeriesDto> {
    const items = await this.db.selectFrom('greenfield_reel_series_items').selectAll()
      .where('series_id', '=', row.id).orderBy('position', 'asc').execute()
    const reelIds = items.map(item => item.reel_id)
    const hydrated = []
    for (const reelId of reelIds) {
      const reel = await this.discovery.getReel(reelId, viewerActorId)
      if (reel) hydrated.push(reel)
    }
    return this.seriesDto(row, reelIds, hydrated)
  }

  private async validateOwnedReels(actorId: string, reelIds: unknown): Promise<string[]> {
    if (!Array.isArray(reelIds) || reelIds.length === 0) {
      throw domainError('VALIDATION_FAILED', 'reelIds must be a non-empty array')
    }
    if (reelIds.length > MAX_SERIES_ITEMS) {
      throw domainError('VALIDATION_FAILED', `a series holds at most ${MAX_SERIES_ITEMS} reels`)
    }
    const seen = new Set<string>()
    for (const reelId of reelIds) {
      if (typeof reelId !== 'string' || reelId.length === 0) {
        throw domainError('VALIDATION_FAILED', 'reelIds must contain reel ids')
      }
      if (seen.has(reelId)) throw domainError('VALIDATION_FAILED', 'reelIds must not repeat a reel')
      seen.add(reelId)
    }
    for (const reelId of reelIds) {
      await this.loadReel(reelId, actorId)
      if (await this.postAuthorActorId(reelId) !== actorId) {
        throw domainError('FORBIDDEN', 'A series can only include your own reels')
      }
    }
    return reelIds as string[]
  }

  private async loadTemplateRow(templateId: string): Promise<TemplateRow | undefined> {
    return this.db.selectFrom('greenfield_reel_templates').selectAll()
      .where('id', '=', templateId).where('deleted_at', 'is', null).executeTakeFirst()
  }

  private async requireOwnedTemplate(actorId: string, templateId: string): Promise<TemplateRow> {
    const row = await this.loadTemplateRow(templateId)
    if (!row) throw domainError('NOT_FOUND', 'Template not found')
    if (row.owner_actor_id !== actorId) throw domainError('FORBIDDEN', 'Only the template owner can change it')
    return row
  }

  private async loadTrialRow(reelId: string): Promise<TrialRow | undefined> {
    return this.db.selectFrom('greenfield_reel_trials').selectAll()
      .where('reel_id', '=', reelId).executeTakeFirst()
  }

  private async requireActiveTrial(reelId: string): Promise<TrialRow> {
    const row = await this.loadTrialRow(reelId)
    if (!row) throw domainError('NOT_FOUND', 'No trial exists for this reel')
    if (row.status !== 'trial' || row.trial_ends_at <= new Date()) {
      throw domainError('CONFLICT', 'This trial has already ended')
    }
    return row
  }

  private async retentionFor(reelId: string): Promise<ReelRetentionDto> {
    const events = await this.db.selectFrom('greenfield_reel_views')
      .select(['viewer_actor_id', 'watch_ms', 'duration_ms', 'completed'])
      .where('reel_id', '=', reelId).orderBy('created_at', 'desc')
      .limit(RETENTION_EVENT_CAP).execute()
    const views = events.length
    const uniqueViewers = new Set(events.map(event => event.viewer_actor_id).filter((id): id is string => id !== null)).size
    const avgWatchMs = views === 0 ? 0 : Math.round(events.reduce((sum, event) => sum + event.watch_ms, 0) / views)
    const completionRate = views === 0 ? 0 : round3(events.filter(event => event.completed).length / views)
    const buckets: Array<[number, number]> = [[0, 25], [25, 50], [50, 75], [75, 100]]
    const retentionCurve = buckets.map(([fromPct, toPct]) => ({
      fromPct,
      toPct,
      retainedPct: views === 0 ? 0 : round3(events.filter(event => (event.watch_ms / event.duration_ms) * 100 >= fromPct).length / views),
    }))
    return {reelId, views, uniqueViewers, avgWatchMs, completionRate, retentionCurve}
  }

  private remixDto(row: RemixRow, reel?: Awaited<ReturnType<DiscoveryRepository['getReel']>>): ReelRemixDto {
    return {
      id: row.id,
      sourceReelId: row.source_reel_id,
      remixReelId: row.remix_reel_id,
      kind: row.kind,
      layout: row.layout,
      clipStartMs: row.clip_start_ms,
      clipEndMs: row.clip_end_ms,
      createdByActorId: row.created_by_actor_id,
      createdAt: row.created_at.toISOString(),
      ...(reel ? {reel} : {}),
    }
  }

  private seriesDto(row: SeriesRow, reelIds: string[], items: Awaited<ReturnType<DiscoveryRepository['getReel']>>[]): ReelSeriesDto {
    return {
      id: row.id,
      ownerActorId: row.owner_actor_id,
      title: row.title,
      description: row.description,
      reelIds,
      items: items.filter((item): item is NonNullable<typeof item> => item !== null),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private templateDto(row: TemplateRow): ReelTemplateDto {
    return {
      id: row.id,
      ownerActorId: row.owner_actor_id,
      title: row.title,
      description: row.description,
      clipCount: row.clip_count,
      clipDurationsMs: row.clip_durations_ms,
      slotCount: row.clip_count,
      suggestedDurationSeconds: Math.round(row.clip_durations_ms.reduce((sum, ms) => sum + ms, 0) / 1000),
      aspectRatio: row.aspect_ratio,
      isPublic: row.is_public,
      useCount: row.use_count,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private async trialDto(row: TrialRow, viewerActorId: string | null): Promise<ReelTrialDto> {
    const snapshot = await this.retentionFor(row.reel_id)
    const reel = await this.discovery.getReel(row.reel_id, viewerActorId)
    return {
      reelId: row.reel_id,
      authorActorId: row.author_actor_id,
      status: row.status,
      trialStartedAt: row.trial_started_at.toISOString(),
      trialEndsAt: row.trial_ends_at.toISOString(),
      promotedAt: row.promoted_at?.toISOString() ?? null,
      discardedAt: row.discarded_at?.toISOString() ?? null,
      views: snapshot.views,
      uniqueViewers: snapshot.uniqueViewers,
      avgWatchMs: snapshot.avgWatchMs,
      completionRate: snapshot.completionRate,
      ...(reel ? {reel} : {}),
    }
  }
}

function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

function auditContext(context: ReelRequestContext, accountId: string) {
  return {accountId, requestId: context.requestId ?? null, correlationId: context.correlationId ?? context.requestId ?? null}
}

function requireBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw domainError('VALIDATION_FAILED', `${field} must be a boolean`)
  return value
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'title must be text')
  const title = value.trim()
  if (title.length < 1 || title.length > 100) {
    throw domainError('VALIDATION_FAILED', 'title must contain 1-100 characters')
  }
  return title
}

function normalizeDescription(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'description must be text')
  const description = value.trim()
  if (description.length > 500) throw domainError('VALIDATION_FAILED', 'description must be at most 500 characters')
  return description
}

function normalizeClipDurations(clipCount: unknown, durations: unknown): number[] {
  if (!Number.isInteger(clipCount) || (clipCount as number) < 1 || (clipCount as number) > MAX_TEMPLATE_CLIPS) {
    throw domainError('VALIDATION_FAILED', `clipCount must be an integer between 1 and ${MAX_TEMPLATE_CLIPS}`)
  }
  if (!Array.isArray(durations) || durations.length !== clipCount) {
    throw domainError('VALIDATION_FAILED', 'clipDurationsMs must list one duration per clip')
  }
  let total = 0
  for (const duration of durations) {
    if (!Number.isInteger(duration) || duration < MIN_CLIP_MS || duration > MAX_CLIP_MS) {
      throw domainError('VALIDATION_FAILED', `clip durations must be integers between ${MIN_CLIP_MS} and ${MAX_CLIP_MS} ms`)
    }
    total += duration
  }
  if (total > MAX_REEL_MS) throw domainError('VALIDATION_FAILED', 'a template totals at most 20 minutes')
  return durations as number[]
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}
