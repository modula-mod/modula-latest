import {resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {NOT_INSTALLED_STATUSES} from '../../modules/installation-status.js'
import {readMolibooAccountData, type MolibooAccountData} from './moliboo-data.js'
import {buildAccountExportManifest, type AccountExportManifest} from './manifest.js'

/**
 * ACCOUNT-EXPORT-01. An authenticated, account-scoped export of the
 * requesting account's OWN data only, generated on demand as structured
 * JSON. No background job, no email delivery, no other account's data.
 *
 * * Every query is scoped by the requesting account id (or by that
 *   account's actor ids). Nothing about any other account is ever read,
 *   except the minimal metadata of conversations the account already
 *   participates in (conversation/message ids, sender actor ids and
 *   timestamps — never message bodies) and the handles of actors the
 *   account follows or is followed by.
 * * Read-only by construction: plain SELECTs only. Installed modules
 *   are read with a direct query instead of
 *   InstallationService.listInstalled (which runs an identity-migration
 *   write), and Genesis is read with a plain select, never
 *   ensureGenesisForAccount, so an export can never birth a companion.
 * * Deliberately excluded, even though the data belongs to the account:
 *   password hashes, tokens, signing keys, refresh tokens, device push
 *   tokens, passkey/TOTP/recovery secrets, challenge/verifier hashes,
 *   mailbox credentials, the Moliboo DNA seed, certificate signatures,
 *   module installation `config` and `secret_refs`, module record `data`
 *   payloads, attachment storage keys, message bodies/subjects, Nodus
 *   backup ciphertext/nonces and the backup key salt, IP hashes,
 *   user-agents and free-form diagnostics/metadata blobs. The export
 *   carries references (ids, timestamps, counts) for those instead.
 * * Each list is capped at ACCOUNT_EXPORT_SECTION_LIMIT items; a
 *   `truncated` flag per section says whether more rows exist.
 */

export const ACCOUNT_EXPORT_SECTION_LIMIT = 1000

function iso(value: Date | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function dateOnly(value: string | Date | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string') return value.slice(0, 10)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}

export type AccountExport = {
  format: 'modula.account-export.v1'
  exportedAt: string
  accountId: string
  account: {
    accountId: string
    primaryHandle: string
    status: string
    createdAt: string | null
    updatedAt: string | null
    handles: {handle: string; status: string; createdAt: string | null}[]
    emailIdentities: {identifier: string; verifiedAt: string | null; createdAt: string | null}[]
    authenticationMethods: {
      methodId: string
      methodType: string
      displayLabel: string | null
      state: string
      strength: string | null
      verifiedAt: string | null
      lastUsedAt: string | null
      createdAt: string | null
      revokedAt: string | null
    }[]
    sessions: {
      sessionId: string
      status: string
      familyId: string
      createdAt: string | null
      expiresAt: string | null
      revokedAt: string | null
      lastSeenAt: string | null
      clientName: string | null
      platform: string | null
      authenticationStrength: string | null
      authenticationMethodId: string | null
    }[]
  }
  actors: {actorId: string; kind: string; createdAt: string | null; updatedAt: string | null}[]
  profiles: Record<string, unknown>[]
  profileLinks: Record<string, unknown>[]
  posts: Record<string, unknown>[]
  postMedia: Record<string, unknown>[]
  postContent: Record<string, unknown>[]
  comments: Record<string, unknown>[]
  likes: Record<string, unknown>[]
  reactions: Record<string, unknown>[]
  reposts: Record<string, unknown>[]
  postSaves: Record<string, unknown>[]
  mentionsReceived: Record<string, unknown>[]
  following: Record<string, unknown>[]
  followers: Record<string, unknown>[]
  followRequests: Record<string, unknown>[]
  introductions: Record<string, unknown>[]
  blocks: Record<string, unknown>[]
  mutes: Record<string, unknown>[]
  conversations: Record<string, unknown>[]
  conversationMemberships: Record<string, unknown>[]
  messages: Record<string, unknown>[]
  savedMessages: Record<string, unknown>[]
  messagePins: Record<string, unknown>[]
  savedSearches: Record<string, unknown>[]
  savedCollections: Record<string, unknown>[]
  savedCollectionItems: Record<string, unknown>[]
  installations: Record<string, unknown>[]
  moduleInstallationSettings: Record<string, unknown>[]
  defaultProviders: Record<string, unknown>[]
  moliboo: Record<string, unknown> | null
  molibooData: Omit<MolibooAccountData, 'genesis'>
  appPreferences: Record<string, unknown> | null
  notificationPreferences: Record<string, unknown>[]
  pushNotificationPreferences: Record<string, unknown>[]
  callSettings: Record<string, unknown>[]
  kaizenSettings: Record<string, unknown> | null
  atprotoPreferences: Record<string, unknown>[]
  attachments: Record<string, unknown>[]
  postDrafts: Record<string, unknown>[]
  repositories: Record<string, unknown>[]
  records: Record<string, unknown>[]
  creatorLedger: Record<string, unknown>[]
  finance: {
    settings: Record<string, unknown> | null
    entries: Record<string, unknown>[]
    invoices: Record<string, unknown>[]
    invoiceLines: Record<string, unknown>[]
    invoicePayments: Record<string, unknown>[]
  }
  invoices: Record<string, unknown>[]
  supportCases: Record<string, unknown>[]
  securityEvents: Record<string, unknown>[]
  nodusBackup: {
    consent: Record<string, unknown> | null
    snapshots: Record<string, unknown>[]
  }
  handleWatchlist: {handle: string; addedAt: string | null}[]
  topicRests: {tag: string; restsUntil: string | null; createdAt: string | null; updatedAt: string | null}[]
  authorContentQuiet: {viewerActorId: string; authorActorId: string; authorHandle: string | null; contentType: string; createdAt: string | null}[]
  counts: Record<string, number>
  truncated: Record<string, boolean>
  /** Find 113: sections, counts, truncation and checksums for this exact document. */
  manifest: AccountExportManifest
}

export class AccountExportService {
  constructor(private readonly db: ModulaDb) {}

  async getAccountExport(accountId: string, now = new Date()): Promise<AccountExport> {
    const account = await this.db
      .selectFrom('greenfield_accounts')
      .select(['account_id', 'primary_handle', 'status', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId)
      .executeTakeFirst()
    if (!account) throw notFound('Account not found')

    const actors = await this.db
      .selectFrom('actors')
      .select(['id', 'kind', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId)
      .where('deleted_at', 'is', null)
      .execute()
    const actorIds = actors.map(row => row.id)

    const truncated: Record<string, boolean> = {
      profiles: false,
      posts: false,
      comments: false,
      messages: false,
      attachments: false,
      records: false,
    }
    const take = async <T>(rows: T[], key: string): Promise<T[]> => {
      truncated[key] = rows.length > ACCOUNT_EXPORT_SECTION_LIMIT
      return rows.slice(0, ACCOUNT_EXPORT_SECTION_LIMIT)
    }

    const [handles, emailIdentities, authenticationMethods, sessions] = await Promise.all([
      this.db
        .selectFrom('greenfield_handles')
        .select(['handle', 'status', 'created_at'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('greenfield_auth_identities')
        .select(['identifier', 'verified_at', 'created_at'])
        .where('account_id', '=', accountId)
        .where('kind', '=', 'email')
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('greenfield_authentication_methods')
        .select(['method_id', 'method_type', 'display_label', 'state', 'strength', 'verified_at', 'last_used_at', 'created_at', 'revoked_at'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('greenfield_sessions')
        .select(['session_id', 'status', 'family_id', 'created_at', 'expires_at', 'revoked_at', 'last_seen_at', 'client_name', 'platform', 'authentication_strength', 'authentication_method_id'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .execute(),
    ])

    const profiles = actorIds.length === 0 ? [] : await this.db
      .selectFrom('profiles')
      .selectAll()
      .where('actor_id', 'in', actorIds)
      .where('deleted_at', 'is', null)
      .execute()
    const profileIds = profiles.map(row => row.id)
    const profileLinks = profileIds.length === 0 ? [] : await this.db
      .selectFrom('profile_links')
      .select(['id', 'profile_id', 'label', 'url', 'domain', 'visibility', 'sort_order', 'created_at', 'updated_at', 'deleted_at'])
      .where('profile_id', 'in', profileIds)
      .where('deleted_at', 'is', null)
      .orderBy('sort_order', 'asc')
      .execute()

    // Handles for actors this account interacts with (follows, blocks...).
    const handleByActorId = new Map<string, string>()
    for (const profile of profiles) handleByActorId.set(profile.actor_id, profile.handle)
    const resolveHandles = async (ids: string[]): Promise<void> => {
      const missing = [...new Set(ids)].filter(id => !handleByActorId.has(id))
      if (missing.length === 0) return
      const rows = await this.db
        .selectFrom('profiles')
        .select(['actor_id', 'handle'])
        .where('actor_id', 'in', missing)
        .execute()
      for (const row of rows) handleByActorId.set(row.actor_id, row.handle)
    }

    const posts = actorIds.length === 0 ? [] : await this.db
      .selectFrom('posts')
      .select(['id', 'author_actor_id', 'kind', 'text', 'feed', 'audience', 'reply_permission', 'link_domain', 'link_title', 'link_description', 'link_image', 'module_name', 'module_action_label', 'module_status', 'glow_colour', 'like_count', 'reaction_count', 'quote_count', 'reply_count', 'repost_count', 'community_id', 'community_moderation_state', 'community_featured_at', 'created_at', 'updated_at', 'deleted_at'])
      .where('author_actor_id', 'in', actorIds)
      .orderBy('created_at', 'desc')
      .execute()
    const postIds = posts.map(row => row.id)
    const [postMedia, postContent] = await Promise.all([
      postIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('post_media')
        .select(['id', 'post_id', 'kind', 'url', 'title', 'colour', 'aspect_ratio', 'alt_text', 'sort_order', 'created_at', 'updated_at', 'deleted_at'])
        .where('post_id', 'in', postIds)
        .orderBy('sort_order', 'asc')
        .execute(),
      postIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('post_content')
        .select(['content_id', 'post_id', 'content_type', 'attachment_id', 'sort_order', 'caption', 'created_at'])
        .where('post_id', 'in', postIds)
        .orderBy('sort_order', 'asc')
        .execute(),
    ])

    const comments = actorIds.length === 0 ? [] : await this.db
      .selectFrom('greenfield_comments')
      .select(['comment_id', 'post_id', 'author_actor_id', 'parent_comment_id', 'root_comment_id', 'text', 'depth', 'reply_count', 'version', 'created_at', 'updated_at', 'deleted_at', 'deletion_kind', 'pinned_at', 'quoted_comment_id'])
      .where('author_actor_id', 'in', actorIds)
      .orderBy('created_at', 'desc')
      .execute()

    const [likes, reactions, reposts, postSaves, mentionsReceived] = await Promise.all([
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('post_likes')
        .select(['id', 'actor_id', 'post_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('actor_id', 'in', actorIds)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_reactions')
        .select(['reaction_id', 'actor_id', 'post_id', 'reaction_type', 'created_at', 'updated_at'])
        .where('actor_id', 'in', actorIds)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('post_reposts')
        .select(['id', 'actor_id', 'post_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('actor_id', 'in', actorIds)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('post_saves')
        .select(['id', 'actor_id', 'post_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('actor_id', 'in', actorIds)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('greenfield_mentions')
        .select(['mention_id', 'source_type', 'source_id', 'mentioned_actor_id', 'handle_at_mention', 'created_at'])
        .where('mentioned_account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .execute(),
    ])

    const [followingRows, followerRows, followRequests, blocks, mutes, authorContentQuiet, introductionRows] = await Promise.all([
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('follows')
        .select(['id', 'follower_actor_id', 'followed_actor_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('follower_actor_id', 'in', actorIds)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('follows')
        .select(['id', 'follower_actor_id', 'followed_actor_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('followed_actor_id', 'in', actorIds)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('follow_requests')
        .select(['request_id', 'requester_actor_id', 'target_actor_id', 'status', 'created_at', 'updated_at', 'resolved_at'])
        .where(eb => eb.or([
          eb('requester_actor_id', 'in', actorIds),
          eb('target_actor_id', 'in', actorIds),
        ]))
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('blocks')
        .select(['id', 'blocker_actor_id', 'blocked_actor_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('blocker_actor_id', 'in', actorIds)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('mutes')
        .select(['id', 'muter_actor_id', 'muted_actor_id', 'created_at', 'updated_at', 'deleted_at'])
        .where('muter_actor_id', 'in', actorIds)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute(),
      // Reposts-only quiet rules (provisional migration 188): only the
      // rules this account made. A rule someone else made about this
      // account is that person's private choice and is never exported
      // here, exactly as only outgoing blocks and mutes appear above.
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_author_content_quiet')
        .select(['viewer_actor_id', 'author_actor_id', 'content_type', 'created_at'])
        .where('viewer_actor_id', 'in', actorIds)
        .orderBy('created_at', 'asc')
        .execute(),
      // Introductions (migration 212): the rows this account is part of,
      // with the decisions selected only to present the exporter's own.
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('introductions')
        .select(['id', 'introducer_actor_id', 'party_a_actor_id', 'party_b_actor_id', 'note', 'state',
          'party_a_decision', 'party_b_decision', 'expires_at', 'resolved_at', 'created_at'])
        .where(eb => eb.or([
          eb('introducer_actor_id', 'in', actorIds),
          eb('party_a_actor_id', 'in', actorIds),
          eb('party_b_actor_id', 'in', actorIds),
        ]))
        .orderBy('created_at', 'desc')
        .execute(),
    ])
    await resolveHandles([
      ...followingRows.map(row => row.followed_actor_id),
      ...followerRows.map(row => row.follower_actor_id),
      ...followRequests.map(row => row.requester_actor_id),
      ...followRequests.map(row => row.target_actor_id),
      ...blocks.map(row => row.blocked_actor_id),
      ...mutes.map(row => row.muted_actor_id),
      ...authorContentQuiet.map(row => row.author_actor_id),
      ...introductionRows.flatMap(row => [row.introducer_actor_id, row.party_a_actor_id, row.party_b_actor_id]),
    ])

    const conversationMemberships = actorIds.length === 0 ? [] : await this.db
      .selectFrom('greenfield_conversation_members')
      .select(['conversation_id', 'actor_id', 'state', 'last_read_at', 'joined_at', 'updated_at', 'muted_until', 'archived_at', 'role', 'notify_level', 'inmail_folder', 'inmail_category', 'inmail_important', 'inmail_trashed_at'])
      .where('actor_id', 'in', actorIds)
      .orderBy('joined_at', 'desc')
      .execute()
    const conversationIds = [...new Set(conversationMemberships.map(row => row.conversation_id))]
    const [conversations, messages, savedMessages, messagePins] = await Promise.all([
      conversationIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_conversations')
        .select(['conversation_id', 'kind', 'subject', 'title', 'description', 'created_by_actor_id', 'created_at', 'updated_at', 'last_message_at', 'disappearing_ttl_seconds'])
        .where('conversation_id', 'in', conversationIds)
        .orderBy('last_message_at', 'desc')
        .execute(),
      // Metadata only: never message bodies or subjects.
      conversationIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_conversation_messages')
        .select(['message_id', 'conversation_id', 'sender_actor_id', 'sender_mail_address', 'message_kind', 'reply_to_message_id', 'created_at', 'edited_at', 'deleted_at'])
        .where('conversation_id', 'in', conversationIds)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_saved_messages')
        .select(['actor_id', 'message_id', 'conversation_id', 'saved_at'])
        .where('actor_id', 'in', actorIds)
        .orderBy('saved_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_message_pins')
        .select(['conversation_id', 'message_id', 'pinned_by_actor_id', 'pinned_at'])
        .where('pinned_by_actor_id', 'in', actorIds)
        .orderBy('pinned_at', 'desc')
        .execute(),
    ])

    const [savedSearches, savedCollections] = await Promise.all([
      this.db
        .selectFrom('saved_searches')
        .select(['saved_search_id', 'account_id', 'name', 'query', 'filters', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_saved_collections')
        .select(['collection_id', 'owner_actor_id', 'name', 'created_at', 'updated_at', 'deleted_at'])
        .where('owner_actor_id', 'in', actorIds)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute(),
    ])
    const savedCollectionIds = savedCollections.map(row => row.collection_id)
    const savedCollectionItems = savedCollectionIds.length === 0 ? [] : await this.db
      .selectFrom('greenfield_saved_collection_items')
      .select(['item_id', 'collection_id', 'save_id', 'position', 'created_at', 'updated_at', 'deleted_at'])
      .where('collection_id', 'in', savedCollectionIds)
      .where('deleted_at', 'is', null)
      .orderBy('position', 'asc')
      .execute()

    // Direct read of the installation rows. InstallationService.listInstalled
    // is not used here on purpose: it runs an identity-migration
    // normalisation, which writes, and an export must never write.
    const installationRows = await this.db
      .selectFrom('greenfield_extension_installations')
      .innerJoin(
        'greenfield_module_releases',
        'greenfield_module_releases.extension_version_id',
        'greenfield_extension_installations.extension_version_id',
      )
      .select([
        'greenfield_extension_installations.installation_id',
        'greenfield_extension_installations.status',
        'greenfield_extension_installations.update_policy',
        'greenfield_extension_installations.release_channel',
        'greenfield_extension_installations.locked_version',
        'greenfield_extension_installations.created_at',
        'greenfield_extension_installations.updated_at',
        'greenfield_module_releases.module_id',
        'greenfield_module_releases.version',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_extension_installations.status', 'not in', [...NOT_INSTALLED_STATUSES])
      .orderBy('greenfield_module_releases.module_id')
      .execute()
    const installationIds = installationRows.map(row => row.installation_id)
    const [moduleInstallationSettings, defaultProviders] = await Promise.all([
      // Values only: secret_refs are never exported.
      installationIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_module_installation_settings')
        .select(['settings_id', 'installation_id', 'module_id', 'scope', 'schema_version', 'values', 'version', 'updated_by', 'updated_at'])
        .where('installation_id', 'in', installationIds)
        .orderBy('updated_at', 'desc')
        .execute(),
      this.db
        .selectFrom('greenfield_account_default_providers')
        .select(['capability_role', 'provider_product_id', 'provider_installation_id', 'selected_by_account_id', 'selected_at', 'updated_at'])
        .where('account_id', '=', accountId)
        .orderBy('selected_at', 'desc')
        .execute(),
    ])

    // Genesis keeps its legacy top-level shape; wardrobe, marketplace,
    // mascot and creator rows ride beside it (moliboo-data.ts, shared
    // with the Greenfield core data-request artifact).
    const molibooRead = await readMolibooAccountData(this.db, accountId, ACCOUNT_EXPORT_SECTION_LIMIT)
    Object.assign(truncated, molibooRead.truncated)
    const {genesis, ...molibooData} = molibooRead.data
    const inventory = await this.readMolibooInventory(accountId)
    const hasItems = Object.values(inventory.inventory as Record<string, unknown[]>).some(rows => rows.length > 0)
    // Presence 4-8 (214): own passport, dictionary and presence rows.
    const [passport, dictionary, presence] = await Promise.all([
      sql<any>`SELECT language, plain_language, pace, verbosity, captions, humour, literal_first, updated_at
        FROM greenfield_moliboo_communication_passport WHERE account_id = ${accountId}`.execute(this.db),
      sql<any>`SELECT entry_id, term, meaning, note, use_in_chat, created_at, updated_at
        FROM greenfield_moliboo_dictionary_entries WHERE account_id = ${accountId} ORDER BY lower(term) LIMIT ${ACCOUNT_EXPORT_SECTION_LIMIT + 1}`.execute(this.db),
      sql<any>`SELECT last_active_at, quiet_started_at, quiet_until
        FROM greenfield_moliboo_presence_state WHERE account_id = ${accountId}`.execute(this.db),
    ])
    const presenceExport = {communicationPassport: passport.rows[0] ?? null,
      dictionary: dictionary.rows.slice(0, ACCOUNT_EXPORT_SECTION_LIMIT), presence: presence.rows[0] ?? null}
    if (dictionary.rows.length > ACCOUNT_EXPORT_SECTION_LIMIT) truncated.molibooDictionary = true
    const moliboo = genesis || hasItems || passport.rows.length || dictionary.rows.length || presence.rows.length
      ? {...genesis, ...inventory, ...presenceExport} : null

    const [appPreferences, notificationPreferences, pushNotificationPreferences, callSettings, kaizenSettings, atprotoPreferences] = await Promise.all([
      this.db
        .selectFrom('greenfield_account_app_preferences')
        .select(['preferences', 'version', 'updated_at'])
        .where('account_id', '=', accountId)
        .executeTakeFirst(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('notification_preferences')
        .selectAll()
        .where('actor_id', 'in', actorIds)
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('push_notification_preferences')
        .selectAll()
        .where('actor_id', 'in', actorIds)
        .execute(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('greenfield_call_settings')
        .select(['actor_id', 'incoming_calls', 'allow_video', 'relay_only', 'version', 'updated_at'])
        .where('actor_id', 'in', actorIds)
        .execute(),
      this.db
        .selectFrom('nodus_kaizen_settings')
        .select(['friction_sharing', 'server_memory_sync', 'dataset_sharing', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId)
        .executeTakeFirst(),
      actorIds.length === 0 ? Promise.resolve([]) : this.db
        .selectFrom('atproto_publication_preferences')
        .select(['id', 'actor_id', 'enabled', 'default_mode', 'publish_profile_extension', 'publish_module_metadata', 'created_at', 'updated_at'])
        .where('actor_id', 'in', actorIds)
        .execute(),
    ])

    const attachments = await this.db
      .selectFrom('attachments')
      .select(['attachment_id', 'kind', 'mime_type', 'original_filename', 'byte_size', 'checksum', 'storage_provider', 'status', 'width', 'height', 'duration_seconds', 'page_count', 'attached_at', 'created_at', 'updated_at'])
      .where('owner_account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .execute()

    const postDrafts = actorIds.length === 0 ? [] : await this.db
      .selectFrom('greenfield_post_drafts')
      .select(['draft_id', 'owner_actor_id', 'text', 'feed', 'audience', 'reply_permission', 'publish_to_atproto', 'state', 'published_post_id', 'created_at', 'updated_at'])
      .where('owner_actor_id', 'in', actorIds)
      .orderBy('updated_at', 'desc')
      .execute()

    const repositories = await this.db
      .selectFrom('greenfield_repositories')
      .select(['repository_id', 'name', 'head_hash', 'revision', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .execute()
    const repositoryIds = repositories.map(row => row.repository_id)
    const recordRows = repositoryIds.length === 0 ? [] : await this.db
      .selectFrom('greenfield_records')
      .select(['record_id', 'repository_id', 'collection', 'schema_id', 'schema_version', 'visibility', 'revision', 'created_at', 'updated_at', 'deleted_at'])
      .where('repository_id', 'in', repositoryIds)
      .orderBy('created_at', 'desc')
      .execute()

    const [creatorLedger, invoices, supportCases, securityEvents] = await Promise.all([
      this.db
        .selectFrom('greenfield_creator_ledger_entries')
        .select(['entry_id', 'entry_kind', 'amount_minor', 'currency', 'description', 'source', 'source_reference', 'occurred_at', 'created_at'])
        .where('account_id', '=', accountId)
        .orderBy('occurred_at', 'desc')
        .execute(),
      this.db
        .selectFrom('greenfield_commerce_invoices')
        .select(['invoice_id', 'invoice_number', 'state', 'description', 'total_minor', 'currency', 'provider', 'issued_at', 'paid_at', 'created_at'])
        .where('account_id', '=', accountId)
        .orderBy('issued_at', 'desc')
        .execute(),
      this.db
        .selectFrom('greenfield_support_cases')
        .select(['case_id', 'reference', 'category', 'subject', 'message', 'state', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('greenfield_security_events')
        .select(['event_id', 'session_id', 'event_type', 'method_type', 'severity', 'created_at'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .execute(),
    ])

    // Finance bookkeeping (migration 180). Share token hashes and
    // idempotency material are never exported; receipts are attachment
    // ids only (the attachments section carries their metadata).
    const [financeSettings, financeEntries, financeInvoices, financePayments] = await Promise.all([
      this.db.selectFrom('greenfield_finance_settings')
        .select(['default_currency', 'business_name', 'business_email', 'business_address', 'tax_id', 'invoice_prefix', 'next_invoice_number', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId).executeTakeFirst(),
      this.db.selectFrom('greenfield_finance_entries')
        .select(['entry_id', 'kind', 'amount_minor', 'currency', 'occurred_on', 'title', 'counterparty', 'category', 'note', 'receipt_attachment_id', 'version', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId).where('deleted_at', 'is', null)
        .orderBy('occurred_on', 'desc').execute(),
      this.db.selectFrom('greenfield_finance_invoices')
        .select(['invoice_id', 'state', 'invoice_number', 'currency', 'client_name', 'client_email', 'client_address', 'issue_date', 'due_date', 'tax_rate_bps', 'discount_minor', 'notes', 'internal_note', 'issuer_json', 'sent_at', 'voided_at', 'version', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId).where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_finance_invoice_payments')
        .select(['payment_id', 'invoice_id', 'amount_minor', 'paid_on', 'method', 'reference', 'voided_at', 'created_at'])
        .where('account_id', '=', accountId).orderBy('created_at', 'desc').execute(),
    ])
    const financeInvoiceIds = financeInvoices.map(row => row.invoice_id)
    const financeLines = financeInvoiceIds.length === 0 ? [] : await this.db
      .selectFrom('greenfield_finance_invoice_lines')
      .select(['line_id', 'invoice_id', 'sort_order', 'description', 'quantity_thousandths', 'unit_price_minor'])
      .where('invoice_id', 'in', financeInvoiceIds).orderBy('sort_order', 'asc').execute()

    const [nodusConsent, nodusSnapshots] = await Promise.all([
      this.db
        .selectFrom('greenfield_nodus_backup_consents')
        .select(['key_version', 'enabled_at', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId)
        .executeTakeFirst(),
      this.db
        .selectFrom('greenfield_nodus_backup_snapshots')
        .select(['snapshot_id', 'kind', 'client_id', 'key_version', 'ciphertext_sha256', 'byte_size', 'client_updated_at', 'version', 'created_at', 'updated_at'])
        .where('account_id', '=', accountId)
        .orderBy('created_at', 'desc')
        .execute(),
    ])

    // Handle watchlist (migration 181): private intent data, exported
    // to its owner like everything else here; deletion is the FK cascade.
    const handleWatchlist = await this.db
      .selectFrom('greenfield_handle_watchlist')
      .select(['handle', 'created_at'])
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'asc')
      .execute()

    // Topic rests (provisional migration 188): private, account-scoped,
    // and read exactly as stored -- this export is read-only, so an
    // expired rest not yet pruned on a quiet read is reported, not
    // silently dropped or deleted here. Both sections go through take()
    // below, so a capped section is reported, never silently cut.
    const topicRests = await this.db
      .selectFrom('greenfield_topic_rests')
      .select(['tag', 'rests_until', 'created_at', 'updated_at'])
      .where('account_id', '=', accountId)
      .orderBy('created_at', 'asc')
      .execute()

    const counts: Record<string, number> = {
      handles: handles.length,
      profiles: profiles.length,
      posts: posts.length,
      comments: comments.length,
      likes: likes.length,
      reactions: reactions.length,
      reposts: reposts.length,
      postSaves: postSaves.length,
      mentionsReceived: mentionsReceived.length,
      following: followingRows.length,
      followers: followerRows.length,
      conversations: conversations.length,
      messages: messages.length,
      savedCollections: savedCollections.length,
      installations: installationRows.length,
      attachments: attachments.length,
      postDrafts: postDrafts.length,
      records: recordRows.length,
      creatorLedger: creatorLedger.length,
      financeEntries: financeEntries.length,
      financeInvoices: financeInvoices.length,
      invoices: invoices.length,
      supportCases: supportCases.length,
      securityEvents: securityEvents.length,
      nodusSnapshots: nodusSnapshots.length,
      handleWatchlist: handleWatchlist.length,
      topicRests: topicRests.length,
      authorContentQuiet: authorContentQuiet.length,
    }

    const payload = {
      format: 'modula.account-export.v1' as const,
      exportedAt: now.toISOString(),
      accountId,
      account: {
        accountId: account.account_id,
        primaryHandle: account.primary_handle,
        status: account.status,
        createdAt: iso(account.created_at),
        updatedAt: iso(account.updated_at),
        handles: handles.map(row => ({handle: row.handle, status: row.status, createdAt: iso(row.created_at)})),
        emailIdentities: emailIdentities.map(row => ({identifier: row.identifier, verifiedAt: iso(row.verified_at), createdAt: iso(row.created_at)})),
        authenticationMethods: authenticationMethods.map(row => ({
          methodId: row.method_id,
          methodType: row.method_type,
          displayLabel: row.display_label,
          state: row.state,
          strength: row.strength,
          verifiedAt: iso(row.verified_at),
          lastUsedAt: iso(row.last_used_at),
          createdAt: iso(row.created_at),
          revokedAt: iso(row.revoked_at),
        })),
        sessions: sessions.map(row => ({
          sessionId: row.session_id,
          status: row.status,
          familyId: row.family_id,
          createdAt: iso(row.created_at),
          expiresAt: iso(row.expires_at),
          revokedAt: iso(row.revoked_at),
          lastSeenAt: iso(row.last_seen_at),
          clientName: row.client_name,
          platform: row.platform,
          authenticationStrength: row.authentication_strength,
          authenticationMethodId: row.authentication_method_id,
        })),
      },
      actors: actors.map(row => ({actorId: row.id, kind: row.kind, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at)})),
      profiles: (await take(profiles, 'profiles')).map(row => this.profileToJson(row)),
      profileLinks: profileLinks.map(row => ({
        id: row.id,
        profileId: row.profile_id,
        label: row.label,
        url: row.url,
        domain: row.domain,
        visibility: row.visibility,
        sortOrder: row.sort_order,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      posts: (await take(posts, 'posts')).map(row => ({
        id: row.id,
        authorActorId: row.author_actor_id,
        kind: row.kind,
        text: row.text,
        feed: row.feed,
        audience: row.audience,
        replyPermission: row.reply_permission,
        linkDomain: row.link_domain,
        linkTitle: row.link_title,
        linkDescription: row.link_description,
        linkImage: row.link_image,
        moduleName: row.module_name,
        moduleActionLabel: row.module_action_label,
        moduleStatus: row.module_status,
        glowColour: row.glow_colour,
        likeCount: row.like_count,
        reactionCount: row.reaction_count,
        quoteCount: row.quote_count,
        replyCount: row.reply_count,
        repostCount: row.repost_count,
        communityId: row.community_id,
        communityModerationState: row.community_moderation_state,
        communityFeaturedAt: iso(row.community_featured_at),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      postMedia: postMedia.map(row => ({
        id: row.id,
        postId: row.post_id,
        kind: row.kind,
        url: row.url,
        title: row.title,
        colour: row.colour,
        aspectRatio: row.aspect_ratio,
        altText: row.alt_text,
        sortOrder: row.sort_order,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      postContent: postContent.map(row => ({
        contentId: row.content_id,
        postId: row.post_id,
        contentType: row.content_type,
        attachmentId: row.attachment_id,
        sortOrder: row.sort_order,
        caption: row.caption,
        createdAt: iso(row.created_at),
      })),
      comments: (await take(comments, 'comments')).map(row => ({
        commentId: row.comment_id,
        postId: row.post_id,
        authorActorId: row.author_actor_id,
        parentCommentId: row.parent_comment_id,
        rootCommentId: row.root_comment_id,
        text: row.text,
        depth: row.depth,
        replyCount: row.reply_count,
        version: row.version,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
        deletionKind: row.deletion_kind,
        pinnedAt: iso(row.pinned_at),
        quotedCommentId: row.quoted_comment_id,
      })),
      likes: likes.map(row => ({id: row.id, actorId: row.actor_id, postId: row.post_id, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), deletedAt: iso(row.deleted_at)})),
      reactions: reactions.map(row => ({reactionId: row.reaction_id, actorId: row.actor_id, postId: row.post_id, reactionType: row.reaction_type, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at)})),
      reposts: reposts.map(row => ({id: row.id, actorId: row.actor_id, postId: row.post_id, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), deletedAt: iso(row.deleted_at)})),
      postSaves: postSaves.map(row => ({id: row.id, actorId: row.actor_id, postId: row.post_id, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), deletedAt: iso(row.deleted_at)})),
      mentionsReceived: mentionsReceived.map(row => ({
        mentionId: row.mention_id,
        sourceType: row.source_type,
        sourceId: row.source_id,
        mentionedActorId: row.mentioned_actor_id,
        handleAtMention: row.handle_at_mention,
        createdAt: iso(row.created_at),
      })),
      following: followingRows.map(row => ({
        id: row.id,
        followerActorId: row.follower_actor_id,
        followedActorId: row.followed_actor_id,
        followedHandle: handleByActorId.get(row.followed_actor_id) ?? null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      followers: followerRows.map(row => ({
        id: row.id,
        followerActorId: row.follower_actor_id,
        followerHandle: handleByActorId.get(row.follower_actor_id) ?? null,
        followedActorId: row.followed_actor_id,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      followRequests: followRequests.map(row => ({
        requestId: row.request_id,
        requesterActorId: row.requester_actor_id,
        requesterHandle: handleByActorId.get(row.requester_actor_id) ?? null,
        targetActorId: row.target_actor_id,
        targetHandle: handleByActorId.get(row.target_actor_id) ?? null,
        status: row.status,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        resolvedAt: iso(row.resolved_at),
      })),
      // Only the exporter's own decision: an export must not become the
      // way to learn who declined an introduction.
      introductions: introductionRows.map(row => ({
        id: row.id,
        introducerHandle: handleByActorId.get(row.introducer_actor_id) ?? null,
        partyHandles: [handleByActorId.get(row.party_a_actor_id) ?? null, handleByActorId.get(row.party_b_actor_id) ?? null],
        note: row.note,
        state: row.state,
        yourDecision: actorIds.includes(row.party_a_actor_id) ? row.party_a_decision
          : actorIds.includes(row.party_b_actor_id) ? row.party_b_decision : null,
        expiresAt: iso(row.expires_at),
        resolvedAt: iso(row.resolved_at),
        createdAt: iso(row.created_at),
      })),
      blocks: blocks.map(row => ({
        id: row.id,
        blockerActorId: row.blocker_actor_id,
        blockedActorId: row.blocked_actor_id,
        blockedHandle: handleByActorId.get(row.blocked_actor_id) ?? null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      mutes: mutes.map(row => ({
        id: row.id,
        muterActorId: row.muter_actor_id,
        mutedActorId: row.muted_actor_id,
        mutedHandle: handleByActorId.get(row.muted_actor_id) ?? null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      conversations: conversations.map(row => ({
        conversationId: row.conversation_id,
        kind: row.kind,
        subject: row.subject,
        title: row.title,
        description: row.description,
        createdByActorId: row.created_by_actor_id,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        lastMessageAt: iso(row.last_message_at),
        disappearingTtlSeconds: row.disappearing_ttl_seconds,
      })),
      conversationMemberships: conversationMemberships.map(row => ({
        conversationId: row.conversation_id,
        actorId: row.actor_id,
        state: row.state,
        lastReadAt: iso(row.last_read_at),
        joinedAt: iso(row.joined_at),
        updatedAt: iso(row.updated_at),
        mutedUntil: iso(row.muted_until),
        archivedAt: iso(row.archived_at),
        role: row.role,
        notifyLevel: row.notify_level,
        inmailFolder: row.inmail_folder,
        inmailCategory: row.inmail_category,
        inmailImportant: row.inmail_important,
        inmailTrashedAt: iso(row.inmail_trashed_at),
      })),
      messages: (await take(messages, 'messages')).map(row => ({
        messageId: row.message_id,
        conversationId: row.conversation_id,
        senderActorId: row.sender_actor_id,
        senderMailAddress: row.sender_mail_address,
        messageKind: row.message_kind,
        replyToMessageId: row.reply_to_message_id,
        createdAt: iso(row.created_at),
        editedAt: iso(row.edited_at),
        deletedAt: iso(row.deleted_at),
      })),
      savedMessages: savedMessages.map(row => ({actorId: row.actor_id, messageId: row.message_id, conversationId: row.conversation_id, savedAt: iso(row.saved_at)})),
      messagePins: messagePins.map(row => ({conversationId: row.conversation_id, messageId: row.message_id, pinnedByActorId: row.pinned_by_actor_id, pinnedAt: iso(row.pinned_at)})),
      savedSearches: savedSearches.map(row => ({
        savedSearchId: row.saved_search_id,
        accountId: row.account_id,
        name: row.name,
        query: row.query,
        filters: row.filters,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      savedCollections: savedCollections.map(row => ({
        collectionId: row.collection_id,
        ownerActorId: row.owner_actor_id,
        name: row.name,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      savedCollectionItems: savedCollectionItems.map(row => ({
        itemId: row.item_id,
        collectionId: row.collection_id,
        saveId: row.save_id,
        position: row.position,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      installations: installationRows.map(row => ({
        installationId: row.installation_id,
        moduleId: resolveCanonicalModuleId(row.module_id),
        installedVersion: row.version,
        status: row.status,
        updatePolicy: row.update_policy,
        releaseChannel: row.release_channel,
        lockedVersion: row.locked_version,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      moduleInstallationSettings: moduleInstallationSettings.map(row => ({
        settingsId: row.settings_id,
        installationId: row.installation_id,
        moduleId: row.module_id,
        scope: row.scope,
        schemaVersion: row.schema_version,
        values: row.values,
        version: row.version,
        updatedBy: row.updated_by,
        updatedAt: iso(row.updated_at),
      })),
      defaultProviders: defaultProviders.map(row => ({
        capabilityRole: row.capability_role,
        providerProductId: row.provider_product_id,
        providerInstallationId: row.provider_installation_id,
        selectedByAccountId: row.selected_by_account_id,
        selectedAt: iso(row.selected_at),
        updatedAt: iso(row.updated_at),
      })),
      moliboo,
      molibooData,
      appPreferences: appPreferences
        ? {preferences: appPreferences.preferences, version: appPreferences.version, updatedAt: iso(appPreferences.updated_at)}
        : null,
      notificationPreferences: notificationPreferences.map(row => this.datesToIso(row)),
      pushNotificationPreferences: pushNotificationPreferences.map(row => this.datesToIso(row)),
      callSettings: callSettings.map(row => ({
        actorId: row.actor_id,
        incomingCalls: row.incoming_calls,
        allowVideo: row.allow_video,
        relayOnly: row.relay_only,
        version: row.version,
        updatedAt: iso(row.updated_at),
      })),
      kaizenSettings: kaizenSettings
        ? {
            frictionSharing: kaizenSettings.friction_sharing,
            serverMemorySync: kaizenSettings.server_memory_sync,
            datasetSharing: kaizenSettings.dataset_sharing,
            createdAt: iso(kaizenSettings.created_at),
            updatedAt: iso(kaizenSettings.updated_at),
          }
        : null,
      atprotoPreferences: atprotoPreferences.map(row => ({
        id: row.id,
        actorId: row.actor_id,
        enabled: row.enabled,
        defaultMode: row.default_mode,
        publishProfileExtension: row.publish_profile_extension,
        publishModuleMetadata: row.publish_module_metadata,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      attachments: (await take(attachments, 'attachments')).map(row => ({
        attachmentId: row.attachment_id,
        kind: row.kind,
        mimeType: row.mime_type,
        originalFilename: row.original_filename,
        byteSize: String(row.byte_size),
        checksum: row.checksum,
        storageProvider: row.storage_provider,
        status: row.status,
        width: row.width,
        height: row.height,
        durationSeconds: row.duration_seconds,
        pageCount: row.page_count,
        attachedAt: iso(row.attached_at),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      postDrafts: postDrafts.map(row => ({
        draftId: row.draft_id,
        ownerActorId: row.owner_actor_id,
        text: row.text,
        feed: row.feed,
        audience: row.audience,
        replyPermission: row.reply_permission,
        publishToAtproto: row.publish_to_atproto,
        state: row.state,
        publishedPostId: row.published_post_id,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      repositories: repositories.map(row => ({
        repositoryId: row.repository_id,
        name: row.name,
        headHash: row.head_hash,
        revision: row.revision,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      records: (await take(recordRows, 'records')).map(row => ({
        recordId: row.record_id,
        repositoryId: row.repository_id,
        collection: row.collection,
        schemaId: row.schema_id,
        schemaVersion: row.schema_version,
        visibility: row.visibility,
        revision: row.revision,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        deletedAt: iso(row.deleted_at),
      })),
      creatorLedger: creatorLedger.map(row => ({
        entryId: row.entry_id,
        entryKind: row.entry_kind,
        amountMinor: String(row.amount_minor),
        currency: row.currency,
        description: row.description,
        source: row.source,
        sourceReference: row.source_reference,
        occurredAt: iso(row.occurred_at),
        createdAt: iso(row.created_at),
      })),
      invoices: invoices.map(row => ({
        invoiceId: row.invoice_id,
        invoiceNumber: row.invoice_number,
        state: row.state,
        description: row.description,
        totalMinor: String(row.total_minor),
        currency: row.currency,
        provider: row.provider,
        issuedAt: iso(row.issued_at),
        paidAt: iso(row.paid_at),
        createdAt: iso(row.created_at),
      })),
      finance: {
        settings: financeSettings ? {
          defaultCurrency: financeSettings.default_currency,
          businessName: financeSettings.business_name,
          businessEmail: financeSettings.business_email,
          businessAddress: financeSettings.business_address,
          taxId: financeSettings.tax_id,
          invoicePrefix: financeSettings.invoice_prefix,
          nextInvoiceNumber: financeSettings.next_invoice_number,
          createdAt: iso(financeSettings.created_at),
          updatedAt: iso(financeSettings.updated_at),
        } : null,
        entries: (await take(financeEntries, 'financeEntries')).map(row => ({
          entryId: row.entry_id, kind: row.kind, amountMinor: String(row.amount_minor),
          currency: row.currency, occurredOn: dateOnly(row.occurred_on), title: row.title,
          counterparty: row.counterparty, category: row.category, note: row.note,
          receiptAttachmentId: row.receipt_attachment_id, version: row.version,
          createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
        })),
        invoices: (await take(financeInvoices, 'financeInvoices')).map(row => ({
          invoiceId: row.invoice_id, state: row.state, number: row.invoice_number,
          currency: row.currency, clientName: row.client_name, clientEmail: row.client_email,
          clientAddress: row.client_address, issueDate: dateOnly(row.issue_date),
          dueDate: dateOnly(row.due_date), taxRateBps: row.tax_rate_bps,
          discountMinor: String(row.discount_minor), notes: row.notes,
          internalNote: row.internal_note, issuer: row.issuer_json,
          sentAt: iso(row.sent_at), voidedAt: iso(row.voided_at), version: row.version,
          createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
        })),
        invoiceLines: (await take(financeLines, 'financeInvoiceLines')).map(row => ({
          lineId: row.line_id, invoiceId: row.invoice_id, sortOrder: row.sort_order,
          description: row.description, quantityThousandths: row.quantity_thousandths,
          unitPriceMinor: String(row.unit_price_minor),
        })),
        invoicePayments: (await take(financePayments, 'financeInvoicePayments')).map(row => ({
          paymentId: row.payment_id, invoiceId: row.invoice_id,
          amountMinor: String(row.amount_minor), paidOn: dateOnly(row.paid_on),
          method: row.method, reference: row.reference,
          voidedAt: iso(row.voided_at), createdAt: iso(row.created_at),
        })),
      },
      supportCases: supportCases.map(row => ({
        caseId: row.case_id,
        reference: row.reference,
        category: row.category,
        subject: row.subject,
        message: row.message,
        state: row.state,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      securityEvents: securityEvents.map(row => ({
        eventId: row.event_id,
        sessionId: row.session_id,
        eventType: row.event_type,
        methodType: row.method_type,
        severity: row.severity,
        createdAt: iso(row.created_at),
      })),
      nodusBackup: {
        consent: nodusConsent
          ? {
              keyVersion: nodusConsent.key_version,
              enabledAt: iso(nodusConsent.enabled_at),
              createdAt: iso(nodusConsent.created_at),
              updatedAt: iso(nodusConsent.updated_at),
            }
          : null,
        snapshots: nodusSnapshots.map(row => ({
          snapshotId: row.snapshot_id,
          kind: row.kind,
          clientId: row.client_id,
          keyVersion: row.key_version,
          ciphertextSha256: row.ciphertext_sha256,
          byteSize: row.byte_size,
          clientUpdatedAt: iso(row.client_updated_at),
          version: row.version,
          createdAt: iso(row.created_at),
          updatedAt: iso(row.updated_at),
        })),
      },
      handleWatchlist: handleWatchlist.map(row => ({handle: row.handle, addedAt: iso(row.created_at)})),
      topicRests: (await take(topicRests, 'topicRests')).map(row => ({
        tag: row.tag,
        restsUntil: iso(row.rests_until),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
      authorContentQuiet: (await take(authorContentQuiet, 'authorContentQuiet')).map(row => ({
        viewerActorId: row.viewer_actor_id,
        authorActorId: row.author_actor_id,
        authorHandle: handleByActorId.get(row.author_actor_id) ?? null,
        contentType: row.content_type,
        createdAt: iso(row.created_at),
      })),
      counts,
      truncated,
    }
    // Built from the payload itself, so the manifest can never describe
    // a different document from the one returned (find 113).
    return {...payload, manifest: buildAccountExportManifest(payload)}
  }

  private profileToJson(row: {
    id: string
    actor_id: string
    handle: string
    display_name: string
    kind: string
    bio: string
    avatar_url: string | null
    cover_url: string | null
    cover_colour: string | null
    pronouns: string | null
    location_label: string | null
    location_visibility: string | null
    website_label: string | null
    website_url: string | null
    website_domain: string | null
    website_visibility: string | null
    focus_status_id: string
    focus_status_label: string
    focus_status_message: string
    focus_status_updated_at: Date
    visibility: string
    module_count: number
    featured_module_ids: string[]
    identity_claims: unknown
    joined_at: Date
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }): Record<string, unknown> {
    return {
      id: row.id,
      actorId: row.actor_id,
      handle: row.handle,
      displayName: row.display_name,
      kind: row.kind,
      bio: row.bio,
      avatarUrl: row.avatar_url,
      coverUrl: row.cover_url,
      coverColour: row.cover_colour,
      pronouns: row.pronouns,
      locationLabel: row.location_label,
      locationVisibility: row.location_visibility,
      websiteLabel: row.website_label,
      websiteUrl: row.website_url,
      websiteDomain: row.website_domain,
      websiteVisibility: row.website_visibility,
      focusStatusId: row.focus_status_id,
      focusStatusLabel: row.focus_status_label,
      focusStatusMessage: row.focus_status_message,
      focusStatusUpdatedAt: iso(row.focus_status_updated_at),
      visibility: row.visibility,
      moduleCount: row.module_count,
      featuredModuleIds: row.featured_module_ids,
      identityClaims: row.identity_claims,
      joinedAt: iso(row.joined_at),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      deletedAt: iso(row.deleted_at),
    }
  }

  private datesToIso(row: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row)) {
      out[key] = value instanceof Date ? value.toISOString() : value
    }
    return out
  }

  /**
   * I1 inventory read for the export: stacks, instances, grants, the
   * append-only ledger, entitlements and private name history. Plain
   * selects scoped to the account; the ledger carries no names by design
   * and the history is the owner's own.
   */
  private async readMolibooInventory(accountId: string): Promise<Record<string, unknown>> {
    const [stacks, instances, grants, ledger, entitlements, nameHistory] = await Promise.all([
      this.db.selectFrom('greenfield_moliboo_inventory_stacks').selectAll()
        .where('account_id', '=', accountId).orderBy('item_id', 'asc').execute(),
      this.db.selectFrom('greenfield_moliboo_inventory_instances').selectAll()
        .where('account_id', '=', accountId).orderBy('acquired_at', 'desc').execute(),
      this.db.selectFrom('greenfield_moliboo_inventory_grants').selectAll()
        .where('account_id', '=', accountId).orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_moliboo_inventory_ledger').selectAll()
        .where('account_id', '=', accountId).orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_moliboo_inventory_entitlements').selectAll()
        .where('account_id', '=', accountId).orderBy('entitlement_key', 'asc').execute(),
      this.db.selectFrom('greenfield_moliboo_name_history').selectAll()
        .where('account_id', '=', accountId).orderBy('created_at', 'asc').execute(),
    ])
    return {
      inventory: {
        stacks: stacks.map(row => ({
          itemId: row.item_id, bound: row.bound, quantity: row.quantity,
          createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
        })),
        instances: instances.map(row => ({
          inventoryInstanceId: row.inventory_instance_id, itemId: row.item_id, bound: row.bound,
          enhancementLevel: row.enhancement_level, provenance: row.provenance,
          acquiredAt: iso(row.acquired_at), consumedAt: iso(row.consumed_at), revokedAt: iso(row.revoked_at),
        })),
        grants: grants.map(row => ({
          grantId: row.grant_id, itemId: row.item_id, quantity: row.quantity, bound: row.bound,
          source: row.source, sourceRef: row.source_ref, createdAt: iso(row.created_at),
        })),
        ledger: ledger.map(row => ({
          ledgerId: row.ledger_id, itemId: row.item_id, entryType: row.entry_type,
          effectKind: row.effect_kind, quantityDelta: row.quantity_delta, bound: row.bound,
          inventoryInstanceId: row.inventory_instance_id, undoesLedgerId: row.undoes_ledger_id,
          undoUntil: iso(row.undo_until), createdAt: iso(row.created_at),
        })),
        entitlements: entitlements.map(row => ({
          entitlementKey: row.entitlement_key, version: row.version, sourceItemId: row.source_item_id,
          grantedAt: iso(row.granted_at), expiresAt: iso(row.expires_at), revokedAt: iso(row.revoked_at),
        })),
      },
      nameHistory: nameHistory.map(row => ({
        historyId: row.history_id, kind: row.kind, previousName: row.previous_name,
        newName: row.new_name, createdAt: iso(row.created_at),
      })),
    }
  }
}
