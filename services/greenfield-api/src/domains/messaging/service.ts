import {createHash, randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'
import type {ThoughtMessageContext} from '@modula/api-contracts'
import {badgesForActors, NO_BADGES, type PublicBadgeFields} from '../../premium/badges.js'

import {TEEN_SAFETY_DEFAULTS, type TeenSafetyConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {recordTeenHeartbeat, TeenSafetyService} from '../teen-safety/service.js'
import {displayableAffiliationsForPeople, type AffiliationByline} from '../company-pages/service.js'
import {identityIsReachable} from '../profiles/eligible-identity.js'
import {enqueueRotateCredentialJob, insertInMailSendJob, normalizeEmail} from '../../mail/service.js'
import type {InMailCategory, InMailListFilters} from './inmail-folders.js'
import {plainMessagePreview} from './plain-message-preview.js'
import {messagePushCopy} from './push-copy.js'
import {parseTopicId, topicAllowsPush, topicStream, upsertTopicState, type TopicNotifyLevel} from './topic-policy.js'

/** Escape LIKE wildcards so a user query matches literally. Mirrors the search repository's helper. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`)
}

export type ParticipantDto = {id: string | null; handle: string; displayName: string; avatarUrl: string | null; /** Company Pages section 2.4: displayable affiliation rows only (full section 2.3 rule), present when non-empty - the message-header byline surface. */ affiliations?: AffiliationByline[]} & Partial<PublicBadgeFields>
/** External mail sender (DESIGN.md §4.1): an address with no Modula profile. There is no actor id to point at, so `sender.id` is null for these messages. */
export type ExternalSenderDto = {address: string; displayName: string | null}
export type MessagePreviewDto = {id: string; body: string; sentAt: string; senderId: string | null; kind?: MessageKind}
export type ConversationDto = {
  id: string
  /** `group` conversations carry `group`; pending invites and DM requests are `request`. */
  kind: 'direct' | 'request' | 'group' | 'tempo'
  /**
   * Viewer-relative request state (C17). `pending` when the viewer is
   * still pending, or when the other side of a direct conversation is
   * not active; otherwise `active`. A declined, left or removed other
   * side deliberately collapses to `pending`, and blocks are never
   * consulted here, so this field can never disclose a decline or a
   * block to the sender. Groups reflect only the viewer: one invitee
   * still deciding does not make an active member's group pending, and
   * other members' states are not exposed through this field.
   */
  requestState: 'active' | 'pending'
  participants: ParticipantDto[]
  group?: GroupSummaryDto | null
  lastMessage: MessagePreviewDto | null
  unreadCount: number
  updatedAt: string
  muted?: boolean
  archived?: boolean
  /** Manually marked unread by the viewer (capability `markUnread`). */
  markedUnread?: boolean
  /** Synced pin (capability `chatPins`). */
  pinned?: boolean
  pinnedAt?: string | null
  /** Per-chat push level (capability `notificationLevels`). */
  notificationLevel?: 'all' | 'mentions' | 'generic' | 'none'
  /** Shared chat theme id (capability `chatThemes`), null for default. */
  theme?: string | null
  /** Disappearing timer in seconds (capability `disappearingMessages`), null when off. */
  disappearingTtlSeconds?: number | null
  /**
   * Server-side encryption state (P14 audit R1): the chat's current
   * mode, 'e2ee' or 'plaintext'. Either participant can switch it
   * explicitly (encrypted only once both have enrolled devices), and
   * clients treat the server value as authoritative so a device without
   * a local record never guesses, caches or silently falls back.
   */
  encryption?: 'plaintext' | 'e2ee'
  /** Group topics turned on (find 503). Absent or false is one stream. */
  topicsEnabled?: boolean
  /** Tempo Chat (kind 'tempo'): the hard expiry instant; null for other kinds and once kept. */
  tempoExpiresAt?: string | null
  /** Tempo Chat: the actor whose keep request is waiting for the other party, null when none. */
  tempoKeepRequestedByActorId?: string | null
}
export type StartConversationResult = {conversation: ConversationDto; created: boolean}
export type MessageDto = {
  id: string
  conversationId: string
  sender: ParticipantDto
  body: string
  subject: string | null
  sentAt: string
  createdAt: string
  isOwn: boolean
  delivery: 'sent' | 'read'
  /** `text` (default), `voice` (voice note) or `media` (photo/video/audio/file, capability-gated). */
  kind?: MessageKind
  attachments?: MessageAttachmentDto[]
  mentions?: MentionDto[]
  clientMessageId?: string | null
  replyTo?: ReplyPreviewDto | null
  reactions?: ReactionDto[]
  editedAt?: string | null
  deleted?: boolean
  storyContext?: StoryMessageContext
  /** Set when this message was sent as a reply to a thought; identifiers only, never a content snapshot. */
  thoughtContext?: ThoughtMessageContext
  /** Send-as delivery state (DESIGN.md §3). Only outbound external messages carry it. */
  sendStatus?: 'queued' | 'sending' | 'sent' | 'failed'
  /** Short user-facing reason for a failed send; never a credential or SMTP transcript. */
  sendError?: string | null
  /**
   * External mail sender (DESIGN.md §4.1). Set exactly when the message has
   * no actor sender — i.e. inbound mail. Internal messages and outbound
   * send-as messages carry a profile sender, so this is null for them.
   */
  externalSender: ExternalSenderDto | null
  /** True when the excerpt was truncated and the full plain text lives in the mail sidecar (DESIGN.md §4.4). */
  hasFullBody: boolean
  /**
   * Full plain-text body. Only populated when the read explicitly asks for it
   * (`?fullBody=true` on GET /v1/in-mail/:id); otherwise absent, so list
   * responses never carry unbounded bodies.
   */
  fullBody?: string | null
  /** Forward attribution (capability `forwarding`). `sender` is null when hidden by a block. */
  forwardedFrom?: {sender: ParticipantDto | null; sentAt: string | null} | null
  /** Set when the chat had a disappearing timer when this was sent. */
  expiresAt?: string | null
  /** Group topic this message is in (find 503); null is General, and every direct or In-Mail message. */
  topicId?: string | null
}
export type StoryMessageContext = {
  type: 'story'
  storyId: string
  groupId: string
  ownerActorId: string
  mediaKind: 'image' | 'video'
  createdAt: string
  expiresAt: string
}
export type MessageRequestDto = {
  id: string
  conversationId: string
  kind?: 'direct' | 'group' | 'tempo'
  group?: GroupSummaryDto | null
  sender: ParticipantDto
  preview: string
  createdAt: string
}
export type InMailThreadDto = {
  id: string
  subject: string
  participants: ParticipantDto[]
  preview: string
  unread: boolean
  /**
   * Manually marked unread by the viewer (capability `markUnread`).
   * Chat threads carry the same field; list + thread DTOs always set it.
   */
  markedUnread?: boolean
  /**
   * External sender of the thread's most recent external message (B1):
   * the thread keeps its external party even when the latest message is
   * the owner's own send-as reply. Null for internal threads and for
   * threads with no external message at all.
   */
  externalSender: ExternalSenderDto | null
  /** Send-as state of the thread's latest message; only present for outbound send-as. */
  sendStatus?: 'queued' | 'sending' | 'sent' | 'failed'
  /** Short user-facing reason for a failed send; only present with sendStatus. */
  sendError?: string | null
  /** True when the thread's latest message was truncated and its full plain text is available. */
  hasFullBody: boolean
  /**
   * True when any message in the thread carries a mail attachment
   * (greenfield_mail_messages.has_attachments, already stored by the
   * poller). Feeds the native list-row indicator (In-Mail UI polish,
   * step A1).
   */
  hasAttachments: boolean
  /** Per-viewer folder: a system name or a custom folder id. */
  folder: string
  /** Inbox tab; null outside the inbox (NULL in the inbox reads as primary). */
  category: InMailCategory | null
  /**
   * True when the thread is a Newsroom broadcast (NEWSROOM-DESIGN.md §4):
   * read-only in v1, no reply composer. Absent (not false) for ordinary
   * threads, so older clients ignore it.
   */
  broadcast?: boolean
  important: boolean
  trashedAt: string | null
  updatedAt: string
}
export type ReactionDto = {emoji: string; count: number; mine: boolean}
export type ReplyPreviewDto = {id: string; senderId: string | null; senderName: string; externalSender?: ExternalSenderDto | null; body: string; deleted: boolean}
export type MessageKind = 'text' | 'voice' | 'media' | 'checklist'
export type MessageAttachmentDto = {
  id: string
  kind: 'audio' | 'image' | 'video' | 'pdf' | 'document'
  mimeType: string
  filename: string
  byteSize: number
  /** SHA-256 hex of the stored bytes, null only for legacy rows without one. */
  checksum: string | null
  durationMs: number | null
  /** Server-probed duration for video/audio, when inspection found one. */
  durationSeconds: number | null
  waveform: number[] | null
  width: number | null
  height: number | null
  /** Authenticated URL; requires the viewer's bearer token and active membership. */
  url: string
  /** Generated derivatives; omitted until the thumbnail/preview exist. */
  thumbnailUrl?: string
  previewUrl?: string
  /**
   * Whether clients may offer save/export for this media. False inside a
   * Tempo Chat (spec decision 4: media is viewable in-chat only). Absent on
   * older payloads, which read as saveable.
   */
  saveable?: boolean
}
export type MentionDto = {actorId: string; handle: string}
export type GroupSummaryDto = {title: string; description: string | null; memberCount: number; myRole: GroupRole}
export type GroupRole = 'owner' | 'admin' | 'member'
type MessageExtras = {
  /** Original senders whose attribution the viewer may not see (blocks). */
  hiddenForwardSenders?: Set<string>
  reactions: Map<string, ReactionDto[]>
  replies: Map<string, ReplyPreviewDto>
  attachments?: Map<string, MessageAttachmentDto[]>
  mentions?: Map<string, MentionDto[]>
}
type MessageRow = {
  message_id: string
  conversation_id: string
  sender_actor_id: string | null
  /** External sender address; set exactly when sender_actor_id is null (migration 122). */
  sender_mail_address?: string | null
  /** Outbound send-as state (migration 122); null for internal/inbound messages. */
  send_status?: 'queued' | 'sending' | 'sent' | 'failed' | null
  send_error?: string | null
  subject: string | null
  body: string
  created_at: Date
  reply_to_message_id?: string | null
  edited_at?: Date | null
  deleted_at?: Date | null
  forwarded_from_actor_id?: string | null
  forwarded_from_sent_at?: Date | null
  expires_at?: Date | null
  message_kind?: MessageKind
  client_message_id?: string | null
  topic_id?: string | null
}

/**
 * Mail-sidecar summary for read DTOs (DESIGN.md §4.1/§4.4). `hasFullBody`
 * is computed in SQL as "full text longer than the stored excerpt", which is
 * exactly the poller's truncation condition — outbound and short inbound
 * messages store the full text as the excerpt, so this is false for them.
 */
type MailMessageSummary = {
  fromAddress: string
  fromDisplayName: string | null
  hasFullBody: boolean
}

/** Own messages can be edited for 15 minutes (like iMessage). */
export const EDIT_WINDOW_MS = 15 * 60 * 1000
/** A typing ping counts for 6 seconds. */
export const TYPING_TTL_MS = 6_000
export const REACTION_MAX = 16

export type Page<T> = {items: T[]; nextCursor: string | null; hasMore: boolean}

export const MESSAGE_MAX = 5_000
/** Tempo Chat lifetimes (spec v1): exactly these, in seconds — 1 hour, 3 hours, 24 hours. */
export const TEMPO_LIFETIME_OPTIONS_SECONDS = [3600, 10800, 86400] as const
export const INMAIL_BODY_MAX = 20_000
export const SUBJECT_MAX = 180
/** Send-as caps, v1 (DESIGN.md §8 Q3, implemented as proposed). */
export const INMAIL_SEND_MAX_RECIPIENTS = 10
export const INMAIL_SEND_DAILY_LIMIT = 100
/** Quoted history in a reply is capped (S2, D8): a very long prior message must not bloat the send. */
export const INMAIL_QUOTE_MAX_CHARS = 10_000
/** Group size cap, including the owner. */
export const GROUP_MAX_MEMBERS = 32
export const GROUP_TITLE_MAX = 80
export const GROUP_DESCRIPTION_MAX = 500
export const MESSAGE_ATTACHMENTS_MAX = 4
export const VOICE_NOTE_MAX_MS = 5 * 60 * 1000
/** DB bound on greenfield_message_attachments.duration_ms (migration 089). Media duration is not a voice note, so it gets the full DB range. */
export const MEDIA_DURATION_MAX_MS = 900_000
// Animated profile uploads use the shared attachment store. Chat GIFs use the provider flow.
export const MESSAGE_EXCLUDED_MIME_TYPES: readonly string[] = ['image/gif']
export const MESSAGE_MEDIA_ATTACHMENT_KINDS = ['image', 'video', 'audio', 'pdf', 'document'] as const

/**
 * Captionless media preview. A single attachment family keeps its name;
 * audio, pdf, document and any mix read as File. Never blank, and never a
 * filename: list, request and push previews must not leak what the file
 * is called to a lock screen or a pending request row.
 */
export function mediaAttachmentPreview(kinds: readonly string[]): string {
  const unique = [...new Set(kinds)]
  if (unique.length === 1 && unique[0] === 'image') return 'Photo'
  if (unique.length === 1 && unique[0] === 'video') return 'Video'
  return 'File'
}
export const MENTIONS_MAX = 20
const INACTIVE_MEMBER_STATES = ['declined', 'left', 'removed'] as const

type DirectConversationRecord = {
  conversationId: string
  created: boolean
  recipientState: 'active' | 'pending' | 'declined'
}

function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw Object.assign(new Error(message), {code, ...(details ? {details} : {})})
}

/**
 * P14 audit R1 (mixed-mode downgrade): a conversation whose server-side
 * encryption state is e2ee must never gain a server-stored plaintext
 * message, edit or reaction. Every plaintext write path into a
 * conversation funnels through this guard: the message send path
 * (insertMessage and its transaction-scoped sibling, which also cover
 * scheduled-message delivery, In-Mail replies and story replies),
 * message edits and reactions in this service, scheduled-message
 * creation in features4, and the Mini Apps bot send/edit paths.
 * Conversations in any other state (including group and In-Mail, which
 * cannot be e2ee) are completely unaffected.
 */
export function assertConversationAcceptsPlaintext(encryption: string | null | undefined): void {
  if (encryption === 'e2ee') {
    fail('CONVERSATION_ENCRYPTED', 'This conversation is end-to-end encrypted, so plaintext messages cannot be sent to it')
  }
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string | undefined | null): {at: Date; id: string} | null {
  if (!cursor) return null
  try {
    const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    const at = new Date(iso ?? '')
    if (!id || Number.isNaN(at.getTime())) return null
    return {at, id}
  } catch {
    return null
  }
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), max)
}

function cleanText(raw: unknown, max: number, label: string): string {
  if (typeof raw !== 'string') fail('VALIDATION_FAILED', `${label} is required`)
  const text = (raw as string).trim()
  if (!text) fail('VALIDATION_FAILED', `${label} is required`)
  if (text.length > max) fail('VALIDATION_FAILED', `${label} is too long`)
  return text
}

export function normalizeMessageText(raw: unknown): string {
  return cleanText(raw, MESSAGE_MAX, 'Message')
}

// ---- In-Mail send-as (DESIGN.md §3/§5) --------------------------------------
// The API never decrypts a mailbox credential and never touches SMTP: it
// checks the caller's identity + credential row, inserts the thread/message
// rows and the `mail.deliver` job in one transaction, and the worker sends.

type SendAsMailbox = {
  mailIdentityId: string
  accountId: string
  address: string
  state: string
  hasCredential: boolean
}

type ExternalRecipients = {to: string[]; cc: string[]}

type SendAsInput = {
  to?: unknown
  cc?: unknown
  bcc?: unknown
  subject?: unknown
  body?: unknown
  /** A crafted From/sender is ignored: the worker forces From from the identity. */
  from?: unknown
  sender?: unknown
}

/**
 * Internal-only options for {@link MessagingService.composeInMail}.
 * Only the Newsroom fan-out passes these; the public compose path never
 * does, so its behaviour is unchanged.
 *
 * `broadcastCategory` sets the recipient's inbox tab at creation (paper →
 * `primary`, announcements → `updates`); unset keeps the existing NULL
 * (which reads as `primary`).
 *
 * `allowSelfSend` exists because the platform actor (@modula.digital) is a
 * real account and therefore also a recipient of `everyone` and
 * `test-group` sends: without it the fan-out could never deliver the
 * In-Mail leg to the platform actor itself, and the test-group proof
 * (send to Andrei) would always fail. It only lifts the self-send refusal
 * for the fan-out's own call; the member-row collapse for a self-send is
 * handled inside composeInMail.
 */
export type ComposeInMailOptions = {
  broadcastCategory?: InMailCategory
  allowSelfSend?: boolean
  /**
   * Optional Idempotency-Key (from the `Idempotency-Key` header or the
   * body). Internal and external compose both honour it; the Newsroom
   * fan-out never passes one.
   */
  idempotencyKey?: string
  /**
   * Internal-only (Drafts Sync S2): invoked inside the send transaction
   * with the created thread/message ids. Throwing rolls the send back,
   * which is what makes send-from-draft atomic — the draft flips to its
   * terminal state in the same commit as the message. Only the In-Mail
   * draft service passes this; the public compose path never does.
   */
  draftFinalize?: (trx: Transaction<Database>, info: {threadId: string; messageId: string}) => Promise<void>
  /**
   * Internal-only (Drafts Sync S2): attachment ids to claim and bind to
   * the created message inside the send transaction, using the same
   * claim rule as insertMessage (owned by the sender, ready, unbound).
   */
  draftAttachments?: string[]
}

/** True when the caller passed anything that only makes sense for external mail. */
function hasExternalRecipientInput(input: SendAsInput): boolean {
  // A handle may carry a leading '@' (resolveHandle strips it); only an
  // '@' after that prefix marks an email address. Handles never contain
  // '@' elsewhere (charset [a-z0-9._-]), so '@alice' stays internal.
  const to = typeof input.to === 'string' ? input.to.replace(/^@/, '') : null
  return (
    Array.isArray(input.to) ||
    (to !== null && to.includes('@')) ||
    input.cc !== undefined ||
    input.bcc !== undefined
  )
}

function toAddressList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  const values = Array.isArray(raw) ? raw : [raw]
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') fail('VALIDATION_FAILED', 'Recipient addresses must be email addresses')
    const address = normalizeEmail(value)
    if (!address) fail('VALIDATION_FAILED', 'Enter valid email addresses')
    if (!seen.has(address)) {
      seen.add(address)
      out.push(address)
    }
  }
  return out
}

function assertRecipientCaps(to: string[], cc: string[]): void {
  if (to.length === 0) fail('VALIDATION_FAILED', 'At least one recipient address is required')
  if (to.length + cc.length > INMAIL_SEND_MAX_RECIPIENTS) {
    fail('VALIDATION_FAILED', `At most ${INMAIL_SEND_MAX_RECIPIENTS} recipients per message`)
  }
}

/** Validates the external recipients of a compose/reply. No BCC in v1. */
function parseExternalRecipients(input: SendAsInput): ExternalRecipients {
  const bcc = toAddressList(input.bcc)
  if (bcc.length > 0) fail('VALIDATION_FAILED', 'BCC is not supported in In-Mail')
  const to = toAddressList(input.to)
  const cc = toAddressList(input.cc)
  assertRecipientCaps(to, cc)
  return {to, cc}
}

async function toSendAsMailbox(
  db: ModulaDb | Transaction<Database>,
  identity: {mail_identity_id: string; account_id: string; address: string; state: string},
): Promise<SendAsMailbox> {
  const credential = await db
    .selectFrom('greenfield_mailbox_credentials')
    .select('credential_id')
    .where('mail_identity_id', '=', identity.mail_identity_id)
    .where('credential_kind', '=', 'imap_smtp_password')
    .where('revoked_at', 'is', null)
    .where('encrypted_secret', 'is not', null)
    .executeTakeFirst()
  return {
    mailIdentityId: identity.mail_identity_id,
    accountId: identity.account_id,
    address: identity.address,
    state: identity.state,
    hasCredential: Boolean(credential),
  }
}

async function loadSendAsMailboxForAccount(
  db: ModulaDb | Transaction<Database>,
  accountId: string,
): Promise<SendAsMailbox | null> {
  const identity = await db
    .selectFrom('greenfield_mail_identities')
    .select(['mail_identity_id', 'account_id', 'address', 'state'])
    .where('account_id', '=', accountId)
    .where('released_at', 'is', null)
    .executeTakeFirst()
  if (!identity) return null
  return toSendAsMailbox(db, identity)
}

async function loadSendAsMailboxById(
  db: ModulaDb | Transaction<Database>,
  mailIdentityId: string,
): Promise<SendAsMailbox | null> {
  const identity = await db
    .selectFrom('greenfield_mail_identities')
    .select(['mail_identity_id', 'account_id', 'address', 'state'])
    .where('mail_identity_id', '=', mailIdentityId)
    .where('released_at', 'is', null)
    .executeTakeFirst()
  if (!identity) return null
  return toSendAsMailbox(db, identity)
}

/**
 * The 409 path (DESIGN.md §3): the mailbox is not connected (no identity,
 * not active, or no usable credential). Never a 500, never a password hint.
 * Enqueues the `mail.identity.rotate-credential` repair job when there is
 * an identity of the caller's own to repair; best-effort, so a failed
 * enqueue never masks the 409.
 */
async function failMailboxUnavailable(db: ModulaDb, mailbox: SendAsMailbox | null): Promise<never> {
  if (mailbox) {
    await enqueueRotateCredentialJob(db, mailbox.mailIdentityId).catch(() => undefined)
  }
  fail('MAILBOX_CREDENTIAL_UNAVAILABLE', "Your mailbox isn't connected yet — try again shortly")
}

/** Reply-all minus the owner, from the thread's latest sidecar row. */
function defaultReplyRecipients(
  sidecar: {direction: 'inbound' | 'outbound'; from_address: string; to_addresses: string[]; cc_addresses: string[]},
  ownerAddress: string,
): string[] {
  const all = [
    ...(sidecar.direction === 'inbound' ? [sidecar.from_address] : []),
    ...sidecar.to_addresses,
    ...sidecar.cc_addresses,
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const address of all) {
    const normalized = normalizeEmail(address)
    if (!normalized || normalized === ownerAddress || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/** Threading headers for a reply, from the thread's latest sidecar row. */
function buildReplyThreading(sidecar: {
  rfc822_message_id: string | null
  references_header: string | null
  thread_root_message_id: string | null
}): {inReplyTo: string | null; references: string | null; threadRoot: string | null} {
  const ids = [
    ...(sidecar.references_header ? sidecar.references_header.split(/\s+/).filter(Boolean) : []),
    ...(sidecar.rfc822_message_id ? [sidecar.rfc822_message_id] : []),
  ]
  const deduped = [...new Set(ids)]
  return {
    inReplyTo: sidecar.rfc822_message_id,
    references: deduped.length > 0 ? deduped.join(' ').slice(0, 4000) : null,
    threadRoot: sidecar.thread_root_message_id ?? sidecar.rfc822_message_id,
  }
}

/**
 * In-Mail send idempotency — the same ledger the stories reply uses: the
 * `idempotency_keys` table, one row per (actor, namespaced key), 30-day
 * retention, request-hash check on reuse, response replay.
 *
 * The native client sends one UUID `Idempotency-Key` per submit (PR #364)
 * and reuses it across the 401 retry, and a failed reply card keeps its
 * key for Retry (native #575); the server honours it on all four send
 * paths, internal and external compose + reply. Internal sends create no
 * mail job, but a response lost after the commit is exactly the case the
 * key exists for, so they reserve in the same ledger. The key is
 * optional: without it the request behaves exactly as before (no dedup).
 * Mutable gates (membership, block, mailbox) still run before the replay
 * check, as they always have on the external paths.
 *
 * Semantics, mirroring the stories reply:
 * - scope: per actor, namespaced per operation (`inmail-compose:` /
 *   `inmail-reply:`) so a key used on one route can never replay on the
 *   other;
 * - a duplicate key with the same request hash replays the original
 *   result (same message/thread id, rebuilt from the stored id — the live
 *   send status may have advanced since the first response);
 * - the same key with a different request is a 409 CONFLICT;
 * - a retry while the first attempt is still in flight is a 409
 *   CONFLICT ("still in progress");
 * - the reservation lives in the same transaction as the message (+ mail
 *   job, when there is one) inserts, so a failed attempt rolls the
 *   reservation back and the key stays usable;
 * - the request hash covers only what the caller asked for. A defaulted
 *   external reply's recipients are derived from the thread's latest
 *   sidecar, so hashing them would let a new inbound between a lost
 *   response and its retry turn the replay into a permanent 409; the
 *   hash records that the recipients were defaulted instead. Keys stored
 *   under the old derived-recipients hash still replay while the derived
 *   recipients are unchanged (the legacy hash is accepted on read).
 */
const INMAIL_IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000

function normalizeInMailIdempotencyKey(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{8,200}$/.test(value)) {
    fail('VALIDATION_FAILED', 'Invalid In-Mail idempotency key')
  }
  return value
}

function inMailRequestHash(input: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

type InMailIdempotencyReservation = {replay: unknown} | {reservationId: string}

async function reserveInMailIdempotency(
  trx: Transaction<Database>,
  actorId: string,
  ledgerKey: string,
  requestHash: string,
  /** Hashes an earlier build may have stored for this same request; read-only acceptance, never written. */
  legacyRequestHashes: string[] = [],
): Promise<InMailIdempotencyReservation> {
  // Serialise concurrent duplicates (the 85 ms double-submit): the loser
  // blocks here until the winner's transaction commits, then sees the
  // completed reservation and replays instead of sending twice.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${actorId}:${ledgerKey}`}, 0))`.execute(trx)
  const previous = await trx
    .selectFrom('idempotency_keys')
    .select(['request_hash', 'response_status', 'response_body'])
    .where('actor_id', '=', actorId)
    .where('key', '=', ledgerKey)
    .executeTakeFirst()
  if (previous) {
    if (previous.request_hash !== requestHash && !legacyRequestHashes.includes(previous.request_hash)) {
      fail('CONFLICT', 'In-Mail idempotency key was reused with a different request')
    }
    if (previous.response_status === null || previous.response_body === null) {
      fail('CONFLICT', 'In-Mail retry is still in progress')
    }
    return {replay: previous.response_body}
  }
  const now = new Date()
  const reservationId = `inmail-idempotency:${randomUUID()}`
  await trx
    .insertInto('idempotency_keys')
    .values({
      id: reservationId,
      actor_id: actorId,
      key: ledgerKey,
      request_hash: requestHash,
      response_status: null,
      response_body: null,
      created_at: now,
      updated_at: now,
      expires_at: new Date(now.getTime() + INMAIL_IDEMPOTENCY_TTL_MS),
    })
    .execute()
  return {reservationId}
}

async function storeInMailIdempotencyResponse(
  trx: Transaction<Database>,
  reservationId: string,
  responseBody: Record<string, unknown>,
): Promise<void> {
  await trx
    .updateTable('idempotency_keys')
    .set({response_status: 201, response_body: responseBody, updated_at: new Date()})
    .where('id', '=', reservationId)
    .execute()
}

function parseStoredInMailId(value: unknown, field: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const stored = value as Record<string, unknown>
  return typeof stored[field] === 'string' ? (stored[field] as string) : null
}

export class MessagingService {
  private readonly publicApiUrl: string
  private readonly teenSafety: TeenSafetyConfig
  private readonly teenSafetyService: TeenSafetyService

  constructor(private readonly db: ModulaDb, options: {publicApiUrl?: string; teenSafety?: TeenSafetyConfig} = {}) {
    this.publicApiUrl = (options.publicApiUrl ?? '').replace(/\/+$/, '')
    this.teenSafety = options.teenSafety ?? TEEN_SAFETY_DEFAULTS
    this.teenSafetyService = new TeenSafetyService(db, this.teenSafety)
  }

  // ---- shared helpers -------------------------------------------------

  protected async participants(actorIds: string[]): Promise<Map<string, ParticipantDto>> {
    const map = new Map<string, ParticipantDto>()
    if (actorIds.length === 0) return map
    const rows = await this.db
      .selectFrom('profiles')
      .select(['actor_id', 'handle', 'display_name', 'avatar_url'])
      .where('actor_id', 'in', [...new Set(actorIds)])
      .execute()
    const badges = await badgesForActors(this.db, rows.map(row => row.actor_id))
    // Company Pages section 2.4: message headers are a byline surface, so
    // participants carry the same displayable-only affiliation rows as
    // post/comment bylines (active, not person-hidden, page owner
    // organisation-verified - section 2.3).
    const affiliations = await displayableAffiliationsForPeople(this.db, rows.map(row => row.actor_id))
    for (const row of rows) {
      const actorAffiliations = affiliations.get(row.actor_id)
      map.set(row.actor_id, {id: row.actor_id, handle: row.handle, displayName: row.display_name, avatarUrl: row.avatar_url, ...(badges.get(row.actor_id) ?? NO_BADGES), ...(actorAffiliations?.length ? {affiliations: actorAffiliations} : {})})
    }
    for (const id of actorIds) {
      if (!map.has(id)) map.set(id, {id, handle: '', displayName: 'Member', avatarUrl: null})
    }
    return map
  }

  /** Submitted handle in canonical form: trimmed, one leading '@' stripped, lowercased. */
  private canonicalHandle(raw: unknown): string {
    return cleanText(raw, 80, 'Recipient').replace(/^@/, '').toLowerCase()
  }

  /**
   * Actor id for a canonical handle, or null when it is unavailable for any
   * reason at all -- callers must not distinguish those reasons to clients.
   * The stored handle is matched case-insensitively: input was always
   * lowercased, so a stored mixed-case handle could never resolve even
   * though Discover suggested it. This cannot collide: the partial unique
   * index profiles_handle_canonical_uidx (migration 001) makes
   * lower(handle) unique across undeleted profiles, and this query only
   * reads undeleted profiles. Eligibility is the shared predicate Discover's
   * suggested people use, so the picker and the resolver agree.
   */
  private async findReachableActor(handle: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('profiles as p')
      .select('p.actor_id')
      .where(sql`lower(p.handle)`, '=', handle)
      .where('p.deleted_at', 'is', null)
      .where(identityIsReachable('p.actor_id'))
      .executeTakeFirst()
    return row?.actor_id ?? null
  }

  private async resolveHandle(raw: unknown): Promise<string> {
    const actorId = await this.findReachableActor(this.canonicalHandle(raw))
    if (!actorId) fail('NOT_FOUND', 'Recipient not found')
    return actorId
  }

  protected async isBlockedEitherWay(a: string, b: string): Promise<boolean> {
    return this.isBlockedEitherWayWith(this.db, a, b)
  }

  private async isBlockedEitherWayWith(db: ModulaDb | Transaction<Database>, a: string, b: string): Promise<boolean> {
    const row = await db
      .selectFrom('blocks')
      .select('id')
      .where('deleted_at', 'is', null)
      .where(eb =>
        eb.or([
          eb.and([eb('blocker_actor_id', '=', a), eb('blocked_actor_id', '=', b)]),
          eb.and([eb('blocker_actor_id', '=', b), eb('blocked_actor_id', '=', a)]),
        ]),
      )
      .executeTakeFirst()
    return Boolean(row)
  }

  /**
   * Membership gate for every conversation route. `chat` admits direct,
   * group and tempo conversations. Declined, left and removed members are treated as
   * strangers (404) so conversation ids never confirm existence.
   */
  protected async membership(conversationId: string, actorId: string, kind: 'chat' | 'inmail') {
    const row = await this.db
      .selectFrom('greenfield_conversation_members as m')
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'm.conversation_id')
      .select(['m.state', 'm.role', 'm.last_read_at', 'm.marked_unread_at', 'm.pinned_at', 'm.notify_level', 'm.inmail_folder', 'm.inmail_category', 'm.inmail_important', 'm.inmail_trashed_at', 'c.theme', 'c.disappearing_ttl_seconds', 'c.encryption', 'c.topics_enabled', 'c.tempo_expires_at', 'c.tempo_keep_requested_by_actor_id', 'c.kind', 'c.subject', 'c.title', 'c.description', 'c.last_message_at', 'c.created_by_actor_id'])
      .where('m.conversation_id', '=', conversationId)
      .where('m.actor_id', '=', actorId)
      .executeTakeFirst()
    const kindOk = row && (kind === 'chat' ? row.kind === 'direct' || row.kind === 'group' || row.kind === 'tempo' : row.kind === kind)
    if (!row || !kindOk || (INACTIVE_MEMBER_STATES as readonly string[]).includes(row.state)) fail('NOT_FOUND', 'Conversation not found')
    return row!
  }

  /** Actors the viewer has blocked or been blocked by. Used to hide group content. */
  protected async blockedSet(viewer: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('blocks')
      .select(['blocker_actor_id', 'blocked_actor_id'])
      .where('deleted_at', 'is', null)
      .where(eb => eb.or([eb('blocker_actor_id', '=', viewer), eb('blocked_actor_id', '=', viewer)]))
      .execute()
    const set = new Set<string>()
    for (const row of rows) set.add(row.blocker_actor_id === viewer ? row.blocked_actor_id : row.blocker_actor_id)
    return set
  }

  private async otherMembers(conversationIds: string[], viewer: string): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>()
    if (conversationIds.length === 0) return map
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['conversation_id', 'actor_id'])
      .where('conversation_id', 'in', conversationIds)
      .where('actor_id', '!=', viewer)
      .where('state', 'not in', ['left', 'removed'])
      .orderBy('joined_at')
      .execute()
    for (const row of rows) {
      const list = map.get(row.conversation_id) ?? []
      list.push(row.actor_id)
      map.set(row.conversation_id, list)
    }
    return map
  }

  /**
   * Request state of direct conversations for an active viewer, from
   * the other side's membership. Only `active` reads as active: pending,
   * declined, left, removed and even a missing other row all read as
   * `pending`, so the sender of a request is never told it was declined
   * (C17). Blocks are deliberately not consulted — a block must not
   * change what this field says either. One query for a whole page.
   */
  private async directRequestStates(conversationIds: string[], viewer: string): Promise<Map<string, 'active' | 'pending'>> {
    const map = new Map<string, 'active' | 'pending'>(conversationIds.map(id => [id, 'pending' as const]))
    if (conversationIds.length === 0) return map
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['conversation_id', 'state'])
      .where('conversation_id', 'in', conversationIds)
      .where('actor_id', '!=', viewer)
      .execute()
    const states = new Map<string, string[]>()
    for (const row of rows) {
      const list = states.get(row.conversation_id) ?? []
      list.push(row.state)
      states.set(row.conversation_id, list)
    }
    for (const [id, others] of states) {
      if (others.length > 0 && others.every(state => state === 'active')) map.set(id, 'active')
    }
    return map
  }

  private async latestMessages(conversationIds: string[], hiddenSenders: string[] = []) {
    const map = new Map<string, {message_id: string; body: string; preview: string; created_at: Date; sender_actor_id: string | null; sender_mail_address: string | null; send_status: 'queued' | 'sending' | 'sent' | 'failed' | null; send_error: string | null; deleted_at: Date | null; message_kind: MessageKind}>()
    if (conversationIds.length === 0) return map
    let query = this.db
      .selectFrom('greenfield_conversation_messages')
      .select(['conversation_id', 'message_id', 'body', 'created_at', 'sender_actor_id', 'sender_mail_address', 'send_status', 'send_error', 'deleted_at', 'message_kind'])
      .distinctOn('conversation_id')
      .where('conversation_id', 'in', conversationIds)
      .where(eb => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date())]))
    // A NULL sender is not a blocked actor: `NOT IN` alone would drop
    // external (mail) messages from previews whenever anyone is blocked.
    if (hiddenSenders.length > 0) query = query.where(eb => eb.or([eb('sender_actor_id', 'is', null), eb('sender_actor_id', 'not in', hiddenSenders)]))
    const rows = await query
      .orderBy('conversation_id')
      .orderBy('created_at', 'desc')
      .orderBy('message_id', 'desc')
      .execute()
    // Captionless media and voice notes have an empty body; their preview
    // comes from the attachment kinds so list and request rows are never
    // blank. Deleted messages stay blank whatever they carried.
    const captionless = rows.filter(row => !row.deleted_at && !row.body && row.message_kind === 'media')
    const kindsByMessage = new Map<string, string[]>()
    if (captionless.length > 0) {
      const files = await this.db
        .selectFrom('greenfield_message_attachments as ma')
        .innerJoin('attachments as a', 'a.attachment_id', 'ma.attachment_id')
        .select(['ma.message_id', 'a.kind'])
        .where('ma.message_id', 'in', captionless.map(row => row.message_id))
        .orderBy('ma.position')
        .execute()
      for (const file of files) {
        const list = kindsByMessage.get(file.message_id) ?? []
        list.push(String(file.kind))
        kindsByMessage.set(file.message_id, list)
      }
    }
    for (const row of rows) {
      const preview = row.deleted_at
        ? ''
        : row.body
          ? row.body
          : row.message_kind === 'voice'
            ? 'Voice message'
            : row.message_kind === 'media'
              ? mediaAttachmentPreview(kindsByMessage.get(row.message_id) ?? [])
              : row.body
      map.set(row.conversation_id, {...row, preview})
    }
    return map
  }

  /** Latest previews: group previews skip blocked senders; direct previews are unchanged. */
  private async latestPreviews(rows: Array<{conversation_id: string; kind: string}>, viewer: string) {
    const groupIds = rows.filter(r => r.kind === 'group').map(r => r.conversation_id)
    const otherIds = rows.filter(r => r.kind !== 'group').map(r => r.conversation_id)
    const hidden = groupIds.length > 0 ? [...await this.blockedSet(viewer)] : []
    const [a, b] = await Promise.all([this.latestMessages(otherIds), this.latestMessages(groupIds, hidden)])
    return new Map([...a, ...b])
  }

  private async storyContexts(messageIds: string[]): Promise<Map<string, StoryMessageContext>> {
    const contexts = new Map<string, StoryMessageContext>()
    if (messageIds.length === 0) return contexts
    const rows = await this.db
      .selectFrom('greenfield_domain_events')
      .select(['aggregate_id', 'payload'])
      .where('event_type', '=', 'message.story-replied')
      .where('aggregate_type', '=', 'conversation-message')
      .where('aggregate_id', 'in', messageIds)
      .execute()
    for (const row of rows) {
      const payload = asRecord(row.payload)
      const context = storyMessageContext(payload.storyContext)
      if (context) contexts.set(row.aggregate_id, context)
    }
    return contexts
  }

  private async thoughtContexts(messageIds: string[]): Promise<Map<string, ThoughtMessageContext>> {
    const contexts = new Map<string, ThoughtMessageContext>()
    if (messageIds.length === 0) return contexts
    const rows = await this.db
      .selectFrom('greenfield_domain_events')
      .select(['aggregate_id', 'payload'])
      .where('event_type', '=', 'message.thought-replied')
      .where('aggregate_type', '=', 'conversation-message')
      .where('aggregate_id', 'in', messageIds)
      .execute()
    for (const row of rows) {
      const payload = asRecord(row.payload)
      const context = thoughtMessageContext(payload.thoughtContext)
      if (context) contexts.set(row.aggregate_id, context)
    }
    return contexts
  }

  private async unreadCounts(rows: {conversation_id: string; last_read_at: Date | null; kind?: string}[], viewer: string) {
    const map = new Map<string, number>()
    const hidden = rows.some(row => row.kind === 'group') ? [...await this.blockedSet(viewer)] : []
    for (const row of rows) {
      // A NULL sender is an inbound external message, not the viewer's own:
      // `<> viewer` alone is NULL (not true) for it, so it would never count
      // as unread. Outbound send-as rows keep sender_actor_id = the owner,
      // so they are still excluded here.
      // Find 503: the read point of a message is the later of its stream's
      // topic state and the whole-chat member row, so reading one topic
      // stops the badge counting it and the legacy whole-chat read still
      // clears everything. A conversation with no topic state is unchanged.
      const {rows: counted} = await sql<{count: string}>`
        SELECT count(*) AS count
        FROM greenfield_conversation_messages msg
        LEFT JOIN greenfield_conversation_topic_state state
          ON state.conversation_id = msg.conversation_id AND state.actor_id = ${viewer}
         AND state.topic_id IS NOT DISTINCT FROM msg.topic_id
        WHERE msg.conversation_id = ${row.conversation_id}
          AND (msg.sender_actor_id IS NULL OR msg.sender_actor_id <> ${viewer})
          AND (msg.expires_at IS NULL OR msg.expires_at > ${new Date()})
          AND (${row.kind !== 'group'} OR msg.sender_actor_id IS NULL
               OR msg.sender_actor_id <> ALL(${hidden}::text[]))
          AND (GREATEST(state.last_read_at, ${row.last_read_at}) IS NULL
               OR msg.created_at > GREATEST(state.last_read_at, ${row.last_read_at}))`.execute(this.db)
      map.set(row.conversation_id, Number(counted[0]?.count ?? 0))
    }
    return map
  }

  private async insertMessage(
    conversationId: string,
    sender: string,
    body: string,
    subject: string | null = null,
    replyTo: string | null = null,
    extra: {
      kind?: MessageKind
      clientMessageId?: string | null
      attachments?: Array<{attachmentId: string; durationMs: number | null; waveform: number[] | null}>
      mentions?: string[]
      senderAccountId?: string
      forwardedFrom?: {messageId: string; actorId: string | null; sentAt: Date} | null
      ttlSeconds?: number | null
      /** Group topic (find 503), already checked by the send path; null is General. */
      topicId?: string | null
      /** Internal-only (Drafts Sync S2): runs inside the insert transaction; throwing rolls the insert back. */
      finalizeInTransaction?: (trx: Transaction<Database>, messageId: string, now: Date) => Promise<void>
      /**
       * Internal-only (In-Mail idempotency): runs first inside the insert
       * transaction. Returning a message id replays that already-committed
       * message and inserts nothing (no row, no attachment claim, no
       * conversation touch, no finalize); returning null proceeds, and any
       * reservation it wrote commits or rolls back with the insert.
       */
      replayInTransaction?: (trx: Transaction<Database>) => Promise<string | null>
    } = {},
  ) {
    const now = new Date()
    const messageId = randomUUID()
    const conversation = await this.db
      .selectFrom('greenfield_conversations')
      .select(['encryption', 'topics_enabled'])
      .where('conversation_id', '=', conversationId)
      .executeTakeFirst()
    assertConversationAcceptsPlaintext(conversation?.encryption)
    const replayMessageId = await this.db.transaction().execute(async trx => {
      if (extra.replayInTransaction) {
        const replay = await extra.replayInTransaction(trx)
        if (replay) return replay
      }
      await trx
        .insertInto('greenfield_conversation_messages')
        .values({
          message_id: messageId, conversation_id: conversationId, sender_actor_id: sender, subject, body, created_at: now,
          reply_to_message_id: replyTo, message_kind: extra.kind ?? 'text', client_message_id: extra.clientMessageId ?? null,
          forwarded_from_message_id: extra.forwardedFrom?.messageId ?? null,
          forwarded_from_actor_id: extra.forwardedFrom?.actorId ?? null,
          forwarded_from_sent_at: extra.forwardedFrom?.sentAt ?? null,
          expires_at: extra.ttlSeconds ? new Date(now.getTime() + extra.ttlSeconds * 1000) : null,
          topic_id: extra.topicId ?? null,
        })
        .execute()
      for (const [position, item] of (extra.attachments ?? []).entries()) {
        // Claim the attachment atomically: owned by the sender, ready, and never bound before.
        const claimed = await trx
          .updateTable('attachments')
          .set({attached_at: now, updated_at: now})
          .where('attachment_id', '=', item.attachmentId)
          .where('owner_account_id', '=', extra.senderAccountId ?? '')
          .where('mime_type', 'not in', MESSAGE_EXCLUDED_MIME_TYPES)
          .where('status', '=', 'ready')
          .where('attached_at', 'is', null)
          .executeTakeFirst()
        if (claimed.numUpdatedRows !== 1n) fail('CONFLICT', 'Attachment is not available')
        await trx
          .insertInto('greenfield_message_attachments')
          .values({message_id: messageId, attachment_id: item.attachmentId, position, duration_ms: item.durationMs, waveform: item.waveform ? JSON.stringify(item.waveform) : null, created_at: now})
          .execute()
      }
      if (extra.mentions && extra.mentions.length > 0) {
        await trx
          .insertInto('greenfield_message_mentions')
          .values(extra.mentions.map(actorId => ({message_id: messageId, actor_id: actorId, created_at: now})))
          .execute()
      }
      await trx
        .updateTable('greenfield_conversations')
        .set({last_message_at: now, updated_at: now})
        .where('conversation_id', '=', conversationId)
        .execute()
      if (conversation?.topics_enabled) {
        // Find 503: sending into one topic reads that topic, never the whole
        // group. Advancing the member row here would silently clear every
        // other topic the sender had not looked at.
        await upsertTopicState(trx, conversationId, extra.topicId ?? null, sender, {lastReadAt: now})
      } else {
        await trx
          .updateTable('greenfield_conversation_members')
          .set({last_read_at: now, updated_at: now})
          .where('conversation_id', '=', conversationId)
          .where('actor_id', '=', sender)
          .execute()
      }
      if (extra.finalizeInTransaction) await extra.finalizeInTransaction(trx, messageId, now)
      return null
    })
    return {messageId: replayMessageId ?? messageId, now, created: replayMessageId === null}
  }

  /**
   * Drafts Sync S2: claim + bind draft attachments to a message inside
   * the caller's send transaction, using insertMessage's claim rule
   * (owned by the sender's account, ready, never bound before).
   */
  private async bindDraftAttachmentsInTransaction(
    trx: Transaction<Database>,
    senderAccountId: string,
    messageId: string,
    attachmentIds: string[],
    now: Date,
  ): Promise<void> {
    for (const [position, attachmentId] of attachmentIds.entries()) {
      const claimed = await trx
        .updateTable('attachments')
        .set({attached_at: now, updated_at: now})
        .where('attachment_id', '=', attachmentId)
        .where('owner_account_id', '=', senderAccountId)
        .where('status', '=', 'ready')
        .where('attached_at', 'is', null)
        .executeTakeFirst()
      if (claimed.numUpdatedRows !== 1n) fail('CONFLICT', 'Attachment is not available')
      await trx
        .insertInto('greenfield_message_attachments')
        .values({message_id: messageId, attachment_id: attachmentId, position, duration_ms: null, waveform: null, created_at: now})
        .execute()
    }
  }

  /**
   * Transaction-scoped primitive used by other authenticated domains. The
   * caller must first obtain the conversation through
   * ensureDirectConversationInTransaction so the actor-pair moderation lock
   * and recipient checks cover this write.
   */
  async insertDirectMessageInTransaction(
    trx: Transaction<Database>,
    conversationId: string,
    sender: string,
    body: string,
    messageId: string = randomUUID(),
    now: Date = new Date(),
  ): Promise<{messageId: string; createdAt: Date}> {
    const conversation = await trx
      .selectFrom('greenfield_conversations')
      .select('encryption')
      .where('conversation_id', '=', conversationId)
      .executeTakeFirst()
    assertConversationAcceptsPlaintext(conversation?.encryption)
    await trx
      .insertInto('greenfield_conversation_messages')
      .values({message_id: messageId, conversation_id: conversationId, sender_actor_id: sender, subject: null, body, created_at: now})
      .execute()
    await trx
      .updateTable('greenfield_conversations')
      .set({last_message_at: now, updated_at: now})
      .where('conversation_id', '=', conversationId)
      .execute()
    await trx
      .updateTable('greenfield_conversation_members')
      .set({last_read_at: now, updated_at: now})
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '=', sender)
      .execute()
    return {messageId, createdAt: now}
  }

  private async listForViewer(viewer: string, kind: 'chat' | 'inmail', state: 'active' | 'pending', cursorRaw: unknown, limitRaw: unknown, archived: boolean | null = null, inmail: InMailListFilters = {}) {
    const limit = clampLimit(limitRaw, 30, 50)
    const cursor = decodeCursor(typeof cursorRaw === 'string' ? cursorRaw : null)
    let query = this.db
      .selectFrom('greenfield_conversation_members as m')
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'm.conversation_id')
      .select(['c.conversation_id', 'c.kind', 'c.subject', 'c.title', 'c.description', 'c.last_message_at', 'c.created_at', 'c.theme', 'c.disappearing_ttl_seconds', 'c.encryption', 'c.topics_enabled', 'c.tempo_expires_at', 'c.tempo_keep_requested_by_actor_id', 'm.last_read_at', 'm.muted_until', 'm.archived_at', 'm.role', 'm.marked_unread_at', 'm.pinned_at', 'm.notify_level', 'm.inmail_folder', 'm.inmail_category', 'm.inmail_important', 'm.inmail_trashed_at'])
      .where('m.actor_id', '=', viewer)
      .where('m.state', '=', state)
      .where('c.kind', 'in', kind === 'chat' ? ['direct', 'group', 'tempo'] : ['inmail'])
    if (archived === true) query = query.where('m.archived_at', 'is not', null)
    if (archived === false) query = query.where('m.archived_at', 'is', null)
    if (kind === 'inmail') {
      if (inmail.folder === 'all') {
        // All Mail: everything except spam and trash.
        query = query.where('m.inmail_folder', 'not in', ['spam', 'trash'])
      } else if (typeof inmail.folder === 'string' && inmail.folder.length > 0) {
        query = query.where('m.inmail_folder', '=', inmail.folder)
        if (inmail.folder === 'inbox') {
          // The inbox defaults to the Primary tab; NULL reads as primary —
          // including when the client asks for `category=primary` explicitly.
          // (The DTO reports NULL as 'primary', so filtering by it must
          // match the same rows or the thread vanishes from its own tab.)
          if (inmail.category === undefined || inmail.category === null || inmail.category === 'primary') {
            query = query.where(eb => eb.or([eb('m.inmail_category', 'is', null), eb('m.inmail_category', '=', 'primary')]))
          } else {
            query = query.where('m.inmail_category', '=', inmail.category)
          }
        }
      } else if (inmail.category !== undefined && inmail.category !== null) {
        query = query.where('m.inmail_category', '=', inmail.category)
      }
      if (inmail.important === true) query = query.where('m.inmail_important', '=', true)
      if (inmail.unread === true) {
        // As in unreadCounts: a NULL sender is an inbound external message
        // and must count as unread; `<>` alone would never match it.
        // A manually marked-unread thread (A12) matches even with no
        // message after last_read_at, or the marker would be invisible
        // under ?unread=true.
        query = query.where(sql<boolean>`(exists (select 1 from greenfield_conversation_messages msg left join greenfield_conversation_topic_state state on state.conversation_id = msg.conversation_id and state.actor_id = ${viewer} and state.topic_id is not distinct from msg.topic_id where msg.conversation_id = c.conversation_id and (msg.sender_actor_id is null or msg.sender_actor_id <> ${viewer}) and (greatest(state.last_read_at, m.last_read_at) is null or msg.created_at > greatest(state.last_read_at, m.last_read_at))) or m.marked_unread_at is not null)`)
      }
      if (inmail.q) {
        // Server-side list search (?q=): subject, participant, and
        // message body — the same match set the native local search
        // uses, so the server can take over without changing results.
        // Body matching mirrors searchMessages (full-text OR ILIKE on
        // the stored body); the mail sidecar's full text is matched
        // too, so words past the 20k excerpt still hit. Participants
        // are other members by display name/handle, plus the external
        // sender's address and display name from the message/sidecar.
        const pattern = `%${escapeLike(inmail.q)}%`
        query = query.where(eb => eb.or([
          eb('c.subject', 'ilike', pattern),
          sql<boolean>`exists (
            select 1 from greenfield_conversation_messages msg
            left join greenfield_mail_messages mm on mm.message_id = msg.message_id
            where msg.conversation_id = c.conversation_id
              and msg.deleted_at is null
              and (msg.body ilike ${pattern}
                or to_tsvector('simple', msg.body) @@ websearch_to_tsquery('simple', ${inmail.q})
                or mm.text_body_full ilike ${pattern}
                or msg.sender_mail_address ilike ${pattern}
                or mm.from_display_name ilike ${pattern}
                or mm.from_address ilike ${pattern})
          )`,
          sql<boolean>`exists (
            select 1 from greenfield_conversation_members m2
            inner join profiles p on p.actor_id = m2.actor_id
            where m2.conversation_id = c.conversation_id
              and m2.actor_id <> ${viewer}
              and (p.display_name ilike ${pattern} or p.handle ilike ${pattern})
          )`,
        ]))
      }
    }
    if (cursor) {
      query = query.where(eb =>
        eb.or([
          eb('c.last_message_at', '<', cursor.at),
          eb.and([eb('c.last_message_at', '=', cursor.at), eb('c.conversation_id', '<', cursor.id)]),
        ]),
      )
    }
    const rows = await query
      .orderBy('c.last_message_at', 'desc')
      .orderBy('c.conversation_id', 'desc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {page, hasMore, nextCursor: hasMore && last ? encodeCursor(last.last_message_at, last.conversation_id) : null}
  }

  // ---- direct conversations ------------------------------------------

  async listConversations(viewer: string, cursor: unknown, limit: unknown, archived: unknown = undefined): Promise<Page<ConversationDto>> {
    const {page, hasMore, nextCursor} = await this.listForViewer(viewer, 'chat', 'active', cursor, limit, archived === 'true' || archived === true)
    const ids = page.map(row => row.conversation_id)
    const groupIds = page.filter(row => row.kind === 'group').map(row => row.conversation_id)
    const [others, latest, unread, counts, requestStates] = await Promise.all([
      this.otherMembers(ids, viewer),
      this.latestPreviews(page, viewer),
      this.unreadCounts(page, viewer),
      this.activeMemberCounts(groupIds),
      // The list only carries active viewers, so a group is active and
      // only a direct conversation can still be a pending request.
      this.directRequestStates(page.filter(row => row.kind !== 'group').map(row => row.conversation_id), viewer),
    ])
    const people = await this.participants([...others.values()].flat())
    const items = page.map(row => {
      const lastRow = latest.get(row.conversation_id)
      const isGroup = row.kind === 'group'
      return {
        id: row.conversation_id,
        kind: isGroup ? 'group' as const : row.kind === 'tempo' ? 'tempo' as const : 'direct' as const,
        requestState: isGroup ? 'active' as const : requestStates.get(row.conversation_id) ?? 'pending' as const,
        participants: (others.get(row.conversation_id) ?? []).map(id => people.get(id)!),
        group: isGroup ? {title: row.title ?? 'Group', description: row.description ?? null, memberCount: counts.get(row.conversation_id) ?? 1, myRole: row.role} : null,
        lastMessage: lastRow
          ? {id: lastRow.message_id, body: lastRow.preview, sentAt: lastRow.created_at.toISOString(), senderId: lastRow.sender_actor_id, kind: lastRow.message_kind}
          : null,
        unreadCount: unread.get(row.conversation_id) ?? 0,
        updatedAt: row.last_message_at.toISOString(),
        muted: Boolean(row.muted_until && row.muted_until.getTime() > Date.now()),
        archived: Boolean(row.archived_at),
        markedUnread: Boolean(row.marked_unread_at),
        pinned: Boolean(row.pinned_at),
        pinnedAt: row.pinned_at ? row.pinned_at.toISOString() : null,
        notificationLevel: row.notify_level,
        theme: row.theme,
        disappearingTtlSeconds: row.disappearing_ttl_seconds,
        encryption: row.encryption,
        topicsEnabled: row.topics_enabled,
        tempoExpiresAt: row.kind === 'tempo' ? row.tempo_expires_at?.toISOString() ?? null : null,
        tempoKeepRequestedByActorId: row.kind === 'tempo' ? row.tempo_keep_requested_by_actor_id : null,
      }
    })
    return {items, nextCursor, hasMore}
  }

  async unreadSummary(viewer: string): Promise<{unreadCount: number; markedUnreadCount: number}> {
    const rows = await this.db
      .selectFrom('greenfield_conversation_members as m')
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'm.conversation_id')
      .select(['m.conversation_id', 'm.last_read_at', 'm.marked_unread_at'])
      .where('m.actor_id', '=', viewer)
      .where('m.state', '=', 'active')
      .where('c.kind', 'in', ['direct', 'group', 'tempo'])
      .select('c.kind')
      .execute()
    const counts = await this.unreadCounts(rows, viewer)
    let total = 0
    for (const value of counts.values()) total += value
    // Conversations marked unread that have no unread messages still need a badge.
    const markedUnreadCount = rows.filter(row => row.marked_unread_at && (counts.get(row.conversation_id) ?? 0) === 0).length
    return {unreadCount: total, markedUnreadCount}
  }

  /** Resolve a public handle, then atomically create or reuse its direct conversation. */
  async startConversation(viewer: string, input: {handle?: unknown; text?: unknown}): Promise<StartConversationResult> {
    const recipient = await this.resolveHandle(input.handle)
    return this.startDirectConversation(viewer, recipient, input.text)
  }

  /**
   * Server-side direct-conversation primitive for trusted domain integrations.
   * The optional text is an initial message: it is written only by the request
   * that creates the conversation, making retries safe after a lost response.
   */
  async startDirectConversation(viewer: string, recipient: string, initialText?: unknown): Promise<StartConversationResult> {
    if (recipient === viewer) fail('VALIDATION_FAILED', 'You cannot message yourself')
    const text = initialText === undefined || initialText === '' ? null : cleanText(initialText, MESSAGE_MAX, 'Message')
    const result = await this.db.transaction().execute(async trx => {
      const ensured = await this.ensureDirectConversationInTransaction(trx, viewer, recipient)
      if (ensured.created && text) {
        await this.insertDirectMessageInTransaction(trx, ensured.conversationId, viewer, text)
      }
      return ensured
    })
    return {conversation: await this.conversationFor(viewer, result.conversationId), created: result.created}
  }

  /**
   * Tempo Chat creation (spec v1, migration 188): a brand-new 1:1
   * conversation of kind `tempo` carrying a hard expiry picked from
   * TEMPO_LIFETIME_OPTIONS_SECONDS. Every creation is its own conversation
   * (direct_key stays NULL — a tempo chat never reuses or merges into the
   * canonical direct conversation for the pair), and it runs exactly the
   * direct-message gates: the recipient must be a live active account,
   * blocks refuse both ways, and the teen-safety DM policy decides. The
   * recipient joins as `pending` unless they already follow the creator,
   * exactly like a direct conversation, so an unaccepted tempo chat lands
   * in message requests while its clock runs.
   */
  async startTempoConversation(viewer: string, input: {handle?: unknown; lifetimeSeconds?: unknown; text?: unknown}): Promise<StartConversationResult> {
    const recipient = await this.resolveHandle(input.handle)
    const lifetime = input.lifetimeSeconds
    if (typeof lifetime !== 'number' || !(TEMPO_LIFETIME_OPTIONS_SECONDS as readonly number[]).includes(lifetime)) {
      fail('VALIDATION_FAILED', `lifetimeSeconds must be one of ${TEMPO_LIFETIME_OPTIONS_SECONDS.join(', ')}`)
    }
    if (recipient === viewer) fail('VALIDATION_FAILED', 'You cannot message yourself')
    const text = input.text === undefined || input.text === '' ? null : cleanText(input.text, MESSAGE_MAX, 'Message')
    const result = await this.db.transaction().execute(async trx => {
      // Same actor-pair advisory lock as direct creation, so a tempo
      // creation and a block landing race-free against each other.
      const directKey = [viewer, recipient].sort().join(':')
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${directKey}, 0))`.execute(trx)
      const activeRecipient = await trx
        .selectFrom('actors as a')
        .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
        .select('a.id')
        .where('a.id', '=', recipient)
        .where('a.deleted_at', 'is', null)
        .where('ga.status', '=', 'active')
        .executeTakeFirst()
      if (!activeRecipient) fail('NOT_FOUND', 'Recipient not found')
      if (await this.isBlockedEitherWayWith(trx, viewer, recipient)) {
        fail('FORBIDDEN', 'You cannot message this account')
      }
      await this.teenSafetyService.assertDirectMessageAllowed(viewer, recipient, trx)
      const follows = await trx
        .selectFrom('follows')
        .select('id')
        .where('follower_actor_id', '=', recipient)
        .where('followed_actor_id', '=', viewer)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      const conversationId = randomUUID()
      const now = new Date()
      const expiresAt = new Date(now.getTime() + lifetime * 1000)
      await trx
        .insertInto('greenfield_conversations')
        .values({
          conversation_id: conversationId, kind: 'tempo', subject: null, direct_key: null,
          created_by_actor_id: viewer, created_at: now, updated_at: now, last_message_at: now,
          tempo_expires_at: expiresAt,
        })
        .execute()
      await trx
        .insertInto('greenfield_conversation_members')
        .values([
          {conversation_id: conversationId, actor_id: viewer, state: 'active', last_read_at: now, joined_at: now, updated_at: now},
          {conversation_id: conversationId, actor_id: recipient, state: follows ? 'active' : 'pending', last_read_at: null, joined_at: now, updated_at: now},
        ])
        .execute()
      if (text) {
        await this.insertDirectMessageInTransaction(trx, conversationId, viewer, text)
      }
      return {conversationId}
    })
    return {conversation: await this.conversationFor(viewer, result.conversationId), created: true}
  }

  /**
   * Create or reuse the canonical direct conversation while holding the same
   * actor-pair advisory lock used by moderation block creation. Trusted
   * domain integrations can keep their message, event and outbox records in
   * the same database transaction as this operation.
   */
  async ensureDirectConversationInTransaction(
    trx: Transaction<Database>,
    viewer: string,
    recipient: string,
  ): Promise<DirectConversationRecord> {
    if (recipient === viewer) fail('VALIDATION_FAILED', 'You cannot message yourself')
    const directKey = [viewer, recipient].sort().join(':')
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${directKey}, 0))`.execute(trx)
    const activeRecipient = await trx
      .selectFrom('actors as a')
      .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
      .select('a.id')
      .where('a.id', '=', recipient)
      .where('a.deleted_at', 'is', null)
      .where('ga.status', '=', 'active')
      .executeTakeFirst()
    if (!activeRecipient) fail('NOT_FOUND', 'Recipient not found')
    if (await this.isBlockedEitherWayWith(trx, viewer, recipient)) {
      fail('FORBIDDEN', 'You cannot message this account')
    }
    // P17: age-gated messaging — who may DM a teen is a policy rule
    // (young teens: parents-only by default; teens: followed-only).
    // The check runs on this transaction, not the pool: a pool query
    // from inside this advisory-locked transaction deadlocks the pool
    // under concurrent DM creation (see TeenSafetyService Executor).
    await this.teenSafetyService.assertDirectMessageAllowed(viewer, recipient, trx)

    const follows = await trx
      .selectFrom('follows')
      .select('id')
      .where('follower_actor_id', '=', recipient)
      .where('followed_actor_id', '=', viewer)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    const newRecipientState: 'active' | 'pending' = follows ? 'active' : 'pending'
    const conversationId = randomUUID()
    const now = new Date()
    const inserted = await trx
      .insertInto('greenfield_conversations')
      .values({conversation_id: conversationId, kind: 'direct', subject: null, direct_key: directKey, created_by_actor_id: viewer, created_at: now, updated_at: now, last_message_at: now})
      .onConflict(oc => oc.column('direct_key').doNothing())
      .returning('conversation_id')
      .executeTakeFirst()

    if (inserted) {
      await trx
        .insertInto('greenfield_conversation_members')
        .values([
          {conversation_id: conversationId, actor_id: viewer, state: 'active', last_read_at: now, joined_at: now, updated_at: now},
          {conversation_id: conversationId, actor_id: recipient, state: newRecipientState, last_read_at: null, joined_at: now, updated_at: now},
        ])
        .execute()
      return {conversationId, created: true, recipientState: newRecipientState}
    }

    const existing = await trx
      .selectFrom('greenfield_conversations')
      .select('conversation_id')
      .where('direct_key', '=', directKey)
      .executeTakeFirstOrThrow()
    await trx
      .updateTable('greenfield_conversation_members')
      .set({state: 'active', updated_at: now})
      .where('conversation_id', '=', existing.conversation_id)
      .where('actor_id', '=', viewer)
      .execute()
    const recipientMember = await trx
      .selectFrom('greenfield_conversation_members')
      .select('state')
      .where('conversation_id', '=', existing.conversation_id)
      .where('actor_id', '=', recipient)
      .executeTakeFirstOrThrow()
    return {conversationId: existing.conversation_id, created: false, recipientState: recipientMember.state as DirectConversationRecord['recipientState']}
  }

  async conversationFor(viewer: string, conversationId: string): Promise<ConversationDto> {
    const member = await this.membership(conversationId, viewer, 'chat')
    const others = await this.otherMembers([conversationId], viewer)
    const latest = await this.latestMessages([conversationId])
    const unread = await this.unreadCounts([{conversation_id: conversationId, last_read_at: member.last_read_at, kind: member.kind}], viewer)
    const people = await this.participants(others.get(conversationId) ?? [])
    const lastRow = latest.get(conversationId)
    const isGroup = member.kind === 'group'
    const counts = isGroup ? await this.activeMemberCounts([conversationId]) : new Map<string, number>()
    const requestState = member.state === 'pending'
      ? 'pending' as const
      : isGroup
        ? 'active' as const
        : (await this.directRequestStates([conversationId], viewer)).get(conversationId) ?? 'pending' as const
    return {
      id: conversationId,
      kind: member.kind === 'tempo' ? 'tempo' : member.state === 'pending' ? 'request' : isGroup ? 'group' : 'direct',
      requestState,
      participants: (others.get(conversationId) ?? []).map(id => people.get(id)!),
      group: isGroup ? {title: member.title ?? 'Group', description: member.description ?? null, memberCount: counts.get(conversationId) ?? 1, myRole: member.role} : null,
      lastMessage: lastRow
        ? {id: lastRow.message_id, body: lastRow.preview, sentAt: lastRow.created_at.toISOString(), senderId: lastRow.sender_actor_id, kind: lastRow.message_kind}
        : null,
      unreadCount: unread.get(conversationId) ?? 0,
      updatedAt: member.last_message_at.toISOString(),
      markedUnread: Boolean(member.marked_unread_at),
      pinned: Boolean(member.pinned_at),
      pinnedAt: member.pinned_at ? member.pinned_at.toISOString() : null,
      notificationLevel: member.notify_level,
      theme: member.theme,
      disappearingTtlSeconds: member.disappearing_ttl_seconds,
      encryption: member.encryption,
      topicsEnabled: member.topics_enabled,
      tempoExpiresAt: member.kind === 'tempo' ? member.tempo_expires_at?.toISOString() ?? null : null,
      tempoKeepRequestedByActorId: member.kind === 'tempo' ? member.tempo_keep_requested_by_actor_id : null,
    }
  }

  async listMessages(viewer: string, conversationId: string, cursorRaw: unknown, limitRaw: unknown, topicRaw?: unknown): Promise<Page<MessageDto>> {
    const member = await this.membership(conversationId, viewer, 'chat')
    // Find 503: absent is the whole conversation, `general` the un-topiced
    // stream, anything else one topic of this group. A closed topic and a
    // group with topics turned off again both stay readable.
    const stream = topicStream(topicRaw)
    if (stream.scoped && member.kind !== 'group') fail('NOT_FOUND', 'Topic not found')
    if (stream.topicId) {
      const topic = await this.db.selectFrom('greenfield_conversation_topics').select('topic_id')
        .where('conversation_id', '=', conversationId).where('topic_id', '=', stream.topicId).executeTakeFirst()
      if (!topic) fail('NOT_FOUND', 'Topic not found')
    }
    const limit = clampLimit(limitRaw, 40, 100)
    const cursor = decodeCursor(typeof cursorRaw === 'string' ? cursorRaw : null)
    let query = this.db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('conversation_id', '=', conversationId)
      // Disappearing messages vanish at expiry even before the sweeper wipes them.
      .where(eb => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date())]))
    if (stream.scoped) {
      query = stream.topicId ? query.where('topic_id', '=', stream.topicId) : query.where('topic_id', 'is', null)
    }
    if (member.kind === 'group') {
      // Blocks are respected inside groups: content from an actor the viewer
      // blocked (or who blocked the viewer) is not delivered to the viewer.
      const hidden = [...await this.blockedSet(viewer)]
      // As in latestMessages: a NULL sender is not a blocked actor.
      if (hidden.length > 0) query = query.where(eb => eb.or([eb('sender_actor_id', 'is', null), eb('sender_actor_id', 'not in', hidden)]))
    }
    if (cursor) {
      query = query.where(eb =>
        eb.or([
          eb('created_at', '<', cursor.at),
          eb.and([eb('created_at', '=', cursor.at), eb('message_id', '<', cursor.id)]),
        ]),
      )
    }
    const rows = await query.orderBy('created_at', 'desc').orderBy('message_id', 'desc').limit(limit + 1).execute()
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const oldest = page.at(-1)
    const others = await this.otherMembers([conversationId], viewer)
    const othersReadAt = await this.visibleReadTimes(viewer, conversationId)
    const [people, contexts, thoughtContexts, extras] = await Promise.all([
      this.participants([viewer, ...(others.get(conversationId) ?? []), ...page.map(r => r.sender_actor_id).filter((id): id is string => id !== null), ...page.flatMap(r => r.forwarded_from_actor_id ? [r.forwarded_from_actor_id] : [])]),
      this.storyContexts(page.map(row => row.message_id)),
      this.thoughtContexts(page.map(row => row.message_id)),
      this.messageExtras(page, viewer),
    ])
    if (page.some(row => row.forwarded_from_actor_id)) extras.hiddenForwardSenders = await this.blockedSet(viewer)
    const items = page.reverse().map(row => this.messageDto(row, viewer, people, othersReadAt, extras, contexts.get(row.message_id), undefined, undefined, thoughtContexts.get(row.message_id)))
    return {items, nextCursor: hasMore && oldest ? encodeCursor(oldest.created_at, oldest.message_id) : null, hasMore}
  }

  /**
   * Read times of the other active members that the viewer may see. Read
   * receipts are reciprocal: a member with receipts off publishes none, and a
   * viewer with receipts off sees none (an empty list means never `read`).
   */
  private async visibleReadTimes(viewer: string, conversationId: string): Promise<number[]> {
    const mine = await this.privacyFor([viewer])
    if (!mine.get(viewer)!.readReceipts) return []
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['actor_id', 'last_read_at'])
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '!=', viewer)
      .where('state', '=', 'active')
      .execute()
    if (rows.length === 0) return []
    const privacy = await this.privacyFor(rows.map(r => r.actor_id))
    // Any member hiding receipts means `read` (everyone read it) can never be shown.
    if (rows.some(r => !privacy.get(r.actor_id)!.readReceipts)) return []
    return rows.map(r => r.last_read_at?.getTime() ?? 0)
  }

  /**
   * Mail-sidecar summaries for a set of messages: the mail-side sender
   * (the display name lives only in the sidecar) and whether the excerpt
   * was truncated. One indexed lookup; no full bodies are fetched here.
   */
  protected async mailSummaries(messageIds: string[]): Promise<Map<string, MailMessageSummary>> {
    const map = new Map<string, MailMessageSummary>()
    if (messageIds.length === 0) return map
    const rows = await this.db
      .selectFrom('greenfield_mail_messages as mm')
      .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
      .select([
        'mm.message_id',
        'mm.from_address',
        'mm.from_display_name',
        sql<boolean>`(mm.text_body_full is not null and char_length(mm.text_body_full) > char_length(cm.body))`.as('has_full_body'),
      ])
      .where('mm.message_id', 'in', messageIds)
      .execute()
    for (const row of rows) {
      map.set(row.message_id, {fromAddress: row.from_address, fromDisplayName: row.from_display_name, hasFullBody: row.has_full_body})
    }
    return map
  }

  /** Full plain-text bodies for a set of messages (only used for `?fullBody=true` reads). */
  protected async mailFullBodies(messageIds: string[]): Promise<Map<string, string | null>> {
    const map = new Map<string, string | null>()
    if (messageIds.length === 0) return map
    const rows = await this.db
      .selectFrom('greenfield_mail_messages')
      .select(['message_id', 'text_body_full'])
      .where('message_id', 'in', messageIds)
      .execute()
    for (const row of rows) map.set(row.message_id, row.text_body_full)
    return map
  }

  /**
   * Thread-level external sender (B1): the most recent EXTERNAL message
   * in each thread (NULL actor with a mail address), not the latest
   * message — a thread whose last message is the owner's own send-as
   * reply still has an external party. Threads with no external message
   * get no entry. Display names come from the mail sidecar, as in
   * mailSummaries; a thread whose latest external message is its only
   * external message resolves to that sender.
   */
  protected async threadExternalSenders(conversationIds: string[]): Promise<Map<string, ExternalSenderDto>> {
    const map = new Map<string, ExternalSenderDto>()
    if (conversationIds.length === 0) return map
    const rows = await this.db
      .selectFrom('greenfield_conversation_messages')
      .select(['conversation_id', 'message_id', 'sender_mail_address'])
      .distinctOn('conversation_id')
      .where('conversation_id', 'in', conversationIds)
      .where('sender_actor_id', 'is', null)
      .where('sender_mail_address', 'is not', null)
      .orderBy('conversation_id')
      .orderBy('created_at', 'desc')
      .orderBy('message_id', 'desc')
      .execute()
    const mail = await this.mailSummaries(rows.map(r => r.message_id))
    for (const row of rows) {
      map.set(row.conversation_id, {
        address: row.sender_mail_address!,
        displayName: mail.get(row.message_id)?.fromDisplayName ?? null,
      })
    }
    return map
  }

  /**
   * Which of these threads carry a mail attachment anywhere in the
   * thread (not just on the latest message): the mail sidecar's
   * has_attachments flag, already stored by the poller — no new column,
   * no migration. Feeds InMailThreadDto.hasAttachments (step A1).
   */
  private async threadHasAttachments(conversationIds: string[]): Promise<Set<string>> {
    if (conversationIds.length === 0) return new Set()
    const rows = await this.db
      .selectFrom('greenfield_mail_messages as mm')
      .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
      .select('cm.conversation_id')
      .where('cm.conversation_id', 'in', conversationIds)
      .where('mm.has_attachments', '=', true)
      .execute()
    return new Set(rows.map(row => row.conversation_id))
  }

  /** The thread/message-level external sender, from a message row + its sidecar summary. */
  protected externalSenderFor(
    senderActorId: string | null,
    senderMailAddress: string | null | undefined,
    mail: Map<string, MailMessageSummary>,
    messageId: string | undefined,
  ): ExternalSenderDto | null {
    if (senderActorId !== null || !senderMailAddress) return null
    return {address: senderMailAddress, displayName: messageId ? (mail.get(messageId)?.fromDisplayName ?? null) : null}
  }

  protected messageDto(
    row: MessageRow,
    viewer: string,
    people: Map<string, ParticipantDto>,
    othersReadAt: number[] = [],
    extras?: MessageExtras,
    storyContext?: StoryMessageContext,
    mail?: Map<string, MailMessageSummary>,
    fullBodies?: Map<string, string | null>,
    thoughtContext?: ThoughtMessageContext,
  ): MessageDto {
    const isOwn = row.sender_actor_id === viewer
    const read = isOwn && othersReadAt.length > 0 && othersReadAt.every(t => t >= row.created_at.getTime())
    const deleted = Boolean(row.deleted_at)
    // A NULL sender is an inbound external message: it has no actor and no
    // profile. The sender slot carries the mail address for display, with
    // `id: null` (there is no actor to point at); the structured sender
    // lives in `externalSender` (DESIGN.md §4.1). The sidecar summary is
    // only consulted for inbound messages — outbound send-as messages have
    // a profile sender and their full text is the excerpt.
    const mailSummary = row.sender_actor_id === null ? mail?.get(row.message_id) : undefined
    const externalSender = this.externalSenderFor(row.sender_actor_id, row.sender_mail_address, mail ?? new Map(), row.message_id)
    return {
      id: row.message_id,
      conversationId: row.conversation_id,
      sender: row.sender_actor_id
        ? (people.get(row.sender_actor_id) ?? {id: row.sender_actor_id, handle: '', displayName: 'Member', avatarUrl: null})
        : {id: null, handle: '', displayName: externalSender?.displayName ?? row.sender_mail_address ?? 'External sender', avatarUrl: null},
      externalSender,
      hasFullBody: deleted ? false : (mailSummary?.hasFullBody ?? false),
      ...(fullBodies?.has(row.message_id) ? {fullBody: fullBodies.get(row.message_id) ?? null} : {}),
      body: deleted ? '' : row.body,
      subject: row.subject,
      sentAt: row.created_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      isOwn,
      delivery: read ? 'read' : 'sent',
      kind: row.message_kind ?? 'text',
      attachments: deleted ? [] : (extras?.attachments?.get(row.message_id) ?? []),
      mentions: deleted ? [] : (extras?.mentions?.get(row.message_id) ?? []),
      clientMessageId: isOwn ? (row.client_message_id ?? null) : null,
      replyTo: row.reply_to_message_id ? (extras?.replies.get(row.reply_to_message_id) ?? null) : null,
      reactions: extras?.reactions.get(row.message_id) ?? [],
      editedAt: row.edited_at ? row.edited_at.toISOString() : null,
      deleted,
      ...(row.send_status ? {sendStatus: row.send_status, sendError: row.send_error ?? null} : {}),
      ...(storyContext ? {storyContext} : {}),
      ...(thoughtContext && !deleted ? {thoughtContext} : {}),
      ...(row.forwarded_from_actor_id && !deleted
        ? {forwardedFrom: {
          sender: extras?.hiddenForwardSenders?.has(row.forwarded_from_actor_id) ? null : (people.get(row.forwarded_from_actor_id) ?? null),
          sentAt: row.forwarded_from_sent_at ? row.forwarded_from_sent_at.toISOString() : null,
        }}
        : {}),
      ...(row.expires_at ? {expiresAt: row.expires_at.toISOString()} : {}),
      topicId: row.topic_id ?? null,
    }
  }

  /**
   * Send a message. Text, a voice note (`kind: 'voice'` with one ready audio
   * attachment) or, when the media capability is on, photos, videos,
   * audio files and documents (all still kind media). A
   * `clientMessageId` makes retries (e.g. reply-from-notification) idempotent.
   */
  async send(
    viewer: string,
    conversationId: string,
    input: {text?: unknown; replyToMessageId?: unknown; clientMessageId?: unknown; kind?: unknown; attachments?: unknown; topicId?: unknown},
    context: {accountId?: string; mediaEnabled?: boolean} = {},
  ): Promise<MessageDto> {
    const result = await this.sendDetailed(viewer, conversationId, input, context)
    return result.message
  }

  async sendDetailed(
    viewer: string,
    conversationId: string,
    input: {text?: unknown; replyToMessageId?: unknown; clientMessageId?: unknown; kind?: unknown; attachments?: unknown; topicId?: unknown},
    context: {accountId?: string; mediaEnabled?: boolean; forwardedFrom?: {messageId: string; actorId: string | null; sentAt: Date} | null; disappearingEnabled?: boolean} = {},
  ): Promise<{message: MessageDto; created: boolean; conversationKind: 'direct' | 'group'; mentionedActorIds: string[]}> {
    const member = await this.membership(conversationId, viewer, 'chat')
    if (member.state !== 'active') fail('FORBIDDEN', 'Accept this request before replying')
    const conversationKind = member.kind === 'group' ? 'group' as const : 'direct' as const
    const kind: MessageKind = input.kind === undefined || input.kind === 'text' ? 'text' : input.kind === 'voice' ? 'voice' : input.kind === 'media' ? 'media' : fail('VALIDATION_FAILED', 'Unsupported message kind')
    if (kind === 'media' && !context.mediaEnabled) fail('FORBIDDEN', 'Photo, video and file messages are not enabled')
    const text = kind === 'text'
      ? cleanText(input.text, MESSAGE_MAX, 'Message')
      : input.text === undefined || input.text === null || input.text === '' ? '' : cleanText(input.text, MESSAGE_MAX, 'Caption')
    const clientMessageId = parseClientMessageId(input.clientMessageId)
    if (clientMessageId) {
      const existing = await this.db
        .selectFrom('greenfield_conversation_messages')
        .selectAll()
        .where('conversation_id', '=', conversationId)
        .where('sender_actor_id', '=', viewer)
        .where('client_message_id', '=', clientMessageId)
        .executeTakeFirst()
      if (existing) {
        const people = await this.participants([viewer])
        return {message: this.messageDto(existing, viewer, people, [], await this.messageExtras([existing], viewer)), created: false, conversationKind, mentionedActorIds: []}
      }
    }
    assertConversationAcceptsPlaintext(member.encryption)
    // Find 503, checked after the idempotent-retry read above so a retry of
    // a message already sent still returns it if the topic has since closed.
    const topicId = parseTopicId(input.topicId)
    if (topicId) {
      if (conversationKind !== 'group' || !member.topics_enabled) fail('NOT_FOUND', 'Topic not found')
      const topic = await this.db.selectFrom('greenfield_conversation_topics').select(['topic_id', 'closed_at'])
        .where('conversation_id', '=', conversationId).where('topic_id', '=', topicId).executeTakeFirst()
      if (!topic) fail('NOT_FOUND', 'Topic not found')
      if (topic!.closed_at) fail('CONFLICT', 'This topic is closed')
    }
    const others = await this.otherMembers([conversationId], viewer)
    if (conversationKind === 'direct') {
      for (const other of others.get(conversationId) ?? []) {
        if (await this.isBlockedEitherWay(viewer, other)) fail('FORBIDDEN', 'You cannot message this account')
      }
    }
    const attachments = kind === 'text' ? [] : await this.validateAttachments(input.attachments, kind, context)
    let replyTo: string | null = null
    if (typeof input.replyToMessageId === 'string' && input.replyToMessageId) {
      const parent = await this.db
        .selectFrom('greenfield_conversation_messages')
        .select(['message_id', 'topic_id'])
        .where('message_id', '=', input.replyToMessageId)
        .where('conversation_id', '=', conversationId)
        .executeTakeFirst()
      if (!parent) fail('VALIDATION_FAILED', 'Reply target not found')
      // A reply stays in the stream its parent is in, or the topic it lands
      // in would show an answer to a message nobody there can see.
      if (member.topics_enabled && (parent!.topic_id ?? null) !== topicId) {
        fail('VALIDATION_FAILED', 'A reply belongs in the same topic as the message it answers')
      }
      replyTo = parent!.message_id
    }
    const mentionedActorIds = conversationKind === 'group' && text ? await this.resolveMentions(conversationId, viewer, text) : []
    let inserted: {messageId: string; now: Date}
    try {
      inserted = await this.insertMessage(conversationId, viewer, text, null, replyTo, {
        kind, clientMessageId, attachments, mentions: mentionedActorIds, senderAccountId: context.accountId,
        forwardedFrom: context.forwardedFrom ?? null,
        ttlSeconds: context.disappearingEnabled === false ? null : member.disappearing_ttl_seconds,
        topicId,
      })
    } catch (error: any) {
      // Concurrent retry with the same clientMessageId: return the winner.
      if (clientMessageId && error?.code === '23505') {
        return this.sendDetailed(viewer, conversationId, {...input}, context)
      }
      throw error
    }
    const people = await this.participants([viewer])
    const row: MessageRow = {
      message_id: inserted.messageId, conversation_id: conversationId, sender_actor_id: viewer, subject: null, body: text,
      created_at: inserted.now, reply_to_message_id: replyTo, message_kind: kind, client_message_id: clientMessageId,
      forwarded_from_actor_id: context.forwardedFrom?.actorId ?? null, forwarded_from_sent_at: context.forwardedFrom?.sentAt ?? null,
      expires_at: context.disappearingEnabled !== false && member.disappearing_ttl_seconds ? new Date(inserted.now.getTime() + member.disappearing_ttl_seconds * 1000) : null,
      topic_id: topicId,
    }
    if (context.forwardedFrom?.actorId) {
      const original = (await this.participants([context.forwardedFrom.actorId])).get(context.forwardedFrom.actorId)
      if (original) people.set(context.forwardedFrom.actorId, original)
    }
    return {
      message: this.messageDto(row, viewer, people, [], await this.messageExtras([row], viewer)),
      created: true,
      conversationKind,
      mentionedActorIds,
    }
  }

  private async validateAttachments(raw: unknown, kind: MessageKind, context: {accountId?: string}) {
    if (!Array.isArray(raw) || raw.length === 0) fail('VALIDATION_FAILED', 'Attachments are required')
    const list = raw as unknown[]
    if (kind === 'voice' && list.length !== 1) fail('VALIDATION_FAILED', 'A voice message has exactly one recording')
    if (list.length > MESSAGE_ATTACHMENTS_MAX) fail('VALIDATION_FAILED', 'Too many attachments')
    if (!context.accountId) fail('FORBIDDEN', 'Attachment unavailable')
    const parsed = list.map(item => {
      const record = asRecord(item)
      const attachmentId = typeof record.attachmentId === 'string' && record.attachmentId.length <= 64 ? record.attachmentId : fail('VALIDATION_FAILED', 'attachmentId is required')
      const durationMs = record.durationMs === undefined || record.durationMs === null ? null : Number(record.durationMs)
      // The five-minute cap is a voice-note rule. A video or audio file
      // may carry an optional duration up to the DB bound; capping it at
      // the voice limit rejected ordinary long videos.
      const maxDurationMs = kind === 'voice' ? VOICE_NOTE_MAX_MS : MEDIA_DURATION_MAX_MS
      if (durationMs !== null && (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > maxDurationMs)) fail('VALIDATION_FAILED', 'Invalid duration')
      let waveform: number[] | null = null
      if (record.waveform !== undefined && record.waveform !== null) {
        if (kind !== 'voice') fail('VALIDATION_FAILED', 'Waveform is only for voice messages')
        if (!Array.isArray(record.waveform) || record.waveform.length > 128 || !record.waveform.every(v => typeof v === 'number' && v >= 0 && v <= 1)) {
          fail('VALIDATION_FAILED', 'Waveform must be up to 128 numbers between 0 and 1')
        }
        waveform = (record.waveform as number[]).map(v => Math.round(v * 1000) / 1000)
      }
      return {attachmentId, durationMs, waveform}
    })
    if (new Set(parsed.map(p => p.attachmentId)).size !== parsed.length) fail('VALIDATION_FAILED', 'Duplicate attachment')
    const rows = await this.db
      .selectFrom('attachments')
      .select(['attachment_id', 'owner_account_id', 'kind', 'mime_type', 'status', 'attached_at'])
      .where('attachment_id', 'in', parsed.map(p => p.attachmentId))
      .execute()
    for (const item of parsed) {
      const row = rows.find(r => r.attachment_id === item.attachmentId)
      // Never reveal whether someone else's attachment id exists.
      if (!row || row.owner_account_id !== context.accountId) fail('NOT_FOUND', 'Attachment not found')
      if (row!.status !== 'ready') fail('CONFLICT', 'Attachment is not ready')
      if (row!.attached_at) fail('CONFLICT', 'Attachment is already used')
      if (MESSAGE_EXCLUDED_MIME_TYPES.includes(row!.mime_type)) fail('VALIDATION_FAILED', 'Unsupported chat attachment format')
      const allowed: readonly string[] = kind === 'voice' ? ['audio'] : MESSAGE_MEDIA_ATTACHMENT_KINDS
      if (!allowed.includes(String(row!.kind))) fail('VALIDATION_FAILED', kind === 'voice' ? 'Voice messages need an audio attachment' : 'Unsupported attachment kind')
      if (kind === 'voice' && item.durationMs === null) fail('VALIDATION_FAILED', 'Voice messages need durationMs')
      if (kind === 'media' && item.durationMs !== null && row!.kind !== 'video' && row!.kind !== 'audio') {
        fail('VALIDATION_FAILED', 'durationMs is only for video and audio attachments')
      }
    }
    return parsed
  }

  /** Resolve `@handle` tokens to active members of the group (excluding the sender). */
  private async resolveMentions(conversationId: string, viewer: string, text: string): Promise<string[]> {
    const handles = [...new Set([...text.matchAll(/(^|[^\w@])@([a-z0-9_]{1,30})\b/gi)].map(m => m[2]!.toLowerCase()))].slice(0, MENTIONS_MAX)
    if (handles.length === 0) return []
    const rows = await this.db
      .selectFrom('greenfield_conversation_members as m')
      .innerJoin('profiles as p', 'p.actor_id', 'm.actor_id')
      .select('m.actor_id')
      .where('m.conversation_id', '=', conversationId)
      .where('m.state', '=', 'active')
      .where('m.actor_id', '!=', viewer)
      .where('p.deleted_at', 'is', null)
      .where('p.handle', 'in', handles)
      .execute()
    return rows.map(r => r.actor_id)
  }

  // ---- messaging v2: reactions, edit, unsend, typing, mute, archive ----

  protected async messageExtras(rows: Array<{message_id: string; reply_to_message_id?: string | null}>, viewer: string): Promise<MessageExtras> {
    const reactions = new Map<string, ReactionDto[]>()
    const replies = new Map<string, ReplyPreviewDto>()
    const ids = rows.map(row => row.message_id)
    if (ids.length > 0) {
      const found = await this.db
        .selectFrom('greenfield_message_reactions')
        .select(['message_id', 'actor_id', 'emoji'])
        .where('message_id', 'in', ids)
        .orderBy('created_at')
        .execute()
      for (const r of found) {
        const list = reactions.get(r.message_id) ?? []
        let item = list.find(i => i.emoji === r.emoji)
        if (!item) {
          item = {emoji: r.emoji, count: 0, mine: false}
          list.push(item)
        }
        item.count += 1
        if (r.actor_id === viewer) item.mine = true
        reactions.set(r.message_id, list)
      }
    }
    const parentIds = [...new Set(rows.map(row => row.reply_to_message_id).filter((id): id is string => Boolean(id)))]
    if (parentIds.length > 0) {
      const parents = await this.db
        .selectFrom('greenfield_conversation_messages as cm')
        .leftJoin('greenfield_mail_messages as mm', 'mm.message_id', 'cm.message_id')
        .select(['cm.message_id', 'cm.sender_actor_id', 'cm.sender_mail_address', 'cm.body', 'cm.deleted_at', 'mm.from_display_name'])
        .where('cm.message_id', 'in', parentIds)
        .execute()
      const people = await this.participants(parents.map(p => p.sender_actor_id).filter((id): id is string => id !== null))
      for (const p of parents) {
        // An external parent has no profile: prefer the sidecar display name,
        // fall back to the address — never 'Member' for a known sender.
        const parentExternal: ExternalSenderDto | null =
          p.sender_actor_id === null && p.sender_mail_address
            ? {address: p.sender_mail_address, displayName: p.from_display_name ?? null}
            : null
        replies.set(p.message_id, {
          id: p.message_id,
          senderId: p.sender_actor_id,
          senderName: p.sender_actor_id ? (people.get(p.sender_actor_id)?.displayName ?? 'Member') : (parentExternal?.displayName ?? p.sender_mail_address ?? 'Member'),
          externalSender: parentExternal,
          body: p.deleted_at ? '' : p.body.slice(0, 200),
          deleted: Boolean(p.deleted_at),
        })
      }
    }
    const attachments = new Map<string, MessageAttachmentDto[]>()
    const mentions = new Map<string, MentionDto[]>()
    if (ids.length > 0) {
      const files = await this.db
        .selectFrom('greenfield_message_attachments as ma')
        .innerJoin('attachments as a', 'a.attachment_id', 'ma.attachment_id')
        .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'ma.message_id')
        .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'cm.conversation_id')
        .select(['ma.message_id', 'ma.attachment_id', 'ma.position', 'ma.duration_ms', 'ma.waveform', 'a.kind', 'a.mime_type', 'a.original_filename', 'a.byte_size', 'a.checksum', 'a.duration_seconds', 'a.width', 'a.height', 'a.thumbnail_key', 'a.preview_key', 'c.kind as conversation_kind'])
        .where('ma.message_id', 'in', ids)
        .orderBy('ma.position')
        .execute()
      for (const f of files) {
        const list = attachments.get(f.message_id) ?? []
        list.push({
          id: f.attachment_id,
          kind: f.kind as MessageAttachmentDto['kind'],
          mimeType: f.mime_type,
          filename: f.original_filename,
          byteSize: Number(f.byte_size),
          checksum: f.checksum,
          durationMs: f.duration_ms,
          durationSeconds: f.duration_seconds,
          waveform: Array.isArray(f.waveform) ? f.waveform as number[] : null,
          width: f.width,
          height: f.height,
          url: `${this.publicApiUrl}/v1/attachments/${f.attachment_id}/content`,
          thumbnailUrl: f.thumbnail_key ? `${this.publicApiUrl}/v1/attachments/${f.attachment_id}/thumbnail` : undefined,
          previewUrl: f.preview_key ? `${this.publicApiUrl}/v1/attachments/${f.attachment_id}/preview` : undefined,
          saveable: f.conversation_kind !== 'tempo',
        })
        attachments.set(f.message_id, list)
      }
      const tagged = await this.db
        .selectFrom('greenfield_message_mentions as mm')
        .innerJoin('profiles as p', 'p.actor_id', 'mm.actor_id')
        .select(['mm.message_id', 'mm.actor_id', 'p.handle'])
        .where('mm.message_id', 'in', ids)
        .execute()
      for (const t of tagged) {
        const list = mentions.get(t.message_id) ?? []
        list.push({actorId: t.actor_id, handle: t.handle})
        mentions.set(t.message_id, list)
      }
    }
    return {reactions, replies, attachments, mentions}
  }

  protected async liveMessage(viewer: string, conversationId: string, messageId: string) {
    const member = await this.membership(conversationId, viewer, 'chat')
    const row = await this.db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', messageId)
      .where('conversation_id', '=', conversationId)
      .executeTakeFirst()
    if (!row || row.deleted_at) fail('NOT_FOUND', 'Message not found')
    return {member, row: row!}
  }

  async editMessage(viewer: string, conversationId: string, messageId: string, input: {text?: unknown}): Promise<MessageDto> {
    const {member, row} = await this.liveMessage(viewer, conversationId, messageId)
    assertConversationAcceptsPlaintext(member.encryption)
    if (row.message_kind === 'checklist') fail('CONFLICT', 'Edit a checklist through its checklist route')
    if (row.sender_actor_id !== viewer) fail('FORBIDDEN', 'You can only edit your own messages')
    if (Date.now() - row.created_at.getTime() > EDIT_WINDOW_MS) fail('CONFLICT', 'This message can no longer be edited')
    const text = cleanText(input.text, MESSAGE_MAX, 'Message')
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      // Keep the previous version for the edit history (capability `editHistory`).
      if (row.body !== text) {
        await trx.insertInto('greenfield_message_edits')
          .values({edit_id: randomUUID(), message_id: messageId, previous_body: row.body, edited_at: now}).execute()
      }
      await trx
        .updateTable('greenfield_conversation_messages')
        .set({body: text, edited_at: now})
        .where('message_id', '=', messageId)
        .execute()
    })
    const people = await this.participants([viewer])
    const updated = {...row, body: text, edited_at: now}
    return this.messageDto(updated, viewer, people, [], await this.messageExtras([updated], viewer))
  }

  /** Unsend: the text is wiped server-side and the message shows as removed for everyone. */
  async unsendMessage(viewer: string, conversationId: string, messageId: string): Promise<void> {
    const {row} = await this.liveMessage(viewer, conversationId, messageId)
    if (row.sender_actor_id !== viewer) fail('FORBIDDEN', 'You can only unsend your own messages')
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('greenfield_conversation_messages')
        .set({body: '-', deleted_at: new Date(), edited_at: null})
        .where('message_id', '=', messageId)
        .execute()
      await trx.deleteFrom('greenfield_message_reactions').where('message_id', '=', messageId).execute()
      await trx.deleteFrom('greenfield_message_edits').where('message_id', '=', messageId).execute()
      await trx.deleteFrom('greenfield_message_pins').where('message_id', '=', messageId).execute()
      await trx.deleteFrom('greenfield_saved_messages').where('message_id', '=', messageId).execute()
      // Find 477: unsending a checklist removes its items and history too.
      await sql`DELETE FROM greenfield_message_checklists WHERE message_id = ${messageId}`.execute(trx)
    })
  }

  async react(viewer: string, conversationId: string, messageId: string, input: {emoji?: unknown}, on: boolean): Promise<{reactions: ReactionDto[]}> {
    const {member} = await this.liveMessage(viewer, conversationId, messageId)
    if (member.state !== 'active') fail('FORBIDDEN', 'Accept this request before reacting')
    const emoji = cleanText(input.emoji, REACTION_MAX, 'Reaction')
    if (on) {
      assertConversationAcceptsPlaintext(member.encryption)
      await this.db
        .insertInto('greenfield_message_reactions')
        .values({message_id: messageId, actor_id: viewer, emoji, created_at: new Date()})
        .onConflict(oc => oc.doNothing())
        .execute()
    } else {
      await this.db
        .deleteFrom('greenfield_message_reactions')
        .where('message_id', '=', messageId)
        .where('actor_id', '=', viewer)
        .where('emoji', '=', emoji)
        .execute()
    }
    const extras = await this.messageExtras([{message_id: messageId}], viewer)
    return {reactions: extras.reactions.get(messageId) ?? []}
  }

  /** Returns false when nothing was published (inactive member, typing indicators off, or Focus-masked). */
  async setTyping(viewer: string, conversationId: string): Promise<boolean> {
    const member = await this.membership(conversationId, viewer, 'chat')
    if (member.state !== 'active') return false
    // Typing off is enforced server-side: nothing is stored or broadcast.
    if (!(await this.privacyFor([viewer])).get(viewer)!.typingIndicators) return false
    // Focus Invisible (S2b): a masked actor's typing signal is presence
    // inference, so it is never stored or broadcast. The actor's own
    // sending is unaffected — only the typing signal is withheld.
    if ((await this.focusFor([viewer])).get(viewer)!.invisible) return false
    await this.db
      .updateTable('greenfield_conversation_members')
      .set({typing_at: new Date()})
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '=', viewer)
      .execute()
    return true
  }

  async typing(viewer: string, conversationId: string): Promise<{typing: ParticipantDto[]}> {
    await this.membership(conversationId, viewer, 'chat')
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select('actor_id')
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '!=', viewer)
      .where('state', '=', 'active')
      .where('typing_at', '>', new Date(Date.now() - TYPING_TTL_MS))
      .execute()
    const [privacy, blocked, focus] = await Promise.all([this.privacyFor(rows.map(r => r.actor_id)), this.blockedSet(viewer), this.focusFor(rows.map(r => r.actor_id))])
    const visible = rows.filter(r => privacy.get(r.actor_id)!.typingIndicators && !blocked.has(r.actor_id) && !focus.get(r.actor_id)!.invisible)
    const people = await this.participants(visible.map(r => r.actor_id))
    return {typing: visible.map(r => people.get(r.actor_id)!)}
  }

  async setMuted(viewer: string, conversationId: string, input: {muted?: unknown; until?: unknown}): Promise<{muted: boolean; mutedUntil: string | null}> {
    await this.membership(conversationId, viewer, 'chat')
    const muted = input.muted === true
    let until: Date | null = null
    if (muted) {
      const parsed = typeof input.until === 'string' ? new Date(input.until) : null
      until = parsed && !Number.isNaN(parsed.getTime()) && parsed.getTime() > Date.now() ? parsed : new Date('9999-12-31T00:00:00Z')
    }
    await this.db
      .updateTable('greenfield_conversation_members')
      .set({muted_until: until, updated_at: new Date()})
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '=', viewer)
      .execute()
    return {muted, mutedUntil: until ? until.toISOString() : null}
  }

  async setArchived(viewer: string, conversationId: string, input: {archived?: unknown}): Promise<{archived: boolean}> {
    await this.membership(conversationId, viewer, 'chat')
    const archived = input.archived !== false
    await this.db
      .updateTable('greenfield_conversation_members')
      .set({archived_at: archived ? new Date() : null, updated_at: new Date()})
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '=', viewer)
      .execute()
    return {archived}
  }

  /**
   * Mark a conversation read for the viewer: stamps last_read_at and
   * clears any manual unread marker. `kind` is 'chat' for direct/group
   * conversations and 'inmail' for In-Mail threads (A12): the generic
   * /v1/conversations/:id/read route stays chat-scoped and the In-Mail
   * routes call this with 'inmail', so chat read receipts are untouched.
   */
  async markRead(viewer: string, conversationId: string, kind: 'chat' | 'inmail' = 'chat'): Promise<void> {
    await this.membership(conversationId, viewer, kind)
    const now = new Date()
    await this.db
      .updateTable('greenfield_conversation_members')
      .set({last_read_at: now, marked_unread_at: null, updated_at: now})
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '=', viewer)
      .execute()
  }

  /**
   * Per-member manual unread marker. Only active members of a direct, group
   * or In-Mail conversation may set it; it never touches last_read_at.
   * `kind` is 'chat' unless the In-Mail route passes 'inmail' (A12).
   */
  async setMarkedUnread(viewer: string, conversationId: string, unread: boolean, kind: 'chat' | 'inmail' = 'chat'): Promise<{markedUnread: boolean}> {
    const member = await this.membership(conversationId, viewer, kind)
    if (member.state !== 'active') throw Object.assign(new Error('Conversation not found'), {code: 'NOT_FOUND'})
    const now = new Date()
    await this.db
      .updateTable('greenfield_conversation_members')
      .set({marked_unread_at: unread ? now : null, updated_at: now})
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '=', viewer)
      .execute()
    return {markedUnread: unread}
  }

  // ---- messaging v3: groups, privacy, receipts, reactors, search, presence ----

  private async activeMemberCounts(conversationIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>()
    if (conversationIds.length === 0) return map
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['conversation_id', eb => eb.fn.countAll<number>().as('count')])
      .where('conversation_id', 'in', conversationIds)
      .where('state', '=', 'active')
      .groupBy('conversation_id')
      .execute()
    for (const row of rows) map.set(row.conversation_id, Number(row.count))
    return map
  }

  /** Messaging privacy with defaults for actors who never saved settings. */
  async privacyFor(actorIds: string[]): Promise<Map<string, MessagingPrivacyDto>> {
    const map = new Map<string, MessagingPrivacyDto>()
    const ids = [...new Set(actorIds)]
    if (ids.length === 0) return map
    const rows = await this.db.selectFrom('greenfield_messaging_privacy').selectAll().where('actor_id', 'in', ids).execute()
    for (const row of rows) map.set(row.actor_id, privacyDto(row))
    for (const id of ids) if (!map.has(id)) map.set(id, {...DEFAULT_PRIVACY})
    return map
  }

  async getPrivacy(viewer: string): Promise<MessagingPrivacyDto> {
    return (await this.privacyFor([viewer])).get(viewer)!
  }

  /** Partial update with optimistic concurrency on `version` (optional). */
  async updatePrivacy(viewer: string, input: Record<string, unknown>): Promise<MessagingPrivacyDto> {
    const allowed = new Set(['readReceipts', 'typingIndicators', 'presenceVisibility', 'notificationPreview', 'version'])
    for (const key of Object.keys(input)) if (!allowed.has(key)) fail('VALIDATION_FAILED', `Unknown field ${key}`)
    const current = await this.getPrivacy(viewer)
    if (input.version !== undefined && input.version !== current.version) fail('CONFLICT', 'Privacy settings changed; reload and retry')
    const bool = (key: string, fallback: boolean) => {
      const value = input[key]
      if (value === undefined) return fallback
      if (typeof value !== 'boolean') fail('VALIDATION_FAILED', `${key} must be a boolean`)
      return value as boolean
    }
    const presence = input.presenceVisibility ?? current.presenceVisibility
    if (presence !== 'contacts' && presence !== 'nobody') fail('VALIDATION_FAILED', 'presenceVisibility must be contacts or nobody')
    const preview = input.notificationPreview ?? current.notificationPreview
    if (preview !== 'full' && preview !== 'name_only' && preview !== 'none') fail('VALIDATION_FAILED', 'notificationPreview must be full, name_only or none')
    const next = {
      read_receipts_enabled: bool('readReceipts', current.readReceipts),
      typing_indicators_enabled: bool('typingIndicators', current.typingIndicators),
      presence_visibility: presence as 'contacts' | 'nobody',
      notification_preview: preview as 'full' | 'name_only' | 'none',
    }
    const now = new Date()
    const row = await this.db
      .insertInto('greenfield_messaging_privacy')
      .values({actor_id: viewer, ...next, version: 1, updated_at: now})
      .onConflict(oc => oc.column('actor_id').doUpdateSet({...next, version: sql`greenfield_messaging_privacy.version + 1`, updated_at: now}))
      .returningAll()
      .executeTakeFirstOrThrow()
    if (!next.typing_indicators_enabled) {
      // Turning typing off also withdraws any live typing signal immediately.
      await this.db.updateTable('greenfield_conversation_members').set({typing_at: null}).where('actor_id', '=', viewer).execute()
    }
    return privacyDto(row)
  }

  // ---- groups ----------------------------------------------------------

  /**
   * Bulk handle resolution for group creation and member adds. Every
   * submitted handle is checked and the request fails once, naming ALL the
   * unavailable ones (in their submitted canonical form, in the message and
   * in error.details.unavailableHandles), instead of 404ing unnamed on the
   * first failure and leaving the person to guess which pick was wrong.
   * Nothing is created or added on failure: callers only write after this
   * returns. The wording is one generic "unavailable" for every cause --
   * whether a handle does not exist, or its profile, actor or account is in
   * some other state, is never disclosed. Blocks are not consulted here at
   * all: a blocked account resolves like any other and inviteStates refuses
   * it separately, generically and unnamed, so this list can never reveal a
   * block. The status stays NOT_FOUND (404), the code this failure has
   * always returned, so existing clients need no new branch.
   */
  private async resolveHandles(raw: unknown, max: number): Promise<string[]> {
    if (!Array.isArray(raw) || raw.length === 0) fail('VALIDATION_FAILED', 'Add at least one person')
    if ((raw as unknown[]).length > max) fail('VALIDATION_FAILED', `A group can have at most ${GROUP_MAX_MEMBERS} members`)
    const handles = [...new Set((raw as unknown[]).map(handle => this.canonicalHandle(handle)))]
    const ids: string[] = []
    const unavailable: string[] = []
    for (const handle of handles) {
      const actorId = await this.findReachableActor(handle)
      if (actorId) ids.push(actorId)
      else unavailable.push(handle)
    }
    if (unavailable.length > 0) {
      fail('NOT_FOUND', `These accounts are unavailable: ${unavailable.map(handle => `@${handle}`).join(', ')}`, {unavailableHandles: unavailable})
    }
    return [...new Set(ids)]
  }

  /** Followers of the inviter join directly; everyone else gets a group invite (pending). */
  private async inviteStates(trx: Transaction<Database>, inviter: string, actorIds: string[]): Promise<Map<string, 'active' | 'pending'>> {
    const map = new Map<string, 'active' | 'pending'>()
    if (actorIds.length === 0) return map
    for (const id of actorIds) {
      if (await this.isBlockedEitherWayWith(trx, inviter, id)) fail('FORBIDDEN', 'You cannot add one or more of these accounts')
    }
    const follows = await trx
      .selectFrom('follows')
      .select('follower_actor_id')
      .where('follower_actor_id', 'in', actorIds)
      .where('followed_actor_id', '=', inviter)
      .where('deleted_at', 'is', null)
      .execute()
    const following = new Set(follows.map(f => f.follower_actor_id))
    for (const id of actorIds) map.set(id, following.has(id) ? 'active' : 'pending')
    return map
  }

  async createGroup(viewer: string, input: {title?: unknown; description?: unknown; handles?: unknown}): Promise<ConversationDto> {
    const title = cleanText(input.title, GROUP_TITLE_MAX, 'Group name')
    const description = input.description === undefined || input.description === null || input.description === '' ? null : cleanText(input.description, GROUP_DESCRIPTION_MAX, 'Description')
    const members = (await this.resolveHandles(input.handles, GROUP_MAX_MEMBERS - 1)).filter(id => id !== viewer)
    if (members.length === 0) fail('VALIDATION_FAILED', 'Add at least one person')
    const conversationId = randomUUID()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const states = await this.inviteStates(trx, viewer, members)
      await trx
        .insertInto('greenfield_conversations')
        .values({conversation_id: conversationId, kind: 'group', subject: null, title, description, direct_key: null, created_by_actor_id: viewer, created_at: now, updated_at: now, last_message_at: now})
        .execute()
      await trx
        .insertInto('greenfield_conversation_members')
        .values([
          {conversation_id: conversationId, actor_id: viewer, state: 'active', role: 'owner', added_by_actor_id: null, last_read_at: now, joined_at: now, updated_at: now},
          ...members.map(id => ({conversation_id: conversationId, actor_id: id, state: states.get(id)!, role: 'member' as const, added_by_actor_id: viewer, last_read_at: null, joined_at: now, updated_at: now})),
        ])
        .execute()
    })
    return this.conversationFor(viewer, conversationId)
  }

  private async groupMembership(viewer: string, conversationId: string) {
    const member = await this.membership(conversationId, viewer, 'chat')
    if (member.kind !== 'group') fail('NOT_FOUND', 'Group not found')
    return member
  }

  async getGroup(viewer: string, conversationId: string): Promise<GroupDetailDto> {
    const member = await this.groupMembership(viewer, conversationId)
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['actor_id', 'state', 'role', 'joined_at', 'added_by_actor_id'])
      .where('conversation_id', '=', conversationId)
      .where('state', 'in', ['active', 'pending'])
      .orderBy('joined_at')
      .execute()
    const people = await this.participants(rows.map(r => r.actor_id))
    const blocked = await this.blockedSet(viewer)
    return {
      id: conversationId,
      title: member.title ?? 'Group',
      description: member.description ?? null,
      createdBy: member.created_by_actor_id,
      myRole: member.role,
      myState: member.state as 'active' | 'pending',
      maxMembers: GROUP_MAX_MEMBERS,
      members: rows.map(r => ({
        participant: people.get(r.actor_id)!,
        role: r.role,
        state: r.state as 'active' | 'pending',
        joinedAt: r.joined_at.toISOString(),
        isMe: r.actor_id === viewer,
        blocked: blocked.has(r.actor_id),
      })),
    }
  }

  async updateGroup(viewer: string, conversationId: string, input: {title?: unknown; description?: unknown}): Promise<GroupDetailDto> {
    const member = await this.groupMembership(viewer, conversationId)
    if (member.state !== 'active' || member.role === 'member') fail('FORBIDDEN', 'Only group admins can change group info')
    for (const key of Object.keys(input ?? {})) if (key !== 'title' && key !== 'description') fail('VALIDATION_FAILED', `Unknown field ${key}`)
    const set: {title?: string; description?: string | null; updated_at: Date} = {updated_at: new Date()}
    if (input.title !== undefined) set.title = cleanText(input.title, GROUP_TITLE_MAX, 'Group name')
    if (input.description !== undefined) set.description = input.description === null || input.description === '' ? null : cleanText(input.description, GROUP_DESCRIPTION_MAX, 'Description')
    await this.db.updateTable('greenfield_conversations').set(set).where('conversation_id', '=', conversationId).execute()
    return this.getGroup(viewer, conversationId)
  }

  async addGroupMembers(viewer: string, conversationId: string, input: {handles?: unknown}): Promise<{added: string[]; group: GroupDetailDto}> {
    const member = await this.groupMembership(viewer, conversationId)
    if (member.state !== 'active' || member.role === 'member') fail('FORBIDDEN', 'Only group admins can add people')
    const ids = (await this.resolveHandles(input.handles, GROUP_MAX_MEMBERS)).filter(id => id !== viewer)
    const added: string[] = []
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`group:${conversationId}`}, 0))`.execute(trx)
      const existing = await trx.selectFrom('greenfield_conversation_members').select(['actor_id', 'state'])
        .where('conversation_id', '=', conversationId).execute()
      const current = new Map(existing.map(r => [r.actor_id, r.state]))
      const fresh = ids.filter(id => !['active', 'pending'].includes(current.get(id) ?? ''))
      const activeOrPending = existing.filter(r => r.state === 'active' || r.state === 'pending').length
      if (activeOrPending + fresh.length > GROUP_MAX_MEMBERS) fail('CONFLICT', `A group can have at most ${GROUP_MAX_MEMBERS} members`)
      const states = await this.inviteStates(trx, viewer, fresh)
      for (const id of fresh) {
        await trx.insertInto('greenfield_conversation_members')
          .values({conversation_id: conversationId, actor_id: id, state: states.get(id)!, role: 'member', added_by_actor_id: viewer, last_read_at: null, joined_at: now, updated_at: now})
          .onConflict(oc => oc.columns(['conversation_id', 'actor_id']).doUpdateSet({state: states.get(id)!, role: 'member', added_by_actor_id: viewer, last_read_at: null, joined_at: now, updated_at: now, archived_at: null, muted_until: null}))
          .execute()
        added.push(id)
      }
    })
    return {added, group: await this.getGroup(viewer, conversationId)}
  }

  /** Admins remove members; owners can also remove admins. Removing yourself is `leaveGroup`. */
  async removeGroupMember(viewer: string, conversationId: string, targetActorId: string): Promise<GroupDetailDto> {
    if (targetActorId === viewer) fail('VALIDATION_FAILED', 'Use leave to remove yourself')
    const member = await this.groupMembership(viewer, conversationId)
    if (member.state !== 'active' || member.role === 'member') fail('FORBIDDEN', 'Only group admins can remove people')
    const target = await this.db.selectFrom('greenfield_conversation_members').select(['role', 'state'])
      .where('conversation_id', '=', conversationId).where('actor_id', '=', targetActorId).executeTakeFirst()
    if (!target || !['active', 'pending'].includes(target.state)) fail('NOT_FOUND', 'Member not found')
    if (target!.role === 'owner') fail('FORBIDDEN', 'The group owner cannot be removed')
    if (target!.role === 'admin' && member.role !== 'owner') fail('FORBIDDEN', 'Only the owner can remove an admin')
    await this.db.updateTable('greenfield_conversation_members')
      .set({state: 'removed', role: 'member', typing_at: null, updated_at: new Date()})
      .where('conversation_id', '=', conversationId).where('actor_id', '=', targetActorId).execute()
    return this.getGroup(viewer, conversationId)
  }

  /** Leave a group. An owner hands ownership to the longest-standing admin, else member. */
  async leaveGroup(viewer: string, conversationId: string): Promise<void> {
    const member = await this.groupMembership(viewer, conversationId)
    await this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`group:${conversationId}`}, 0))`.execute(trx)
      const now = new Date()
      await trx.updateTable('greenfield_conversation_members')
        .set({state: member.state === 'pending' ? 'declined' : 'left', role: 'member', typing_at: null, updated_at: now})
        .where('conversation_id', '=', conversationId).where('actor_id', '=', viewer).execute()
      if (member.role === 'owner') {
        const heir = await trx.selectFrom('greenfield_conversation_members').select('actor_id')
          .where('conversation_id', '=', conversationId).where('state', '=', 'active')
          .orderBy(sql`CASE role WHEN 'admin' THEN 0 ELSE 1 END`).orderBy('joined_at').executeTakeFirst()
        if (heir) {
          await trx.updateTable('greenfield_conversation_members').set({role: 'owner', updated_at: now})
            .where('conversation_id', '=', conversationId).where('actor_id', '=', heir.actor_id).execute()
        }
      }
    })
  }

  async setGroupRole(viewer: string, conversationId: string, targetActorId: string, input: {role?: unknown}): Promise<GroupDetailDto> {
    const member = await this.groupMembership(viewer, conversationId)
    if (member.state !== 'active' || member.role !== 'owner') fail('FORBIDDEN', 'Only the group owner can change roles')
    const role = input.role
    if (role !== 'admin' && role !== 'member' && role !== 'owner') fail('VALIDATION_FAILED', 'role must be owner, admin or member')
    if (targetActorId === viewer) fail('VALIDATION_FAILED', 'Choose another member')
    const target = await this.db.selectFrom('greenfield_conversation_members').select(['state'])
      .where('conversation_id', '=', conversationId).where('actor_id', '=', targetActorId).executeTakeFirst()
    if (!target || target.state !== 'active') fail('NOT_FOUND', 'Member not found')
    await this.db.transaction().execute(async trx => {
      const now = new Date()
      await trx.updateTable('greenfield_conversation_members').set({role: role as GroupRole, updated_at: now})
        .where('conversation_id', '=', conversationId).where('actor_id', '=', targetActorId).execute()
      if (role === 'owner') {
        // Ownership transfer: the previous owner becomes an admin.
        await trx.updateTable('greenfield_conversation_members').set({role: 'admin', updated_at: now})
          .where('conversation_id', '=', conversationId).where('actor_id', '=', viewer).execute()
      }
    })
    return this.getGroup(viewer, conversationId)
  }

  // ---- who reacted / seen by -------------------------------------------

  async reactionDetails(viewer: string, conversationId: string, messageId: string): Promise<{reactions: Array<ReactionDto & {actors: ParticipantDto[]}>}> {
    await this.liveMessage(viewer, conversationId, messageId)
    const blocked = await this.blockedSet(viewer)
    const rows = await this.db
      .selectFrom('greenfield_message_reactions')
      .select(['actor_id', 'emoji'])
      .where('message_id', '=', messageId)
      .orderBy('created_at')
      .execute()
    const visible = rows.filter(r => !blocked.has(r.actor_id))
    const people = await this.participants(visible.map(r => r.actor_id))
    const grouped = new Map<string, ReactionDto & {actors: ParticipantDto[]}>()
    for (const r of visible) {
      const item = grouped.get(r.emoji) ?? {emoji: r.emoji, count: 0, mine: false, actors: []}
      item.count += 1
      if (r.actor_id === viewer) item.mine = true
      item.actors.push(people.get(r.actor_id)!)
      grouped.set(r.emoji, item)
    }
    return {reactions: [...grouped.values()]}
  }

  /**
   * Seen-by for the viewer's own message. `readAt` is the member's latest
   * read position, so it means "read on or before". Members with receipts
   * off are counted in `hiddenCount`; a viewer with receipts off sees none.
   */
  async messageReceipts(viewer: string, conversationId: string, messageId: string): Promise<MessageReceiptsDto> {
    const {row} = await this.liveMessage(viewer, conversationId, messageId)
    if (row.sender_actor_id !== viewer) fail('FORBIDDEN', 'Read receipts are only available for your own messages')
    const mine = await this.getPrivacy(viewer)
    const members = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['actor_id', 'last_read_at'])
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '!=', viewer)
      .where('state', '=', 'active')
      .execute()
    if (!mine.readReceipts) return {readBy: [], notYet: [], hiddenCount: members.length, receiptsDisabled: true}
    const [privacy, blocked] = await Promise.all([this.privacyFor(members.map(m => m.actor_id)), this.blockedSet(viewer)])
    const shown = members.filter(m => privacy.get(m.actor_id)!.readReceipts && !blocked.has(m.actor_id))
    const people = await this.participants(shown.map(m => m.actor_id))
    const at = row.created_at.getTime()
    return {
      readBy: shown.filter(m => (m.last_read_at?.getTime() ?? 0) >= at)
        .map(m => ({participant: people.get(m.actor_id)!, readAt: m.last_read_at!.toISOString()})),
      notYet: shown.filter(m => (m.last_read_at?.getTime() ?? 0) < at).map(m => people.get(m.actor_id)!),
      hiddenCount: members.length - shown.length,
      receiptsDisabled: false,
    }
  }

  // ---- full history search ---------------------------------------------

  /**
   * Search every plaintext direct and group conversation the viewer is
   * an active member of. Unsent messages, declined requests, left groups
   * and group content from blocked actors never match.
   *
   * Find 181a: encrypted conversations never match, outright. An e2ee
   * conversation can still hold plaintext rows from before encryption
   * was turned on (or from a mixed-mode violation), and the native
   * thread guard deliberately refuses to show those words; search
   * returning them as snippets would surface exactly what the guard
   * hides, in the in-chat list and the global inbox search alike (both
   * are this one endpoint). The predicate is plaintext-only rather than
   * not-e2ee, so any future encryption state is excluded by default
   * until search is designed for it. A conversation-scoped search of an
   * encrypted chat the viewer belongs to returns an empty page, not an
   * error: membership is still re-checked first, so this discloses
   * nothing the viewer does not already know about their own chat.
   */
  async searchMessages(viewer: string, query: {q?: unknown; conversationId?: unknown; cursor?: unknown; limit?: unknown; topicId?: unknown}): Promise<Page<SearchHitDto>> {
    const q = typeof query.q === 'string' ? query.q.trim() : ''
    if (q.length < 2) fail('VALIDATION_FAILED', 'Search needs at least 2 characters')
    if (q.length > 200) fail('VALIDATION_FAILED', 'Search is too long')
    const limit = clampLimit(query.limit, 20, 50)
    const cursor = decodeCursor(typeof query.cursor === 'string' ? query.cursor : null)
    const conversationId = typeof query.conversationId === 'string' && query.conversationId ? query.conversationId : null
    if (conversationId) await this.membership(conversationId, viewer, 'chat')
    const stream = topicStream(query.topicId)
    if (stream.scoped && !conversationId) fail('VALIDATION_FAILED', 'A topic search needs the conversation it is in')
    const hidden = [...await this.blockedSet(viewer)]
    const pattern = `%${q.replace(/[\\%_]/g, ch => `\\${ch}`)}%`
    let search = this.db
      .selectFrom('greenfield_conversation_messages as msg')
      .innerJoin('greenfield_conversation_members as m', join => join.onRef('m.conversation_id', '=', 'msg.conversation_id').on('m.actor_id', '=', viewer))
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'msg.conversation_id')
      .select(['msg.message_id', 'msg.conversation_id', 'msg.sender_actor_id', 'msg.body', 'msg.created_at', 'msg.message_kind', 'msg.topic_id', 'c.kind', 'c.title'])
      .where('m.state', '=', 'active')
      .where('c.kind', 'in', ['direct', 'group', 'tempo'])
      // Find 181a: plaintext only — see the doc comment above.
      .where('c.encryption', '=', 'plaintext')
      .where('msg.deleted_at', 'is', null)
      .where(eb => eb.or([eb('msg.expires_at', 'is', null), eb('msg.expires_at', '>', new Date())]))
      .where(eb => eb.or([
        sql<boolean>`to_tsvector('simple', msg.body) @@ websearch_to_tsquery('simple', ${q})`,
        eb('msg.body', 'ilike', pattern),
      ]))
    if (conversationId) search = search.where('msg.conversation_id', '=', conversationId)
    // Find 503: one stream only. Membership is already joined above, so a
    // topic id from a group the viewer is not in simply matches nothing.
    if (stream.scoped) search = stream.topicId ? search.where('msg.topic_id', '=', stream.topicId) : search.where('msg.topic_id', 'is', null)
    if (hidden.length > 0) {
      // As in latestMessages: a NULL sender is not a blocked actor. (Search
      // only covers direct/group today, so no NULL sender can match yet.)
      search = search.where(eb => eb.or([eb('c.kind', '=', 'direct'), eb('msg.sender_actor_id', 'is', null), eb('msg.sender_actor_id', 'not in', hidden)]))
    }
    if (cursor) {
      search = search.where(eb => eb.or([
        eb('msg.created_at', '<', cursor.at),
        eb.and([eb('msg.created_at', '=', cursor.at), eb('msg.message_id', '<', cursor.id)]),
      ]))
    }
    const rows = await search.orderBy('msg.created_at', 'desc').orderBy('msg.message_id', 'desc').limit(limit + 1).execute()
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const people = await this.participants(page.map(r => r.sender_actor_id).filter((id): id is string => id !== null))
    const last = page.at(-1)
    return {
      items: page.map(r => ({
        messageId: r.message_id,
        conversationId: r.conversation_id,
        conversationKind: r.kind as 'direct' | 'group',
        groupTitle: r.kind === 'group' ? r.title : null,
        sender: (r.sender_actor_id ? people.get(r.sender_actor_id) : undefined) ?? {id: r.sender_actor_id ?? '', handle: '', displayName: 'Member', avatarUrl: null},
        isOwn: r.sender_actor_id === viewer,
        snippet: snippetFor(r.body, q),
        kind: r.message_kind,
        topicId: r.topic_id,
        sentAt: r.created_at.toISOString(),
      })),
      nextCursor: hasMore && last ? encodeCursor(last.created_at, last.message_id) : null,
      hasMore,
    }
  }

  // ---- presence ----------------------------------------------------------

  /** Focus state per actor, with defaults for actors who never set it. */
  async focusFor(actorIds: string[]): Promise<Map<string, {invisible: boolean; idlePinned: boolean}>> {
    const map = new Map<string, {invisible: boolean; idlePinned: boolean}>()
    const ids = [...new Set(actorIds)]
    if (ids.length === 0) return map
    const rows = await this.db.selectFrom('greenfield_actor_presence').select(['actor_id', 'focus_masked', 'focus_idle_pinned']).where('actor_id', 'in', ids).execute()
    for (const row of rows) map.set(row.actor_id, {invisible: row.focus_masked, idlePinned: row.focus_idle_pinned})
    for (const id of ids) if (!map.has(id)) map.set(id, {invisible: false, idlePinned: false})
    return map
  }

  /** The actor's own Focus state, including the status others would derive (theirs reads offline when masked). */
  async getFocus(viewer: string, onlineNow: (actorId: string) => boolean = () => false): Promise<FocusDto> {
    const focus = (await this.focusFor([viewer])).get(viewer)!
    if (focus.invisible) return {...focus, effectiveStatus: 'invisible'}
    const row = await this.db.selectFrom('greenfield_actor_presence').select('last_active_at').where('actor_id', '=', viewer).executeTakeFirst()
    const online = onlineNow(viewer) || Boolean(row && Date.now() - row.last_active_at.getTime() < PRESENCE_ONLINE_MS)
    return {...focus, effectiveStatus: online ? (focus.idlePinned ? 'idle' : 'online') : 'offline'}
  }

  /**
   * Set/clear the actor's own Focus state (own account only — the route
   * passes the authenticated actor). Turning Invisible on withdraws any
   * live typing signal immediately, so no surface keeps leaking presence
   * from before the mask.
   */
  async setFocus(viewer: string, input: Record<string, unknown>): Promise<FocusDto> {
    const allowed = new Set(['invisible', 'idlePinned'])
    for (const key of Object.keys(input)) if (!allowed.has(key)) fail('VALIDATION_FAILED', `Unknown field ${key}`)
    const current = (await this.focusFor([viewer])).get(viewer)!
    const bool = (key: string, fallback: boolean) => {
      const value = input[key]
      if (value === undefined) return fallback
      if (typeof value !== 'boolean') fail('VALIDATION_FAILED', `${key} must be a boolean`)
      return value as boolean
    }
    const next = {invisible: bool('invisible', current.invisible), idlePinned: bool('idlePinned', current.idlePinned)}
    await this.db
      .insertInto('greenfield_actor_presence')
      .values({actor_id: viewer, last_active_at: new Date(), focus_masked: next.invisible, focus_idle_pinned: next.idlePinned})
      .onConflict(oc => oc.column('actor_id').doUpdateSet({focus_masked: next.invisible, focus_idle_pinned: next.idlePinned}))
      .execute()
    if (next.invisible) {
      await this.db.updateTable('greenfield_conversation_members').set({typing_at: null}).where('actor_id', '=', viewer).execute()
    }
    return this.getFocus(viewer)
  }

  async touchPresence(viewer: string, at: Date = new Date()): Promise<void> {
    await this.db
      .insertInto('greenfield_actor_presence')
      // The focus fields are only read on insert (a brand-new row starts
      // unmasked/unpinned); the conflict update below touches last_active_at
      // alone, so a heartbeat never resets an actor's Focus state.
      .values({actor_id: viewer, last_active_at: at, focus_masked: false, focus_idle_pinned: false})
      .onConflict(oc => oc.column('actor_id').doUpdateSet({last_active_at: at}))
      .execute()
    // P17: heartbeat-derived active minutes for the parent summary —
    // only teens with a safety-settings row are tracked.
    if (this.teenSafety.enabled) await recordTeenHeartbeat(this.db, viewer, at)
  }

  /** Actors sharing an active direct or group conversation with `viewer`, minus blocks. */
  async contactsOf(viewer: string, among?: string[]): Promise<Set<string>> {
    let query = this.db
      .selectFrom('greenfield_conversation_members as mine')
      .innerJoin('greenfield_conversation_members as theirs', 'theirs.conversation_id', 'mine.conversation_id')
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'mine.conversation_id')
      .select('theirs.actor_id')
      .distinct()
      .where('mine.actor_id', '=', viewer)
      .where('mine.state', '=', 'active')
      .where('theirs.state', '=', 'active')
      .where('theirs.actor_id', '!=', viewer)
      .where('c.kind', 'in', ['direct', 'group'])
    if (among) {
      if (among.length === 0) return new Set()
      query = query.where('theirs.actor_id', 'in', among)
    }
    const [rows, blocked] = await Promise.all([query.execute(), this.blockedSet(viewer)])
    return new Set(rows.map(r => r.actor_id).filter(id => !blocked.has(id)))
  }

  /**
   * Presence for up to 50 actors. Only contacts are answered; `nobody`
   * hides an actor, and is reciprocal (you then see no one). Anything not
   * visible is returned as `hidden` rather than guessed.
   */
  async presence(viewer: string, rawIds: unknown, onlineNow: (actorId: string) => boolean = () => false): Promise<{items: PresenceDto[]}> {
    const ids = typeof rawIds === 'string' ? rawIds.split(',').map(id => id.trim()).filter(Boolean) : Array.isArray(rawIds) ? rawIds.filter((v): v is string => typeof v === 'string') : []
    if (ids.length === 0) fail('VALIDATION_FAILED', 'actorIds is required')
    if (ids.length > 50) fail('VALIDATION_FAILED', 'At most 50 actors per request')
    const unique = [...new Set(ids)].filter(id => id !== viewer)
    const [contacts, privacy, rows] = await Promise.all([
      this.contactsOf(viewer, unique),
      this.privacyFor([viewer, ...unique]),
      unique.length > 0 ? this.db.selectFrom('greenfield_actor_presence').selectAll().where('actor_id', 'in', unique).execute() : Promise.resolve([]),
    ])
    const viewerHidden = privacy.get(viewer)!.presenceVisibility === 'nobody'
    const seen = new Map(rows.map(r => [r.actor_id, r.last_active_at]))
    const focus = new Map(rows.map(r => [r.actor_id, {invisible: r.focus_masked, idlePinned: r.focus_idle_pinned}]))
    return {
      items: unique.map(id => {
        // Focus Invisible (S2b) is checked first and reads as plain
        // offline — never `hidden`, which would reveal the mask — with
        // no last-seen leak, on every surface this endpoint feeds
        // (contact/friend lists, conversation headers and lists).
        if (focus.get(id)?.invisible) {
          return {actorId: id, status: 'offline' as const, lastActiveAt: null}
        }
        if (viewerHidden || !contacts.has(id) || privacy.get(id)!.presenceVisibility === 'nobody') {
          return {actorId: id, status: 'hidden' as const, lastActiveAt: null}
        }
        const last = seen.get(id) ?? null
        const online = onlineNow(id) || Boolean(last && Date.now() - last.getTime() < PRESENCE_ONLINE_MS)
        if (!online) return {actorId: id, status: 'offline' as const, lastActiveAt: last ? last.toISOString() : null}
        // Pinned Idle (S2b): only ever downgrades an online readout.
        return {actorId: id, status: focus.get(id)?.idlePinned ? 'idle' as const : 'online' as const, lastActiveAt: last ? last.toISOString() : null}
      }),
    }
  }

  // ---- realtime fan-out helpers ---------------------------------------

  /**
   * Recipients for a realtime event about `conversationId` caused by
   * `actorId`: active members, minus anyone blocked either way with the actor.
   */
  async realtimeRecipients(conversationId: string, actorId: string, options: {includeActor?: boolean} = {}): Promise<string[]> {
    const rows = await this.db
      .selectFrom('greenfield_conversation_members')
      .select('actor_id')
      .where('conversation_id', '=', conversationId)
      .where('state', '=', 'active')
      .execute()
    const blocked = await this.blockedSet(actorId)
    return rows.map(r => r.actor_id).filter(id => (options.includeActor || id !== actorId) && !blocked.has(id))
  }

  /** True when the reader publishes receipts; recipients with receipts off are filtered by the caller. */
  async receiptRecipients(conversationId: string, reader: string): Promise<string[]> {
    if (!(await this.getPrivacy(reader)).readReceipts) return []
    const recipients = await this.realtimeRecipients(conversationId, reader)
    const privacy = await this.privacyFor(recipients)
    return recipients.filter(id => privacy.get(id)!.readReceipts)
  }

  /** Recipients of a presence change: contacts who may see it (both sides `contacts`). */
  async presenceRecipients(actorId: string): Promise<string[]> {
    // A Focus-masked actor publishes no presence changes at all (S2b).
    if ((await this.focusFor([actorId])).get(actorId)!.invisible) return []
    if ((await this.getPrivacy(actorId)).presenceVisibility === 'nobody') return []
    const contacts = [...await this.contactsOf(actorId)]
    const privacy = await this.privacyFor(contacts)
    return contacts.filter(id => privacy.get(id)!.presenceVisibility !== 'nobody')
  }

  /** Attachment read gate for message-bound files (see register-attachment-routes). */
  async canViewMessageAttachment(actorId: string, attachmentId: string): Promise<boolean> {
    const binding = await this.db
      .selectFrom('greenfield_message_attachments as ma')
      .innerJoin('greenfield_conversation_messages as msg', 'msg.message_id', 'ma.message_id')
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'msg.conversation_id')
      .innerJoin('greenfield_conversation_members as m', join => join.onRef('m.conversation_id', '=', 'msg.conversation_id').on('m.actor_id', '=', actorId))
      .select(['msg.sender_actor_id', 'msg.deleted_at', 'msg.expires_at', 'c.kind', 'm.state'])
      .where('ma.attachment_id', '=', attachmentId)
      .executeTakeFirst()
    if (!binding || binding.deleted_at || binding.state !== 'active') return false
    if (binding.expires_at && binding.expires_at <= new Date()) return false
    if (binding.sender_actor_id === actorId) return true
    // A NULL sender is an external message, never a blocked actor.
    if (binding.kind === 'group' && binding.sender_actor_id !== null && (await this.blockedSet(actorId)).has(binding.sender_actor_id)) return false
    return true
  }

  /** Lightweight membership probe used by the realtime socket. */
  async isActiveMember(conversationId: string, actorId: string): Promise<boolean> {
    try {
      const member = await this.membership(conversationId, actorId, 'chat')
      return member.state === 'active'
    } catch {
      return false
    }
  }

  /** Push copy for one recipient after applying their notification preview preference. */
  async pushPlan(conversationId: string, senderActorId: string, message: MessageDto, mentionedActorIds: string[] = []): Promise<PushPlanItem[]> {
    const convo = await this.db.selectFrom('greenfield_conversations').select(['kind', 'title', 'topics_enabled']).where('conversation_id', '=', conversationId).executeTakeFirst()
    if (!convo) return []
    const members = await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['actor_id', 'state', 'muted_until', 'notify_level'])
      .where('conversation_id', '=', conversationId)
      .where('actor_id', '<>', senderActorId)
      .where('state', 'in', ['active', 'pending'])
      .execute()
    const blocked = await this.blockedSet(senderActorId)
    const eligible = members.filter(m => !blocked.has(m.actor_id))
    // Find 503: each member's own choice for this stream, where they made
    // one. No row, or a null level, follows the group. Only while topics
    // are on: turned off, the group is one stream, the group level alone
    // governs the push, and the stored choices wait inactive for topics
    // to come back rather than silencing or amplifying the whole group.
    const topicLevels = new Map<string, TopicNotifyLevel | null>()
    if (convo.kind === 'group' && convo.topics_enabled && eligible.length > 0) {
      const {rows: states} = await sql<{actor_id: string; notify_level: TopicNotifyLevel | null}>`
        SELECT actor_id, notify_level FROM greenfield_conversation_topic_state
        WHERE conversation_id = ${conversationId}
          AND topic_id IS NOT DISTINCT FROM ${message.topicId ?? null}`.execute(this.db)
      for (const state of states) topicLevels.set(state.actor_id, state.notify_level)
    }
    if (eligible.length === 0) return []
    const [privacy, sender] = await Promise.all([
      this.privacyFor(eligible.map(m => m.actor_id)),
      this.db.selectFrom('profiles').select(['handle', 'display_name']).where('actor_id', '=', senderActorId).executeTakeFirst(),
    ])
    const name = (sender as any)?.display_name || (sender?.handle ? `@${sender.handle}` : 'Someone')
    const mentioned = new Set(mentionedActorIds)
    const isGroup = convo.kind === 'group'
    const groupTitle = convo.title ?? 'Group'
    const text = message.kind === 'voice'
      ? 'Voice message'
      : message.kind === 'media' ? mediaAttachmentPreview((message.attachments ?? []).map(item => item.kind)) : plainMessagePreview(message.body) || 'sent you a message'
    const plan: PushPlanItem[] = []
    for (const m of eligible) {
      const isMention = mentioned.has(m.actor_id) && m.state === 'active'
      const muted = Boolean(m.muted_until && m.muted_until > new Date())
      // Muted chats stay quiet until the mute ends; a direct @mention still notifies.
      if (muted && !isMention) continue
      // Per-chat level (capability `notificationLevels`), replaced for this
      // stream only where the member chose a topic level and topics are on
      // (find 503).
      if (!topicAllowsPush(m.notify_level, topicLevels.get(m.actor_id), isMention, convo.topics_enabled)) continue
      if (isGroup && m.state === 'pending') continue
      const preference = privacy.get(m.actor_id)!.notificationPreview
      const copy = messagePushCopy({
        level: m.notify_level, preference, isMention, isGroup,
        pending: m.state === 'pending', groupTitle, senderName: name, text,
      })
      // A generic recipient is not even flagged as mentioned in the
      // plan, so nothing downstream can re-derive it.
      plan.push({recipientActorId: m.actor_id, title: copy.title, body: copy.body, mention: m.notify_level === 'generic' ? false : isMention, preview: copy.preview, generic: m.notify_level === 'generic'})
    }
    return plan
  }


  // ---- requests --------------------------------------------------------

  async listRequests(viewer: string): Promise<{items: MessageRequestDto[]}> {
    const {page} = await this.listForViewer(viewer, 'chat', 'pending', null, 50)
    const ids = page.map(row => row.conversation_id)
    const [others, latest, inviters, counts] = await Promise.all([
      this.otherMembers(ids, viewer),
      this.latestMessages(ids),
      this.db.selectFrom('greenfield_conversation_members').select(['conversation_id', 'added_by_actor_id'])
        .where('conversation_id', 'in', ids.length > 0 ? ids : ['-']).where('actor_id', '=', viewer).execute(),
      this.activeMemberCounts(page.filter(row => row.kind === 'group').map(row => row.conversation_id)),
    ])
    const inviterOf = new Map(inviters.map(row => [row.conversation_id, row.added_by_actor_id]))
    const people = await this.participants([...[...others.values()].flat(), ...inviters.map(r => r.added_by_actor_id).filter((id): id is string => Boolean(id))])
    const items = page.map(row => {
      const isGroup = row.kind === 'group'
      const senderId = (isGroup ? inviterOf.get(row.conversation_id) : null) ?? latest.get(row.conversation_id)?.sender_actor_id ?? others.get(row.conversation_id)?.[0] ?? ''
      return {
        id: row.conversation_id,
        conversationId: row.conversation_id,
        kind: isGroup ? 'group' as const : row.kind === 'tempo' ? 'tempo' as const : 'direct' as const,
        group: isGroup ? {title: row.title ?? 'Group', description: row.description ?? null, memberCount: counts.get(row.conversation_id) ?? 1, myRole: row.role} : null,
        sender: people.get(senderId) ?? {id: senderId, handle: '', displayName: 'Member', avatarUrl: null},
        preview: isGroup ? `Invited you to ${row.title ?? 'a group'}` : latest.get(row.conversation_id)?.preview || 'Wants to send you a message.',
        createdAt: row.created_at.toISOString(),
      }
    })
    return {items}
  }

  /**
   * Answer a request exactly once (C17). The old shape checked `pending`
   * and then updated unconditionally, so a concurrent accept and decline
   * could both succeed and the last writer silently won. The transition
   * itself is now the gate: one conditional update that only matches a
   * still-pending membership, so of any number of racing answers exactly
   * one updates a row and every other one is a 409.
   *
   * The read before it only chooses the error, from the viewer's OWN
   * membership: no membership, a non-chat conversation, or a membership
   * that left or was removed stays a 404 (ids never confirm existence to
   * a stranger or a former member), while an own membership that is
   * already active or declined is a 409 — the request was already
   * answered, possibly on another device. Nothing here tells the other
   * side anything; the sender still reads `pending` (see requestState).
   */
  private async answerRequest(viewer: string, requestId: string, next: 'active' | 'declined'): Promise<void> {
    const member = await this.db
      .selectFrom('greenfield_conversation_members as m')
      .innerJoin('greenfield_conversations as c', 'c.conversation_id', 'm.conversation_id')
      .select(['m.state', 'c.kind'])
      .where('m.conversation_id', '=', requestId)
      .where('m.actor_id', '=', viewer)
      .executeTakeFirst()
    if (!member || (member.kind !== 'direct' && member.kind !== 'group' && member.kind !== 'tempo') || member.state === 'left' || member.state === 'removed') {
      fail('NOT_FOUND', 'Request not found')
    }
    if (member!.state !== 'pending') fail('CONFLICT', 'This request has already been answered')
    const updated = await this.db
      .updateTable('greenfield_conversation_members')
      .set({state: next, updated_at: new Date()})
      .where('conversation_id', '=', requestId)
      .where('actor_id', '=', viewer)
      .where('state', '=', 'pending')
      .executeTakeFirst()
    if (Number(updated.numUpdatedRows) !== 1) fail('CONFLICT', 'This request has already been answered')
  }

  async acceptRequest(viewer: string, requestId: string): Promise<ConversationDto> {
    await this.answerRequest(viewer, requestId, 'active')
    return this.conversationFor(viewer, requestId)
  }

  async declineRequest(viewer: string, requestId: string): Promise<void> {
    await this.answerRequest(viewer, requestId, 'declined')
  }

  // ---- In-Mail ---------------------------------------------------------

  async listInMail(viewer: string, cursor: unknown, limit: unknown, filters: InMailListFilters = {}): Promise<Page<InMailThreadDto>> {
    const {page, hasMore, nextCursor} = await this.listForViewer(viewer, 'inmail', 'active', cursor, limit, null, filters)
    const ids = page.map(row => row.conversation_id)
    const [others, latest, unread, broadcast, externalSenders, withAttachments] = await Promise.all([
      this.otherMembers(ids, viewer),
      this.latestMessages(ids),
      this.unreadCounts(page, viewer),
      this.newsroomBroadcastIds(ids),
      this.threadExternalSenders(ids),
      this.threadHasAttachments(ids),
    ])
    const people = await this.participants([...others.values()].flat())
    const mail = await this.mailSummaries([...latest.values()].map(m => m.message_id))
    const items = page.map(row => {
      const last = latest.get(row.conversation_id)
      return {
        id: row.conversation_id,
        subject: row.subject ?? '(No subject)',
        participants: (others.get(row.conversation_id) ?? []).map(id => people.get(id)!),
        preview: (last?.body ?? '').slice(0, 280),
        // A12: a manual mark counts as unread even with no message after
        // last_read_at, and the DTO exposes the mark itself (as chat does).
        unread: (unread.get(row.conversation_id) ?? 0) > 0 || Boolean(row.marked_unread_at),
        markedUnread: Boolean(row.marked_unread_at),
        externalSender: externalSenders.get(row.conversation_id) ?? null,
        ...(last?.send_status ? {sendStatus: last.send_status, sendError: last.send_error ?? null} : {}),
        hasFullBody: last ? (mail.get(last.message_id)?.hasFullBody ?? false) : false,
        hasAttachments: withAttachments.has(row.conversation_id),
        folder: row.inmail_folder,
        category: row.inmail_folder === 'inbox' ? (row.inmail_category ?? 'primary') : row.inmail_category,
        ...(broadcast.has(row.conversation_id) ? {broadcast: true as const} : {}),
        important: row.inmail_important,
        trashedAt: row.inmail_trashed_at ? row.inmail_trashed_at.toISOString() : null,
        updatedAt: row.last_message_at.toISOString(),
      }
    })
    return {items, nextCursor, hasMore}
  }

  /**
   * Which of these conversations are Newsroom broadcasts: the fan-out
   * records every broadcast thread in greenfield_newsroom_sends, so the
   * flag is derived from that table — no new column, no migration.
   */
  private async newsroomBroadcastIds(conversationIds: string[]): Promise<Set<string>> {
    if (conversationIds.length === 0) return new Set()
    const rows = await this.db
      .selectFrom('greenfield_newsroom_sends')
      .select('inmail_conversation_id')
      .where('inmail_conversation_id', 'in', conversationIds)
      .execute()
    return new Set(rows.map(row => row.inmail_conversation_id).filter((id): id is string => id !== null))
  }

  private async threadDto(viewer: string, threadId: string, unread: boolean): Promise<InMailThreadDto> {
    const member = await this.membership(threadId, viewer, 'inmail')
    const others = await this.otherMembers([threadId], viewer)
    const latest = await this.latestMessages([threadId])
    const people = await this.participants(others.get(threadId) ?? [])
    const last = latest.get(threadId)
    const mail = await this.mailSummaries(last ? [last.message_id] : [])
    const broadcast = (await this.newsroomBroadcastIds([threadId])).has(threadId)
    const externalSender = (await this.threadExternalSenders([threadId])).get(threadId) ?? null
    const hasAttachments = (await this.threadHasAttachments([threadId])).has(threadId)
    return {
      id: threadId,
      subject: member.subject ?? '(No subject)',
      participants: (others.get(threadId) ?? []).map(id => people.get(id)!),
      preview: (last?.body ?? '').slice(0, 280),
      unread,
      markedUnread: Boolean(member.marked_unread_at),
      externalSender,
      ...(last?.send_status ? {sendStatus: last.send_status, sendError: last.send_error ?? null} : {}),
      hasFullBody: last ? (mail.get(last.message_id)?.hasFullBody ?? false) : false,
      hasAttachments,
      folder: member.inmail_folder,
      category: member.inmail_folder === 'inbox' ? (member.inmail_category ?? 'primary') : member.inmail_category,
      ...(broadcast ? {broadcast: true as const} : {}),
      important: member.inmail_important,
      trashedAt: member.inmail_trashed_at ? member.inmail_trashed_at.toISOString() : null,
      updatedAt: member.last_message_at.toISOString(),
    }
  }

  /**
   * Internal-only options for the Newsroom fan-out. The public compose
   * path is unchanged: no options means the exact behaviour this method
   * always had (self-send refused, no category set).
   */
  async composeInMail(viewer: string, input: SendAsInput, opts: ComposeInMailOptions = {}): Promise<{thread: InMailThreadDto; created: boolean}> {
    // External recipients ride the existing compose path (DESIGN.md §3):
    // one endpoint, the recipient shape decides internal vs send-as.
    if (hasExternalRecipientInput(input)) {
      return this.composeExternalInMail(viewer, parseExternalRecipients(input), input, opts)
    }
    const recipient = await this.resolveHandle(input.to)
    const selfSend = recipient === viewer
    if (selfSend && !opts.allowSelfSend) fail('VALIDATION_FAILED', 'You cannot send In-Mail to yourself')
    if (!selfSend && (await this.isBlockedEitherWay(viewer, recipient))) fail('FORBIDDEN', 'You cannot message this account')
    const subject = cleanText(input.subject, SUBJECT_MAX, 'Subject')
    const body = cleanText(input.body, INMAIL_BODY_MAX, 'Message')
    const threadId = randomUUID()
    const messageId = randomUUID()
    const now = new Date()
    const draftAttachments = opts.draftAttachments ?? []
    const senderAccountId = draftAttachments.length > 0 ? await this.accountIdForViewer(viewer) : null
    if (draftAttachments.length > 0 && !senderAccountId) fail('NOT_FOUND', 'Account not found')
    // The same ledger as the external compose, in this transaction: a
    // response lost after the commit replays this thread instead of
    // creating a second one. Send-from-draft already passes a per-draft
    // key, and its caller treats a replay without the finalize hook as the
    // winning send, exactly as on the external path.
    const idempotencyKey = normalizeInMailIdempotencyKey(opts.idempotencyKey)
    const ledgerKey = idempotencyKey ? `inmail-compose:${idempotencyKey}` : null
    const requestHash = idempotencyKey
      ? inMailRequestHash({internal: true, recipient, subject, body, attachments: draftAttachments, broadcastCategory: opts.broadcastCategory ?? null})
      : null
    const outcome = await this.db.transaction().execute(async trx => {
      let reservationId: string | null = null
      if (ledgerKey && requestHash) {
        const reserved = await reserveInMailIdempotency(trx, viewer, ledgerKey, requestHash)
        if ('replay' in reserved) {
          const replayThreadId = parseStoredInMailId(reserved.replay, 'threadId')
          if (!replayThreadId) fail('CONFLICT', 'In-Mail retry is still in progress')
          return {threadId: replayThreadId, created: false}
        }
        reservationId = reserved.reservationId
      }
      await trx
        .insertInto('greenfield_conversations')
        .values({conversation_id: threadId, kind: 'inmail', subject, direct_key: null, created_by_actor_id: viewer, created_at: now, updated_at: now, last_message_at: now})
        .execute()
      if (selfSend) {
        // One member row, not two: the members PK is (conversation_id,
        // actor_id), so sender + recipient rows for the same actor would
        // violate it. The single row is the inbox one (unread), so the
        // broadcast lands in the platform actor's own inbox.
        await trx
          .insertInto('greenfield_conversation_members')
          .values({conversation_id: threadId, actor_id: viewer, state: 'active', last_read_at: null, joined_at: now, updated_at: now, inmail_folder: 'inbox', ...(opts.broadcastCategory ? {inmail_category: opts.broadcastCategory} : {})})
          .execute()
      } else {
        await trx
          .insertInto('greenfield_conversation_members')
          .values([
            {conversation_id: threadId, actor_id: viewer, state: 'active', last_read_at: now, joined_at: now, updated_at: now, inmail_folder: 'sent'},
            {conversation_id: threadId, actor_id: recipient, state: 'active', last_read_at: null, joined_at: now, updated_at: now, inmail_folder: 'inbox', ...(opts.broadcastCategory ? {inmail_category: opts.broadcastCategory} : {})},
          ])
          .execute()
      }
      await trx
        .insertInto('greenfield_conversation_messages')
        .values({message_id: messageId, conversation_id: threadId, sender_actor_id: viewer, subject, body, created_at: now})
        .execute()
      if (draftAttachments.length > 0) {
        await this.bindDraftAttachmentsInTransaction(trx, senderAccountId!, messageId, draftAttachments, now)
      }
      if (opts.draftFinalize) await opts.draftFinalize(trx, {threadId, messageId})
      if (reservationId) {
        await storeInMailIdempotencyResponse(trx, reservationId, {threadId})
      }
      return {threadId, created: true}
    })
    return {thread: await this.threadDto(viewer, outcome.threadId, false), created: outcome.created}
  }

  private async accountIdForViewer(viewer: string): Promise<string | null> {
    const row = await this.db.selectFrom('actors').select('account_id').where('id', '=', viewer).executeTakeFirst()
    return row?.account_id ?? null
  }

  private async countInMailSendsToday(db: ModulaDb | Transaction<Database>, accountId: string): Promise<number> {
    const start = new Date()
    start.setUTCHours(0, 0, 0, 0)
    const row = await db
      .selectFrom('greenfield_mail_jobs')
      .select(sql<number>`count(*)`.as('count'))
      .where('sender_account_id', '=', accountId)
      .where('template_id', '=', 'inmail-send')
      .where('created_at', '>=', start)
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  private async displayNameForSendAs(viewer: string, mailbox: SendAsMailbox): Promise<string> {
    const profile = (await this.participants([viewer])).get(viewer)
    if (profile && profile.displayName && profile.displayName !== 'Member') return profile.displayName.slice(0, 200)
    return (mailbox.address.split('@')[0] ?? mailbox.address).slice(0, 200)
  }

  /**
   * External compose: the thread has one member (the owner, folder `sent`),
   * the message row carries `send_status: 'queued'`, the sidecar carries the
   * recipient lists, and the `mail.deliver` job is inserted in the same
   * transaction — the send is durably queued before the API answers. The
   * daily cap is checked just before the transaction; concurrent composes
   * can overshoot it slightly (the cap is blast-radius control, not a
   * ledger), and the worker re-checks identity + credential before sending.
   * Any `from`/`sender` field in the input is ignored: From is forced from
   * the identity by the worker (DESIGN.md §5).
   */
  private async composeExternalInMail(
    viewer: string,
    recipients: ExternalRecipients,
    input: SendAsInput,
    opts: ComposeInMailOptions = {},
  ): Promise<{thread: InMailThreadDto; created: boolean}> {
    const idempotencyKeyValue = opts.idempotencyKey
    const draftAttachments = opts.draftAttachments ?? []
    const subject = cleanText(input.subject, SUBJECT_MAX, 'Subject')
    const body = cleanText(input.body, INMAIL_BODY_MAX, 'Message')
    const accountId = await this.accountIdForViewer(viewer)
    if (!accountId) fail('NOT_FOUND', 'Account not found')
    const mailbox = await loadSendAsMailboxForAccount(this.db, accountId)
    if (!mailbox || mailbox.state !== 'active' || !mailbox.hasCredential) {
      await failMailboxUnavailable(this.db, mailbox)
    }
    if (!mailbox) fail('MAILBOX_CREDENTIAL_UNAVAILABLE', "Your mailbox isn't connected yet — try again shortly")
    // The daily cap is checked inside the write transaction, after the
    // idempotency replay check, so a retry of the day's 100th send replays
    // instead of failing the cap it already passed.
    const idempotencyKey = normalizeInMailIdempotencyKey(idempotencyKeyValue)
    const ledgerKey = idempotencyKey ? `inmail-compose:${idempotencyKey}` : null
    const requestHash = idempotencyKey
      ? inMailRequestHash({to: recipients.to, cc: recipients.cc, subject, body})
      : null
    const displayName = await this.displayNameForSendAs(viewer, mailbox)
    const threadId = randomUUID()
    const messageId = randomUUID()
    const now = new Date()
    const outcome = await this.db.transaction().execute(async trx => {
      let reservationId: string | null = null
      if (ledgerKey && requestHash) {
        const reserved = await reserveInMailIdempotency(trx, viewer, ledgerKey, requestHash)
        if ('replay' in reserved) {
          const replayThreadId = parseStoredInMailId(reserved.replay, 'threadId')
          if (!replayThreadId) fail('CONFLICT', 'In-Mail retry is still in progress')
          return {threadId: replayThreadId, created: false}
        }
        reservationId = reserved.reservationId
      }
      if ((await this.countInMailSendsToday(trx, accountId)) >= INMAIL_SEND_DAILY_LIMIT) {
        fail('VALIDATION_FAILED', `Daily send limit reached (${INMAIL_SEND_DAILY_LIMIT} messages)`)
      }
      await trx
        .insertInto('greenfield_conversations')
        .values({conversation_id: threadId, kind: 'inmail', subject, direct_key: null, created_by_actor_id: viewer, created_at: now, updated_at: now, last_message_at: now})
        .execute()
      await trx
        .insertInto('greenfield_conversation_members')
        .values({conversation_id: threadId, actor_id: viewer, state: 'active', last_read_at: now, joined_at: now, updated_at: now, inmail_folder: 'sent'})
        .execute()
      await trx
        .insertInto('greenfield_conversation_messages')
        .values({message_id: messageId, conversation_id: threadId, sender_actor_id: viewer, sender_mail_address: null, subject, body, send_status: 'queued', send_error: null, created_at: now})
        .execute()
      await trx
        .insertInto('greenfield_mail_messages')
        .values({
          message_id: messageId,
          mail_identity_id: mailbox.mailIdentityId,
          direction: 'outbound',
          rfc822_message_id: null,
          in_reply_to: null,
          references_header: null,
          thread_root_message_id: null,
          from_address: mailbox.address,
          from_display_name: displayName,
          to_addresses: recipients.to,
          cc_addresses: recipients.cc,
          subject_raw: subject,
          text_body_full: body,
          html_body_sanitized: null,
          has_attachments: draftAttachments.length > 0,
          imap_uidvalidity: null,
          imap_uid: null,
          imap_folder: 'INBOX',
          received_at: null,
        })
        .execute()
      if (draftAttachments.length > 0) {
        await this.bindDraftAttachmentsInTransaction(trx, accountId, messageId, draftAttachments, now)
      }
      await insertInMailSendJob(trx, {
        senderAccountId: accountId,
        senderMailIdentityId: mailbox.mailIdentityId,
        inmailConversationId: threadId,
        inmailMessageId: messageId,
        to: recipients.to[0]!,
        subject,
        textBody: body,
      })
      if (opts.draftFinalize) await opts.draftFinalize(trx, {threadId, messageId})
      if (reservationId) {
        await storeInMailIdempotencyResponse(trx, reservationId, {threadId})
      }
      return {threadId, created: true}
    })
    return {thread: await this.threadDto(viewer, outcome.threadId, false), created: outcome.created}
  }

  async getInMail(viewer: string, threadId: string, options: {fullBody?: boolean} = {}): Promise<{thread: InMailThreadDto; messages: MessageDto[]}> {
    await this.membership(threadId, viewer, 'inmail')
    const rows = await this.db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('conversation_id', '=', threadId)
      .orderBy('created_at', 'asc')
      .orderBy('message_id', 'asc')
      .limit(200)
      .execute()
    const people = await this.participants(rows.map(r => r.sender_actor_id).filter((id): id is string => id !== null))
    const now = new Date()
    // Opening the thread reads it: stamp last_read_at and clear any
    // manual unread marker (A12), exactly as POST /read does — otherwise
    // a marked thread would stay unread in the list after being opened.
    await this.db
      .updateTable('greenfield_conversation_members')
      .set({last_read_at: now, marked_unread_at: null, updated_at: now})
      .where('conversation_id', '=', threadId)
      .where('actor_id', '=', viewer)
      .execute()
    // The excerpt + attachment list (DESIGN.md §4.4): messageExtras carries
    // the attachment bindings, mailSummaries the external sender and the
    // truncation flag. Full bodies are fetched only when explicitly asked
    // for — the default read stays bounded.
    const [extras, mail] = await Promise.all([
      this.messageExtras(rows, viewer),
      this.mailSummaries(rows.map(r => r.message_id)),
    ])
    const fullBodies = options.fullBody ? await this.mailFullBodies(rows.map(r => r.message_id)) : undefined
    return {
      thread: await this.threadDto(viewer, threadId, false),
      messages: rows.map(row => this.messageDto(row, viewer, people, [], extras, undefined, mail, fullBodies)),
    }
  }

  async replyInMail(
    viewer: string,
    threadId: string,
    input: SendAsInput,
    opts: {
      idempotencyKey?: string
      /** Internal-only (Drafts Sync S2): see ComposeInMailOptions.draftFinalize. */
      draftFinalize?: (trx: Transaction<Database>, info: {threadId: string; messageId: string}) => Promise<void>
      /** Internal-only (Drafts Sync S2): see ComposeInMailOptions.draftAttachments. */
      draftAttachments?: string[]
      /** Internal-only (Drafts Sync S2): reply linkage recorded on the internal reply message. */
      draftReplyToMessageId?: string | null
    } = {},
  ): Promise<{message: MessageDto; created: boolean}> {
    const member = await this.membership(threadId, viewer, 'inmail')
    // Newsroom broadcasts are read-only in v1 (NEWSROOM-DESIGN.md §4, D5):
    // a broadcast with a reply box is an unstaffed support queue. Replies
    // to the external email go to the Digest@ mailbox instead. The check
    // runs after the membership gate so a stranger probing a thread id
    // still gets a 404, never a confirmation that it exists.
    if ((await this.newsroomBroadcastIds([threadId])).has(threadId)) {
      fail('FORBIDDEN', 'Newsroom broadcasts do not accept replies')
    }
    // An external thread (any mail sidecar row) replies as send-as; an
    // internal thread keeps the existing internal reply. External
    // recipients on an internal thread are a validation error, not a
    // silent downgrade to internal.
    const sidecar = await this.latestThreadSidecar(this.db, threadId)
    if (sidecar) {
      return this.replyExternalInMail(viewer, threadId, member, sidecar, input, opts)
    }
    if (input.to !== undefined || input.cc !== undefined || input.bcc !== undefined) {
      fail('VALIDATION_FAILED', 'External recipients need an external thread')
    }
    const body = cleanText(input.body, INMAIL_BODY_MAX, 'Message')
    const others = await this.otherMembers([threadId], viewer)
    for (const other of others.get(threadId) ?? []) {
      if (await this.isBlockedEitherWay(viewer, other)) fail('FORBIDDEN', 'You cannot message this account')
    }
    const subject = member.subject ? `Re: ${member.subject}`.slice(0, SUBJECT_MAX) : null
    const draftAttachments = opts.draftAttachments ?? []
    const senderAccountId = draftAttachments.length > 0 ? await this.accountIdForViewer(viewer) : null
    if (draftAttachments.length > 0 && !senderAccountId) fail('NOT_FOUND', 'Account not found')
    // The same ledger as the external reply, inside insertMessage's
    // transaction (native #575's prerequisite): a reply that landed with
    // its response lost replays on Retry instead of posting a second copy.
    // The hash is the caller's request only — thread, words, reply linkage
    // and attachments — never anything derived from the thread's current
    // state, so nothing that happens between attempts can 409 the retry.
    const idempotencyKey = normalizeInMailIdempotencyKey(opts.idempotencyKey)
    const ledgerKey = idempotencyKey ? `inmail-reply:${idempotencyKey}` : null
    const requestHash = idempotencyKey
      ? inMailRequestHash({internal: true, threadId, body, replyTo: opts.draftReplyToMessageId ?? null, attachments: draftAttachments})
      : null
    let reservationId: string | null = null
    const {messageId, now, created} = await this.insertMessage(threadId, viewer, body, subject, opts.draftReplyToMessageId ?? null, {
      attachments: draftAttachments.map(attachmentId => ({attachmentId, durationMs: null, waveform: null})),
      senderAccountId: senderAccountId ?? undefined,
      replayInTransaction: ledgerKey && requestHash
        ? async trx => {
            const reserved = await reserveInMailIdempotency(trx, viewer, ledgerKey, requestHash)
            if ('replay' in reserved) {
              const replayMessageId = parseStoredInMailId(reserved.replay, 'messageId')
              if (!replayMessageId) fail('CONFLICT', 'In-Mail retry is still in progress')
              return replayMessageId
            }
            reservationId = reserved.reservationId
            return null
          }
        : undefined,
      finalizeInTransaction: async (trx, insertedMessageId) => {
        if (opts.draftFinalize) await opts.draftFinalize(trx, {threadId, messageId: insertedMessageId})
        if (reservationId) await storeInMailIdempotencyResponse(trx, reservationId, {messageId: insertedMessageId})
      },
    })
    const people = await this.participants([viewer])
    if (created) {
      return {
        message: this.messageDto(
          {message_id: messageId, conversation_id: threadId, sender_actor_id: viewer, subject, body, created_at: now},
          viewer,
          people,
        ),
        created: true,
      }
    }
    // Replay: rebuild the DTO from the stored message, in this thread.
    const existing = await this.db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', messageId)
      .where('conversation_id', '=', threadId)
      .executeTakeFirst()
    if (!existing) fail('CONFLICT', 'In-Mail retry target is no longer available')
    return {message: this.messageDto(existing, viewer, people), created: false}
  }

  private async latestThreadSidecar(db: ModulaDb | Transaction<Database>, threadId: string) {
    return db
      .selectFrom('greenfield_mail_messages as mm')
      .innerJoin('greenfield_conversation_messages as cm', 'cm.message_id', 'mm.message_id')
      .selectAll('mm')
      .where('cm.conversation_id', '=', threadId)
      .orderBy('cm.created_at', 'desc')
      .orderBy('cm.message_id', 'desc')
      .executeTakeFirst()
  }

  /**
   * Quote history for an external reply (S2, D8): the latest prior
   * message in the thread, Gmail/Apple style — "On <date>, <name>
   * <address> wrote:" plus "> "-prefixed lines. Built at queue time,
   * when the thread messages are at hand; the worker renders it as the
   * styled quote (S1) and the text twin carries it verbatim. The quoted
   * text is capped (INMAIL_QUOTE_MAX_CHARS) so a very long prior
   * message cannot bloat the send. A thread with no prior message
   * (defensive — an external thread always has one) quotes nothing, and
   * a prior message with no quotable text quotes nothing.
   */
  private async buildInMailReplyQuote(
    viewer: string,
    mailbox: SendAsMailbox,
    prior: {message_id: string; body: string; created_at: Date; sender_actor_id: string | null; sender_mail_address: string | null} | undefined,
  ): Promise<string | null> {
    if (!prior) return null
    const sidecar = await this.db
      .selectFrom('greenfield_mail_messages')
      .select(['from_address', 'from_display_name', 'text_body_full'])
      .where('message_id', '=', prior.message_id)
      .executeTakeFirst()
    const fullText = (sidecar?.text_body_full ?? prior.body ?? '').slice(0, INMAIL_QUOTE_MAX_CHARS)
    if (!fullText.trim()) return null
    let sender: string
    if (prior.sender_actor_id === null) {
      // Inbound external: the address + display name live in the sidecar.
      const address = sidecar?.from_address ?? prior.sender_mail_address ?? ''
      const name = sidecar?.from_display_name
      sender = name ? `${name} <${address}>` : address
    } else if (prior.sender_actor_id === viewer) {
      sender = `${await this.displayNameForSendAs(viewer, mailbox)} <${mailbox.address}>`
    } else {
      // Defensive — an external thread has one member (the owner), so a
      // prior message from another actor cannot normally happen. No
      // address is known for them; the display name is enough.
      sender = (await this.participants([prior.sender_actor_id])).get(prior.sender_actor_id)?.displayName ?? 'Someone'
    }
    const header = `On ${formatInMailQuoteDate(prior.created_at)}, ${sender} wrote:`
    const lines = fullText.split('\n').map(line => (line.length > 0 ? `> ${line}` : '>'))
    return [header, ...lines].join('\n')
  }

  /**
   * External reply: same send-as machinery as compose, in the same thread.
   * Recipients default to reply-all-minus-owner from the thread's latest
   * sidecar (DESIGN.md §4.3); the caller may supply an edited `to`/`cc`
   * instead. Threading headers come from that sidecar row; when the
   * original has not been sent yet its Message-ID is still NULL, so the
   * worker fills the root from the id it generates.
   */
  private async replyExternalInMail(
    viewer: string,
    threadId: string,
    member: {subject: string | null},
    sidecar: {
      mail_identity_id: string
      direction: 'inbound' | 'outbound'
      from_address: string
      to_addresses: string[]
      cc_addresses: string[]
      rfc822_message_id: string | null
      references_header: string | null
      thread_root_message_id: string | null
    },
    input: SendAsInput,
    opts: {
      idempotencyKey?: string
      draftFinalize?: (trx: Transaction<Database>, info: {threadId: string; messageId: string}) => Promise<void>
      draftAttachments?: string[]
    } = {},
  ): Promise<{message: MessageDto; created: boolean}> {
    const idempotencyKeyValue = opts.idempotencyKey
    const draftAttachments = opts.draftAttachments ?? []
    const body = cleanText(input.body, INMAIL_BODY_MAX, 'Message')
    const accountId = await this.accountIdForViewer(viewer)
    if (!accountId) fail('NOT_FOUND', 'Account not found')
    const mailbox = await loadSendAsMailboxById(this.db, sidecar.mail_identity_id)
    // Per-user isolation: the thread's identity must be the caller's own.
    // A foreign identity never gets a repair job enqueued for it.
    if (!mailbox || mailbox.accountId !== accountId || mailbox.state !== 'active' || !mailbox.hasCredential) {
      await failMailboxUnavailable(this.db, mailbox?.accountId === accountId ? mailbox : null)
    }
    if (!mailbox) fail('MAILBOX_CREDENTIAL_UNAVAILABLE', "Your mailbox isn't connected yet — try again shortly")
    const supplied = input.to !== undefined || input.cc !== undefined || input.bcc !== undefined
    const recipients: ExternalRecipients = supplied
      ? parseExternalRecipients(input)
      : {to: defaultReplyRecipients(sidecar, mailbox.address), cc: []}
    assertRecipientCaps(recipients.to, recipients.cc)
    // The daily cap is checked inside the write transaction, after the
    // idempotency replay check — see composeExternalInMail.
    const subject = member.subject ? `Re: ${member.subject}`.slice(0, SUBJECT_MAX) : null
    const threading = buildReplyThreading(sidecar)
    const displayName = await this.displayNameForSendAs(viewer, mailbox)
    const priorMessage = await this.db
      .selectFrom('greenfield_conversation_messages')
      .select(['message_id', 'body', 'created_at', 'sender_actor_id', 'sender_mail_address'])
      .where('conversation_id', '=', threadId)
      .orderBy('created_at', 'desc')
      .orderBy('message_id', 'desc')
      .executeTakeFirst()
    // Quote history (S2, D8): the reply carries the latest prior
    // message in the queued send body (and the sidecar full text, which
    // is what was sent). The message row keeps the new text only — it is
    // the in-app excerpt, and the native thread renders quotes from
    // inbound mail, not from the owner's own rows.
    const quotedHistory = await this.buildInMailReplyQuote(viewer, mailbox, priorMessage)
    const sendBody = quotedHistory ? `${body}\n\n${quotedHistory}` : body
    const idempotencyKey = normalizeInMailIdempotencyKey(idempotencyKeyValue)
    const ledgerKey = idempotencyKey ? `inmail-reply:${idempotencyKey}` : null
    // Supplied recipients are the caller's request and stay in the hash
    // (unchanged shape). Defaulted recipients are derived from the latest
    // sidecar, so they are recorded as defaulted: a new inbound between a
    // lost response and its retry must replay, not 409 the key forever.
    // A key stored by the old build under the derived hash still replays
    // while the derived recipients are the same.
    const requestHash = idempotencyKey
      ? inMailRequestHash(supplied
          ? {threadId, to: recipients.to, cc: recipients.cc, subject, body}
          : {threadId, to: null, cc: null, subject, body})
      : null
    const legacyRequestHashes = idempotencyKey && !supplied
      ? [inMailRequestHash({threadId, to: recipients.to, cc: recipients.cc, subject, body})]
      : []
    const messageId = randomUUID()
    const now = new Date()
    const outcome = await this.db.transaction().execute(async trx => {
      let reservationId: string | null = null
      if (ledgerKey && requestHash) {
        const reserved = await reserveInMailIdempotency(trx, viewer, ledgerKey, requestHash, legacyRequestHashes)
        if ('replay' in reserved) {
          const replayMessageId = parseStoredInMailId(reserved.replay, 'messageId')
          if (!replayMessageId) fail('CONFLICT', 'In-Mail retry is still in progress')
          return {messageId: replayMessageId, created: false}
        }
        reservationId = reserved.reservationId
      }
      if ((await this.countInMailSendsToday(trx, accountId)) >= INMAIL_SEND_DAILY_LIMIT) {
        fail('VALIDATION_FAILED', `Daily send limit reached (${INMAIL_SEND_DAILY_LIMIT} messages)`)
      }
      await trx
        .insertInto('greenfield_conversation_messages')
        .values({
          message_id: messageId,
          conversation_id: threadId,
          sender_actor_id: viewer,
          sender_mail_address: null,
          subject,
          body,
          send_status: 'queued',
          send_error: null,
          created_at: now,
          reply_to_message_id: priorMessage?.message_id ?? null,
        })
        .execute()
      await trx
        .insertInto('greenfield_mail_messages')
        .values({
          message_id: messageId,
          mail_identity_id: mailbox.mailIdentityId,
          direction: 'outbound',
          rfc822_message_id: null,
          in_reply_to: threading.inReplyTo,
          references_header: threading.references,
          thread_root_message_id: threading.threadRoot,
          from_address: mailbox.address,
          from_display_name: displayName,
          to_addresses: recipients.to,
          cc_addresses: recipients.cc,
          subject_raw: subject,
          text_body_full: sendBody,
          html_body_sanitized: null,
          has_attachments: draftAttachments.length > 0,
          imap_uidvalidity: null,
          imap_uid: null,
          imap_folder: 'INBOX',
          received_at: null,
        })
        .execute()
      if (draftAttachments.length > 0) {
        await this.bindDraftAttachmentsInTransaction(trx, accountId, messageId, draftAttachments, now)
      }
      await insertInMailSendJob(trx, {
        senderAccountId: accountId,
        senderMailIdentityId: mailbox.mailIdentityId,
        inmailConversationId: threadId,
        inmailMessageId: messageId,
        to: recipients.to[0]!,
        subject: subject ?? '',
        textBody: sendBody,
      })
      await trx
        .updateTable('greenfield_conversations')
        .set({last_message_at: now, updated_at: now})
        .where('conversation_id', '=', threadId)
        .execute()
      await trx
        .updateTable('greenfield_conversation_members')
        .set({last_read_at: now, updated_at: now})
        .where('conversation_id', '=', threadId)
        .where('actor_id', '=', viewer)
        .execute()
      if (opts.draftFinalize) await opts.draftFinalize(trx, {threadId, messageId})
      if (reservationId) {
        await storeInMailIdempotencyResponse(trx, reservationId, {messageId})
      }
      return {messageId, created: true}
    })
    const people = await this.participants([viewer])
    if (outcome.created) {
      return {
        message: this.messageDto(
          {message_id: messageId, conversation_id: threadId, sender_actor_id: viewer, subject, body, created_at: now, send_status: 'queued', send_error: null},
          viewer,
          people,
        ),
        created: true,
      }
    }
    // Replay: rebuild the DTO from the stored message id. The live send
    // status may have advanced since the first response (queued → sent);
    // the identity (same message, same body) is what the replay
    // guarantees.
    const existing = await this.db
      .selectFrom('greenfield_conversation_messages')
      .selectAll()
      .where('message_id', '=', outcome.messageId)
      .where('conversation_id', '=', threadId)
      .executeTakeFirst()
    if (!existing) fail('CONFLICT', 'In-Mail retry target is no longer available')
    return {message: this.messageDto(existing, viewer, people), created: false}
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function storyMessageContext(value: unknown): StoryMessageContext | null {
  const context = asRecord(value)
  if (
    context.type !== 'story' ||
    typeof context.storyId !== 'string' ||
    typeof context.groupId !== 'string' ||
    typeof context.ownerActorId !== 'string' ||
    (context.mediaKind !== 'image' && context.mediaKind !== 'video') ||
    typeof context.createdAt !== 'string' ||
    typeof context.expiresAt !== 'string'
  ) return null
  return {
    type: 'story',
    storyId: context.storyId,
    groupId: context.groupId,
    ownerActorId: context.ownerActorId,
    mediaKind: context.mediaKind,
    createdAt: context.createdAt,
    expiresAt: context.expiresAt,
  }
}

function thoughtMessageContext(value: unknown): ThoughtMessageContext | null {
  const context = asRecord(value)
  if (
    context.type !== 'thought' ||
    typeof context.thoughtId !== 'string' ||
    typeof context.ownerActorId !== 'string' ||
    typeof context.createdAt !== 'string' ||
    typeof context.expiresAt !== 'string'
  ) return null
  return {
    type: 'thought',
    thoughtId: context.thoughtId,
    ownerActorId: context.ownerActorId,
    createdAt: context.createdAt,
    expiresAt: context.expiresAt,
  }
}

export type MessagingPrivacyDto = {
  readReceipts: boolean
  typingIndicators: boolean
  presenceVisibility: 'contacts' | 'nobody'
  notificationPreview: 'full' | 'name_only' | 'none'
  version: number
  updatedAt: string | null
}
export type GroupMemberDto = {participant: ParticipantDto; role: GroupRole; state: 'active' | 'pending'; joinedAt: string; isMe: boolean; blocked: boolean}
export type GroupDetailDto = {
  id: string
  title: string
  description: string | null
  createdBy: string
  myRole: GroupRole
  myState: 'active' | 'pending'
  maxMembers: number
  members: GroupMemberDto[]
}
export type MessageReceiptsDto = {
  readBy: Array<{participant: ParticipantDto; readAt: string}>
  notYet: ParticipantDto[]
  hiddenCount: number
  receiptsDisabled: boolean
}
export type SearchHitDto = {
  messageId: string
  conversationId: string
  conversationKind: 'direct' | 'group'
  groupTitle: string | null
  sender: ParticipantDto
  isOwn: boolean
  snippet: string
  kind: MessageKind
  /** Group topic the hit is in (find 503); null is General or a direct chat. */
  topicId: string | null
  sentAt: string
}
export type PresenceDto = {actorId: string; status: 'online' | 'idle' | 'offline' | 'hidden'; lastActiveAt: string | null}

/**
 * Focus state (tab-bar S2b): the account's own presence-masking and
 * idle-pinning state, stored on the greenfield_actor_presence row.
 * `invisible` is the masked form — other accounts read the actor as
 * offline on every presence surface. `idlePinned` pins the idle readout
 * while the actor would otherwise read online. Derived idle does NOT
 * exist in this layer: last_active_at is refreshed by the automatic
 * socket heartbeat (25s), so it carries no user-inactivity signal —
 * see the S2b report. Only the pinned form is real today.
 */
export type FocusDto = {invisible: boolean; idlePinned: boolean; effectiveStatus: 'online' | 'idle' | 'offline' | 'invisible'}
export type PushPlanItem = {recipientActorId: string; title: string; body: string; mention: boolean; preview: 'full' | 'name_only' | 'none'; generic: boolean}

/** A heartbeat (or an open socket) within this window counts as online. */
export const PRESENCE_ONLINE_MS = 70_000

const DEFAULT_PRIVACY: MessagingPrivacyDto = {
  readReceipts: true,
  typingIndicators: true,
  presenceVisibility: 'contacts',
  notificationPreview: 'full',
  version: 0,
  updatedAt: null,
}

function privacyDto(row: Database['greenfield_messaging_privacy']): MessagingPrivacyDto {
  return {
    readReceipts: row.read_receipts_enabled,
    typingIndicators: row.typing_indicators_enabled,
    presenceVisibility: row.presence_visibility,
    notificationPreview: row.notification_preview,
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  }
}

function parseClientMessageId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._:-]{8,64}$/.test(raw)) fail('VALIDATION_FAILED', 'clientMessageId must be 8-64 URL-safe characters')
  return raw as string
}

const INMAIL_QUOTE_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const INMAIL_QUOTE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Gmail-style quote date, in UTC: "Tue, 1 Dec 2026 at 14:56". */
function formatInMailQuoteDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${INMAIL_QUOTE_WEEKDAYS[date.getUTCDay()]}, ${date.getUTCDate()} ${INMAIL_QUOTE_MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} at ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

function snippetFor(body: string, q: string): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  const index = flat.toLowerCase().indexOf(q.toLowerCase().split(/\s+/)[0] ?? '')
  if (flat.length <= 160) return flat
  const start = Math.max(0, (index < 0 ? 0 : index) - 60)
  return `${start > 0 ? '…' : ''}${flat.slice(start, start + 160)}${start + 160 < flat.length ? '…' : ''}`
}
