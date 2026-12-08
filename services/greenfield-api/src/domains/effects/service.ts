/**
 * Effect registry service (P9 Stage 1).
 *
 * The registry is the read model for the effect browser. Rows arrive from
 * two sources:
 * - 'modula': the first-party 2D pack seeded by migration 147 (reviewed
 *   in-repo as code, approved from birth).
 * - 'forge': a Forge draft's `effects` section, copied here when the draft
 *   is APPROVED through the Builder Programme review flow
 *   (syncForgeEffectsOnApproval, called from ForgeService.approve).
 *   Listing is gated on that approval, not on the signed module publish,
 *   because an effect is declarative data served from this table; the
 *   signed publish still governs the containing module. Editing an
 *   approved draft reopens it and withdraws its rows
 *   (withdrawForgeEffects, called from ForgeService.patchDraft).
 *
 * Review is first-class: every listing decision is an insert-only audit
 * row in greenfield_effect_reviews (approval sync + admin removal),
 * mirroring forge_reviews. An admin can always revoke a listed effect
 * (removeEffect) — the Meta Spark lesson: the review path and the ability
 * to revoke stay with the platform.
 */
import {randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import {EFFECT_CAPABILITIES, EFFECT_CATEGORIES, type EffectCapability, type EffectCategory} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import type {AppConfig} from '../../config/index.js'
import {moduleError} from '../../modules/module-errors.js'
import {GreenfieldModulePublisherService} from '../../modules/publisher-service.js'
import {validateEffectDefinition, type ValidatedEffectDefinition} from './spec.js'

export type EffectStatus = 'approved' | 'withdrawn' | 'removed'
export type EffectSurface = 'stories' | 'reels' | 'camera'
export type EffectSort = 'featured' | 'popular' | 'newest'

type EffectRow = {
  effect_id: string
  slug: string
  title: string
  description: string
  category: string
  kind: string
  spec: unknown
  spec_version: number
  capabilities: string[]
  preview_asset_url: string | null
  surfaces: string[]
  author_account_id: string | null
  author_handle: string | null
  source: string
  source_draft_id: string | null
  source_module_id: string | null
  source_release_id: string | null
  package_sha256: string | null
  status: string
  featured: boolean
  use_count: number | string
  favourite_count: number | string
  created_at: Date
  updated_at: Date
  reviewed_at: Date | null
  reviewed_by: string | null
}

export type EffectDto = {
  effectId: string
  slug: string
  title: string
  description: string
  category: string
  kind: string
  spec: unknown
  specVersion: number
  capabilities: string[]
  previewAssetUrl: string | null
  surfaces: string[]
  authorHandle: string | null
  source: string
  sourceModuleId: string | null
  status: string
  featured: boolean
  useCount: number
  favouriteCount: number
  favourited: boolean | null
  createdAt: string
  updatedAt: string
}

export function effectDto(row: EffectRow, favourited: boolean | null = null): EffectDto {
  return {
    effectId: row.effect_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    category: row.category,
    kind: row.kind,
    spec: row.spec,
    specVersion: Number(row.spec_version ?? 1),
    capabilities: row.capabilities ?? [],
    previewAssetUrl: row.preview_asset_url,
    surfaces: row.surfaces ?? [],
    authorHandle: row.author_handle,
    source: row.source,
    sourceModuleId: row.source_module_id,
    status: row.status,
    featured: row.featured,
    useCount: Number(row.use_count),
    favouriteCount: Number(row.favourite_count),
    favourited,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_LIST_LIMIT = 50
const DEFAULT_LIST_LIMIT = 20

function normalizeLimit(limit: unknown): number {
  const value = typeof limit === 'string' ? Number.parseInt(limit, 10) : typeof limit === 'number' ? limit : Number.NaN
  if (!Number.isFinite(value) || value < 1) return DEFAULT_LIST_LIMIT
  return Math.min(Math.floor(value), MAX_LIST_LIMIT)
}

type Cursor = {k: unknown[]}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

/** Millisecond-truncated timestamps for keyset pagination (see note above). */
const createdAtMs = sql<Date>`date_trunc('milliseconds', created_at)`
const favCreatedAtMs = sql<Date>`date_trunc('milliseconds', fav.created_at)`

function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor
    if (!parsed || !Array.isArray(parsed.k)) return null
    return parsed
  } catch {
    return null
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, char => `\\${char}`)
}

export class EffectsService {
  private readonly db: ModulaDb
  private readonly publishers: GreenfieldModulePublisherService

  constructor(db: ModulaDb, config?: AppConfig) {
    this.db = db
    this.publishers = new GreenfieldModulePublisherService(db, config)
  }

  private async requireAdminAccount(accountId: string): Promise<void> {
    await this.publishers.requireAdminAccount(accountId)
  }

  /** Public browser: approved effects only. */
  async listEffects(query: {
    category?: string
    kind?: string
    capability?: string
    q?: string
    sort?: string
    limit?: unknown
    cursor?: unknown
  }): Promise<{items: EffectDto[]; nextCursor: string | null}> {
    const sort: EffectSort = query.sort === 'popular' ? 'popular' : query.sort === 'newest' ? 'newest' : 'featured'
    const limit = normalizeLimit(query.limit)
    const cursor = decodeCursor(query.cursor)
    if (query.category && !(EFFECT_CATEGORIES as readonly string[]).includes(query.category)) {
      throw moduleError('VALIDATION_FAILED', `Unknown effect category ${query.category}`)
    }
    const kinds = ['filter', 'lut', 'overlay', 'frame'] as const
    if (query.kind && !(kinds as readonly string[]).includes(query.kind)) {
      throw moduleError('VALIDATION_FAILED', `Unknown effect kind ${query.kind}`)
    }
    if (query.capability && !(EFFECT_CAPABILITIES as readonly string[]).includes(query.capability)) {
      throw moduleError('VALIDATION_FAILED', `Unknown effect capability ${query.capability}`)
    }
    let builder = this.db.selectFrom('greenfield_effects').selectAll().where('status', '=', 'approved')
    if (query.category) builder = builder.where('category', '=', query.category as EffectCategory)
    if (query.kind) builder = builder.where('kind', '=', query.kind as (typeof kinds)[number])
    if (query.capability) {
      // Capability filter (Stage 2): the browser asks only for effects the
      // current device class can run; the client still re-checks per device.
      builder = builder.where(sql<boolean>`capabilities @> ARRAY[${query.capability}]::text[]`)
    }
    if (query.q && query.q.trim()) {
      const pattern = `%${escapeLike(query.q.trim())}%`
      builder = builder.where(eb =>
        eb.or([eb('title', 'ilike', pattern), eb('description', 'ilike', pattern), eb('slug', 'ilike', pattern)]),
      )
    }
    if (sort === 'popular') {
      builder = builder.orderBy('use_count', 'desc').orderBy('effect_id', 'desc')
      if (cursor && cursor.k.length === 2 && typeof cursor.k[0] === 'number' && typeof cursor.k[1] === 'string') {
        builder = builder.where(eb =>
          eb.or([
            eb('use_count', '<', cursor.k[0] as number),
            eb.and([eb('use_count', '=', cursor.k[0] as number), eb('effect_id', '<', cursor.k[1] as string)]),
          ]),
        )
      }
    } else if (sort === 'newest') {
      builder = builder.orderBy(createdAtMs, 'desc').orderBy('effect_id', 'desc')
      if (cursor && cursor.k.length === 2 && typeof cursor.k[0] === 'string' && typeof cursor.k[1] === 'string') {
        builder = builder.where(eb =>
          eb.or([
            eb(createdAtMs, '<', new Date(cursor.k[0] as string)),
            eb.and([eb(createdAtMs, '=', new Date(cursor.k[0] as string)), eb('effect_id', '<', cursor.k[1] as string)]),
          ]),
        )
      }
    } else {
      builder = builder.orderBy('featured', 'desc').orderBy(createdAtMs, 'desc').orderBy('effect_id', 'desc')
      if (cursor && cursor.k.length === 3 && typeof cursor.k[0] === 'boolean' && typeof cursor.k[1] === 'string' && typeof cursor.k[2] === 'string') {
        builder = builder.where(eb =>
          eb.or([
            eb('featured', '<', cursor.k[0] as boolean),
            eb.and([
              eb('featured', '=', cursor.k[0] as boolean),
              eb.or([
                eb(createdAtMs, '<', new Date(cursor.k[1] as string)),
                eb.and([eb(createdAtMs, '=', new Date(cursor.k[1] as string)), eb('effect_id', '<', cursor.k[2] as string)]),
              ]),
            ]),
          ]),
        )
      }
    }
    const rows = (await builder.limit(limit + 1).execute()) as unknown as EffectRow[]
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    let nextCursor: string | null = null
    if (rows.length > limit && last) {
      if (sort === 'popular') nextCursor = encodeCursor({k: [Number(last.use_count), last.effect_id]})
      else if (sort === 'newest') nextCursor = encodeCursor({k: [last.created_at.toISOString(), last.effect_id]})
      else nextCursor = encodeCursor({k: [last.featured, last.created_at.toISOString(), last.effect_id]})
    }
    return {items: page.map(row => effectDto(row)), nextCursor}
  }

  async listCategories(): Promise<Array<{category: string; count: number}>> {
    const rows = await this.db
      .selectFrom('greenfield_effects')
      .select(['category', eb => eb.fn.countAll().as('count')])
      .where('status', '=', 'approved')
      .groupBy('category')
      .execute()
    const counts = new Map(rows.map(row => [String(row.category), Number(row.count)]))
    return EFFECT_CATEGORIES.map(category => ({category, count: counts.get(category) ?? 0}))
  }

  async listFeatured(limit: unknown): Promise<EffectDto[]> {
    const rows = (await this.db
      .selectFrom('greenfield_effects')
      .selectAll()
      .where('status', '=', 'approved')
      .where('featured', '=', true)
      .orderBy('created_at', 'desc')
      .orderBy('effect_id', 'desc')
      .limit(normalizeLimit(limit))
      .execute()) as unknown as EffectRow[]
    return rows.map(row => effectDto(row))
  }

  async getEffectRow(idOrSlug: string): Promise<EffectRow | null> {
    const row = await this.db
      .selectFrom('greenfield_effects')
      .selectAll()
      .where(eb =>
        UUID_PATTERN.test(idOrSlug)
          ? eb.or([eb('effect_id', '=', idOrSlug), eb('slug', '=', idOrSlug)])
          : eb('slug', '=', idOrSlug),
      )
      .executeTakeFirst()
    return (row as unknown as EffectRow | undefined) ?? null
  }

  async getEffect(idOrSlug: string, viewerAccountId: string | null = null): Promise<EffectDto> {
    const row = await this.getEffectRow(idOrSlug)
    if (!row || row.status !== 'approved') throw moduleError('NOT_FOUND', 'Effect not found')
    let favourited: boolean | null = null
    if (viewerAccountId) {
      const fav = await this.db
        .selectFrom('greenfield_effect_favourites')
        .select('effect_id')
        .where('account_id', '=', viewerAccountId)
        .where('effect_id', '=', row.effect_id)
        .executeTakeFirst()
      favourited = Boolean(fav)
    }
    return effectDto(row, favourited)
  }

  /** Resolve an id-or-slug to an approved effect id (story create, apply). */
  async resolveApprovedEffectId(idOrSlug: string): Promise<string> {
    const row = await this.getEffectRow(idOrSlug)
    if (!row) throw moduleError('NOT_FOUND', 'Effect not found')
    if (row.status !== 'approved') throw moduleError('VALIDATION_FAILED', 'Effect is not available')
    return row.effect_id
  }

  async favourite(accountId: string, effectId: string): Promise<EffectDto> {
    const row = await this.getEffectRow(effectId)
    if (!row || row.status !== 'approved') throw moduleError('NOT_FOUND', 'Effect not found')
    await this.db.transaction().execute(async trx => {
      const existing = await trx
        .selectFrom('greenfield_effect_favourites')
        .select('effect_id')
        .where('account_id', '=', accountId)
        .where('effect_id', '=', row.effect_id)
        .executeTakeFirst()
      if (existing) return
      await trx
        .insertInto('greenfield_effect_favourites')
        .values({account_id: accountId, effect_id: row.effect_id, created_at: new Date()} as never)
        .execute()
      await trx
        .updateTable('greenfield_effects')
        .set({favourite_count: sql`favourite_count + 1`, updated_at: new Date()} as never)
        .where('effect_id', '=', row.effect_id)
        .execute()
    })
    const updated = await this.getEffectRow(effectId)
    return effectDto(updated as EffectRow, true)
  }

  async unfavourite(accountId: string, effectId: string): Promise<EffectDto> {
    const row = await this.getEffectRow(effectId)
    if (!row || row.status !== 'approved') throw moduleError('NOT_FOUND', 'Effect not found')
    await this.db.transaction().execute(async trx => {
      const deleted = await trx
        .deleteFrom('greenfield_effect_favourites')
        .where('account_id', '=', accountId)
        .where('effect_id', '=', row.effect_id)
        .executeTakeFirst()
      if (Number(deleted.numDeletedRows) === 0) return
      await trx
        .updateTable('greenfield_effects')
        .set({favourite_count: sql`GREATEST(favourite_count - 1, 0)`, updated_at: new Date()} as never)
        .where('effect_id', '=', row.effect_id)
        .execute()
    })
    const updated = await this.getEffectRow(effectId)
    return effectDto(updated as EffectRow, false)
  }

  async listFavourites(
    accountId: string,
    query: {limit?: unknown; cursor?: unknown},
  ): Promise<{items: EffectDto[]; nextCursor: string | null}> {
    const limit = normalizeLimit(query.limit)
    const cursor = decodeCursor(query.cursor)
    let builder = this.db
      .selectFrom('greenfield_effect_favourites as fav')
      .innerJoin('greenfield_effects as effect', 'effect.effect_id', 'fav.effect_id')
      .selectAll('effect')
      .select('fav.created_at as favourited_at')
      .where('fav.account_id', '=', accountId)
      .where('effect.status', '=', 'approved')
    if (cursor && cursor.k.length === 2 && typeof cursor.k[0] === 'string' && typeof cursor.k[1] === 'string') {
      builder = builder.where(eb =>
        eb.or([
          eb(favCreatedAtMs, '<', new Date(cursor.k[0] as string)),
          eb.and([eb(favCreatedAtMs, '=', new Date(cursor.k[0] as string)), eb('effect.effect_id', '<', cursor.k[1] as string)]),
        ]),
      )
    }
    const rows = (await builder
      .orderBy(favCreatedAtMs, 'desc')
      .orderBy('effect.effect_id', 'desc')
      .limit(limit + 1)
      .execute()) as unknown as Array<EffectRow & {favourited_at: Date}>
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    const nextCursor =
      rows.length > limit && last ? encodeCursor({k: [last.favourited_at.toISOString(), last.effect_id]}) : null
    return {items: page.map(row => effectDto(row, true)), nextCursor}
  }

  /** Record that an approved effect was applied (stories / reels / camera). */
  async recordUse(
    accountId: string,
    effectId: string,
    surface: EffectSurface,
    subjectType: 'story' | 'reel' | null = null,
    subjectId: string | null = null,
  ): Promise<{effect: EffectDto; useCount: number}> {
    const effect = await this.db.transaction().execute(async trx => {
      const id = await this.resolveApprovedEffectIdIn(trx, effectId)
      await this.insertUseIn(trx, id, accountId, surface, subjectType, subjectId)
      return id
    })
    const row = await this.getEffectRow(effect)
    return {effect: effectDto(row as EffectRow), useCount: Number((row as EffectRow).use_count)}
  }

  /** Same as recordUse, inside an existing transaction (story create). */
  async recordUseInTransaction(
    trx: Transaction<Database>,
    accountId: string,
    effectId: string,
    surface: EffectSurface,
    subjectType: 'story' | 'reel' | null = null,
    subjectId: string | null = null,
  ): Promise<string> {
    const id = await this.resolveApprovedEffectIdIn(trx, effectId)
    await this.insertUseIn(trx, id, accountId, surface, subjectType, subjectId)
    return id
  }

  private async resolveApprovedEffectIdIn(trx: Transaction<Database>, idOrSlug: string): Promise<string> {
    const row = (await trx
      .selectFrom('greenfield_effects')
      .select(['effect_id', 'status'])
      .where(eb =>
        UUID_PATTERN.test(idOrSlug)
          ? eb.or([eb('effect_id', '=', idOrSlug), eb('slug', '=', idOrSlug)])
          : eb('slug', '=', idOrSlug),
      )
      .executeTakeFirst()) as unknown as {effect_id: string; status: string} | undefined
    if (!row) throw moduleError('NOT_FOUND', 'Effect not found')
    if (row.status !== 'approved') throw moduleError('VALIDATION_FAILED', 'Effect is not available')
    return row.effect_id
  }

  private async insertUseIn(
    trx: Transaction<Database>,
    effectId: string,
    accountId: string,
    surface: EffectSurface,
    subjectType: 'story' | 'reel' | null,
    subjectId: string | null,
  ): Promise<void> {
    const now = new Date()
    await trx
      .insertInto('greenfield_effect_uses')
      .values({
        use_id: randomUUID(),
        effect_id: effectId,
        account_id: accountId,
        surface,
        subject_type: subjectType,
        subject_id: subjectId,
        created_at: now,
      } as never)
      .execute()
    await trx
      .updateTable('greenfield_effects')
      .set({use_count: sql`use_count + 1`, updated_at: now} as never)
      .where('effect_id', '=', effectId)
      .execute()
  }

  /**
   * Refuse a Forge approval whose effect slugs are already claimed by a
   * DIFFERENT module (or the Modula pack). Another version of the same
   * module re-declaring its own slug is fine: the sync upserts the row
   * onto the new draft, so the listing follows the newest approved
   * version.
   */
  async assertEffectSlugsAvailable(moduleId: string, slugs: string[]): Promise<void> {
    if (slugs.length === 0) return
    const rows = await this.db
      .selectFrom('greenfield_effects')
      .select(['slug', 'source_module_id'])
      .where('slug', 'in', slugs)
      .execute()
    for (const row of rows) {
      if (row.source_module_id !== moduleId) {
        throw moduleError('CONFLICT', `Effect slug ${row.slug} is already claimed by another module or the Modula pack`)
      }
    }
  }

  /**
   * Forge approval sync: copy a draft's validated effects into the registry
   * as approved rows bound to the reviewed package hash. A slug already
   * owned by another draft (or the Modula pack) is a conflict — slugs are
   * globally unique in the browser. Effects the module no longer declares
   * are withdrawn, scoped by module: a new module version is a new draft,
   * so draft-scoped withdrawal would leave the previous version's dropped
   * effects approved and listed. Every synced effect gets an insert-only
   * audit row.
   */
  async syncForgeEffectsOnApproval(input: {
    draftId: string
    moduleId: string
    packageSha256: string
    reviewerAccountId: string
    ownerAccountId: string
    ownerHandle: string | null
    effects: ValidatedEffectDefinition[]
  }): Promise<void> {
    const now = new Date()
    const slugs = new Set<string>()
    for (const effect of input.effects) {
      slugs.add(effect.effectId)
      await this.db
        .insertInto('greenfield_effects')
        .values({
          effect_id: randomUUID(),
          slug: effect.effectId,
          title: effect.title,
          description: effect.description,
          category: effect.category,
          kind: effect.kind,
          spec: sql`${JSON.stringify(effect.spec)}::jsonb`,
          spec_version: effect.specVersion,
          capabilities: effect.capabilities,
          preview_asset_url: effect.previewAssetUrl,
          surfaces: effect.surfaces,
          author_account_id: input.ownerAccountId,
          author_handle: input.ownerHandle,
          source: 'forge',
          source_draft_id: input.draftId,
          source_module_id: input.moduleId,
          source_release_id: null,
          package_sha256: input.packageSha256,
          status: 'approved',
          featured: false,
          use_count: 0,
          favourite_count: 0,
          created_at: now,
          updated_at: now,
          reviewed_at: now,
          reviewed_by: input.reviewerAccountId,
        } as never)
        .onConflict(oc =>
          oc.column('slug').doUpdateSet({
            title: effect.title,
            description: effect.description,
            category: effect.category,
            kind: effect.kind,
            spec: sql`${JSON.stringify(effect.spec)}::jsonb`,
            spec_version: effect.specVersion,
            capabilities: effect.capabilities,
            preview_asset_url: effect.previewAssetUrl,
            surfaces: effect.surfaces,
            author_account_id: input.ownerAccountId,
            author_handle: input.ownerHandle,
            source_draft_id: input.draftId,
            source_module_id: input.moduleId,
            package_sha256: input.packageSha256,
            status: 'approved',
            updated_at: now,
            reviewed_at: now,
            reviewed_by: input.reviewerAccountId,
          } as never).where(eb =>
            eb.or([
              eb('greenfield_effects.source_draft_id', '=', input.draftId),
              eb('greenfield_effects.source_module_id', '=', input.moduleId),
            ]),
          ),
        )
        .execute()
      const row = await this.getEffectRow(effect.effectId)
      if (!row || row.source_draft_id !== input.draftId) {
        throw moduleError('CONFLICT', `Effect slug ${effect.effectId} is already claimed by another module or the Modula pack`)
      }
      await this.db
        .insertInto('greenfield_effect_reviews')
        .values({
          review_id: randomUUID(),
          effect_id: row.effect_id,
          package_sha256: input.packageSha256,
          reviewer_account_id: input.reviewerAccountId,
          decision: 'approved',
          reason: null,
          decided_at: now,
          created_at: now,
        } as never)
        .execute()
    }
    // Withdraw effects this module used to declare but no longer does.
    // Scoped by module, not draft: a new module version is a new draft,
    // so draft-scoped withdrawal would leave the previous version's
    // dropped effects approved and listed. (Skipped entirely when the
    // draft declares none: an empty IN list is not valid SQL, and every
    // row for the module is withdrawn anyway by the unfiltered branch
    // below.)
    if (slugs.size > 0) {
      await this.db
        .updateTable('greenfield_effects')
        .set({status: 'withdrawn', updated_at: now} as never)
        .where('source_module_id', '=', input.moduleId)
        .where('status', '=', 'approved')
        .where(eb => eb.not(eb('slug', 'in', [...slugs])))
        .execute()
    } else {
      await this.withdrawForgeEffectsForModule(input.moduleId)
    }
  }

  /** Editing an approved draft reopens it: its listed effects leave the browser. */
  async withdrawForgeEffects(draftId: string): Promise<void> {
    await this.db
      .updateTable('greenfield_effects')
      .set({status: 'withdrawn', updated_at: new Date()} as never)
      .where('source_draft_id', '=', draftId)
      .where('status', '=', 'approved')
      .execute()
  }

  /** Withdraw every approved Forge effect for a module (its newest approved version declares none). */
  async withdrawForgeEffectsForModule(moduleId: string): Promise<void> {
    await this.db
      .updateTable('greenfield_effects')
      .set({status: 'withdrawn', updated_at: new Date()} as never)
      .where('source_module_id', '=', moduleId)
      .where('status', '=', 'approved')
      .execute()
  }

  async listAdminEffects(query: {
    status?: string
    limit?: unknown
    cursor?: unknown
  }): Promise<{items: EffectDto[]; nextCursor: string | null}> {
    const limit = normalizeLimit(query.limit)
    const cursor = decodeCursor(query.cursor)
    const statuses = ['approved', 'withdrawn', 'removed'] as const
    if (query.status && !(statuses as readonly string[]).includes(query.status)) {
      throw moduleError('VALIDATION_FAILED', `Unknown effect status ${query.status}`)
    }
    let builder = this.db.selectFrom('greenfield_effects').selectAll()
    if (query.status) builder = builder.where('status', '=', query.status as (typeof statuses)[number])
    if (cursor && cursor.k.length === 2 && typeof cursor.k[0] === 'string' && typeof cursor.k[1] === 'string') {
      builder = builder.where(eb =>
        eb.or([
          eb(createdAtMs, '<', new Date(cursor.k[0] as string)),
          eb.and([eb(createdAtMs, '=', new Date(cursor.k[0] as string)), eb('effect_id', '<', cursor.k[1] as string)]),
        ]),
      )
    }
    const rows = (await builder
      .orderBy(createdAtMs, 'desc')
      .orderBy('effect_id', 'desc')
      .limit(limit + 1)
      .execute()) as unknown as EffectRow[]
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    const nextCursor =
      rows.length > limit && last ? encodeCursor({k: [last.created_at.toISOString(), last.effect_id]}) : null
    return {items: page.map(row => effectDto(row)), nextCursor}
  }

  /** Admin takedown: revoke a listed effect. The row stays for audit. */
  async removeEffect(adminAccountId: string, effectId: string, reason: unknown): Promise<EffectDto> {
    await this.requireAdminAccount(adminAccountId)
    if (typeof reason !== 'string' || !reason.trim()) {
      throw moduleError('VALIDATION_FAILED', 'A removal reason is required')
    }
    const row = await this.getEffectRow(effectId)
    if (!row) throw moduleError('NOT_FOUND', 'Effect not found')
    if (row.status === 'removed') return effectDto(row)
    const now = new Date()
    await this.db
      .updateTable('greenfield_effects')
      .set({status: 'removed', updated_at: now} as never)
      .where('effect_id', '=', row.effect_id)
      .execute()
    await this.db
      .insertInto('greenfield_effect_reviews')
      .values({
        review_id: randomUUID(),
        effect_id: row.effect_id,
        package_sha256: row.package_sha256,
        reviewer_account_id: adminAccountId,
        decision: 'removed',
        reason: reason.trim().slice(0, 500),
        decided_at: now,
        created_at: now,
      } as never)
      .execute()
    const updated = await this.getEffectRow(effectId)
    return effectDto(updated as EffectRow)
  }

  async setFeatured(adminAccountId: string, effectId: string, featured: unknown): Promise<EffectDto> {
    await this.requireAdminAccount(adminAccountId)
    if (typeof featured !== 'boolean') {
      throw moduleError('VALIDATION_FAILED', 'featured must be a boolean')
    }
    const row = await this.getEffectRow(effectId)
    if (!row) throw moduleError('NOT_FOUND', 'Effect not found')
    await this.db
      .updateTable('greenfield_effects')
      .set({featured, updated_at: new Date()} as never)
      .where('effect_id', '=', row.effect_id)
      .execute()
    const updated = await this.getEffectRow(effectId)
    return effectDto(updated as EffectRow)
  }
}

/** Validate raw draft effect entries (Forge parser entry point). */
export function validateDraftEffects(value: unknown): ValidatedEffectDefinition[] {
  if (!Array.isArray(value)) throw new Error('Draft effects must be an array')
  return value.map(entry => validateEffectDefinition(entry))
}
