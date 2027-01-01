import {randomBytes, randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {
  hashEmbedToken,
  normaliseOrigin,
  projectPublicIdentity,
  type PublicIdentity,
} from './public-identity.js'

export const EMBED_SCOPE = 'identity_card:read'
const MAX_ACTIVE_EMBEDS = 10
const SITEMAP_LIMIT = 5000

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), {code})
}

/**
 * Distribution (migration 187 provisional): public identity pages and
 * one embed type, the read-only identity card.
 *
 * Queries select the allowlisted columns by name — never selectAll —
 * so a new private column on profiles cannot leak by default. The
 * projection in public-identity.ts is the second fence.
 */
export class DistributionService {
  constructor(private readonly db: ModulaDb) {}

  private baseQuery() {
    return this.db
      .selectFrom('profiles')
      .innerJoin('actors', 'actors.id', 'profiles.actor_id')
      .leftJoin('greenfield_accounts as account', 'account.account_id', 'actors.account_id')
      .where(sql<boolean>`(actors.kind <> 'person' OR account.date_of_birth <= CURRENT_DATE - INTERVAL '18 years')`)
      .leftJoin('greenfield_public_identity_settings', 'greenfield_public_identity_settings.actor_id', 'profiles.actor_id')
      .leftJoin('greenfield_teen_safety_settings', 'greenfield_teen_safety_settings.actor_id', 'profiles.actor_id')
      .select([
        'profiles.id as profileId',
        'profiles.actor_id as actorId',
        'profiles.handle as handle',
        'profiles.display_name as displayName',
        'profiles.kind as kind',
        'profiles.bio as bio',
        'profiles.avatar_url as avatarUrl',
        'profiles.location_label as locationLabel',
        'profiles.location_visibility as locationVisibility',
        'profiles.website_label as websiteLabel',
        'profiles.website_url as websiteUrl',
        'profiles.website_visibility as websiteVisibility',
        'profiles.visibility as visibility',
        'profiles.updated_at as updatedAt',
        'greenfield_public_identity_settings.indexing_opt_in as indexingOptIn',
        'greenfield_teen_safety_settings.actor_id as teenActorId',
        'greenfield_teen_safety_settings.allow_public_profile as teenAllowsPublic',
      ])
      .where('profiles.deleted_at', 'is', null)
      .where('actors.deleted_at', 'is', null)
  }

  private async project(row: Awaited<ReturnType<ReturnType<DistributionService['baseQuery']>['execute']>>[number] | undefined) {
    if (!row) return null
    const links = await this.db
      .selectFrom('profile_links')
      .select(['label', 'url', 'visibility'])
      .where('profile_id', '=', row.profileId)
      .where('visibility', '=', 'public')
      .where('deleted_at', 'is', null)
      .orderBy('sort_order', 'asc')
      .limit(20)
      .execute()
    return projectPublicIdentity({
      ...row,
      indexingOptIn: row.indexingOptIn === true,
      teenBlocked: row.teenActorId !== null && row.teenAllowsPublic !== true,
      links,
    })
  }

  /** Null for missing, non-public and teen-blocked alike — no enumeration. */
  async publicIdentityByHandle(handle: string): Promise<PublicIdentity | null> {
    const row = await this.baseQuery()
      .where(sql`lower(profiles.handle)`, '=', handle.toLowerCase())
      .executeTakeFirst()
    return this.project(row)
  }

  async publicIdentityByActor(actorId: string): Promise<PublicIdentity | null> {
    const row = await this.baseQuery().where('profiles.actor_id', '=', actorId).executeTakeFirst()
    return this.project(row)
  }

  /** Only identities whose owner opted in, are public, and are not teen-blocked. */
  async sitemapEntries(): Promise<Array<{handle: string; lastModified: Date}>> {
    const rows = await this.baseQuery()
      .where('profiles.visibility', '=', 'public')
      .where('greenfield_public_identity_settings.indexing_opt_in', '=', true)
      .where(eb => eb.or([
        eb('greenfield_teen_safety_settings.actor_id', 'is', null),
        eb('greenfield_teen_safety_settings.allow_public_profile', '=', true),
      ]))
      .orderBy('profiles.handle', 'asc')
      .limit(SITEMAP_LIMIT)
      .execute()
    return rows.map(row => ({handle: row.handle, lastModified: row.updatedAt}))
  }

  async settings(actorId: string): Promise<{indexingOptIn: boolean; identityIsPublic: boolean}> {
    const row = await this.baseQuery().where('profiles.actor_id', '=', actorId).executeTakeFirst()
    if (!row) throw coded('NOT_FOUND', 'Identity not found')
    return {indexingOptIn: row.indexingOptIn === true, identityIsPublic: row.visibility === 'public'}
  }

  async setIndexingOptIn(actorId: string, indexingOptIn: boolean) {
    await this.settings(actorId)
    const now = new Date()
    await this.db
      .insertInto('greenfield_public_identity_settings')
      .values({actor_id: actorId, indexing_opt_in: indexingOptIn, created_at: now, updated_at: now})
      .onConflict(oc => oc.column('actor_id').doUpdateSet({indexing_opt_in: indexingOptIn, updated_at: now}))
      .execute()
    return this.settings(actorId)
  }

  async createEmbed(actorId: string, allowedOrigins: string[], expiresInDays: number) {
    const origins = [...new Set(allowedOrigins.map(normaliseOrigin))]
    if (!origins.length || origins.length > 10 || origins.some(o => o === null)) {
      throw coded('VALIDATION_FAILED', 'allowedOrigins must be 1-10 exact https origins')
    }
    if (!(await this.publicIdentityByActor(actorId))) {
      throw coded('VALIDATION_FAILED', 'Only a public identity can be embedded')
    }
    const active = await this.db
      .selectFrom('greenfield_identity_embed_tokens')
      .select('id')
      .where('actor_id', '=', actorId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date())
      .execute()
    if (active.length >= MAX_ACTIVE_EMBEDS) throw coded('CONFLICT', 'Embed token limit reached')
    // Publishable, scoped, origin-bound and expiring — but only its hash is stored.
    const token = `mde_${randomBytes(32).toString('base64url')}`
    const row = {
      id: randomUUID(),
      actor_id: actorId,
      token_hash: hashEmbedToken(token),
      scope: EMBED_SCOPE,
      allowed_origins: origins as string[],
      expires_at: new Date(Date.now() + expiresInDays * 86_400_000),
      revoked_at: null,
      created_at: new Date(),
    }
    await this.db.insertInto('greenfield_identity_embed_tokens').values(row).execute()
    return {...this.embedSummary(row), token}
  }

  private embedSummary(row: {id: string; scope: string; allowed_origins: string[]; expires_at: Date; revoked_at: Date | null; created_at: Date}) {
    return {
      id: row.id,
      scope: row.scope,
      allowedOrigins: row.allowed_origins,
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
      createdAt: row.created_at.toISOString(),
    }
  }

  async listEmbeds(actorId: string) {
    const rows = await this.db
      .selectFrom('greenfield_identity_embed_tokens')
      .select(['id', 'scope', 'allowed_origins', 'expires_at', 'revoked_at', 'created_at'])
      .where('actor_id', '=', actorId)
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute()
    return rows.map(row => this.embedSummary(row))
  }

  async revokeEmbed(actorId: string, id: string): Promise<void> {
    const result = await this.db
      .updateTable('greenfield_identity_embed_tokens')
      .set({revoked_at: new Date()})
      .where('id', '=', id)
      .where('actor_id', '=', actorId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst()
    if (!result.numUpdatedRows) throw coded('NOT_FOUND', 'Embed not found')
  }

  /**
   * Resolve a card only when the token is live, scoped, the embedding
   * origin is allowlisted, and the identity is STILL public — going
   * private or teen-blocked kills every embed immediately.
   */
  async resolveEmbed(token: string, origin: string | null) {
    if (!origin || !token.startsWith('mde_')) return null
    const row = await this.db
      .selectFrom('greenfield_identity_embed_tokens')
      .select(['actor_id', 'scope', 'allowed_origins', 'expires_at', 'revoked_at'])
      .where('token_hash', '=', hashEmbedToken(token))
      .executeTakeFirst()
    if (!row || row.scope !== EMBED_SCOPE || row.revoked_at || row.expires_at <= new Date()) return null
    if (!row.allowed_origins.includes(origin)) return null
    const identity = await this.publicIdentityByActor(row.actor_id)
    return identity ? {identity, allowedOrigins: row.allowed_origins} : null
  }
}
