import {createHash, createHmac, createPublicKey, randomBytes, randomUUID, verify} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {
  bridgeMethodAllowed,
  canonicalMiniAppManifestJson,
  declaredCapabilities,
  MINI_APP_CATEGORIES,
  parseMiniAppManifest,
  permissionsSummary,
  serializeMiniAppManifest,
  validateSendData,
  type MiniAppManifest,
} from './manifest.js'
import {assertHandleAvailable, handleConflict, isUniqueViolation, lockHandleForClaim, validateHandle} from '../../accounts/handle.js'
import {safeFetch, validateHttpsUrlSyntax} from '../../security/ssrf.js'

/**
 * P18 Mini Apps + Bots service (design sections 3, 4 and 5).
 *
 * Bots ship no client code: a bot is an actor (actors.kind = 'service')
 * driven through the Bot API with a token. Bot API tokens are secrets --
 * only their SHA-256 hash is stored; the plaintext is returned exactly
 * once, at creation or rotation, and never logged.
 *
 * Mini Apps are a registry package class riding the Forge pipeline: a
 * submission must reference the builder's own Forge draft, and both the
 * package hash and the manifest are bound to that draft (the submitted
 * manifest must equal the manifest the draft declares). Publishing
 * requires the linked draft to be approved and an externally-made
 * Ed25519 signature over the package hash that VERIFIES against a
 * registered ACTIVE publisher signing key -- the server never signs
 * (design section 9 signing gate).
 */

export const BOT_MESSAGE_RATE_LIMIT_PER_MINUTE = 30
/** One synchronous delivery attempt: 3 seconds total, 64 KiB of response. */
export const BOT_WEBHOOK_TIMEOUT_MS = 3000
export const BOT_WEBHOOK_MAX_RESPONSE_BYTES = 64 * 1024
const COMMAND_PATTERN = /^[a-z][a-z0-9_]{0,31}$/

export function domainError(code: string, message: string): Error & {code: string} {
  return Object.assign(new Error(message), {code})
}

/**
 * A bot webhook is an account-controlled URL this server will POST to, so it
 * is parsed, not prefix-matched: https only, no credentials, and no private,
 * loopback, link-local or metadata IP literal. Hostnames are deliberately not
 * resolved here — one that does not resolve yet is fine to store, and the
 * resolution that counts is re-checked at delivery time by `safeFetch`. The
 * normalised href is what gets stored (fragment dropped: it is never sent).
 */
export function parseBotWebhookUrl(value: unknown): string {
  if (typeof value !== 'string') throw domainError('VALIDATION_FAILED', 'Bot webhook must be an https URL')
  let parsed: URL
  try {
    parsed = validateHttpsUrlSyntax(value)
  } catch {
    throw domainError('VALIDATION_FAILED', 'Bot webhook must be an https URL')
  }
  parsed.hash = ''
  return parsed.href
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function hashBotToken(token: string): string {
  return sha256Hex(token)
}

function newBotToken(): string {
  return `mbot_${randomBytes(32).toString('base64url')}`
}

type BotRow = {
  bot_id: string
  owner_account_id: string
  actor_id: string
  handle: string
  display_name: string
  description: string
  token_hash: string
  webhook_url: string | null
  webhook_signing_secret: string | null
  commands: unknown
  linked_mini_app_ids: unknown
  status: string
  created_at: Date
  updated_at: Date
}

type MiniAppRow = {
  mini_app_id: string
  version: string
  publisher_account_id: string
  owner_bot_id: string | null
  forge_draft_id: string | null
  kind: string
  package_hash: string | null
  signature: string | null
  signature_key_id: string | null
  manifest: unknown
  surfaces: unknown
  status: string
  category: string
  title: string
  description: string
  icon_url: string | null
  install_count: number
  created_at: Date
  updated_at: Date
}

function botProfile(row: BotRow) {
  return {
    botId: row.bot_id,
    // The bot's owner, so clients can display the publisher (design
    // section 4.3: no bot is ever shown without its publisher).
    publisherAccountId: row.owner_account_id,
    handle: row.handle,
    displayName: row.display_name,
    description: row.description,
    isBot: true,
    commands: Array.isArray(row.commands) ? row.commands : [],
    linkedMiniAppIds: Array.isArray(row.linked_mini_app_ids) ? row.linked_mini_app_ids : [],
    status: row.status,
    createdAt: row.created_at,
  }
}

function miniAppDto(row: MiniAppRow, manifest: MiniAppManifest) {
  return {
    id: row.mini_app_id,
    version: row.version,
    kind: row.kind,
    title: row.title,
    description: row.description,
    iconUrl: row.icon_url,
    category: row.category,
    status: row.status,
    surfaces: manifest.surfaces,
    packageHash: row.package_hash,
    signed: row.signature !== null,
    installCount: row.install_count,
    publisherAccountId: row.publisher_account_id,
    ownerBotId: row.owner_bot_id,
    permissionsSummary: permissionsSummary(manifest),
    capabilities: [...declaredCapabilities(manifest)],
    // Serve the normalised validated manifest only -- never the raw
    // submission stored nowhere and never row.manifest verbatim.
    manifest: serializeMiniAppManifest(manifest),
  }
}

function storedManifest(row: MiniAppRow): MiniAppManifest {
  // Rows only exist after parseMiniAppManifest accepted them, so this
  // re-parse cannot fail on data this service wrote; it also re-checks
  // anything written by another path against the current contract.
  return parseMiniAppManifest(row.manifest)
}

type ForgeDraftRow = {
  draft_id: string
  owner_account_id: string
  module_id: string
  version: string
  status: string
  draft_json: unknown
  generated_manifest_json: unknown | null
  package_sha256: string | null
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The Mini App manifest a Forge draft declares -- the declaration the
 * Forge reviewers approved. A draft declares it as `miniAppManifest`
 * (or `mini_app_manifest` / `manifest`) inside draft_json or the
 * generated manifest, or draft_json itself is the manifest. A draft
 * that declares no Mini App manifest binds nothing: it cannot be used
 * to publish a Mini App, however benign its other content looks.
 */
function declaredManifestFromDraft(draft: ForgeDraftRow): MiniAppManifest {
  const containers: unknown[] = [draft.draft_json, draft.generated_manifest_json]
  for (const container of containers) {
    if (!isRecordValue(container)) continue
    for (const key of ['miniAppManifest', 'mini_app_manifest', 'manifest'] as const) {
      if (container[key] !== undefined) return parseMiniAppManifest(container[key])
    }
    if (container.capabilities !== undefined && container.surfaces !== undefined) {
      return parseMiniAppManifest(container)
    }
  }
  throw domainError(
    'VALIDATION_FAILED',
    'The Forge draft does not declare a Mini App manifest; a Mini App can only be submitted with the exact manifest its approved Forge draft declares',
  )
}

/** A submitted manifest must be exactly the draft's declared manifest. */
function assertManifestMatchesDraft(manifest: MiniAppManifest, draft: ForgeDraftRow): void {
  const declared = declaredManifestFromDraft(draft)
  if (canonicalMiniAppManifestJson(declared) !== canonicalMiniAppManifestJson(manifest)) {
    throw domainError(
      'VALIDATION_FAILED',
      'The submitted manifest differs from the manifest declared in the Forge draft; capabilities, network allowlist, schemas and all other fields must match the approved draft',
    )
  }
}

const ED25519_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/

/**
 * Verify an externally-made Ed25519 signature over the package hash
 * (the UTF-8 bytes of the hex package_sha256, the same signed-digest
 * convention as the signed-pack machinery) against a registered
 * publisher signing key. Verification only: the server never signs
 * and holds no private key material (design section 9).
 */
export function verifyMiniAppPackageSignature(packageHash: string, signature: string, publicKeyPem: string): boolean {
  try {
    if (!ED25519_SIGNATURE_PATTERN.test(signature)) return false
    return verify(null, Buffer.from(packageHash, 'utf8'), createPublicKey(publicKeyPem), Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

export class MiniAppsBotsService {
  constructor(private readonly db: ModulaDb) {}

  // ---------------------------------------------------------------- bots

  async createBot(ownerAccountId: string, input: {handle: string; displayName: string; description?: string; webhookUrl?: string}) {
    // The platform handle rule and the one namespace resolver (Handles
    // v1 design 1.6.1/2.2). The old weaker pattern plus profiles/bots-
    // only checks allowed a bot called `admin` or `support`, and
    // leading/trailing underscores no person could have. Existing bots
    // that violate the rule are grandfathered as claimed; no rename is
    // forced.
    const handle = validateHandle(input.handle ?? '')
    if (typeof input.displayName !== 'string' || input.displayName.trim() === '') {
      throw domainError('VALIDATION_FAILED', 'Bot needs a display name')
    }
    const webhookUrl = input.webhookUrl === undefined || input.webhookUrl === null
      ? null
      : parseBotWebhookUrl(input.webhookUrl)
    const botId = randomUUID()
    const actorId = randomUUID()
    const token = newBotToken()
    const webhookSecret = webhookUrl ? randomBytes(32).toString('base64url') : null
    try {
      await this.db.transaction().execute(async trx => {
        await lockHandleForClaim(trx, handle)
        await assertHandleAvailable(trx, handle, {forAccountId: ownerAccountId})
        await trx.insertInto('actors').values({
          id: actorId, account_id: ownerAccountId, kind: 'service', version: 1,
        } as never).execute()
        await trx.insertInto('greenfield_bots').values({
          bot_id: botId,
          owner_account_id: ownerAccountId,
          actor_id: actorId,
          handle,
          display_name: input.displayName.trim(),
          description: input.description ?? '',
          token_hash: hashBotToken(token),
          webhook_url: webhookUrl,
          webhook_signing_secret: webhookSecret,
          commands: JSON.stringify([]),
          linked_mini_app_ids: JSON.stringify([]),
          status: 'active',
        } as never).execute()
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw handleConflict()
      throw error
    }
    const row = await this.getBotRow(botId)
    // The token (and webhook secret, when a webhook was registered) are
    // shown exactly once, here. Only the token hash is stored.
    return {...botProfile(row!), token, webhookSecret}
  }

  private async getBotRow(botId: string): Promise<BotRow | undefined> {
    return (await this.db.selectFrom('greenfield_bots').selectAll().where('bot_id', '=', botId).executeTakeFirst()) as BotRow | undefined
  }

  async getBot(botId: string) {
    const row = await this.getBotRow(botId)
    if (!row) throw domainError('NOT_FOUND', 'Bot not found')
    return botProfile(row)
  }

  async listMyBots(ownerAccountId: string) {
    const rows = (await this.db.selectFrom('greenfield_bots').selectAll()
      .where('owner_account_id', '=', ownerAccountId).orderBy('created_at', 'asc').execute()) as BotRow[]
    return rows.map(botProfile)
  }

  async resolveBotToken(token: string): Promise<BotRow> {
    if (typeof token !== 'string' || !token.startsWith('mbot_')) {
      throw domainError('UNAUTHENTICATED', 'Bot token required')
    }
    const row = (await this.db.selectFrom('greenfield_bots').selectAll()
      .where('token_hash', '=', hashBotToken(token)).executeTakeFirst()) as BotRow | undefined
    if (!row) throw domainError('UNAUTHENTICATED', 'Bot token is not recognised')
    if (row.status !== 'active') throw domainError('FORBIDDEN', 'This bot is suspended')
    return row
  }

  async rotateBotToken(ownerAccountId: string, botId: string) {
    const row = await this.getBotRow(botId)
    if (!row) throw domainError('NOT_FOUND', 'Bot not found')
    if (row.owner_account_id !== ownerAccountId) throw domainError('FORBIDDEN', 'Only the bot owner can rotate its token')
    const token = newBotToken()
    await this.db.updateTable('greenfield_bots').set({token_hash: hashBotToken(token), updated_at: new Date()} as never)
      .where('bot_id', '=', botId).execute()
    return {botId, token}
  }

  async updateBot(ownerAccountId: string, botId: string, input: {displayName?: string; description?: string; webhookUrl?: string | null; linkedMiniAppIds?: string[]}) {
    const row = await this.getBotRow(botId)
    if (!row) throw domainError('NOT_FOUND', 'Bot not found')
    if (row.owner_account_id !== ownerAccountId) throw domainError('FORBIDDEN', 'Only the bot owner can update this bot')
    const patch: Record<string, unknown> = {updated_at: new Date()}
    let webhookSecret: string | null = null
    if (input.displayName !== undefined) {
      if (typeof input.displayName !== 'string' || input.displayName.trim() === '') throw domainError('VALIDATION_FAILED', 'Bot needs a display name')
      patch.display_name = input.displayName.trim()
    }
    if (input.description !== undefined) patch.description = String(input.description)
    if (input.webhookUrl !== undefined) {
      const webhookUrl = input.webhookUrl === null ? null : parseBotWebhookUrl(input.webhookUrl)
      patch.webhook_url = webhookUrl
      webhookSecret = webhookUrl ? randomBytes(32).toString('base64url') : null
      patch.webhook_signing_secret = webhookSecret
    }
    if (input.linkedMiniAppIds !== undefined) {
      if (!Array.isArray(input.linkedMiniAppIds) || !input.linkedMiniAppIds.every((id) => typeof id === 'string')) {
        throw domainError('VALIDATION_FAILED', 'linkedMiniAppIds must be an array of Mini App ids')
      }
      patch.linked_mini_app_ids = JSON.stringify(input.linkedMiniAppIds)
    }
    await this.db.updateTable('greenfield_bots').set(patch as never).where('bot_id', '=', botId).execute()
    const updated = await this.getBotRow(botId)
    return {...botProfile(updated!), ...(webhookSecret ? {webhookSecret} : {})}
  }

  async setCommands(bot: BotRow, commands: unknown) {
    if (!Array.isArray(commands)) throw domainError('VALIDATION_FAILED', 'commands must be an array')
    const parsed = commands.map((entry) => {
      if (typeof entry !== 'object' || entry === null) throw domainError('VALIDATION_FAILED', 'each command must be an object')
      const {command, description} = entry as {command?: unknown; description?: unknown}
      if (typeof command !== 'string' || !COMMAND_PATTERN.test(command)) {
        throw domainError('VALIDATION_FAILED', 'command names must be snake_case, starting with a letter')
      }
      if (typeof description !== 'string' || description.trim() === '' || description.length > 120) {
        throw domainError('VALIDATION_FAILED', 'each command needs a short description')
      }
      return {command, description}
    })
    await this.db.updateTable('greenfield_bots').set({commands: JSON.stringify(parsed), updated_at: new Date()} as never)
      .where('bot_id', '=', bot.bot_id).execute()
    return {botId: bot.bot_id, commands: parsed}
  }

  /** Add a bot to a conversation. The requesting account must be a member. */
  async addBotToConversation(requesterAccountId: string, requesterActorIds: string[], botId: string, conversationId: string) {
    const bot = await this.getBotRow(botId)
    if (!bot) throw domainError('NOT_FOUND', 'Bot not found')
    if (bot.status !== 'active') throw domainError('FORBIDDEN', 'This bot is suspended')
    const membership = await this.db.selectFrom('greenfield_conversation_members').select('actor_id')
      .where('conversation_id', '=', conversationId)
      .where('actor_id', 'in', requesterActorIds.length > 0 ? requesterActorIds : ['__none__'])
      .where('state', '=', 'active')
      .executeTakeFirst()
    if (!membership) throw domainError('FORBIDDEN', 'You can only add a bot to a conversation you belong to')
    const existing = await this.db.selectFrom('greenfield_conversation_members').select('actor_id')
      .where('conversation_id', '=', conversationId).where('actor_id', '=', bot.actor_id).executeTakeFirst()
    if (!existing) {
      await this.db.insertInto('greenfield_conversation_members').values({
        conversation_id: conversationId, actor_id: bot.actor_id, state: 'active',
        role: 'member', added_by_actor_id: membership.actor_id,
      } as never).execute()
      await this.recordEvent(bot, 'member_added', {conversationId, actorId: membership.actor_id, payload: {}})
    }
    return {botId, conversationId, added: true}
  }

  private async requireBotMembership(bot: BotRow, conversationId: string) {
    const member = await this.db.selectFrom('greenfield_conversation_members').select('actor_id')
      .where('conversation_id', '=', conversationId).where('actor_id', '=', bot.actor_id)
      .where('state', '=', 'active').executeTakeFirst()
    if (!member) throw domainError('FORBIDDEN', 'This bot is not a member of that conversation')
  }

  /**
   * P14 audit R1: bot plaintext writes follow the same rule as user
   * writes — a conversation whose server-side encryption state is e2ee
   * never gains a server-stored plaintext message.
   */
  private async assertConversationAcceptsPlaintext(conversationId: string) {
    const conversation = await this.db.selectFrom('greenfield_conversations').select('encryption')
      .where('conversation_id', '=', conversationId).executeTakeFirst()
    if (conversation?.encryption === 'e2ee') {
      throw domainError('CONVERSATION_ENCRYPTED', 'This conversation is end-to-end encrypted, so plaintext messages cannot be sent to it')
    }
  }

  async botSendMessage(bot: BotRow, input: {conversationId: string; text: string; inlineKeyboard?: unknown}) {
    if (typeof input.conversationId !== 'string' || typeof input.text !== 'string' || input.text.trim() === '') {
      throw domainError('VALIDATION_FAILED', 'sendMessage needs a conversationId and text')
    }
    await this.requireBotMembership(bot, input.conversationId)
    await this.assertConversationAcceptsPlaintext(input.conversationId)
    const keyboard = input.inlineKeyboard === undefined ? null : parseInlineKeyboard(input.inlineKeyboard)
    const since = new Date(Date.now() - 60_000)
    const recent = await this.db.selectFrom('greenfield_conversation_messages')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('sender_actor_id', '=', bot.actor_id).where('created_at', '>', since).executeTakeFirstOrThrow()
    if (Number(recent.count) >= BOT_MESSAGE_RATE_LIMIT_PER_MINUTE) {
      throw domainError('RATE_LIMITED', 'Bot message rate limit reached; slow down')
    }
    const messageId = randomUUID()
    await this.db.insertInto('greenfield_conversation_messages').values({
      message_id: messageId, conversation_id: input.conversationId,
      sender_actor_id: bot.actor_id, body: input.text,
    } as never).execute()
    if (keyboard) {
      await this.db.insertInto('greenfield_bot_message_keyboards').values({
        message_id: messageId, bot_id: bot.bot_id, keyboard: JSON.stringify(keyboard),
      } as never).execute()
    }
    return {messageId, conversationId: input.conversationId, inlineKeyboard: keyboard}
  }

  async botEditMessage(bot: BotRow, messageId: string, text: string) {
    if (typeof text !== 'string' || text.trim() === '') throw domainError('VALIDATION_FAILED', 'editMessage needs text')
    const message = await this.db.selectFrom('greenfield_conversation_messages').select(['body', 'sender_actor_id', 'deleted_at', 'conversation_id'])
      .where('message_id', '=', messageId).executeTakeFirst()
    if (!message || message.deleted_at) throw domainError('NOT_FOUND', 'Message not found')
    if (message.sender_actor_id !== bot.actor_id) throw domainError('FORBIDDEN', 'A bot can only edit its own messages')
    await this.assertConversationAcceptsPlaintext(message.conversation_id)
    await this.db.insertInto('greenfield_message_edits').values({
      edit_id: randomUUID(), message_id: messageId, previous_body: message.body, edited_at: new Date(),
    } as never).execute()
    await this.db.updateTable('greenfield_conversation_messages').set({body: text, edited_at: new Date()} as never)
      .where('message_id', '=', messageId).execute()
    return {messageId, edited: true}
  }

  async botDeleteMessage(bot: BotRow, messageId: string) {
    const message = await this.db.selectFrom('greenfield_conversation_messages').select(['sender_actor_id', 'deleted_at'])
      .where('message_id', '=', messageId).executeTakeFirst()
    if (!message || message.deleted_at) throw domainError('NOT_FOUND', 'Message not found')
    if (message.sender_actor_id !== bot.actor_id) throw domainError('FORBIDDEN', 'A bot can only delete its own messages')
    await this.db.updateTable('greenfield_conversation_messages').set({deleted_at: new Date()} as never)
      .where('message_id', '=', messageId).execute()
    return {messageId, deleted: true}
  }

  async getKeyboardForMessage(requesterActorIds: string[], messageId: string) {
    const row = await this.db.selectFrom('greenfield_bot_message_keyboards')
      .innerJoin('greenfield_conversation_messages', 'greenfield_conversation_messages.message_id', 'greenfield_bot_message_keyboards.message_id')
      .select(['greenfield_bot_message_keyboards.keyboard', 'greenfield_bot_message_keyboards.bot_id', 'greenfield_conversation_messages.conversation_id'])
      .where('greenfield_bot_message_keyboards.message_id', '=', messageId).executeTakeFirst()
    if (!row) throw domainError('NOT_FOUND', 'No keyboard on that message')
    const member = await this.db.selectFrom('greenfield_conversation_members').select('actor_id')
      .where('conversation_id', '=', row.conversation_id)
      .where('actor_id', 'in', requesterActorIds.length > 0 ? requesterActorIds : ['__none__'])
      .where('state', '=', 'active').executeTakeFirst()
    if (!member) throw domainError('FORBIDDEN', 'You are not a member of that conversation')
    return {messageId, botId: row.bot_id, inlineKeyboard: row.keyboard}
  }

  /** A user taps an inline-keyboard button: record a callback event for the bot. */
  async recordCallback(requesterActorIds: string[], botId: string, input: {conversationId: string; messageId: string; callbackData: string}) {
    const bot = await this.getBotRow(botId)
    if (!bot) throw domainError('NOT_FOUND', 'Bot not found')
    await this.requireBotMembership(bot, input.conversationId)
    const member = await this.db.selectFrom('greenfield_conversation_members').select('actor_id')
      .where('conversation_id', '=', input.conversationId)
      .where('actor_id', 'in', requesterActorIds.length > 0 ? requesterActorIds : ['__none__'])
      .where('state', '=', 'active').executeTakeFirst()
    if (!member) throw domainError('FORBIDDEN', 'You are not a member of that conversation')
    if (typeof input.callbackData !== 'string' || input.callbackData.length > 256) {
      throw domainError('VALIDATION_FAILED', 'callbackData must be a string of at most 256 characters')
    }
    const keyboardRow = await this.db.selectFrom('greenfield_bot_message_keyboards').select('keyboard')
      .where('message_id', '=', input.messageId).where('bot_id', '=', botId).executeTakeFirst()
    if (!keyboardRow) throw domainError('NOT_FOUND', 'That message has no keyboard from this bot')
    const known = JSON.stringify(keyboardRow.keyboard).includes(JSON.stringify(input.callbackData))
    if (!known) throw domainError('VALIDATION_FAILED', 'That button is not on this keyboard')
    const event = await this.recordEvent(bot, 'callback', {
      conversationId: input.conversationId, actorId: member.actor_id, messageId: input.messageId,
      payload: {callbackData: input.callbackData},
    })
    return {eventId: event, delivered: true}
  }

  async answerCallback(bot: BotRow, eventId: string) {
    const event = await this.db.selectFrom('greenfield_bot_events').select(['payload', 'bot_id', 'event_type'])
      .where('event_id', '=', eventId).executeTakeFirst()
    if (!event || event.bot_id !== bot.bot_id || event.event_type !== 'callback') {
      throw domainError('NOT_FOUND', 'Callback not found')
    }
    const payload = {...(event.payload as Record<string, unknown>), answered: true}
    await this.db.updateTable('greenfield_bot_events').set({payload: JSON.stringify(payload)} as never)
      .where('event_id', '=', eventId).execute()
    return {eventId, answered: true}
  }

  /** Long-poll updates: conversation messages + recorded events since the offset. */
  async getUpdates(bot: BotRow, offset: string | null) {
    const since = offset ? new Date(offset) : new Date(0)
    if (Number.isNaN(since.getTime())) throw domainError('VALIDATION_FAILED', 'offset must be an ISO timestamp')
    const messages = await this.db.selectFrom('greenfield_conversation_messages')
      .innerJoin('greenfield_conversation_members', (join) => join
        .onRef('greenfield_conversation_members.conversation_id', '=', 'greenfield_conversation_messages.conversation_id')
        .on('greenfield_conversation_members.actor_id', '=', bot.actor_id)
        .on('greenfield_conversation_members.state', '=', 'active'))
      .select([
        'greenfield_conversation_messages.message_id', 'greenfield_conversation_messages.conversation_id',
        'greenfield_conversation_messages.sender_actor_id', 'greenfield_conversation_messages.body',
        'greenfield_conversation_messages.created_at',
      ])
      .where('greenfield_conversation_messages.sender_actor_id', '!=', bot.actor_id)
      .where('greenfield_conversation_messages.created_at', '>', since)
      .where('greenfield_conversation_messages.deleted_at', 'is', null)
      .orderBy('greenfield_conversation_messages.created_at', 'asc').limit(100).execute()
    const events = await this.db.selectFrom('greenfield_bot_events').selectAll()
      .where('bot_id', '=', bot.bot_id).where('created_at', '>', since)
      .orderBy('created_at', 'asc').limit(100).execute()
    const updates = [
      ...messages.map((m) => ({
        type: 'message' as const, messageId: m.message_id, conversationId: m.conversation_id,
        fromActorId: m.sender_actor_id, text: m.body, createdAt: m.created_at,
      })),
      ...events.map((e) => ({
        type: e.event_type, eventId: e.event_id, conversationId: e.conversation_id,
        fromActorId: e.actor_id, messageId: e.message_id, payload: e.payload, createdAt: e.created_at,
      })),
    ].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
    const last = updates[updates.length - 1]
    return {updates, nextOffset: last ? new Date(last.createdAt).toISOString() : (offset ?? new Date(0).toISOString())}
  }

  async getChatMember(bot: BotRow, conversationId: string, actorId: string) {
    await this.requireBotMembership(bot, conversationId)
    const member = await this.db.selectFrom('greenfield_conversation_members')
      .select(['actor_id', 'state', 'role', 'joined_at'])
      .where('conversation_id', '=', conversationId).where('actor_id', '=', actorId).executeTakeFirst()
    if (!member) throw domainError('NOT_FOUND', 'That actor is not a member of this conversation')
    return {conversationId, actorId: member.actor_id, state: member.state, role: member.role, joinedAt: member.joined_at}
  }

  /** Scoped user lookup: only users who share a conversation with the bot. */
  async getUserForBot(bot: BotRow, actorId: string) {
    const shared = await this.db.selectFrom('greenfield_conversation_members as bot_member')
      .innerJoin('greenfield_conversation_members as user_member', 'user_member.conversation_id', 'bot_member.conversation_id')
      .select('user_member.actor_id')
      .where('bot_member.actor_id', '=', bot.actor_id)
      .where('user_member.actor_id', '=', actorId)
      .executeTakeFirst()
    if (!shared) throw domainError('FORBIDDEN', 'Bots can only look up users who have interacted with them')
    const profile = await this.db.selectFrom('profiles').select(['handle', 'display_name', 'avatar_url'])
      .where('actor_id', '=', actorId).executeTakeFirst()
    return {actorId, handle: profile?.handle ?? null, displayName: profile?.display_name ?? null, avatarUrl: profile?.avatar_url ?? null}
  }

  async launchMiniApp(bot: BotRow, input: {conversationId: string; miniAppId: string}) {
    await this.requireBotMembership(bot, input.conversationId)
    await this.assertConversationAcceptsPlaintext(input.conversationId)
    const linked = Array.isArray(bot.linked_mini_app_ids) ? (bot.linked_mini_app_ids as string[]) : []
    const appRow = (await this.db.selectFrom('greenfield_mini_apps').selectAll()
      .where('mini_app_id', '=', input.miniAppId).where('status', '=', 'published')
      .orderBy('created_at', 'desc').executeTakeFirst()) as MiniAppRow | undefined
    if (!appRow) throw domainError('NOT_FOUND', 'Mini App not found or not published')
    if (appRow.owner_bot_id !== bot.bot_id && !linked.includes(input.miniAppId)) {
      throw domainError('FORBIDDEN', 'This bot is not linked to that Mini App')
    }
    // The card is a deep link; the client renders it from registry
    // metadata, never from anything the bot claims (design section 4.3).
    const messageId = randomUUID()
    await this.db.insertInto('greenfield_conversation_messages').values({
      message_id: messageId, conversation_id: input.conversationId,
      sender_actor_id: bot.actor_id, body: `modula://miniapp/${input.miniAppId}`,
    } as never).execute()
    return {messageId, conversationId: input.conversationId, miniAppId: input.miniAppId}
  }

  private async recordEvent(bot: BotRow, type: string, input: {conversationId?: string; actorId?: string; messageId?: string; payload: Record<string, unknown>}): Promise<string> {
    const eventId = randomUUID()
    await this.db.insertInto('greenfield_bot_events').values({
      event_id: eventId, bot_id: bot.bot_id, event_type: type,
      conversation_id: input.conversationId ?? null, actor_id: input.actorId ?? null,
      message_id: input.messageId ?? null, payload: JSON.stringify(input.payload),
    } as never).execute()
    if (bot.webhook_url && bot.webhook_signing_secret) {
      const status = await deliverBotWebhook(bot, {
        eventId, type, conversationId: input.conversationId ?? null,
        actorId: input.actorId ?? null, messageId: input.messageId ?? null, payload: input.payload,
      })
      await this.db.updateTable('greenfield_bot_events').set({webhook_status: status} as never)
        .where('event_id', '=', eventId).execute()
    }
    return eventId
  }

  // ------------------------------------------------------------ mini apps

  async submitMiniApp(publisherAccountId: string, input: {manifest: unknown; category?: string; title: string; description?: string; iconUrl?: string; forgeDraftId?: string}) {
    const manifest = parseMiniAppManifest(input.manifest)
    if (typeof input.title !== 'string' || input.title.trim() === '') throw domainError('VALIDATION_FAILED', 'Mini App needs a title')
    const category = input.category ?? 'utilities'
    if (!(MINI_APP_CATEGORIES as readonly string[]).includes(category)) throw domainError('VALIDATION_FAILED', `Unknown Mini App category: ${category}`)

    let packageHash: string | null = null
    let status = 'draft'
    if (input.forgeDraftId) {
      const draft = await this.db.selectFrom('forge_drafts').selectAll()
        .where('draft_id', '=', input.forgeDraftId).executeTakeFirst()
      if (!draft) throw domainError('NOT_FOUND', 'Forge draft not found')
      if (draft.owner_account_id !== publisherAccountId) throw domainError('FORBIDDEN', 'That Forge draft belongs to another publisher')
      if (draft.module_id !== manifest.id || draft.version !== manifest.version) {
        throw domainError('VALIDATION_FAILED', 'The Forge draft id and version must match the Mini App manifest')
      }
      // Forge binding (design sections 3.2 and 5.1): the manifest is
      // bound to the draft the same way the package hash is -- it must
      // be proven equal to the manifest the draft declares, so a benign
      // approved draft cannot be reused to publish a wider manifest.
      assertManifestMatchesDraft(manifest, draft as unknown as ForgeDraftRow)
      packageHash = draft.package_sha256
      if (['validated', 'in_review', 'approved', 'published'].includes(draft.status)) status = 'in_review'
    }
    if (manifest.ownerBotId) {
      const bot = await this.getBotRow(manifest.ownerBotId)
      if (!bot || bot.owner_account_id !== publisherAccountId) {
        throw domainError('VALIDATION_FAILED', 'owner_bot must be a bot owned by the publisher')
      }
    }
    const existing = await this.db.selectFrom('greenfield_mini_apps').select('mini_app_id')
      .where('mini_app_id', '=', manifest.id).where('version', '=', manifest.version).executeTakeFirst()
    if (existing) throw domainError('CONFLICT', 'That Mini App version already exists; versions are immutable, bump the version')

    // Persist the normalised validated manifest only. The raw
    // submission is never stored, so nothing the validator rejected,
    // normalised or defaulted can be served back to clients.
    const stored = serializeMiniAppManifest(manifest)
    await this.db.insertInto('greenfield_mini_apps').values({
      mini_app_id: manifest.id, version: manifest.version, publisher_account_id: publisherAccountId,
      owner_bot_id: manifest.ownerBotId, forge_draft_id: input.forgeDraftId ?? null,
      kind: manifest.kind, package_hash: packageHash, manifest: JSON.stringify(stored),
      surfaces: JSON.stringify(manifest.surfaces), status, category,
      title: input.title.trim(), description: input.description ?? '', icon_url: input.iconUrl ?? null,
    } as never).execute()
    const row = await this.getMiniAppRow(manifest.id, manifest.version)
    return miniAppDto(row!, manifest)
  }

  private async getMiniAppRow(id: string, version?: string): Promise<MiniAppRow | undefined> {
    let query = this.db.selectFrom('greenfield_mini_apps').selectAll().where('mini_app_id', '=', id)
    if (version) query = query.where('version', '=', version)
    return (await query.orderBy('created_at', 'desc').executeTakeFirst()) as MiniAppRow | undefined
  }

  async listCatalogue(filters: {category?: string; surface?: string}) {
    let query = this.db.selectFrom('greenfield_mini_apps').selectAll().where('status', '=', 'published')
    if (filters.category) query = query.where('category', '=', filters.category)
    const rows = (await query.orderBy('install_count', 'desc').limit(100).execute()) as MiniAppRow[]
    return rows
      .map((row) => ({row, manifest: storedManifest(row)}))
      .filter(({manifest}) => !filters.surface || (manifest.surfaces as string[]).includes(filters.surface))
      .map(({row, manifest}) => miniAppDto(row, manifest))
  }

  async getMiniApp(id: string) {
    const row = await this.getMiniAppRow(id)
    if (!row) throw domainError('NOT_FOUND', 'Mini App not found')
    return miniAppDto(row, storedManifest(row))
  }

  async publishMiniApp(publisherAccountId: string, id: string, version: string, input: {signature: string; signatureKeyId: string}) {
    const row = await this.getMiniAppRow(id, version)
    if (!row) throw domainError('NOT_FOUND', 'Mini App not found')
    if (row.publisher_account_id !== publisherAccountId) throw domainError('FORBIDDEN', 'Only the publisher can publish this Mini App')
    if (row.status !== 'in_review') throw domainError('CONFLICT', 'Only an in-review Mini App can be published')
    if (!row.forge_draft_id) throw domainError('CONFLICT', 'Publishing requires the Forge pipeline: link a Forge draft first')
    const draft = await this.db.selectFrom('forge_drafts').selectAll()
      .where('draft_id', '=', row.forge_draft_id).executeTakeFirst()
    if (!draft || !['approved', 'published'].includes(draft.status)) {
      throw domainError('CONFLICT', 'The linked Forge draft must be approved before publishing')
    }
    // Re-bind at publish time: the stored manifest must still equal the
    // manifest the (now approved) draft declares, and the package hash
    // must still be the draft's pinned hash.
    assertManifestMatchesDraft(storedManifest(row), draft as unknown as ForgeDraftRow)
    if (!row.package_hash || row.package_hash !== draft.package_sha256) {
      throw domainError('CONFLICT', 'The Mini App package hash does not match the approved Forge draft')
    }
    // Signing gate (design section 9): the signature must be made
    // externally and is VERIFIED here against a registered ACTIVE
    // publisher signing key -- recording a string is not a gate. The
    // server never signs and holds no private key material.
    if (typeof input.signature !== 'string' || input.signature.trim() === ''
      || typeof input.signatureKeyId !== 'string' || input.signatureKeyId.trim() === '') {
      throw domainError('VALIDATION_FAILED', 'Publishing requires an externally-made signature and its key id')
    }
    if (!ED25519_SIGNATURE_PATTERN.test(input.signature)) {
      throw domainError('VALIDATION_FAILED', 'Signature must be a base64url Ed25519 signature')
    }
    const key = await this.db.selectFrom('greenfield_publisher_signing_keys').selectAll()
      .where('key_id', '=', input.signatureKeyId).executeTakeFirst()
    if (!key) throw domainError('NOT_FOUND', 'Signing key not found')
    if (key.state !== 'ACTIVE' || key.revoked_at) {
      throw domainError('VALIDATION_FAILED', 'Signing key is not active')
    }
    const now = new Date()
    if (key.valid_from > now || (key.valid_until !== null && key.valid_until <= now)) {
      throw domainError('VALIDATION_FAILED', 'Signing key is outside its validity window')
    }
    // The key must belong to this publisher: either a publisher owned
    // by the publishing account, or a key the account itself registered.
    if (key.registered_by_account_id !== publisherAccountId) {
      const ownership = await this.db.selectFrom('greenfield_publisher_owners').select('publisher_owner_id')
        .where('publisher_id', '=', key.publisher_id).where('owner_type', '=', 'ACCOUNT')
        .where('account_id', '=', publisherAccountId).executeTakeFirst()
      if (!ownership) throw domainError('FORBIDDEN', 'That signing key does not belong to this publisher')
    }
    if (!verifyMiniAppPackageSignature(row.package_hash, input.signature, key.public_key_pem)) {
      throw domainError('VALIDATION_FAILED', 'Signature does not verify against the registered signing key for this package hash')
    }
    await this.db.updateTable('greenfield_mini_apps')
      .set({status: 'published', signature: input.signature, signature_key_id: input.signatureKeyId, updated_at: new Date()} as never)
      .where('mini_app_id', '=', id).where('version', '=', version).execute()
    return this.getMiniApp(id)
  }

  async setMiniAppStatus(publisherAccountId: string, id: string, version: string, status: 'revoked' | 'suspended') {
    const row = await this.getMiniAppRow(id, version)
    if (!row) throw domainError('NOT_FOUND', 'Mini App not found')
    if (row.publisher_account_id !== publisherAccountId) throw domainError('FORBIDDEN', 'Only the publisher can change this Mini App status')
    await this.db.updateTable('greenfield_mini_apps').set({status, updated_at: new Date()} as never)
      .where('mini_app_id', '=', id).where('version', '=', version).execute()
    return this.getMiniApp(id)
  }

  async installMiniApp(accountId: string, id: string, version?: string) {
    const row = version ? await this.getMiniAppRow(id, version) : (await this.db.selectFrom('greenfield_mini_apps').selectAll()
      .where('mini_app_id', '=', id).where('status', '=', 'published')
      .orderBy('created_at', 'desc').executeTakeFirst()) as MiniAppRow | undefined
    if (!row) throw domainError('NOT_FOUND', 'Mini App not found')
    if (row.status === 'revoked' || row.status === 'suspended') {
      throw domainError('RELEASE_REVOKED', 'This Mini App version has been revoked or suspended')
    }
    if (row.status !== 'published') throw domainError('NOT_FOUND', 'Mini App is not published')
    const existing = await this.db.selectFrom('greenfield_mini_app_installs').selectAll()
      .where('account_id', '=', accountId).where('mini_app_id', '=', id).executeTakeFirst()
    if (existing && existing.uninstalled_at === null && existing.version === row.version) {
      return {miniAppId: id, version: row.version, installed: true, alreadyInstalled: true}
    }
    if (existing) {
      await this.db.updateTable('greenfield_mini_app_installs')
        .set({version: row.version, installed_at: new Date(), uninstalled_at: null} as never)
        .where('install_id', '=', existing.install_id).execute()
    } else {
      await this.db.insertInto('greenfield_mini_app_installs').values({
        install_id: randomUUID(), account_id: accountId, mini_app_id: id, version: row.version,
      } as never).execute()
    }
    await this.db.updateTable('greenfield_mini_apps')
      .set({install_count: sql`install_count + 1`, updated_at: new Date()} as never)
      .where('mini_app_id', '=', id).where('version', '=', row.version).execute()
    return {miniAppId: id, version: row.version, installed: true, packageHash: row.package_hash, signed: row.signature !== null}
  }

  async uninstallMiniApp(accountId: string, id: string) {
    const existing = await this.db.selectFrom('greenfield_mini_app_installs').selectAll()
      .where('account_id', '=', accountId).where('mini_app_id', '=', id)
      .where('uninstalled_at', 'is', null).executeTakeFirst()
    if (!existing) throw domainError('NOT_FOUND', 'Mini App is not installed')
    await this.db.updateTable('greenfield_mini_app_installs').set({uninstalled_at: new Date()} as never)
      .where('install_id', '=', existing.install_id).execute()
    await this.db.updateTable('greenfield_mini_apps')
      .set({install_count: sql`GREATEST(install_count - 1, 0)`, updated_at: new Date()} as never)
      .where('mini_app_id', '=', id).where('version', '=', existing.version).execute()
    return {miniAppId: id, installed: false}
  }

  async listMyInstalls(accountId: string) {
    const rows = await this.db.selectFrom('greenfield_mini_app_installs')
      .innerJoin('greenfield_mini_apps', (join) => join
        .onRef('greenfield_mini_apps.mini_app_id', '=', 'greenfield_mini_app_installs.mini_app_id')
        .onRef('greenfield_mini_apps.version', '=', 'greenfield_mini_app_installs.version'))
      .selectAll('greenfield_mini_apps')
      .where('greenfield_mini_app_installs.account_id', '=', accountId)
      .where('greenfield_mini_app_installs.uninstalled_at', 'is', null)
      .execute()
    return (rows as MiniAppRow[]).map((row) => miniAppDto(row, storedManifest(row)))
  }

  /**
   * Launch verification for the native host (design section 6.1): the app
   * must be installed, published (not revoked/suspended), hash-pinned and
   * signed. The host re-verifies hash + signature on-device.
   */
  async launchCheck(accountId: string, id: string, context?: {conversationId?: string; postId?: string}) {
    const install = await this.db.selectFrom('greenfield_mini_app_installs').selectAll()
      .where('account_id', '=', accountId).where('mini_app_id', '=', id)
      .where('uninstalled_at', 'is', null).executeTakeFirst()
    if (!install) throw domainError('INSTALL_NOT_ENTITLED', 'Install this Mini App before opening it')
    const row = await this.getMiniAppRow(id, install.version)
    if (!row) throw domainError('NOT_FOUND', 'Mini App not found')
    if (row.status === 'revoked' || row.status === 'suspended') {
      throw domainError('RELEASE_REVOKED', 'This Mini App version has been revoked or suspended')
    }
    if (row.status !== 'published') throw domainError('FORBIDDEN', 'This Mini App is not published')
    if (!row.package_hash && row.kind === 'rn') throw domainError('UNTRUSTED_RELEASE', 'This Mini App has no pinned package hash')
    if (!row.signature && row.kind === 'rn') throw domainError('UNTRUSTED_RELEASE', 'This Mini App is not signed')
    const manifest = storedManifest(row)
    return {
      allowed: true, miniAppId: id, version: row.version, kind: row.kind,
      packageHash: row.package_hash,
      // The signature itself, with its key id, so the native host can
      // re-verify it on-device against the package hash (design
      // sections 2.3 and 6.1) -- presence alone is not verification.
      signature: row.signature, signatureKeyId: row.signature_key_id,
      manifest: serializeMiniAppManifest(manifest), context: context ?? {},
    }
  }

  /**
   * sendData (design sections 4.4, 5.2): the app must declare the
   * messaging capability, the payload must match its declared outbound
   * schema, and the data goes to the owner bot as an event.
   */
  async submitMiniAppData(accountId: string, actorIds: string[], id: string, input: {payloadName: string; data: unknown; conversationId?: string}) {
    const install = await this.db.selectFrom('greenfield_mini_app_installs').selectAll()
      .where('account_id', '=', accountId).where('mini_app_id', '=', id)
      .where('uninstalled_at', 'is', null).executeTakeFirst()
    if (!install) throw domainError('INSTALL_NOT_ENTITLED', 'Install this Mini App before using it')
    const row = await this.getMiniAppRow(id, install.version)
    if (!row || row.status !== 'published') throw domainError('NOT_FOUND', 'Mini App not found or not published')
    const manifest = storedManifest(row)
    if (!bridgeMethodAllowed(manifest, 'sendData')) {
      throw domainError('FORBIDDEN', 'This Mini App did not declare the messaging capability sendData requires')
    }
    validateSendData(manifest, input.payloadName, input.data)
    let eventId: string | null = null
    if (row.owner_bot_id) {
      const bot = await this.getBotRow(row.owner_bot_id)
      if (bot) {
        eventId = await this.recordEvent(bot, 'mini_app_data', {
          conversationId: input.conversationId, actorId: actorIds[0],
          payload: {miniAppId: id, payloadName: input.payloadName, data: input.data as Record<string, unknown>},
        })
      }
    }
    return {delivered: true, eventId, miniAppId: id, payloadName: input.payloadName}
  }
}

export type InlineKeyboardButton = {text: string; callbackData?: string; url?: string; miniAppId?: string}
export type InlineKeyboard = InlineKeyboardButton[][]

export function parseInlineKeyboard(raw: unknown): InlineKeyboard {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) {
    throw domainError('VALIDATION_FAILED', 'inlineKeyboard must be 1-8 rows of buttons')
  }
  return raw.map((row) => {
    if (!Array.isArray(row) || row.length === 0 || row.length > 8) {
      throw domainError('VALIDATION_FAILED', 'each keyboard row must be 1-8 buttons')
    }
    return row.map((button) => {
      if (typeof button !== 'object' || button === null) throw domainError('VALIDATION_FAILED', 'keyboard buttons must be objects')
      const b = button as Record<string, unknown>
      if (typeof b.text !== 'string' || b.text.trim() === '') throw domainError('VALIDATION_FAILED', 'keyboard buttons need text')
      const kinds = ['callbackData', 'url', 'miniAppId'].filter((k) => b[k] !== undefined)
      if (kinds.length > 1) throw domainError('VALIDATION_FAILED', 'a keyboard button has exactly one action')
      const parsed: InlineKeyboardButton = {text: b.text}
      if (typeof b.callbackData === 'string') parsed.callbackData = b.callbackData
      if (typeof b.url === 'string') {
        if (!b.url.startsWith('https://')) throw domainError('VALIDATION_FAILED', 'keyboard URL buttons must be https')
        parsed.url = b.url
      }
      if (typeof b.miniAppId === 'string') parsed.miniAppId = b.miniAppId
      return parsed
    })
  })
}

/**
 * One synchronous delivery attempt (find 155 slice A). The URL is
 * account-controlled, so this goes through the SSRF-hardened `safeFetch`,
 * never global `fetch`: https only, the hostname is resolved and every answer
 * checked against the private/loopback/link-local/metadata ranges before
 * connecting on that same address, and a blocked IP literal is refused
 * outright — including for rows stored before this check existed.
 *
 * `maxRedirects: 0` on purpose: following one would re-POST the event body
 * and its signature header to a host the owner never named, so a 3xx is simply
 * `failed`. The response is capped and discarded, and the abort signal makes
 * the 3 seconds a total deadline rather than a socket-idle timeout a slow
 * drip could stretch. Body and HMAC are exactly what they were.
 */
export async function deliverBotWebhook(
  bot: {bot_id: string; webhook_url: string | null; webhook_signing_secret: string | null},
  event: Record<string, unknown>,
): Promise<'delivered' | 'failed'> {
  try {
    if (!bot.webhook_url || !bot.webhook_signing_secret) return 'failed'
    const body = JSON.stringify({botId: bot.bot_id, ...event})
    const signature = createHmac('sha256', bot.webhook_signing_secret).update(body).digest('hex')
    const response = await safeFetch(bot.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'x-modula-bot-id': bot.bot_id,
        'x-modula-signature': signature,
      },
      body,
      timeoutMs: BOT_WEBHOOK_TIMEOUT_MS,
      maxRedirects: 0,
      maxResponseBytes: BOT_WEBHOOK_MAX_RESPONSE_BYTES,
      signal: AbortSignal.timeout(BOT_WEBHOOK_TIMEOUT_MS),
    })
    return response.status >= 200 && response.status < 300 ? 'delivered' : 'failed'
  } catch {
    return 'failed'
  }
}
