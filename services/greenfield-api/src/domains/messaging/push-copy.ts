/**
 * Message push copy, pure so every privacy combination is testable.
 *
 * Find 455 adds the per-chat `generic` level: a chat locked on the
 * phone still notifies, but the notification names nobody and quotes
 * nothing. The server is told only "generic" — never that the chat is
 * locked, which stays device-local — and the level outranks the
 * account preview preference and a mention, because a mention in a
 * locked chat is exactly the message whose sender must not appear on
 * a lock screen. There is no notification service extension to redact
 * a named push after it arrives, so the copy is generic before it is
 * enqueued or it is not generic at all.
 */

export type MessageNotifyLevel = 'all' | 'mentions' | 'generic' | 'none'
export type MessagePreviewPreference = 'full' | 'name_only' | 'none'

export function messagePushCopy(input: {
  level: MessageNotifyLevel
  preference: MessagePreviewPreference
  isMention: boolean
  isGroup: boolean
  pending: boolean
  groupTitle: string
  senderName: string
  text: string
}): {title: string; body: string; preview: MessagePreviewPreference} {
  if (input.level === 'generic') {
    return {title: 'Modula', body: 'New message', preview: 'none'}
  }
  if (input.preference === 'none') {
    return {title: 'Modula', body: input.isMention ? 'You were mentioned' : 'New message', preview: 'none'}
  }
  const title = input.isGroup
    ? input.groupTitle
    : input.pending ? `Message request from ${input.senderName}` : input.senderName
  if (input.preference === 'name_only') {
    return {
      title,
      body: input.isMention ? `${input.senderName} mentioned you` : input.isGroup ? `New message from ${input.senderName}` : 'New message',
      preview: 'name_only',
    }
  }
  return {
    title,
    body: input.isMention
      ? `${input.senderName} mentioned you: ${input.text}`
      : input.isGroup ? `${input.senderName}: ${input.text}` : input.text,
    preview: 'full',
  }
}

/**
 * The enqueue fields for one planned message push, pure for the same
 * reason as the copy. A generic push carries no sender, chat or
 * message linkage at all: no actor id, no per-chat thread id (which
 * would group it on the phone with earlier named notifications from
 * the same chat), no deep link, no conversation or message id, and
 * never a mention type. The only identifier delivery strictly needs
 * is the recipient, held by the caller to address the device; the
 * trade-off is honest -- tapping a generic notification opens the
 * app, not the chat, because a link to the chat is the linkage the
 * level exists to withhold. Other levels keep their exact fields.
 */
export function messagePushDelivery(
  item: {generic: boolean; title: string; body: string; mention: boolean; preview: MessagePreviewPreference},
  ids: {senderActorId: string; conversationId: string; messageId: string},
): {
  actorId: string | null; title: string; body: string
  deepLink: string | null; threadId: string | null; data: Record<string, unknown>
} {
  if (item.generic) {
    return {
      actorId: null, title: item.title, body: item.body,
      deepLink: null, threadId: null, data: {type: 'message', preview: 'none'},
    }
  }
  return {
    actorId: ids.senderActorId, title: item.title, body: item.body,
    deepLink: `modula://messages/${ids.conversationId}`,
    threadId: `messages:${ids.conversationId}`,
    data: {
      conversationId: ids.conversationId, messageId: ids.messageId,
      type: item.mention ? 'mention' : 'message', preview: item.preview,
    },
  }
}
