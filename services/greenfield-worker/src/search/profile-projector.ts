import type {GreenfieldDomainEvent, GreenfieldSearchDocument} from '@modula/greenfield-contracts'
import type {ModulaWorkerDb} from '../database.js'
import {projectPost} from './post-projector.js'
import {entityIdFromEvent, SearchProjector, type SearchProjectionContext} from './projector.js'

export async function projectProfile(db: ModulaWorkerDb, projector: SearchProjector, context: SearchProjectionContext): Promise<void> {
  if (context.event.eventType === 'account.deactivated' || context.event.eventType === 'account.deletion-requested') {
    await tombstoneAccountProfiles(db, projector, context)
    return
  }

  const profileId = entityIdFromEvent(context.event, context.event.aggregateId)
  const row = await db
    .selectFrom('profiles')
    .innerJoin('actors', 'actors.id', 'profiles.actor_id')
    .leftJoin('greenfield_accounts', 'greenfield_accounts.account_id', 'actors.account_id')
    .select([
      'profiles.id',
      'profiles.actor_id',
      'profiles.handle',
      'profiles.display_name',
      'profiles.kind',
      'profiles.bio',
      'profiles.location_label',
      'profiles.location_visibility',
      'profiles.visibility',
      'profiles.module_count',
      'profiles.featured_module_ids',
      'profiles.joined_at',
      'profiles.created_at',
      'profiles.updated_at',
      'profiles.deleted_at',
      'profiles.version',
      'actors.account_id',
      'greenfield_accounts.is_test_account',
    ])
    .where('profiles.id', '=', profileId)
    .executeTakeFirst()

  // Test-marked accounts stay in the database for operators but never
  // surface in search: their profile is tombstoned (withheld, not deleted)
  // instead of indexed. This runs on a reindex of an already-indexed
  // profile as well as on a fresh projection.
  if (row?.is_test_account) {
    await projector.tombstone(
      {...context, entityId: profileId},
      {
        sourceVersion: projector.sourceVersionFor(context, row.version),
        accountId: row.account_id ?? context.event.accountId ?? null,
        ownerId: row.actor_id ?? context.event.actorId ?? null,
        visibility: 'private',
        status: 'unavailable',
        updatedAt: row.updated_at,
      },
    )
    return
  }

  if (!row || row.deleted_at) {
    await projector.tombstone({...context, entityId: profileId}, {
      sourceVersion: projector.sourceVersionFor(context, row?.version ?? Date.now()),
      accountId: row?.account_id ?? context.event.accountId ?? null,
      ownerId: row?.actor_id ?? context.event.actorId ?? null,
      visibility: row?.visibility === 'public' ? 'public' : row?.visibility === 'followers' || row?.visibility === 'teams' ? 'followers' : 'private',
      updatedAt: row?.updated_at,
    })
    return
  }

  const links = await db
    .selectFrom('profile_links')
    .select(['label', 'domain', 'url'])
    .where('profile_id', '=', row.id)
    .where('visibility', '=', 'public')
    .where('deleted_at', 'is', null)
    .orderBy('sort_order', 'asc')
    .execute()
  const publicLocation = row.location_visibility === 'public' ? row.location_label : null
  const linkText = links.map(link => `${link.label} ${link.domain}`).join(' ')
  const document: GreenfieldSearchDocument = {
    documentId: `profile:${row.id}`,
    schemaVersion: '1.0.0',
    entityType: 'profile',
    entityId: row.id,
    sourceVersion: projector.sourceVersionFor(context, row.version),
    accountId: row.account_id ?? undefined,
    ownerId: row.actor_id,
    title: row.display_name,
    body: [row.handle, row.bio, publicLocation, linkText].filter(Boolean).join(' '),
    summary: row.bio || undefined,
    keywords: Array.from(new Set([row.handle, row.display_name, row.kind, publicLocation].filter(Boolean).map(item => item!.toLowerCase()))),
    tags: [],
    visibility: row.visibility === 'public' ? 'public' : row.visibility === 'followers' || row.visibility === 'teams' ? 'followers' : 'private',
    status: 'active',
    language: 'en',
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    indexedAt: new Date().toISOString(),
    metadata: {
      handle: row.handle,
      kind: row.kind,
      publicLocation,
      publicLinks: links.map(link => ({label: link.label, domain: link.domain, url: link.url})),
      moduleCount: row.module_count,
      featuredModuleIds: row.featured_module_ids,
    },
  }
  await projector.upsert({...context, entityId: row.id}, document)
}

async function tombstoneAccountProfiles(db: ModulaWorkerDb, projector: SearchProjector, context: SearchProjectionContext): Promise<void> {
  const accountId = context.event.accountId ?? context.event.aggregateId
  const rows = await db
    .selectFrom('profiles')
    .innerJoin('actors', 'actors.id', 'profiles.actor_id')
    .select(['profiles.id', 'profiles.actor_id', 'profiles.version', 'profiles.updated_at'])
    .where('actors.account_id', '=', accountId)
    .execute()
  for (const row of rows) {
    await projector.tombstone({...context, entityId: row.id}, {
      sourceVersion: projector.sourceVersionFor(context, row.version + 1),
      accountId,
      ownerId: row.actor_id,
      visibility: 'private',
      status: context.event.eventType === 'account.deletion-requested' ? 'deleted' : 'unavailable',
      updatedAt: row.updated_at,
    })
  }
}

const AUTHOR_POST_REPROJECTION_LIMIT = 100

/**
 * A profile change also changes the author metadata stored on the author's
 * post documents (metadata.handle / metadata.authorDisplayName). The search
 * subscriber re-projects profile documents only, so without this a handle
 * rename leaves every post document carrying the old handle.
 * After projecting the profile, re-project just the post documents whose
 * stored author metadata differs from the current profile. Bio-only
 * changes are a no-op: post documents do not store the bio, so the
 * comparison finds nothing to do.
 * Runs on profile.updated only: account deactivation/deletion tombstones
 * profiles without touching post documents, and that stays as it is.
 */
export async function reprojectAuthorPosts(db: ModulaWorkerDb, projector: SearchProjector, context: SearchProjectionContext): Promise<void> {
  if (context.event.eventType !== 'profile.updated') return
  const profileId = entityIdFromEvent(context.event, context.event.aggregateId)
  const profile = await db
    .selectFrom('profiles')
    .select(['actor_id', 'handle', 'display_name'])
    .where('id', '=', profileId)
    .executeTakeFirst()
  if (!profile) return
  const documents = await db
    .selectFrom('search_documents')
    .select(['entity_id', 'metadata'])
    .where('entity_type', '=', 'post')
    .where('owner_id', '=', profile.actor_id)
    .orderBy('entity_id', 'asc')
    .limit(AUTHOR_POST_REPROJECTION_LIMIT)
    .execute()
  for (const document of documents) {
    const metadata = metadataRecord(document.metadata)
    if (metadata.handle === profile.handle && metadata.authorDisplayName === profile.display_name) continue
    const postId = document.entity_id
    const event: GreenfieldDomainEvent<Record<string, unknown>> = {
      eventId: 'event-search-profile-reproject-post-' + postId + '-' + context.event.eventId,
      eventType: 'post.updated',
      eventVersion: '1.0.0',
      aggregateType: 'post',
      aggregateId: postId,
      // aggregateVersion is deliberately omitted: sourceVersionFor then
      // falls back to the post row version instead of freezing the
      // document at an epoch-millisecond source version (the reindex
      // path's synthetic event carries aggregateVersion: now.getTime()).
      accountId: context.event.accountId,
      actorId: context.event.actorId,
      producerKind: 'service',
      producerId: 'service.greenfield-worker',
      traceId: context.event.traceId,
      requestId: context.event.requestId,
      correlationId: context.event.correlationId,
      occurredAt: context.event.occurredAt,
      recordedAt: new Date().toISOString(),
      visibility: 'public',
      classification: 'internal',
      payload: {postId},
      metadata: {source: 'greenfield.search.profile-reproject'},
    }
    await projectPost(db, projector, {
      projectorId: 'search.post-projector',
      event,
      entityType: 'post',
      entityId: postId,
    })
  }
}

function metadataRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
