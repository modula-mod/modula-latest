import type {FastifyInstance} from 'fastify'
import {sql} from 'kysely'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {AttachmentFocalPointService, focalPointFromMetadata} from '../domains/attachments/focal-point.js'
import {AttachmentService} from '../domains/attachments/service.js'
import {StorageSummaryService} from '../domains/attachments/storage-summary.js'
import {PostRepository} from '../domains/posts/repository.js'
import {ProfileRepository} from '../domains/profiles/repository.js'
import {MessagingService} from '../domains/messaging/service.js'
import {E2eeService} from '../domains/e2ee/service.js'
import {StoryService, storyItemLiveCutoff} from '../domains/stories/service.js'
import {StorySocialService} from '../domains/stories/social.js'
import {socialFeatures} from '../config/env.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {sendStoredMediaFile} from './media-response.js'
import {collectionPermission, GreenfieldModuleRuntimeAccessService, mediaPermission} from '../modules/runtime-access.js'

function sendError(reply: any, code: any, message: string, requestId: string) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId))
}

/**
 * Download disposition for file kinds. The stored name was already reduced
 * to a leaf at upload, but a header gets its own sanitising: no path, no
 * controls, no quote or backslash that could break out of the quoted form,
 * with the real name carried in the RFC 5987 form. Encrypted blobs arrive
 * here already scrubbed to blob.bin by the envelope binding.
 */
function attachmentDisposition(filename: string): string {
  const leaf = filename.replace(/\\/g, '/').split('/').pop() ?? ''
  // Truncate by code point, never UTF-16 unit, and drop lone surrogates:
  // half a surrogate pair makes encodeURIComponent throw. The asterisk is
  // encoded too -- it is not an RFC 5987 attr-char.
  const cleaned = [...leaf.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '').trim()].slice(0, 240).join('') || 'file'
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').trim() || 'file'
  const encoded = encodeURIComponent(cleaned).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT'].includes(code)) {
    return sendError(reply, code, error.message ?? fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

export async function registerAttachmentRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {writeConfig: Record<string, unknown>; feedConfig: Record<string, unknown>; mediaContentConfig: Record<string, unknown>; mutationsAllowed: boolean},
) {
  const attachments = new AttachmentService(db, config)
  const storageSummary = new StorageSummaryService(db)
  const focalPoints = new AttachmentFocalPointService(db)
  const posts = new PostRepository(db, config.publicApiUrl)
  const profiles = new ProfileRepository(db)
  const stories = new StoryService(db, config)
  const storySocial = new StorySocialService(db, stories, config.publicApiUrl)
  const highlightsEnabled = socialFeatures(config).storyHighlights
  const messaging = new MessagingService(db, {publicApiUrl: config.publicApiUrl})
  const e2ee = new E2eeService(db)
  const moduleAccess = new GreenfieldModuleRuntimeAccessService(db, config)
  const {writeConfig, feedConfig, mediaContentConfig, mutationsAllowed} = options

  // One viewer check for the original and both derivatives: a URL alone
  // never grants access to a private attachment.
  const canViewAttachment = async (request: any, attachmentId: string, ownerAccountId: string): Promise<boolean> => {
    // A bound encrypted blob whose envelope is deleted, expired or
    // malformed is denied to everyone at once, the owner included, before
    // any ordinary owner or binding check can allow it.
    if ((await e2ee.boundE2eeBlobIsLive(attachmentId)) === false) return false
    let allowed = request.auth?.accountId === ownerAccountId
    if (!allowed) {
      const profileBinding = await db.selectFrom('profile_media as media')
        .innerJoin('profiles as profile', 'profile.id', 'media.profile_id')
        .select(['profile.id'])
        .where('media.attachment_id', '=', attachmentId)
        .where('profile.deleted_at', 'is', null)
        .executeTakeFirst()
      allowed = Boolean(profileBinding && await profiles.getById(profileBinding.id, request.auth?.actorId ?? null))
    }
    if (!allowed) {
      // Identity-media history (188): a non-deleted picture/cover item is
      // visible exactly where its profile is, current or not. A deleted
      // item's attachment is expired, so it answers nobody here either.
      const historyBinding = await db.selectFrom('greenfield_profile_media_items as item')
        .innerJoin('profiles as profile', 'profile.id', 'item.profile_id')
        .select(['profile.id'])
        .where('item.attachment_id', '=', attachmentId)
        .where('item.deleted_at', 'is', null)
        .where('profile.deleted_at', 'is', null)
        .executeTakeFirst()
      allowed = Boolean(historyBinding && await profiles.getById(historyBinding.id, request.auth?.actorId ?? null))
    }
    if (!allowed) {
      const bindings = await db.selectFrom('post_content').select('post_id').where('attachment_id', '=', attachmentId).execute()
      for (const binding of bindings) {
        if (await posts.getById(binding.post_id, request.auth?.actorId ?? null)) { allowed = true; break }
      }
    }
    if (!allowed) {
      // Poll choice images (find 405): visible wherever the poll's post
      // is visible, nowhere else. getById carries the post boundary
      // whole (audience, blocks, deletion), so moderation and deletion
      // of the post govern the image exactly as they govern post content.
      const pollBindings = await db.selectFrom('greenfield_post_poll_options as option')
        .innerJoin('greenfield_post_polls as poll', 'poll.poll_id', 'option.poll_id')
        .select('poll.post_id')
        .where('option.image_attachment_id', '=', attachmentId)
        .where('poll.deleted_at', 'is', null)
        .execute()
      for (const binding of pollBindings) {
        if (await posts.getById(binding.post_id, request.auth?.actorId ?? null)) { allowed = true; break }
      }
    }
    if (!allowed) {
      // Comment media: visible wherever the comment's post is visible.
      const commentBindings = await db.selectFrom('greenfield_comments').select('post_id')
        .where('deleted_at', 'is', null)
        .where(sql<boolean>`media @> ${JSON.stringify([{type: 'attachment', attachmentId}])}::jsonb`)
        .limit(5).execute()
      for (const binding of commentBindings) {
        if (await posts.getById(binding.post_id, request.auth?.actorId ?? null)) { allowed = true; break }
      }
    }
    if (!allowed) {
      // Community artwork and event covers inherit the community boundary.
      // Private assets require a current active membership; knowing the
      // attachment identifier never grants access.
      const communityBinding = await db
        .selectFrom('greenfield_communities as community')
        .leftJoin('greenfield_community_events as event', join => join
          .onRef('event.community_id', '=', 'community.community_id')
          .on('event.deleted_at', 'is', null))
        .select(['community.community_id', 'community.visibility'])
        .where('community.deleted_at', 'is', null)
        .where(eb => eb.or([
          eb('community.icon_attachment_id', '=', attachmentId),
          eb('community.cover_attachment_id', '=', attachmentId),
          eb('event.cover_attachment_id', '=', attachmentId),
        ]))
        .executeTakeFirst()
      if (communityBinding?.visibility === 'public') {
        allowed = true
      } else if (communityBinding && request.auth?.actorId) {
        allowed = Boolean(await db.selectFrom('greenfield_community_memberships').select('actor_id')
          .where('community_id', '=', communityBinding.community_id)
          .where('actor_id', '=', request.auth.actorId).where('status', '=', 'active').executeTakeFirst())
      }
    }
    if (!allowed && request.auth?.actorId) {
      // Direct and group message attachments (voice notes): only active
      // members of the conversation, never for unsent messages, and never
      // across a block inside a group.
      allowed = await messaging.canViewMessageAttachment(request.auth.actorId, attachmentId)
    }
    if (!allowed && request.auth?.actorId) {
      // Encrypted media: the recipient of the live bound envelope only,
      // with active membership and no block either way. The blob URL is
      // never public and a known id grants nothing.
      allowed = await e2ee.canViewE2eeAttachment(request.auth.actorId, attachmentId)
    }
    if (!allowed) {
      // Story media follows the story group's visibility and block policy. An
      // attachment URL alone never grants access to private story content.
      const storyBinding = await db.selectFrom('greenfield_story_items as item')
        .innerJoin('greenfield_story_groups as group', 'group.group_id', 'item.group_id')
        .select(['group.owner_actor_id', 'group.visibility', 'group.expires_at', 'group.deleted_at'])
        .where('item.attachment_id', '=', attachmentId)
        .where('item.status', '=', 'ready')
        .where('item.deleted_at', 'is', null)
        .where('item.created_at', '>', storyItemLiveCutoff())
        .executeTakeFirst()
      if (storyBinding && !storyBinding.deleted_at && storyBinding.expires_at > new Date()) {
        allowed = await stories.canViewGroup(
          request.auth?.actorId ?? null,
          storyBinding.owner_actor_id,
          storyBinding.visibility,
        )
      }
      if (!allowed && highlightsEnabled) {
        // Story media kept by an active highlight (beyond 24h).
        allowed = await storySocial.canViewHighlightedMedia(request.auth?.actorId ?? null, {attachmentId})
      }
    }
    if (!allowed && request.auth?.accountId) {
      const moduleBindings = await db.selectFrom('greenfield_module_record_media_bindings as binding')
        .innerJoin('greenfield_module_records as record', join => join
          .onRef('record.account_id', '=', 'binding.record_owner_account_id').onRef('record.module_id', '=', 'binding.module_id')
          .onRef('record.collection', '=', 'binding.record_type').onRef('record.record_id', '=', 'binding.record_id'))
        .select(['binding.record_owner_account_id', 'binding.module_id', 'binding.record_type', 'binding.record_id'])
        .where('binding.asset_id', '=', attachmentId).where('record.deleted_at', 'is', null).limit(20).execute()
      for (const binding of moduleBindings) {
        const owns = binding.record_owner_account_id === request.auth.accountId
        const share = owns ? true : Boolean(await db.selectFrom('greenfield_module_record_shares').select('share_id')
          .where('owner_account_id', '=', binding.record_owner_account_id).where('recipient_account_id', '=', request.auth.accountId)
          .where('module_id', '=', binding.module_id).where('record_type', '=', binding.record_type).where('record_id', '=', binding.record_id)
          .where('revoked_at', 'is', null).where(eb => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date())])).executeTakeFirst())
        if (!share) continue
        try {
          const runtime = await moduleAccess.resolve(request.auth.accountId, binding.module_id, {requireEnabled: true})
          moduleAccess.enforceCapability(runtime, collectionPermission(binding.module_id, binding.record_type, 'read'))
          moduleAccess.enforceCapability(runtime, mediaPermission(binding.module_id, binding.record_type, 'read'))
          allowed = true
          break
        } catch {
          // Asset identifiers do not bypass module trust, permission review or record access.
        }
      }
    }
    return allowed
  }


  // Find 112 server slice: own server-recorded storage only. The account
  // comes from the session, never the query, and unavailable ledgers
  // (device cache, quotas, rules) are named in the payload, not estimated.
  app.get('/v1/me/storage-summary', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await storageSummary.ownSummary(auth.accountId), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load storage summary')
    }
  })

  app.post('/v1/attachments/uploads', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'attachment:upload')
    if (!auth) return
    try {
      const created = await attachments.createUpload(auth.accountId, (request.body ?? {}) as any)
      request.log.info({uploadId: created.uploadId, attachmentId: created.attachmentId}, 'attachment upload session created')
      return reply.code(201).send(successEnvelope(created, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to create upload session')
    }
  })

  app.put('/v1/attachments/uploads/:uploadId/content', {
    ...writeConfig,
    bodyLimit: 100 * 1024 * 1024,
  }, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'attachment:upload')
    if (!auth) return
    const {uploadId} = request.params as {uploadId: string}
    try {
      const attachment = await attachments.upload(auth.accountId, uploadId, request.body as any)
      request.log.info({uploadId, attachmentId: attachment.id, status: attachment.status}, 'attachment upload verified')
      return reply.send(successEnvelope({attachment}, request.id))
    } catch (error) {
      request.log.warn({uploadId, code: (error as any)?.code}, 'attachment upload rejected')
      return mapError(reply, error, request.id, 'Unable to upload attachment')
    }
  })

  app.get('/v1/attachments/:attachmentId', feedConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'attachment:upload')
    if (!auth) return
    try {
      const {attachmentId} = request.params as {attachmentId: string}
      return reply.send(successEnvelope({attachment: await attachments.status(auth.accountId, attachmentId)}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to load attachment')
    }
  })

  app.delete('/v1/attachments/:attachmentId', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'attachment:upload')
    if (!auth) return
    try {
      const {attachmentId} = request.params as {attachmentId: string}
      await attachments.removeOrphan(auth.accountId, attachmentId)
      return reply.send(successEnvelope({deleted: true}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to remove attachment')
    }
  })


  // Find 856 — Keep This in Frame. The owner sets or clears the one
  // normalised point a crop must not lose; reading it shares the media
  // bytes' viewer check exactly, so the point is never more public than
  // the picture. It also rides inline on the attachment DTO wherever
  // that is built (post content, the owner's attachment status).
  app.put('/v1/attachments/:attachmentId/focal-point', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'attachment:upload')
    if (!auth) return
    const {attachmentId} = request.params as {attachmentId: string}
    try {
      const focalPoint = await focalPoints.set(auth.accountId, attachmentId, request.body ?? {})
      return reply.send(successEnvelope({attachmentId, focalPoint}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to set the focal point')
    }
  })

  app.delete('/v1/attachments/:attachmentId/focal-point', writeConfig, async (request, reply) => {
    if (!mutationsAllowed) return sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', request.id)
    const auth = requireCapability(request, reply, 'attachment:upload')
    if (!auth) return
    const {attachmentId} = request.params as {attachmentId: string}
    try {
      await focalPoints.clear(auth.accountId, attachmentId)
      return reply.send(successEnvelope({attachmentId, focalPoint: null}, request.id))
    } catch (error) {
      return mapError(reply, error, request.id, 'Unable to clear the focal point')
    }
  })

  app.get('/v1/attachments/:attachmentId/focal-point', feedConfig, async (request, reply) => {
    const {attachmentId} = request.params as {attachmentId: string}
    const row = await db.selectFrom('attachments').select(['owner_account_id', 'status', 'kind', 'metadata'])
      .where('attachment_id', '=', attachmentId).executeTakeFirst()
    if (!row || row.status !== 'ready') return sendError(reply, 'NOT_FOUND', 'Attachment not found', request.id)
    if (!(await canViewAttachment(request, attachmentId, row.owner_account_id))) {
      return sendError(reply, 'FORBIDDEN', 'Attachment unavailable', request.id)
    }
    const focalPoint = row.kind === 'image' ? focalPointFromMetadata(row.metadata) ?? null : null
    return reply.send(successEnvelope({attachmentId, focalPoint}, request.id))
  })

  // Media bytes get the playback rate limit, not the feed's, and full byte
  // ranges: a player that cannot read the tail of a phone MP4 (moov atom at
  // the end) cannot play it at all. Authorisation runs before the file is
  // statted, so a private attachment reveals no size, ETag or range answer.
  app.get('/v1/attachments/:attachmentId/content', mediaContentConfig, async (request, reply) => {
    const {attachmentId} = request.params as {attachmentId: string}
    const row = await db.selectFrom('attachments').select(['owner_account_id', 'status', 'kind', 'original_filename'])
      .where('attachment_id', '=', attachmentId).executeTakeFirst()
    if (!row || row.status !== 'ready') return sendError(reply, 'NOT_FOUND', 'Attachment not found', request.id)
    if (!(await canViewAttachment(request, attachmentId, row.owner_account_id))) {
      return sendError(reply, 'FORBIDDEN', 'Attachment unavailable', request.id)
    }
    const stored = await attachments.openStored(attachmentId)
    if (!stored) return sendError(reply, 'NOT_FOUND', 'Attachment not found', request.id)
    // Files download, they do not render in our origin: pdf, document and
    // opaque blobs get an attachment disposition (nosniff rides every media
    // answer). Photo, video and audio keep inline playback with ranges.
    if (row.kind === 'pdf' || row.kind === 'document' || row.kind === 'unknown') {
      reply.header('Content-Disposition', attachmentDisposition(row.original_filename))
    }
    return sendStoredMediaFile(request, reply, stored)
  })

  // Generated derivatives share /content's authorization exactly. A
  // missing derivative (keys unset, or the file gone) is a 404, the same
  // as an unready original; the DTO only advertises URLs once the keys
  // exist, so a client should not normally hit that case.
  const serveDerivative = async (kind: 'thumbnail' | 'preview', request: any, reply: any) => {
    const {attachmentId} = request.params as {attachmentId: string}
    const row = await db.selectFrom('attachments')
      .select(['owner_account_id', 'status', 'thumbnail_key', 'preview_key'])
      .where('attachment_id', '=', attachmentId).executeTakeFirst()
    const key = kind === 'thumbnail' ? row?.thumbnail_key : row?.preview_key
    if (!row || row.status !== 'ready' || !key) return sendError(reply, 'NOT_FOUND', 'Attachment not found', request.id)
    if (!(await canViewAttachment(request, attachmentId, row.owner_account_id))) {
      return sendError(reply, 'FORBIDDEN', 'Attachment unavailable', request.id)
    }
    const stored = await attachments.openDerivative(attachmentId, kind)
    if (!stored) return sendError(reply, 'NOT_FOUND', 'Attachment not found', request.id)
    return sendStoredMediaFile(request, reply, stored)
  }
  // Both paths are literal so the API Atlas static route scan can match
  // them; a loop over a template string left them runtime-only.
  app.get('/v1/attachments/:attachmentId/thumbnail', mediaContentConfig, async (request, reply) => serveDerivative('thumbnail', request, reply))
  app.get('/v1/attachments/:attachmentId/preview', mediaContentConfig, async (request, reply) => serveDerivative('preview', request, reply))
}
