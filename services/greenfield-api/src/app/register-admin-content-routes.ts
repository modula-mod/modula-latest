import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AdminContentService, type AdminListQuery} from '../domains/admin/content-service.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'CONFLICT' || code === 'FORBIDDEN') {
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId))
  }
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const idParams = (name: string) => ({
  type: 'object',
  additionalProperties: false,
  required: [name],
  properties: {[name]: {type: 'string', minLength: 1, maxLength: 200}},
})

const listQuery = (extra: Record<string, unknown> = {}) => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {type: 'integer', minimum: 1, maximum: 100},
    offset: {type: 'integer', minimum: 0},
    includeDeleted: {type: 'boolean'},
    deletedOnly: {type: 'boolean'},
    search: {type: 'string', minLength: 1, maxLength: 200},
    ...extra,
  },
})

/**
 * Admin content moderation.
 *   GET  /v1/admin/content/posts                          list (filters + paging)
 *   GET  /v1/admin/content/posts/:postId
 *   POST /v1/admin/content/posts/:postId/remove           soft delete (deleted_at)
 *   POST /v1/admin/content/posts/:postId/restore          clear deleted_at
 *   ... same shape for comments (remove also sets deletion_kind='moderation'
 *   and tombstones the text, matching the moderation removal path), story
 *   items (greenfield_story_items has deleted_at, so remove/restore are
 *   supported) and channels; communities additionally get
 *   POST /v1/admin/content/communities/:communityId/feature + /unfeature.
 *
 * Admin-only via the allowlisted-handle pattern (config.adminHandles),
 * same as register-admin-push-routes.ts: 401 unauthenticated, 403
 * non-admin. Mutations are idempotent-honest: an item already in the
 * target state returns 200 with `changed: false` and writes no audit
 * row; a real change writes an admin.content.* audit row in the same
 * transaction.
 */
export async function registerAdminContentRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: Record<string, unknown>; adminWriteConfig: Record<string, unknown>},
): Promise<void> {
  const service = new AdminContentService(db)

  const requireAdmin = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) {
      reply.code(401).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
      return null
    }
    const account = await db
      .selectFrom('greenfield_accounts')
      .select('primary_handle')
      .where('account_id', '=', auth.accountId)
      .executeTakeFirst()
    if (!account || !config.adminHandles.includes(account.primary_handle.toLowerCase())) {
      reply.code(403).send(failureEnvelope('FORBIDDEN', 'Admin access required', request.id))
      return null
    }
    const actor = await db
      .selectFrom('actors')
      .innerJoin('profiles', 'profiles.actor_id', 'actors.id')
      .select(['actors.id as actorId'])
      .where('actors.account_id', '=', auth.accountId)
      .where('actors.deleted_at', 'is', null)
      .where('profiles.deleted_at', 'is', null)
      .orderBy('actors.created_at', 'asc')
      .executeTakeFirst()
    if (!actor) {
      reply.code(403).send(failureEnvelope('FORBIDDEN', 'Admin account has no actor profile', request.id))
      return null
    }
    return {accountId: auth.accountId, actorId: actor.actorId, handle: account.primary_handle}
  }

  const list = (path: string, extraQuery: Record<string, unknown>, run: (query: AdminListQuery) => Promise<unknown>, fallback: string) => {
    app.get(path, {...routeConfig.profileConfig, schema: {querystring: listQuery(extraQuery)}}, async (request, reply) => {
      const admin = await requireAdmin(request, reply)
      if (!admin) return
      try {
        return reply.send(successEnvelope(await run((request.query ?? {}) as AdminListQuery), request.id))
      } catch (error) {
        return mapDomainError(reply, error, request.id, fallback)
      }
    })
  }

  const getOne = (path: string, param: string, run: (id: string) => Promise<unknown>, fallback: string) => {
    app.get(path, {...routeConfig.profileConfig, schema: {params: idParams(param)}}, async (request, reply) => {
      const admin = await requireAdmin(request, reply)
      if (!admin) return
      try {
        const params = request.params as Record<string, string>
        return reply.send(successEnvelope(await run(params[param]!), request.id))
      } catch (error) {
        return mapDomainError(reply, error, request.id, fallback)
      }
    })
  }

  const mutate = (
    path: string,
    param: string,
    key: string,
    run: (admin: {accountId: string; actorId: string; handle: string}, id: string, requestId: string) => Promise<{item: unknown; changed: boolean}>,
    fallback: string,
  ) => {
    app.post(path, {...routeConfig.adminWriteConfig, schema: {params: idParams(param)}}, async (request, reply) => {
      const admin = await requireAdmin(request, reply)
      if (!admin) return
      try {
        const params = request.params as Record<string, string>
        const result = await run(admin, params[param]!, request.id)
        return reply.send(successEnvelope({[key]: result.item, changed: result.changed}, request.id))
      } catch (error) {
        return mapDomainError(reply, error, request.id, fallback)
      }
    })
  }

  // Posts
  list('/v1/admin/content/posts', {authorActorId: {type: 'string', minLength: 1, maxLength: 200}}, q => service.listPosts(q), 'Unable to list posts')
  getOne('/v1/admin/content/posts/:postId', 'postId', id => service.getPost(id), 'Unable to load post')
  mutate('/v1/admin/content/posts/:postId/remove', 'postId', 'post', (admin, id, requestId) => service.removePost(admin, id, requestId), 'Unable to remove post')
  mutate('/v1/admin/content/posts/:postId/restore', 'postId', 'post', (admin, id, requestId) => service.restorePost(admin, id, requestId), 'Unable to restore post')

  // Comments
  list(
    '/v1/admin/content/comments',
    {authorActorId: {type: 'string', minLength: 1, maxLength: 200}, postId: {type: 'string', minLength: 1, maxLength: 200}},
    q => service.listComments(q),
    'Unable to list comments',
  )
  getOne('/v1/admin/content/comments/:commentId', 'commentId', id => service.getComment(id), 'Unable to load comment')
  mutate('/v1/admin/content/comments/:commentId/remove', 'commentId', 'comment', (admin, id, requestId) => service.removeComment(admin, id, requestId), 'Unable to remove comment')
  mutate('/v1/admin/content/comments/:commentId/restore', 'commentId', 'comment', (admin, id, requestId) => service.restoreComment(admin, id, requestId), 'Unable to restore comment')

  // Story items (greenfield_story_items has deleted_at: remove/restore supported)
  list('/v1/admin/content/stories', {ownerActorId: {type: 'string', minLength: 1, maxLength: 200}}, q => service.listStoryItems(q), 'Unable to list story items')
  getOne('/v1/admin/content/stories/:itemId', 'itemId', id => service.getStoryItem(id), 'Unable to load story item')
  mutate('/v1/admin/content/stories/:itemId/remove', 'itemId', 'storyItem', (admin, id, requestId) => service.removeStoryItem(admin, id, requestId), 'Unable to remove story item')
  mutate('/v1/admin/content/stories/:itemId/restore', 'itemId', 'storyItem', (admin, id, requestId) => service.restoreStoryItem(admin, id, requestId), 'Unable to restore story item')

  // Broadcast channels
  list('/v1/admin/content/channels', {ownerActorId: {type: 'string', minLength: 1, maxLength: 200}}, q => service.listChannels(q), 'Unable to list channels')
  getOne('/v1/admin/content/channels/:channelId', 'channelId', id => service.getChannel(id), 'Unable to load channel')
  mutate('/v1/admin/content/channels/:channelId/remove', 'channelId', 'channel', (admin, id, requestId) => service.removeChannel(admin, id, requestId), 'Unable to remove channel')
  mutate('/v1/admin/content/channels/:channelId/restore', 'channelId', 'channel', (admin, id, requestId) => service.restoreChannel(admin, id, requestId), 'Unable to restore channel')

  // Communities
  list(
    '/v1/admin/content/communities',
    {ownerActorId: {type: 'string', minLength: 1, maxLength: 200}, featuredOnly: {type: 'boolean'}},
    q => service.listCommunities(q),
    'Unable to list communities',
  )
  getOne('/v1/admin/content/communities/:communityId', 'communityId', id => service.getCommunity(id), 'Unable to load community')
  mutate('/v1/admin/content/communities/:communityId/feature', 'communityId', 'community', (admin, id, requestId) => service.setCommunityFeatured(admin, id, true, requestId), 'Unable to feature community')
  mutate('/v1/admin/content/communities/:communityId/unfeature', 'communityId', 'community', (admin, id, requestId) => service.setCommunityFeatured(admin, id, false, requestId), 'Unable to unfeature community')
  mutate('/v1/admin/content/communities/:communityId/remove', 'communityId', 'community', (admin, id, requestId) => service.removeCommunity(admin, id, requestId), 'Unable to remove community')
  mutate('/v1/admin/content/communities/:communityId/restore', 'communityId', 'community', (admin, id, requestId) => service.restoreCommunity(admin, id, requestId), 'Unable to restore community')
}
