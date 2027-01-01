import type {FastifyInstance} from 'fastify'
import websocket from '@fastify/websocket'

import type {ModulaDb} from '../database/client.js'
import {CommentService} from '../domains/comments/service.js'
import {MessagingRealtimeHub, POST_TOPICS_MAX_PER_SOCKET, type MessagingRealtimeEvent, type MessagingSubscriber} from '../domains/messaging/realtime-hub.js'
import {MESSAGING_FEATURES_ALL_OFF, SOCIAL_FEATURES_ALL_OFF, type MessagingFeaturesConfig, type SocialFeaturesConfig, type TeenSafetyConfig} from '../config/env.js'
import {MessagingFeaturesService} from '../domains/messaging/features4.js'
import {InMailFolderService} from '../domains/messaging/inmail-folders.js'
import {messagingFeaturesCapabilities, registerMessagingFeaturesRoutes, type MessagingFeaturesHooks} from './register-messaging-features-routes.js'
import {
  GROUP_MAX_MEMBERS,
  MESSAGE_ATTACHMENTS_MAX,
  MESSAGE_EXCLUDED_MIME_TYPES,
  MESSAGE_MEDIA_ATTACHMENT_KINDS,
  MessagingService,
  PRESENCE_ONLINE_MS,
  TYPING_TTL_MS,
  VOICE_NOTE_MAX_MS,
  type MessageDto,
} from '../domains/messaging/service.js'
import {enqueuePush} from '../domains/push/service.js'
import {messagePushDelivery} from '../domains/messaging/push-copy.js'
import {AttachmentPolicy} from '../domains/attachments/policy.js'
import {E2EE_MEDIA_MAX_ATTACHMENTS, E2EE_MEDIA_MAX_BLOB_BYTES} from '../domains/e2ee/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

/** Socket heartbeat: clients ping at this interval; presence is refreshed at most once per interval. */
export const MESSAGING_SOCKET_HEARTBEAT_MS = 25_000
const MESSAGING_FRAME_MAX_BYTES = 8192

function mapDomainError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error?.code
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'CONFLICT' || code === 'MAILBOX_CREDENTIAL_UNAVAILABLE' || code === 'CONVERSATION_ENCRYPTED') {
    // Structured details a domain error deliberately carries (for example
    // the unavailable handles of a refused group) ride the envelope's
    // details field; anything else stays message-only.
    const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : undefined
    return reply.code(statusForError(code)).send(failureEnvelope(code, error.message ?? fallback, requestId, {details}))
  }
  const route = reply.request?.routeOptions?.url ?? reply.request?.raw?.url
  reply.log?.error?.(
    {
      requestId,
      route,
      error: {
        name: error?.name,
        message: error?.message,
        stack: error?.stack,
        ...(error?.code !== undefined ? {code: error.code} : {}),
      },
    },
    fallback,
  )
  return reply.code(statusForError('SERVER_ERROR')).send(failureEnvelope('SERVER_ERROR', fallback, requestId))
}

const idParams = {
  schema: {
    params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', minLength: 1, maxLength: 64}}},
  },
}

/**
 * Idempotency-Key for the In-Mail send routes: the `Idempotency-Key`
 * header first (what the native client sends, one UUID per submit), then
 * `X-Idempotency-Key`, then a body `idempotencyKey`. Mirrors the helper in
 * register-routes.ts; kept local to avoid a require cycle.
 */
function inmailIdempotencyKey(request: any, body: unknown): string | undefined {
  const header = request.headers?.['idempotency-key'] ?? request.headers?.['x-idempotency-key']
  if (typeof header === 'string' && header.trim()) return header.trim()
  if (body && typeof body === 'object' && typeof (body as any).idempotencyKey === 'string') {
    const value = (body as any).idempotencyKey.trim()
    return value || undefined
  }
  return undefined
}

const startConversationBody = {
  attachValidation: true,
  schema: {
    body: {
      type: 'object',
      // Fastify's default Ajv configuration removes unknown fields when this
      // is false. Keep them for the authenticated handler to reject instead.
      additionalProperties: true,
      required: ['handle'],
      properties: {
        handle: {type: 'string', minLength: 1, maxLength: 80},
        text: {type: 'string', maxLength: 5_000},
      },
    },
  },
}

/**
 * Direct messages, message requests and In-Mail. Every route requires an
 * authenticated actor; membership is enforced in MessagingService.
 */
export async function registerMessagingRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  options: {
    feedConfig: Record<string, any>
    writeConfig: Record<string, any>
    publicApiUrl?: string
    /** Photo/video message kinds. Off unless explicitly enabled. */
    mediaEnabled?: boolean
    hub?: MessagingRealtimeHub
    /** Calls capability block (see register-calls-routes). Absent means calls are off. */
    callsCapabilities?: Record<string, unknown>
    /** Additive social feature switches (mark unread, live comments). */
    features?: Partial<SocialFeaturesConfig>
    /** Messaging features 4 switches (pins, saved, scheduled, disappearing, folders, ...). */
    messagingFeatures?: Partial<MessagingFeaturesConfig>
    /** P17 teen-safety policy (age thresholds, defaults). Defaults apply when omitted. */
    teenSafety?: TeenSafetyConfig
    /** PQXDH capability block (design section 5.2). Absent means PQ is off. */
    e2eePqCapabilities?: {enabled: boolean; kem: string}
    /** E2EE DMs switch, for the honest e2ee capability block. Absent means off. */
    e2eeEnabled?: boolean
  },
): Promise<{hub: MessagingRealtimeHub; messaging: MessagingService; featureHooks: MessagingFeaturesHooks}> {
  const messaging = new MessagingFeaturesService(db, {publicApiUrl: options.publicApiUrl, teenSafety: options.teenSafety})
  const inmailFolders = new InMailFolderService(db, {publicApiUrl: options.publicApiUrl})
  const messagingFeatures: MessagingFeaturesConfig = {...MESSAGING_FEATURES_ALL_OFF, ...(options.messagingFeatures ?? {})}
  const hub = options.hub ?? new MessagingRealtimeHub()
  const mediaEnabled = options.mediaEnabled === true
  const e2eeEnabled = options.e2eeEnabled === true
  const mediaDefinitions = AttachmentPolicy.definitionsForKinds(MESSAGE_MEDIA_ATTACHMENT_KINDS)
    .filter(item => !MESSAGE_EXCLUDED_MIME_TYPES.includes(item.mimeType))
  const attachmentMaxBytesByKind = Object.fromEntries(
    MESSAGE_MEDIA_ATTACHMENT_KINDS.map(kind => [kind, Math.max(...mediaDefinitions.filter(item => item.kind === kind).map(item => item.maxBytes))]),
  )
  const features: SocialFeaturesConfig = {...SOCIAL_FEATURES_ALL_OFF, ...(options.features ?? {})}
  const comments = new CommentService(db, options.publicApiUrl)
  const {feedConfig, writeConfig} = options
  const publish = (request: any, recipients: Promise<string[]> | string[], event: MessagingRealtimeEvent) => {
    Promise.resolve(recipients)
      .then(ids => hub.publish(ids, event))
      .catch(error => request.log.warn({error: error?.message, type: event.type}, 'messaging realtime publish failed'))
  }
  const toMembers = (request: any, conversationId: string, actorId: string, event: MessagingRealtimeEvent, includeActor = true) =>
    publish(request, messaging.realtimeRecipients(conversationId, actorId, {includeActor}), event)
  const read = (extra: Record<string, any> = {}) => ({...feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...writeConfig, ...extra})
  const featureHooks = registerMessagingFeaturesRoutes(app, db, {
    messaging, inmailFolders, hub, features: messagingFeatures, mediaEnabled, read, write, toMembers,
    notify: (sender, conversationId, message, mentioned) => notifyConversationMembers(db, messaging, sender, conversationId, message, mentioned),
  })

  /** In-Mail folders are behind the messaging-features switch, like the chat folders. */
  const inmailFoldersDisabled = (reply: any, request: any) => {
    if (messagingFeatures.inMailFolders) return false
    reply.code(statusForError('CAPABILITY_DISABLED')).send(failureEnvelope('CAPABILITY_DISABLED', 'In-Mail folders are not available', request.id))
    return true
  }
  const publishInMailFoldersUpdated = (actorId: string) => {
    hub.publish([actorId], {type: 'messaging.inmail.folders.updated', at: new Date().toISOString()})
  }

  app.get('/v1/conversations', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const q = request.query as {cursor?: string; limit?: string; archived?: string}
    try {
      return reply.send(successEnvelope(await messaging.listConversations(auth.actorId, q.cursor, q.limit, q.archived), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load conversations')
    }
  })

  app.get('/v1/conversations/unread', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await messaging.unreadSummary(auth.actorId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load unread count')
    }
  })

  app.post('/v1/conversations', write(startConversationBody), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    if (request.validationError) {
      return reply.code(statusForError('VALIDATION_FAILED')).send(failureEnvelope('VALIDATION_FAILED', 'Invalid conversation request', request.id))
    }
    const body = (request.body ?? {}) as {handle?: unknown; text?: unknown}
    if (Object.keys(body).some(key => key !== 'handle' && key !== 'text')) {
      return reply.code(statusForError('VALIDATION_FAILED')).send(failureEnvelope('VALIDATION_FAILED', 'Invalid conversation request', request.id))
    }
    try {
      const result = await messaging.startConversation(auth.actorId, body)
      if (result.created) return reply.code(201).send(successEnvelope(result, request.id))
      return reply.code(200).send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to start conversation')
    }
  })

  app.get('/v1/conversations/:id/messages', read(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    const q = request.query as {cursor?: string; limit?: string; topicId?: string}
    try {
      return reply.send(successEnvelope(await messaging.listMessages(auth.actorId, id, q.cursor, q.limit, q.topicId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load messages')
    }
  })

  app.post('/v1/conversations/:id/messages', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    const body = (request.body ?? {}) as {text?: unknown; replyToMessageId?: unknown; clientMessageId?: unknown; kind?: unknown; attachments?: unknown; topicId?: unknown}
    try {
      const result = await messaging.sendDetailed(auth.actorId, id, body, {accountId: auth.accountId, mediaEnabled, disappearingEnabled: messagingFeatures.disappearingMessages})
      if (!result.created) return reply.code(200).send(successEnvelope({message: result.message, duplicate: true}, request.id))
      await notifyConversationMembers(db, messaging, auth.actorId, id, result.message, result.mentionedActorIds)
        .catch(error => request.log.warn({error: error?.message}, 'message push enqueue failed'))
      toMembers(request, id, auth.actorId, {
        type: 'message.created', conversationId: id, messageId: result.message.id, senderId: auth.actorId,
        kind: result.message.kind ?? 'text', sentAt: result.message.sentAt,
      })
      return reply.code(201).send(successEnvelope({message: result.message}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send message')
    }
  })

  app.post('/v1/conversations/:id/read', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      await messaging.markRead(auth.actorId, id)
      const readAt = new Date().toISOString()
      publish(request, messaging.receiptRecipients(id, auth.actorId), {type: 'read', conversationId: id, actorId: auth.actorId, readAt})
      // Other devices of the reader clear their unread badge too.
      hub.publish([auth.actorId], {type: 'read', conversationId: id, actorId: auth.actorId, readAt})
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to mark conversation read')
    }
  })

  /**
   * Mark a conversation unread for the caller only (capability `markUnread`).
   * last_read_at is untouched, so other members' read receipts are not
   * revoked; POST /read (or `{"unread": false}`) clears the marker.
   */
  app.post('/v1/conversations/:id/unread', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!features.markUnread) {
      return reply.code(statusForError('CAPABILITY_DISABLED')).send(failureEnvelope('CAPABILITY_DISABLED', 'Mark unread is not available', request.id))
    }
    const {id} = request.params as {id: string}
    const body = (request.body ?? {}) as {unread?: unknown}
    if (body.unread !== undefined && typeof body.unread !== 'boolean') {
      return reply.code(statusForError('VALIDATION_FAILED')).send(failureEnvelope('VALIDATION_FAILED', 'unread must be a boolean', request.id))
    }
    try {
      const result = await messaging.setMarkedUnread(auth.actorId, id, body.unread !== false)
      hub.publish([auth.actorId], {type: 'conversation.unread', conversationId: id, actorId: auth.actorId, markedUnread: result.markedUnread, at: new Date().toISOString()})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to mark conversation unread')
    }
  })

  // ---- messaging v2 ---------------------------------------------------

  const messageParams = {
    schema: {
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'messageId'],
        properties: {id: {type: 'string', minLength: 1, maxLength: 64}, messageId: {type: 'string', minLength: 1, maxLength: 64}},
      },
    },
  }

  app.patch('/v1/conversations/:id/messages/:messageId', write(messageParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    try {
      const message = await messaging.editMessage(auth.actorId, id, messageId, (request.body ?? {}) as {text?: unknown})
      toMembers(request, id, auth.actorId, {type: 'message.updated', conversationId: id, messageId})
      return reply.send(successEnvelope({message}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to edit message')
    }
  })

  app.delete('/v1/conversations/:id/messages/:messageId', write(messageParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    try {
      await messaging.unsendMessage(auth.actorId, id, messageId)
      toMembers(request, id, auth.actorId, {type: 'message.deleted', conversationId: id, messageId})
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to unsend message')
    }
  })

  app.put('/v1/conversations/:id/messages/:messageId/reactions', write(messageParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    try {
      const result = await messaging.react(auth.actorId, id, messageId, (request.body ?? {}) as {emoji?: unknown}, true)
      toMembers(request, id, auth.actorId, {type: 'reaction.changed', conversationId: id, messageId})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to react')
    }
  })

  app.delete('/v1/conversations/:id/messages/:messageId/reactions', write(messageParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    const q = request.query as {emoji?: string}
    try {
      const result = await messaging.react(auth.actorId, id, messageId, {emoji: q.emoji}, false)
      toMembers(request, id, auth.actorId, {type: 'reaction.changed', conversationId: id, messageId})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to remove reaction')
    }
  })

  app.post('/v1/conversations/:id/typing', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const published = await messaging.setTyping(auth.actorId, id)
      if (published) {
        toMembers(request, id, auth.actorId, {type: 'typing', conversationId: id, actorId: auth.actorId, expiresAt: new Date(Date.now() + TYPING_TTL_MS).toISOString()}, false)
      }
      return reply.send(successEnvelope({ok: true, published}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update typing')
    }
  })

  app.get('/v1/conversations/:id/typing', read(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await messaging.typing(auth.actorId, id), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load typing')
    }
  })

  app.post('/v1/conversations/:id/mute', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await messaging.setMuted(auth.actorId, id, (request.body ?? {}) as {muted?: unknown; until?: unknown}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update mute')
    }
  })

  app.post('/v1/conversations/:id/archive', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope(await messaging.setArchived(auth.actorId, id, (request.body ?? {}) as {archived?: unknown}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update archive')
    }
  })

  // ---- messaging v3 ---------------------------------------------------

  const memberParams = {
    schema: {
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'actorId'],
        properties: {id: {type: 'string', minLength: 1, maxLength: 64}, actorId: {type: 'string', minLength: 1, maxLength: 64}},
      },
    },
  }

  /** Server-declared messaging capabilities so the client never guesses. */
  app.get('/v1/messaging/capabilities', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    return reply.send(successEnvelope({
      version: 3,
      groups: true,
      maxGroupMembers: GROUP_MAX_MEMBERS,
      mentions: true,
      voiceNotes: true,
      voiceNoteMaxMs: VOICE_NOTE_MAX_MS,
      voiceNoteMimeTypes: ['audio/mp4', 'audio/mpeg', 'audio/wav'],
      photoVideo: mediaEnabled,
      // Files ride the same media kind and the same switch: audio, pdf and
      // document attachments are on exactly when photo and video are.
      files: mediaEnabled,
      attachmentMimeTypes: mediaDefinitions.map(item => item.mimeType),
      attachmentMaxBytesByKind,
      maxAttachmentsPerMessage: MESSAGE_ATTACHMENTS_MAX,
      e2ee: {
        enabled: e2eeEnabled,
        // Per-chat encrypted/standard choice: enable is key-guarded,
        // disable and the switch history answer even when enabled is
        // false, so a client can always offer the way back to standard.
        modeSwitch: true,
        media: e2eeEnabled,
        maxBlobBytes: E2EE_MEDIA_MAX_BLOB_BYTES,
        maxAttachmentsPerMessage: E2EE_MEDIA_MAX_ATTACHMENTS,
      },
      reactionDetails: true,
      groupReadReceipts: true,
      // Find 503: opt-in topics on a plaintext group, General is the un-topiced stream.
      groupTopics: {enabled: true, maxTopics: 50, adminsOnly: true, generalTopicId: null, deletion: false},
      historySearch: true,
      presence: true,
      presenceFocus: true,
      presenceOnlineWindowMs: PRESENCE_ONLINE_MS,
      realtime: {socketPath: '/v1/messaging/socket', heartbeatMs: MESSAGING_SOCKET_HEARTBEAT_MS, singleInstance: true},
      privacyControls: ['readReceipts', 'typingIndicators', 'presenceVisibility', 'notificationPreview'],
      idempotentSend: true,
      checklists: {enabled: true, maxItems: 100, itemReplies: true, encryptedChats: false},
      notificationActions: ['reply', 'markRead'],
      calls: options.callsCapabilities ?? {enabled: false, audio: false, video: false, voipPush: false},
      e2eePq: options.e2eePqCapabilities ?? {enabled: false, kem: 'ML-KEM-1024'},
      markUnread: features.markUnread,
      liveComments: features.liveComments
        ? {enabled: true, subscribeFrame: 'post.subscribe', unsubscribeFrame: 'post.unsubscribe', maxPostsPerSocket: POST_TOPICS_MAX_PER_SOCKET}
        : {enabled: false},
      ...messagingFeaturesCapabilities(messagingFeatures),
    }, request.id))
  })

  app.get('/v1/messaging/privacy', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope({privacy: await messaging.getPrivacy(auth.actorId)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load messaging privacy')
    }
  })

  app.patch('/v1/messaging/privacy', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {}
    try {
      return reply.send(successEnvelope({privacy: await messaging.updatePrivacy(auth.actorId, body)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update messaging privacy')
    }
  })

  app.post('/v1/groups', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    try {
      const conversation = await messaging.createGroup(auth.actorId, (request.body ?? {}) as Record<string, unknown>)
      toMembers(request, conversation.id, auth.actorId, {type: 'conversation.updated', conversationId: conversation.id, reason: 'membership'})
      return reply.code(201).send(successEnvelope({conversation}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to create group')
    }
  })

  app.get('/v1/groups/:id', read(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      return reply.send(successEnvelope({group: await messaging.getGroup(auth.actorId, id)}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load group')
    }
  })

  app.patch('/v1/groups/:id', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const group = await messaging.updateGroup(auth.actorId, id, (request.body ?? {}) as Record<string, unknown>)
      toMembers(request, id, auth.actorId, {type: 'conversation.updated', conversationId: id, reason: 'group-info'})
      return reply.send(successEnvelope({group}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update group')
    }
  })

  app.post('/v1/groups/:id/members', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const result = await messaging.addGroupMembers(auth.actorId, id, (request.body ?? {}) as {handles?: unknown})
      toMembers(request, id, auth.actorId, {type: 'conversation.updated', conversationId: id, reason: 'members'})
      hub.publish(result.added, {type: 'conversation.updated', conversationId: id, reason: 'membership'})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to add members')
    }
  })

  app.delete('/v1/groups/:id/members/:actorId', write(memberParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, actorId} = request.params as {id: string; actorId: string}
    try {
      const group = await messaging.removeGroupMember(auth.actorId, id, actorId)
      toMembers(request, id, auth.actorId, {type: 'conversation.updated', conversationId: id, reason: 'members'})
      hub.publish([actorId], {type: 'conversation.updated', conversationId: id, reason: 'membership'})
      return reply.send(successEnvelope({group}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to remove member')
    }
  })

  app.post('/v1/groups/:id/members/:actorId/role', write(memberParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id, actorId} = request.params as {id: string; actorId: string}
    try {
      const group = await messaging.setGroupRole(auth.actorId, id, actorId, (request.body ?? {}) as {role?: unknown})
      toMembers(request, id, auth.actorId, {type: 'conversation.updated', conversationId: id, reason: 'members'})
      return reply.send(successEnvelope({group}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to change role')
    }
  })

  app.post('/v1/groups/:id/leave', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      await messaging.leaveGroup(auth.actorId, id)
      toMembers(request, id, auth.actorId, {type: 'conversation.updated', conversationId: id, reason: 'members'})
      hub.publish([auth.actorId], {type: 'conversation.updated', conversationId: id, reason: 'membership'})
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to leave group')
    }
  })

  app.get('/v1/conversations/:id/messages/:messageId/reactions', read(messageParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    try {
      return reply.send(successEnvelope(await messaging.reactionDetails(auth.actorId, id, messageId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load reactions')
    }
  })

  app.get('/v1/conversations/:id/messages/:messageId/receipts', read(messageParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id, messageId} = request.params as {id: string; messageId: string}
    try {
      return reply.send(successEnvelope(await messaging.messageReceipts(auth.actorId, id, messageId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load read receipts')
    }
  })

  app.get('/v1/messages/search', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await messaging.searchMessages(auth.actorId, (request.query ?? {}) as Record<string, unknown>), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to search messages')
    }
  })

  app.post('/v1/presence/heartbeat', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      await messaging.touchPresence(auth.actorId)
      return reply.send(successEnvelope({ok: true, onlineWindowMs: PRESENCE_ONLINE_MS}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update presence')
    }
  })

  app.get('/v1/presence', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const q = (request.query ?? {}) as {actorIds?: unknown}
    try {
      return reply.send(successEnvelope(await messaging.presence(auth.actorId, q.actorIds, id => hub.isOnline(id)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load presence')
    }
  })

  // Focus (tab-bar S2b): the authenticated actor's own presence masking
  // (Invisible) and idle pinning. Own account only — the actor id always
  // comes from the session, never from the request.
  app.get('/v1/presence/focus', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await messaging.getFocus(auth.actorId, id => hub.isOnline(id)), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load focus')
    }
  })

  app.patch('/v1/presence/focus', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await messaging.setFocus(auth.actorId, (request.body ?? {}) as Record<string, unknown>), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update focus')
    }
  })

  // Realtime socket. Authentication and capability are checked in a route
  // preHandler, which runs after the global auth hook and BEFORE the upgrade
  // is accepted: an unauthenticated client receives 401 instead of a 101
  // handshake. Membership is re-derived from the database for every event.
  // The shared WebSocket server allows call-signalling frames (72 KiB, SDP);
  // messaging frames keep their own 8 KiB bound in the handler below.
  if (!app.hasDecorator('websocketServer')) await app.register(websocket, {options: {maxPayload: 72 * 1024}})
  const socketAuth = new WeakMap<object, {actorId: string}>()
  app.get('/v1/messaging/socket', {
    ...read(),
    websocket: true,
    preHandler: async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'social:read')
      if (!auth) return reply
      if (hub.connectionCount(auth.actorId) >= 5) {
        return reply.code(statusForError('CONFLICT')).send(failureEnvelope('CONFLICT', 'Too many open message sockets', request.id))
      }
      socketAuth.set(request, {actorId: auth.actorId})
    },
  } as any, async (socket: any, request: any) => {
    const auth = socketAuth.get(request)
    if (!auth) { socket.close(4401, 'Authentication required'); return }
    const send = (event: MessagingRealtimeEvent) => socket.send(JSON.stringify(event))
    const subscriber: MessagingSubscriber = {actorId: auth.actorId, send}
    const unsubscribe = hub.subscribe(subscriber)
    if (!unsubscribe) { socket.close(4429, 'Too many open message sockets'); return }
    let lastTouch = 0
    const touch = async (force = false) => {
      const now = Date.now()
      if (!force && now - lastTouch < MESSAGING_SOCKET_HEARTBEAT_MS) return
      lastTouch = now
      await messaging.touchPresence(auth.actorId, new Date(now)).catch(() => undefined)
    }
    const wasOnline = hub.connectionCount(auth.actorId) > 1
    await touch(true)
    if (!wasOnline) {
      publish(request, messaging.presenceRecipients(auth.actorId), {type: 'presence', actorId: auth.actorId, status: 'online', lastActiveAt: new Date().toISOString()})
    }
    send({type: 'hello', actorId: auth.actorId, heartbeatMs: MESSAGING_SOCKET_HEARTBEAT_MS})
    socket.on('message', async (raw: Buffer) => {
      if (raw.length > MESSAGING_FRAME_MAX_BYTES) { send({type: 'error', reason: 'too-large'}); return }
      let message: any
      try { message = JSON.parse(raw.toString('utf8')) } catch { send({type: 'error', reason: 'invalid-json'}); return }
      if (message?.type === 'ping') { await touch(); send({type: 'pong'}); return }
      if (message?.type === 'typing' && typeof message.conversationId === 'string' && message.conversationId.length <= 64) {
        const conversationId = message.conversationId
        try {
          if (await messaging.setTyping(auth.actorId, conversationId)) {
            toMembers(request, conversationId, auth.actorId, {type: 'typing', conversationId, actorId: auth.actorId, expiresAt: new Date(Date.now() + TYPING_TTL_MS).toISOString()}, false)
          }
        } catch {
          send({type: 'error', reason: 'not-found'})
        }
        return
      }
      if ((message?.type === 'post.subscribe' || message?.type === 'post.unsubscribe') && features.liveComments) {
        const postId = message.postId
        if (typeof postId !== 'string' || postId.length < 1 || postId.length > 64) { send({type: 'error', reason: 'invalid-post'}); return }
        if (message.type === 'post.unsubscribe') {
          hub.unfollowPost(subscriber, postId)
          send({type: 'post.unsubscribed', postId})
          return
        }
        // Same read policy as GET /v1/posts/:postId/comments (visibility, blocks).
        const allowed = await comments.canFollowPost(auth.actorId, postId).catch(() => false)
        if (closed) return
        if (!allowed) { send({type: 'error', reason: 'not-found'}); return }
        if (!hub.followPost(subscriber, postId)) { send({type: 'error', reason: 'too-many-posts'}); return }
        send({type: 'post.subscribed', postId})
        return
      }
      send({type: 'error', reason: 'unsupported'})
    })
    let closed = false
    socket.on('close', () => {
      closed = true
      hub.unfollowAllPosts(subscriber)
      unsubscribe()
      if (!hub.isOnline(auth.actorId)) {
        const at = new Date()
        messaging.touchPresence(auth.actorId, at).catch(() => undefined)
        publish(request, messaging.presenceRecipients(auth.actorId), {type: 'presence', actorId: auth.actorId, status: 'offline', lastActiveAt: at.toISOString()})
      }
    })
  })


  app.get('/v1/message-requests', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await messaging.listRequests(auth.actorId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load message requests')
    }
  })

  app.post('/v1/message-requests/:id/accept', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      const conversation = await messaging.acceptRequest(auth.actorId, id)
      return reply.send(successEnvelope({conversation}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to accept request')
    }
  })

  app.post('/v1/message-requests/:id/decline', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      await messaging.declineRequest(auth.actorId, id)
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to decline request')
    }
  })

  app.get('/v1/in-mail', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const q = request.query as {cursor?: string; limit?: string; folder?: unknown; category?: unknown; important?: unknown; unread?: unknown; q?: unknown}
    const folderParams = q.folder !== undefined || q.category !== undefined || q.important !== undefined || q.unread !== undefined
    if (folderParams && inmailFoldersDisabled(reply, request)) return
    try {
      const filters = await inmailFolders.resolveListFilter(auth.actorId, q)
      return reply.send(successEnvelope(await messaging.listInMail(auth.actorId, q.cursor, q.limit, filters), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load In-Mail')
    }
  })

  app.post('/v1/in-mail', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    // Extra fields ride through to composeInMail: `cc`/`bcc` for external
    // recipients, `from`/`sender` which send-as ignores (From is forced).
    const body = (request.body ?? {}) as {to?: unknown; subject?: unknown; body?: unknown; cc?: unknown; bcc?: unknown; from?: unknown; sender?: unknown}
    try {
      const composed = await messaging.composeInMail(auth.actorId, body, {idempotencyKey: inmailIdempotencyKey(request, body)})
      return reply.code(composed.created ? 201 : 200).send(successEnvelope({thread: composed.thread}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send In-Mail')
    }
  })

  app.get('/v1/in-mail/:id', read(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    const q = request.query as {fullBody?: string}
    const fullBody = q.fullBody === 'true' || q.fullBody === '1'
    try {
      return reply.send(successEnvelope(await messaging.getInMail(auth.actorId, id, {fullBody}), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load In-Mail')
    }
  })

  app.post('/v1/in-mail/:id/replies', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'post:engage')
    if (!auth) return
    const {id} = request.params as {id: string}
    const body = (request.body ?? {}) as {body?: unknown; to?: unknown; cc?: unknown; bcc?: unknown; from?: unknown; sender?: unknown}
    try {
      const replied = await messaging.replyInMail(auth.actorId, id, body, {idempotencyKey: inmailIdempotencyKey(request, body)})
      return reply.code(replied.created ? 201 : 200).send(successEnvelope({message: replied.message}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to send reply')
    }
  })

  // ---- In-Mail folders (migration 106) -----------------------------------

  app.post('/v1/in-mail/:id/move', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || inmailFoldersDisabled(reply, request)) return
    const {id} = request.params as {id: string}
    try {
      const result = await inmailFolders.moveThread(auth.actorId, id, (request.body ?? {}) as Record<string, unknown>)
      publishInMailFoldersUpdated(auth.actorId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to move In-Mail thread')
    }
  })

  app.post('/v1/in-mail/:id/important', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || inmailFoldersDisabled(reply, request)) return
    const {id} = request.params as {id: string}
    try {
      const result = await inmailFolders.setImportant(auth.actorId, id, (request.body ?? {}) as Record<string, unknown>)
      publishInMailFoldersUpdated(auth.actorId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update Important flag')
    }
  })

  /**
   * Mark an In-Mail thread read for the caller (A12). The generic
   * POST /v1/conversations/:id/read stays chat-scoped — its membership
   * check 404s for kind 'inmail' — so In-Mail gets its own route, next
   * to move/important. Unlike chat, no read receipt is published to
   * other members: GET /v1/in-mail/:id already marks read silently.
   * Other devices of the reader clear their badge via the hub event.
   */
  app.post('/v1/in-mail/:id/read', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    const {id} = request.params as {id: string}
    try {
      await messaging.markRead(auth.actorId, id, 'inmail')
      const readAt = new Date().toISOString()
      hub.publish([auth.actorId], {type: 'read', conversationId: id, actorId: auth.actorId, readAt})
      return reply.send(successEnvelope({ok: true}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to mark In-Mail thread read')
    }
  })

  /**
   * Mark an In-Mail thread unread for the caller only (capability
   * `markUnread`, same gate as the chat route). last_read_at is
   * untouched; POST /read, `{"unread": false}`, or opening the thread
   * clears the marker.
   */
  app.post('/v1/in-mail/:id/unread', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    if (!features.markUnread) {
      return reply.code(statusForError('CAPABILITY_DISABLED')).send(failureEnvelope('CAPABILITY_DISABLED', 'Mark unread is not available', request.id))
    }
    const {id} = request.params as {id: string}
    const body = (request.body ?? {}) as {unread?: unknown}
    if (body.unread !== undefined && typeof body.unread !== 'boolean') {
      return reply.code(statusForError('VALIDATION_FAILED')).send(failureEnvelope('VALIDATION_FAILED', 'unread must be a boolean', request.id))
    }
    try {
      const result = await messaging.setMarkedUnread(auth.actorId, id, body.unread !== false, 'inmail')
      hub.publish([auth.actorId], {type: 'conversation.unread', conversationId: id, actorId: auth.actorId, markedUnread: result.markedUnread, at: new Date().toISOString()})
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to mark In-Mail thread unread')
    }
  })

  app.get('/v1/in-mail/folders', read(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || inmailFoldersDisabled(reply, request)) return
    try {
      return reply.send(successEnvelope(await inmailFolders.listFolders(auth.actorId), request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to load In-Mail folders')
    }
  })

  app.post('/v1/in-mail/folders', write(), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || inmailFoldersDisabled(reply, request)) return
    try {
      const folder = await inmailFolders.createFolder(auth.actorId, (request.body ?? {}) as Record<string, unknown>)
      publishInMailFoldersUpdated(auth.actorId)
      return reply.code(201).send(successEnvelope({folder}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to create In-Mail folder')
    }
  })

  app.patch('/v1/in-mail/folders/:id', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || inmailFoldersDisabled(reply, request)) return
    const {id} = request.params as {id: string}
    try {
      const folder = await inmailFolders.updateFolder(auth.actorId, id, (request.body ?? {}) as Record<string, unknown>)
      publishInMailFoldersUpdated(auth.actorId)
      return reply.send(successEnvelope({folder}, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to update In-Mail folder')
    }
  })

  app.delete('/v1/in-mail/folders/:id', write(idParams), async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth || inmailFoldersDisabled(reply, request)) return
    const {id} = request.params as {id: string}
    try {
      const result = await inmailFolders.deleteFolder(auth.actorId, id)
      publishInMailFoldersUpdated(auth.actorId)
      return reply.send(successEnvelope(result, request.id))
    } catch (error) {
      return mapDomainError(reply, error, request.id, 'Unable to delete In-Mail folder')
    }
  })

  return {hub, messaging, featureHooks}
}

/**
 * Best-effort push fan-out for a new direct or group message. Copy follows
 * each recipient's notification preview preference; blocked pairs, muted
 * chats (except @mentions) and pending group invites get nothing.
 */
async function notifyConversationMembers(
  db: ModulaDb,
  messaging: MessagingService,
  senderActorId: string,
  conversationId: string,
  message: MessageDto,
  mentionedActorIds: string[],
): Promise<void> {
  const plan = await messaging.pushPlan(conversationId, senderActorId, message, mentionedActorIds)
  for (const item of plan) {
    // Generic items strip every sender/chat/message field here, before
    // the row exists; only the recipient addressing remains.
    await enqueuePush(db, {
      recipientActorId: item.recipientActorId,
      category: 'messages',
      ...messagePushDelivery(item, {senderActorId, conversationId, messageId: message.id}),
    })
  }
}
