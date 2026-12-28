import {createHash, randomUUID} from 'node:crypto'
import {sql, type Transaction} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {AuditRepository} from '../audit/repository.js'

const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

/**
 * P14 end-to-end encrypted DMs (design P14-E2E-DESIGN.md).
 *
 * The server is a key server (section 5.3) and an opaque relay (section 6):
 * it stores public key material and ciphertext only. No method in this
 * service accepts, derives, logs or returns plaintext message content or
 * any private key material. The single exception is the section 10.2
 * disclosure store, which holds only content a reporter voluntarily
 * decrypted on their own device and chose to send to moderation.
 */

export const E2EE_CONTENT_TYPES = ['message', 'reaction', 'receipt', 'edit', 'delete', 'screenshot-alert', 'timer-change'] as const
export type E2eeContentType = (typeof E2EE_CONTENT_TYPES)[number]

export const E2EE_DISAPPEARING_SECONDS = [300, 3600, 86400, 604800] as const
/** Section 8: edits are allowed for one hour, at most five per message. */
export const E2EE_EDIT_WINDOW_MS = 60 * 60 * 1000
export const E2EE_EDIT_MAX = 5
/** Section 5.3: warn the client to top up one-time prekeys below this count. */
export const E2EE_OPK_LOW_STOCK = 20
/** Encrypted media blobs ride the opaque octet-stream attachment kind. */
export const E2EE_MEDIA_MAX_ATTACHMENTS = 4
export const E2EE_MEDIA_MAX_BLOB_BYTES = 50 * 1024 * 1024
/** Durable audit action per encryption mode a chat is switched to. */
export const E2EE_ENCRYPTION_EVENT_ACTIONS = {
  e2ee: 'conversation.encryption-enabled',
  plaintext: 'conversation.encryption-disabled',
} as const

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type E2eeAttachmentBinding = {v: 1; conversationId: string; envelopeId: string; position: number}

/**
 * Strict read of the JSONB envelope binding stored on a blob row.
 *
 * Deliberate debt, recorded plainly: the right shape is a dedicated
 * e2ee envelope-attachments table with foreign keys. This slice adds no
 * migration because the migration tip is fenced and draft work already
 * claims provisional numbers, so the binding lives in attachments.metadata
 * instead. It is safe to trust only because upload metadata is rebuilt
 * server-side from a numeric allowlist (clientMetadata), so a client can
 * never forge an e2eeAttachment key, and every reader here re-validates
 * the shape and the live envelope, membership and blocks. When the tip
 * unfences, move this to a table and backfill from this key.
 */
export function e2eeAttachmentBinding(metadata: unknown): E2eeAttachmentBinding | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const raw = (metadata as Record<string, unknown>).e2eeAttachment
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const binding = raw as Record<string, unknown>
  if (binding.v !== 1) return null
  if (typeof binding.conversationId !== 'string' || !UUID_RE.test(binding.conversationId)) return null
  if (typeof binding.envelopeId !== 'string' || !UUID_RE.test(binding.envelopeId)) return null
  if (!Number.isInteger(binding.position) || (binding.position as number) < 0 || (binding.position as number) >= E2EE_MEDIA_MAX_ATTACHMENTS) return null
  return {v: 1, conversationId: binding.conversationId, envelopeId: binding.envelopeId, position: binding.position as number}
}

function parseAttachmentIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > E2EE_MEDIA_MAX_ATTACHMENTS) fail('VALIDATION_FAILED', 'Invalid attachmentIds')
  const ids = (raw as unknown[]).map(item => {
    if (typeof item !== 'string' || !UUID_RE.test(item)) fail('VALIDATION_FAILED', 'Invalid attachmentIds')
    return (item as string).toLowerCase()
  })
  if (new Set(ids).size !== ids.length) fail('VALIDATION_FAILED', 'Duplicate attachment')
  return ids
}

function parseClientEnvelopeId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) fail('VALIDATION_FAILED', 'Invalid clientEnvelopeId')
  return raw.toLowerCase()
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

function isBase64(value: unknown, minBytes: number, maxBytes: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length >= minBytes && bytes.length <= maxBytes
}

/** Public keys are fixed-size Curve25519 / ML-KEM material encoded base64. */
function publicKey(value: unknown, field: string): string {
  if (!isBase64(value, 16, 2048)) fail('VALIDATION_FAILED', `Invalid ${field}`)
  return value as string
}

export const ML_KEM_1024_PUBLIC_KEY_BYTES = 1568
export const KEM_SIGNATURE_BYTES = 64

function isBase64Exact(value: unknown, bytes: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) return false
  return Buffer.from(value, 'base64').length === bytes
}

export type KemPrekey = {keyId: number; publicKey: string; signature: string}

/**
 * PQXDH S1 (design section 3.2): a KEM prekey is the triple
 * (kemPublicKey, kemKeyId, kemSignature) or nothing. A partially supplied
 * triple is malformed and is never stored. Shape only: the server does not
 * verify the Ed25519 signature (same posture as the signed prekey today);
 * verification is the fetching client's job (design section 3.4).
 */
function kemPrekey(input: {kemPublicKey?: string | null; kemKeyId?: number | null; kemSignature?: string | null} | null | undefined): KemPrekey | null {
  const hasPublic = input?.kemPublicKey !== undefined && input?.kemPublicKey !== null
  const hasId = input?.kemKeyId !== undefined && input?.kemKeyId !== null
  const hasSignature = input?.kemSignature !== undefined && input?.kemSignature !== null
  if (!hasPublic && !hasId && !hasSignature) return null
  if (!hasPublic || !hasId || !hasSignature) fail('VALIDATION_FAILED', 'Invalid kemPrekey: kemPublicKey, kemKeyId and kemSignature must be supplied together')
  if (!Number.isInteger(input!.kemKeyId) || (input!.kemKeyId as number) < 0 || (input!.kemKeyId as number) > 2_147_483_647) fail('VALIDATION_FAILED', 'Invalid kemKeyId')
  if (!isBase64Exact(input!.kemPublicKey, ML_KEM_1024_PUBLIC_KEY_BYTES)) fail('VALIDATION_FAILED', 'Invalid kemPublicKey')
  if (!isBase64Exact(input!.kemSignature, KEM_SIGNATURE_BYTES)) fail('VALIDATION_FAILED', 'Invalid kemSignature')
  return {keyId: input!.kemKeyId as number, publicKey: input!.kemPublicKey as string, signature: input!.kemSignature as string}
}

function boundedText(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) fail('VALIDATION_FAILED', `Invalid ${field}`)
  return value
}

export function identityFingerprint(identityKeyPublic: string): string {
  return createHash('sha256').update(Buffer.from(identityKeyPublic, 'base64')).digest('hex')
}

export type PrekeyBundleUpload = {
  deviceId: string
  identityKeyPublic: string
  identitySigningPublic: string
  signedPrekey: {keyId: number; publicKey: string; signature: string}
  oneTimePrekeys?: Array<{keyId: number; publicKey: string}>
  kemPublicKey?: string | null
  kemKeyId?: number | null
  kemSignature?: string | null
}

export class E2eeService {
  constructor(private readonly db: ModulaDb) {}

  async uploadBundle(actorId: string, input: PrekeyBundleUpload) {
    const deviceId = boundedText(input?.deviceId, 128, 'deviceId')
    const identityKeyPublic = publicKey(input?.identityKeyPublic, 'identityKeyPublic')
    const identitySigningPublic = publicKey(input?.identitySigningPublic, 'identitySigningPublic')
    const spk = input?.signedPrekey
    if (!spk || !Number.isInteger(spk.keyId) || spk.keyId < 0) fail('VALIDATION_FAILED', 'Invalid signedPrekey')
    const signedPrekeyPublic = publicKey(spk.publicKey, 'signedPrekey.publicKey')
    if (!isBase64(spk.signature, 32, 128)) fail('VALIDATION_FAILED', 'Invalid signedPrekey.signature')
    const kem = kemPrekey(input)
    const opks = input?.oneTimePrekeys ?? []
    if (!Array.isArray(opks) || opks.length > 200) fail('VALIDATION_FAILED', 'Invalid oneTimePrekeys')
    for (const opk of opks) {
      if (!opk || !Number.isInteger(opk.keyId) || opk.keyId < 0) fail('VALIDATION_FAILED', 'Invalid oneTimePrekeys')
      publicKey(opk.publicKey, 'oneTimePrekeys.publicKey')
    }
    const existing = await this.db
      .selectFrom('e2ee_device_keys')
      .select(['device_key_id', 'identity_key_public'])
      .where('actor_id', '=', actorId)
      .where('device_id', '=', deviceId)
      .executeTakeFirst()
    // A device keeps one identity key for its lifetime (section 5.4): a
    // different identity key for the same device is a fresh enrolment and
    // must use a new device id, so contacts see a key change, not a swap.
    if (existing && existing.identity_key_public !== identityKeyPublic) {
      fail('CONFLICT', 'Identity key for this device has already been registered')
    }
    const deviceKeyId = existing?.device_key_id ?? randomUUID()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('e2ee_device_keys')
        .values({
          device_key_id: deviceKeyId,
          actor_id: actorId,
          device_id: deviceId,
          identity_key_public: identityKeyPublic,
          identity_signing_public: identitySigningPublic,
          signed_prekey_id: spk.keyId,
          signed_prekey_public: signedPrekeyPublic,
          signed_prekey_signature: spk.signature,
          kem_public: kem?.publicKey ?? null,
          kem_key_id: kem?.keyId ?? null,
          kem_signature: kem?.signature ?? null,
          created_at: now,
          updated_at: now,
        })
        .onConflict(oc => oc.columns(['actor_id', 'device_id']).doUpdateSet({
          signed_prekey_id: spk.keyId,
          signed_prekey_public: signedPrekeyPublic,
          signed_prekey_signature: spk.signature,
          kem_public: kem?.publicKey ?? null,
          kem_key_id: kem?.keyId ?? null,
          kem_signature: kem?.signature ?? null,
          updated_at: now,
        }))
        .execute()
      for (const opk of opks) {
        await trx
          .insertInto('e2ee_one_time_prekeys')
          .values({device_key_id: deviceKeyId, key_id: opk.keyId, public_key: opk.publicKey, consumed_at: null, created_at: now})
          .onConflict(oc => oc.columns(['device_key_id', 'key_id']).doNothing())
          .execute()
      }
    })
    return {deviceId, deviceKeyId, oneTimePrekeysRemaining: await this.opkCount(actorId, deviceId)}
  }

  async rotate(actorId: string, input: {deviceId: string; signedPrekey?: PrekeyBundleUpload['signedPrekey']; oneTimePrekeys?: PrekeyBundleUpload['oneTimePrekeys']; kemPublicKey?: string | null; kemKeyId?: number | null; kemSignature?: string | null}) {
    const deviceId = boundedText(input?.deviceId, 128, 'deviceId')
    const row = await this.db
      .selectFrom('e2ee_device_keys')
      .selectAll()
      .where('actor_id', '=', actorId)
      .where('device_id', '=', deviceId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Device keys not found')
    // A pre-S1 row can hold a lone legacy kem_public with no id/signature.
    // That material was never usable (no shipped client reads it), so the
    // carry-forward treats an incomplete stored triple as no triple
    // instead of failing the whole rotation on a partial carry.
    const storedKem: KemPrekey | null =
      row.kem_public !== null && row.kem_key_id !== null && row.kem_signature !== null
        ? {keyId: row.kem_key_id, publicKey: row.kem_public, signature: row.kem_signature}
        : null
    return this.uploadBundle(actorId, {
      deviceId,
      identityKeyPublic: row.identity_key_public,
      identitySigningPublic: row.identity_signing_public,
      signedPrekey: input.signedPrekey ?? {keyId: row.signed_prekey_id, publicKey: row.signed_prekey_public, signature: row.signed_prekey_signature},
      oneTimePrekeys: input.oneTimePrekeys ?? [],
      // No KEM field supplied at all: carry the stored triple forward
      // whole. Any KEM field supplied: the new triple replaces the old
      // one, and uploadBundle validates that it is complete.
      kemPublicKey: input.kemPublicKey ?? (input.kemKeyId === undefined && input.kemSignature === undefined ? storedKem?.publicKey : undefined),
      kemKeyId: input.kemKeyId ?? (input.kemPublicKey === undefined && input.kemSignature === undefined ? storedKem?.keyId : undefined),
      kemSignature: input.kemSignature ?? (input.kemPublicKey === undefined && input.kemKeyId === undefined ? storedKem?.signature : undefined),
    })
  }

  async opkCount(actorId: string, deviceId?: string): Promise<number> {
    let query = this.db
      .selectFrom('e2ee_one_time_prekeys as p')
      .innerJoin('e2ee_device_keys as d', 'd.device_key_id', 'p.device_key_id')
      .select(eb => eb.fn.countAll<string>().as('count'))
      .where('d.actor_id', '=', actorId)
      .where('p.consumed_at', 'is', null)
    if (deviceId) query = query.where('d.device_id', '=', deviceId)
    const row = await query.executeTakeFirstOrThrow()
    return Number(row.count)
  }

  /**
   * Fetch public bundles for an actor (section 5.2/5.3).
   *
   * By default each device hands out (consumes) one one-time prekey, which
   * is what session establishment needs. Audit R3: a caller that only wants
   * to re-verify identity passes consumeOneTimePrekey: false and gets the
   * identity keys, signed prekey, fingerprint and remaining one-time-prekey
   * count WITHOUT consuming one, so cheap re-verification no longer drains
   * the pool. A non-consuming read never changes the count; a consuming
   * fetch decrements it by exactly one per device.
   */
  async fetchBundles(requesterActorId: string, targetActorId: string, options: {consumeOneTimePrekey?: boolean} = {}) {
    const consumeOneTimePrekey = options.consumeOneTimePrekey !== false
    const devices = await this.db
      .selectFrom('e2ee_device_keys')
      .selectAll()
      .where('actor_id', '=', targetActorId)
      .orderBy('created_at', 'asc')
      .execute()
    // Same 404 as before, distinct code. An unknown actor and a known
    // actor with no enrolled device deliberately get the identical
    // refusal: the key server is not an account-existence oracle.
    if (devices.length === 0) fail('E2EE_DEVICE_KEYS_NOT_FOUND', 'No device keys found for this user')
    const bundles = []
    for (const device of devices) {
      let oneTimePrekey: {keyId: number; publicKey: string} | null = null
      if (consumeOneTimePrekey && requesterActorId !== targetActorId) {
        oneTimePrekey = await this.db.transaction().execute(async trx => {
          const next = await trx
            .selectFrom('e2ee_one_time_prekeys')
            .select(['key_id', 'public_key'])
            .where('device_key_id', '=', device.device_key_id)
            .where('consumed_at', 'is', null)
            .orderBy('key_id', 'asc')
            .limit(1)
            .forUpdate()
            .skipLocked()
            .executeTakeFirst()
          if (!next) return null
          await trx
            .updateTable('e2ee_one_time_prekeys')
            .set({consumed_at: new Date()})
            .where('device_key_id', '=', device.device_key_id)
            .where('key_id', '=', next.key_id)
            .execute()
          return {keyId: next.key_id, publicKey: next.public_key}
        })
      }
      const remaining = await this.opkCount(targetActorId, device.device_id)
      bundles.push({
        deviceId: device.device_id,
        identityKeyPublic: device.identity_key_public,
        identitySigningPublic: device.identity_signing_public,
        identityFingerprint: identityFingerprint(device.identity_key_public),
        signedPrekey: {keyId: device.signed_prekey_id, publicKey: device.signed_prekey_public, signature: device.signed_prekey_signature},
        oneTimePrekey,
        kemPublicKey: device.kem_public,
        kemPrekey:
          device.kem_public !== null && device.kem_key_id !== null && device.kem_signature !== null
            ? {keyId: device.kem_key_id, publicKey: device.kem_public, signature: device.kem_signature}
            : null,
        oneTimePrekeysRemaining: remaining,
        oneTimePrekeysLow: remaining < E2EE_OPK_LOW_STOCK,
      })
    }
    return {actorId: targetActorId, devices: bundles}
  }

  async listDevices(actorId: string) {
    const rows = await this.db
      .selectFrom('e2ee_device_keys')
      .selectAll()
      .where('actor_id', '=', actorId)
      .orderBy('created_at', 'asc')
      .execute()
    return rows.map(row => ({
      deviceId: row.device_id,
      identityFingerprint: identityFingerprint(row.identity_key_public),
      firstSeenAt: row.created_at,
      lastSeenAt: row.updated_at,
    }))
  }

  private async directConversation(conversationId: string, actorId: string, db: ModulaDb | Transaction<Database> = this.db) {
    const conversation = await db
      .selectFrom('greenfield_conversations')
      .select(['conversation_id', 'kind', 'encryption'])
      .where('conversation_id', '=', conversationId)
      .executeTakeFirst()
    if (!conversation || conversation.kind !== 'direct') fail('NOT_FOUND', 'Conversation not found')
    const members = await db
      .selectFrom('greenfield_conversation_members')
      .select(['actor_id', 'state'])
      .where('conversation_id', '=', conversationId)
      .execute()
    const mine = members.find(m => m.actor_id === actorId)
    // Section 10.3: E2E is only available once a message request is accepted,
    // which is exactly the active membership state for both parties.
    if (!mine || mine.state !== 'active') fail('NOT_FOUND', 'Conversation not found')
    const others = members.filter(m => m.actor_id !== actorId)
    const other = others[0]
    if (others.length !== 1 || !other || other.state !== 'active') {
      fail('FORBIDDEN', 'End-to-end encryption requires an accepted direct conversation')
    }
    return {conversation, otherActorId: other!.actor_id}
  }

  /**
   * The per-chat encryption choice (Andrei, 2026-12-15: a user can switch
   * a chat between encrypted and standard). One explicit switch in both
   * directions, never a silent fallback:
   *
   * - Encrypted is only reachable once both participants can actually
   *   use it. While a chat is e2ee, plaintext writes are refused with
   *   CONVERSATION_ENCRYPTED, so switching while either party has no
   *   enrolled device would trap it: no bundle to encrypt to, plaintext
   *   refused. That is exactly what happened in production on
   *   2026-12-15. The caller is checked first, because that is the side
   *   the caller can fix by enrolling; the native client enrols before
   *   enabling, so in the real flow the recipient refusal surfaces.
   * - An enrolled device is a device-key row, nothing more. Upload
   *   already validates the identity, signing and signed-prekey material;
   *   one-time prekeys can legitimately be exhausted and a v1 device has
   *   no KEM prekey, so requiring either would refuse chats that work.
   * - Standard is always reachable by an explicit call from an active
   *   participant, keys or no keys, so a chat trapped before the guard is
   *   recoverable by switching it back. Nothing else ever switches a
   *   chat: missing keys, a failed bundle read or the e2ee flag going off
   *   never move the row.
   * - History is not rewritten either way. Envelopes and their encrypted
   *   blobs stay readable after a switch to standard (the envelope list
   *   never required the mode, and the blob gate no longer does), and
   *   plaintext rows from before stay plaintext after a switch to
   *   encrypted. Only new writes follow the current mode.
   * - Switching to the mode the chat is already in is the idempotent
   *   success enable always was, with changed: false and no event.
   *
   * Every real switch writes a durable audit event in the same
   * transaction as the row, so the other participant can always see who
   * switched the chat and when (listEncryptionEvents), connected or not.
   * Deliberate debt, recorded plainly: there is no in-thread system
   * message in the real schema (message_kind is text/voice/media, the
   * envelope content types are closed, and notification types have no
   * conversation kind) and the migration tip is fenced, so the event
   * lives in audit_events instead of a conversation_events table with a
   * foreign key and its own index. A fake text message was rejected: no
   * client could tell it from the participant typing the same words.
   * When the tip unfences, move these two actions to that table.
   *
   * Refusing an enable reveals nothing new about the other participant:
   * the bundle read already answers the same question for any signed-in
   * caller, and only an active participant reaches the check.
   */
  async enableForConversation(actorId: string, conversationId: string) {
    return this.switchEncryption(actorId, conversationId, 'e2ee')
  }

  /** Explicit switch back to standard chat. See enableForConversation. */
  async disableForConversation(actorId: string, conversationId: string) {
    return this.switchEncryption(actorId, conversationId, 'plaintext')
  }

  private async switchEncryption<T extends 'e2ee' | 'plaintext'>(actorId: string, conversationId: string, target: T) {
    // Authorise before taking any lock, so a non-participant who knows a
    // conversation id cannot lock its row, then re-validate under the
    // lock: membership, encryption state, both key checks, the flip and
    // its audit event are one transaction, so overlapping switches
    // serialise and an event can never exist without its switch.
    await this.directConversation(conversationId, actorId)
    return this.db.transaction().execute(async trx => {
      await trx
        .selectFrom('greenfield_conversations')
        .select('conversation_id')
        .where('conversation_id', '=', conversationId)
        .forUpdate()
        .executeTakeFirst()
      const {conversation, otherActorId} = await this.directConversation(conversationId, actorId, trx)
      if (conversation.encryption === target) return {conversationId, encryption: target, changed: false}
      if (target === 'e2ee') {
        const hasEnrolledDevice = async (id: string) => Boolean(await trx
          .selectFrom('e2ee_device_keys')
          .select('device_key_id')
          .where('actor_id', '=', id)
          .executeTakeFirst())
        if (!await hasEnrolledDevice(actorId)) {
          fail('E2EE_SENDER_KEYS_MISSING', 'Enrol this device before enabling end-to-end encryption')
        }
        if (!await hasEnrolledDevice(otherActorId)) {
          fail('E2EE_RECIPIENT_KEYS_MISSING', 'The other participant has not enrolled a device for end-to-end encryption yet')
        }
      }
      await trx
        .updateTable('greenfield_conversations')
        .set({encryption: target, updated_at: new Date()})
        .where('conversation_id', '=', conversationId)
        .execute()
      await new AuditRepository(trx).append(
        E2EE_ENCRYPTION_EVENT_ACTIONS[target],
        {from: conversation.encryption, to: target},
        {type: 'conversation', id: conversationId, actorId},
      )
      return {conversationId, encryption: target, changed: true}
    })
  }

  /**
   * The durable encryption history of one chat, for its participants
   * only: who switched it, to what, and when. Bounded to the latest 100
   * switches and keyed on the audit action, which carries the
   * (action, result, created_at) index. Switches made before this
   * shipped have no event and are not invented here.
   */
  async listEncryptionEvents(actorId: string, conversationId: string) {
    await this.directConversation(conversationId, actorId)
    const rows = await this.db
      .selectFrom('audit_events')
      .select(['id', 'action', 'actor_id', 'created_at'])
      .where('action', 'in', [E2EE_ENCRYPTION_EVENT_ACTIONS.e2ee, E2EE_ENCRYPTION_EVENT_ACTIONS.plaintext])
      .where('resource_type', '=', 'conversation')
      .where('resource_id', '=', conversationId)
      .where('result', '=', 'succeeded')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute()
    return {
      items: rows.reverse().map(row => ({
        eventId: row.id,
        conversationId,
        encryption: row.action === E2EE_ENCRYPTION_EVENT_ACTIONS.e2ee ? 'e2ee' as const : 'plaintext' as const,
        actorId: row.actor_id,
        at: row.created_at,
      })),
    }
  }

  async sendEnvelope(actorId: string, conversationId: string, input: {
    senderDeviceId: string
    contentType: E2eeContentType
    ciphertext: string
    ephemeralPublic?: string | null
    targetEnvelopeId?: string | null
    disappearingSeconds?: number | null
    /** Opaque encrypted blob ids, message envelopes only, at most four. */
    attachmentIds?: string[] | null
    /** Client-chosen envelope UUID; makes a retry of the same payload idempotent. */
    clientEnvelopeId?: string | null
  }, context: {accountId?: string} = {}) {
    try {
      return await this.sendEnvelopeOnce(actorId, conversationId, input, context)
    } catch (error: any) {
      // Sends with a clientEnvelopeId serialise on an advisory lock inside
      // the transaction (below), so this is only a backstop for an envelope
      // inserted by a path that does not take that lock: the loser hits the
      // primary key, then the idempotency read sees the winner and either
      // returns it or refuses a different payload with 409.
      if (input?.clientEnvelopeId && error?.code === '23505') {
        return this.sendEnvelopeOnce(actorId, conversationId, input, context)
      }
      throw error
    }
  }

  private async sendEnvelopeOnce(actorId: string, conversationId: string, input: {
    senderDeviceId: string
    contentType: E2eeContentType
    ciphertext: string
    ephemeralPublic?: string | null
    targetEnvelopeId?: string | null
    disappearingSeconds?: number | null
    attachmentIds?: string[] | null
    clientEnvelopeId?: string | null
  }, context: {accountId?: string}) {
    if (!E2EE_CONTENT_TYPES.includes(input?.contentType)) fail('VALIDATION_FAILED', 'Invalid contentType')
    // Ciphertext is opaque bytes (base64 on the wire). The relay validates
    // shape and size only; it never inspects content (section 6.1).
    if (!isBase64(input?.ciphertext, 1, 200_000)) fail('VALIDATION_FAILED', 'Invalid ciphertext')
    const senderDeviceId = boundedText(input?.senderDeviceId, 128, 'senderDeviceId')
    const disappearing = input.disappearingSeconds ?? null
    if (disappearing !== null && !(E2EE_DISAPPEARING_SECONDS as readonly number[]).includes(disappearing)) {
      fail('VALIDATION_FAILED', 'Invalid disappearingSeconds')
    }
    const targetEnvelopeId = input.targetEnvelopeId ?? null
    const attachmentIds = parseAttachmentIds(input.attachmentIds)
    // content_type is DB-CHECK-constrained (migration 165) and this slice
    // adds no migration, so there is no dedicated media content type yet:
    // blobs bind to an ordinary message envelope and the media descriptor
    // lives inside the ciphertext. See the PR body for the old-client risk
    // that a future migration should close with a real media type.
    if (attachmentIds.length > 0 && input.contentType !== 'message') {
      fail('VALIDATION_FAILED', 'attachmentIds are only for message envelopes')
    }
    if (attachmentIds.length > 0 && !context.accountId) fail('FORBIDDEN', 'Attachment unavailable')
    const clientEnvelopeId = parseClientEnvelopeId(input.clientEnvelopeId)

    // One transaction for the whole send: conversation and block checks,
    // the idempotency read, attachment validation, the envelope insert and
    // the blob claims. Any conflict rolls everything back, so an envelope
    // can never exist pointing at blobs it failed to claim, and a blob can
    // never be claimed by an envelope that does not exist.
    return this.db.transaction().execute(async trx => {
      const {conversation, otherActorId} = await this.directConversation(conversationId, actorId, trx)
      if (conversation.encryption !== 'e2ee') fail('FORBIDDEN', 'Conversation is not end-to-end encrypted')
      const blocked = await trx
        .selectFrom('blocks')
        .select('id')
        .where('deleted_at', 'is', null)
        .where(eb => eb.or([
          eb.and([eb('blocker_actor_id', '=', actorId), eb('blocked_actor_id', '=', otherActorId)]),
          eb.and([eb('blocker_actor_id', '=', otherActorId), eb('blocked_actor_id', '=', actorId)]),
        ]))
        .executeTakeFirst()
      if (blocked) fail('FORBIDDEN', 'Messages cannot be delivered to this conversation')

      if (clientEnvelopeId) {
        // Serialise every send carrying this id before the idempotency
        // read. Without this, two overlapping media retries both see no
        // envelope, the attachment row lock serialises them instead, and
        // the loser fails with Attachment is already used for a message
        // that was in fact delivered (review B1) -- it never reaches the
        // envelope primary key, so the 23505 retry above cannot save it.
        // Holding the advisory lock for the whole transaction means the
        // second send only reads once the first has committed or rolled
        // back, so an identical retry returns the winner (text or media)
        // and a different payload still gets its 409 from the comparison
        // below. The key is the id alone because the primary key is
        // global; conversation and block reads above take no locks, and
        // attachment rows are locked in id order below, so lock ordering
        // stays consistent.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'e2ee-envelope:' + clientEnvelopeId}, 0))`.execute(trx)
        // A deleted id stays deleted: a delayed retry must not recreate
        // an envelope its sender deleted for everyone. The tombstone and
        // the envelope delete commit together, but the reads below are
        // separate READ COMMITTED statements, so a delete committing
        // between them could leave neither visible to its own statement.
        // Re-checking the tombstone when no envelope was found closes
        // that window: an envelope read after the delete commits means
        // the tombstone committed with it is visible too.
        const readTombstone = () => trx
          .selectFrom('e2ee_tombstones')
          .select('envelope_id')
          .where('envelope_id', '=', clientEnvelopeId)
          .executeTakeFirst()
        if (await readTombstone()) fail('CONFLICT', 'clientEnvelopeId refers to a deleted envelope')
        const existing = await trx
          .selectFrom('e2ee_envelopes')
          .selectAll()
          .where('envelope_id', '=', clientEnvelopeId)
          .executeTakeFirst()
        if (!existing && await readTombstone()) fail('CONFLICT', 'clientEnvelopeId refers to a deleted envelope')
        if (existing) {
          const boundIds = await this.boundAttachmentIds(trx, clientEnvelopeId)
          const samePayload =
            existing.conversation_id === conversationId
            && existing.sender_actor_id === actorId
            && existing.recipient_actor_id === otherActorId
            && existing.sender_device_id === senderDeviceId
            && existing.content_type === input.contentType
            && existing.ciphertext === input.ciphertext
            && (existing.ephemeral_public ?? null) === (input.ephemeralPublic ?? null)
            && (existing.target_envelope_id ?? null) === targetEnvelopeId
            && (existing.disappearing_seconds ?? null) === disappearing
            && boundIds.length === attachmentIds.length
            && boundIds.every((id, index) => id === attachmentIds[index])
          if (!samePayload) fail('CONFLICT', 'clientEnvelopeId was already used for a different envelope')
          return mapEnvelope(existing)
        }
      }

      if (input.contentType === 'edit' || input.contentType === 'delete') {
        if (!targetEnvelopeId) fail('VALIDATION_FAILED', 'targetEnvelopeId is required')
        const target = await trx
          .selectFrom('e2ee_envelopes')
          .selectAll()
          .where('envelope_id', '=', targetEnvelopeId)
          .where('conversation_id', '=', conversationId)
          .executeTakeFirst()
        if (!target) fail('NOT_FOUND', 'Message not found')
        if (input.contentType === 'edit') {
          if (target.sender_actor_id !== actorId) fail('FORBIDDEN', 'Only the sender can edit a message')
          if (Date.now() - new Date(target.created_at).getTime() > E2EE_EDIT_WINDOW_MS) fail('FORBIDDEN', 'The edit window has closed')
          const edits = await trx
            .selectFrom('e2ee_envelopes')
            .select(eb => eb.fn.countAll<string>().as('count'))
            .where('target_envelope_id', '=', targetEnvelopeId)
            .where('content_type', '=', 'edit')
            .executeTakeFirstOrThrow()
          if (Number(edits.count) >= E2EE_EDIT_MAX) fail('FORBIDDEN', 'The edit limit for this message has been reached')
        }
        if (input.contentType === 'delete') {
          if (target.sender_actor_id !== actorId) fail('FORBIDDEN', 'Only the sender can delete a message for everyone')
          // Delete-for-everyone (section 8): drop the ciphertext now and keep
          // only a content-free tombstone so late devices stay consistent.
          // Bound blobs lose their envelope here, so the download gate
          // denies them at once; the worker sweep then deletes bytes and rows.
          await trx.deleteFrom('e2ee_envelopes').where('envelope_id', '=', targetEnvelopeId).execute()
          await trx
            .insertInto('e2ee_tombstones')
            .values({envelope_id: targetEnvelopeId, conversation_id: conversationId, deleted_by_actor_id: actorId, deleted_at: new Date()})
            .onConflict(oc => oc.column('envelope_id').doNothing())
            .execute()
        }
      }

      if (attachmentIds.length > 0) {
        const rows = await trx
          .selectFrom('attachments')
          .select(['attachment_id', 'owner_account_id', 'kind', 'mime_type', 'byte_size', 'status', 'attached_at'])
          .where('attachment_id', 'in', attachmentIds)
          .orderBy('attachment_id', 'asc')
          .forUpdate()
          .execute()
        for (const attachmentId of attachmentIds) {
          const row = rows.find(item => item.attachment_id === attachmentId)
          // Never reveal whether someone else's attachment id exists.
          if (!row || row.owner_account_id !== context.accountId) fail('NOT_FOUND', 'Attachment not found')
          if (row!.kind !== 'unknown' || row!.mime_type !== 'application/octet-stream') {
            fail('VALIDATION_FAILED', 'Encrypted media must be an opaque blob')
          }
          if (Number(row!.byte_size) > E2EE_MEDIA_MAX_BLOB_BYTES) fail('VALIDATION_FAILED', 'Encrypted media blob is too large')
          if (row!.status !== 'ready') fail('CONFLICT', 'Attachment is not ready')
          if (row!.attached_at) fail('CONFLICT', 'Attachment is already used')
        }
      }

      const envelopeId = clientEnvelopeId ?? randomUUID()
      const now = new Date()
      const inserted = await trx
        .insertInto('e2ee_envelopes')
        .values({
          envelope_id: envelopeId,
          conversation_id: conversationId,
          sender_actor_id: actorId,
          sender_device_id: senderDeviceId,
          recipient_actor_id: otherActorId,
          content_type: input.contentType,
          ciphertext: input.ciphertext,
          ephemeral_public: input.ephemeralPublic ?? null,
          target_envelope_id: targetEnvelopeId,
          disappearing_seconds: disappearing,
          created_at: now,
          delivered_at: null,
          read_at: null,
          expires_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      for (const [position, attachmentId] of attachmentIds.entries()) {
        // Claim atomically under the same conditions just validated. The
        // original filename is scrubbed and client metadata replaced: the
        // real name, type and file key exist only inside the ciphertext,
        // never in a server row.
        const claimed = await trx
          .updateTable('attachments')
          .set({
            attached_at: now,
            updated_at: now,
            original_filename: 'blob.bin',
            metadata: jsonb({e2eeAttachment: {v: 1, conversationId, envelopeId, position}}),
          })
          .where('attachment_id', '=', attachmentId)
          .where('owner_account_id', '=', context.accountId ?? '')
          .where('kind', '=', 'unknown')
          .where('mime_type', '=', 'application/octet-stream')
          .where('status', '=', 'ready')
          .where('attached_at', 'is', null)
          .executeTakeFirst()
        if (claimed.numUpdatedRows !== 1n) fail('CONFLICT', 'Attachment is not available')
      }
      return mapEnvelope(inserted)
    })
  }

  private async boundAttachmentIds(db: ModulaDb | Transaction<Database>, envelopeId: string): Promise<string[]> {
    const rows = await db
      .selectFrom('attachments')
      .select(['attachment_id', 'metadata'])
      .where(sql<boolean>`metadata -> 'e2eeAttachment' ->> 'envelopeId' = ${envelopeId}`)
      .execute()
    return rows
      .map(row => ({id: row.attachment_id, binding: e2eeAttachmentBinding(row.metadata)}))
      .filter((row): row is {id: string; binding: E2eeAttachmentBinding} => row.binding !== null && row.binding.envelopeId === envelopeId)
      .sort((a, b) => a.binding.position - b.binding.position)
      .map(row => row.id)
  }

  /**
   * Is this attachment a bound encrypted blob, and if so is its envelope
   * still live? Null means not a bound blob, so ordinary attachment rules
   * apply. False denies everyone, the sender included: the disappearing
   * and delete-for-everyone promise cuts the owner at once too, not only
   * the recipient, instead of leaving their own ciphertext downloadable
   * until the worker sweep. A malformed binding fails closed the same way.
   */
  async boundE2eeBlobIsLive(attachmentId: string): Promise<boolean | null> {
    const attachment = await this.db
      .selectFrom('attachments')
      .select(['kind', 'mime_type', 'attached_at', 'metadata'])
      .where('attachment_id', '=', attachmentId)
      .executeTakeFirst()
    if (!attachment || attachment.kind !== 'unknown' || attachment.mime_type !== 'application/octet-stream') return null
    if (!attachment.attached_at) return null
    const metadata = attachment.metadata
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !('e2eeAttachment' in metadata)) return null
    const binding = e2eeAttachmentBinding(metadata)
    if (!binding) return false
    const envelope = await this.db
      .selectFrom('e2ee_envelopes')
      .select(['conversation_id', 'content_type', 'expires_at'])
      .where('envelope_id', '=', binding.envelopeId)
      .executeTakeFirst()
    if (!envelope || envelope.conversation_id !== binding.conversationId || envelope.content_type !== 'message') return false
    return !envelope.expires_at || new Date(envelope.expires_at) > new Date()
  }

  /**
   * Download gate for an encrypted blob (see register-attachment-routes).
   * The sender reaches their own live blob through the ordinary owner
   * check; this branch is for the recipient only and fails closed on every other
   * state: no or malformed binding, a missing, deleted or expired
   * envelope, a conversation that is not the bound direct chat, inactive
   * membership, or a block either way. The chat's current encryption
   * mode is deliberately not a condition: a blob sent encrypted stays
   * the recipient's to download after the chat is switched to standard,
   * exactly as its envelope stays in the list. It is ciphertext either
   * way, and switching mode must not revoke history.
   */
  async canViewE2eeAttachment(actorId: string, attachmentId: string): Promise<boolean> {
    const attachment = await this.db
      .selectFrom('attachments')
      .select(['kind', 'mime_type', 'status', 'attached_at', 'metadata'])
      .where('attachment_id', '=', attachmentId)
      .executeTakeFirst()
    if (!attachment || attachment.kind !== 'unknown' || attachment.mime_type !== 'application/octet-stream') return false
    if (attachment.status !== 'ready' || !attachment.attached_at) return false
    const binding = e2eeAttachmentBinding(attachment.metadata)
    if (!binding) return false
    const envelope = await this.db
      .selectFrom('e2ee_envelopes')
      .select(['conversation_id', 'sender_actor_id', 'recipient_actor_id', 'content_type', 'expires_at'])
      .where('envelope_id', '=', binding.envelopeId)
      .executeTakeFirst()
    if (!envelope || envelope.conversation_id !== binding.conversationId || envelope.content_type !== 'message') return false
    if (envelope.recipient_actor_id !== actorId || envelope.sender_actor_id === actorId) return false
    if (envelope.expires_at && new Date(envelope.expires_at) <= new Date()) return false
    const conversation = await this.db
      .selectFrom('greenfield_conversations')
      .select(['kind'])
      .where('conversation_id', '=', binding.conversationId)
      .executeTakeFirst()
    if (!conversation || conversation.kind !== 'direct') return false
    const member = await this.db
      .selectFrom('greenfield_conversation_members')
      .select('state')
      .where('conversation_id', '=', binding.conversationId)
      .where('actor_id', '=', actorId)
      .executeTakeFirst()
    if (!member || member.state !== 'active') return false
    const blocked = await this.db
      .selectFrom('blocks')
      .select('id')
      .where('deleted_at', 'is', null)
      .where(eb => eb.or([
        eb.and([eb('blocker_actor_id', '=', actorId), eb('blocked_actor_id', '=', envelope.sender_actor_id)]),
        eb.and([eb('blocker_actor_id', '=', envelope.sender_actor_id), eb('blocked_actor_id', '=', actorId)]),
      ]))
      .executeTakeFirst()
    return !blocked
  }

  async getEnvelope(envelopeId: string) {
    const row = await this.db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', envelopeId).executeTakeFirstOrThrow()
    return mapEnvelope(row)
  }

  async listEnvelopes(actorId: string, conversationId: string, limitRaw?: string, cursorRaw?: string) {
    await this.directConversation(conversationId, actorId)
    const limit = Math.max(1, Math.min(Number(limitRaw ?? 50) || 50, 100))
    const cursor = decodeEnvelopeCursor(cursorRaw)
    let query = this.db
      .selectFrom('e2ee_envelopes')
      .selectAll()
      .where('conversation_id', '=', conversationId)
    if (cursor) {
      query = query.where(eb => eb.or([
        eb('created_at', '>', cursor.at),
        eb.and([eb('created_at', '=', cursor.at), eb('envelope_id', '>', cursor.id)]),
      ]))
    }
    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('envelope_id', 'asc')
      .limit(limit + 1)
      .execute()
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const now = new Date()
    const visible = page.filter(row => !row.expires_at || new Date(row.expires_at) > now)
    // Delivered marking is honest (audit R6): only envelopes actually
    // returned in this page are marked delivered, and only for the
    // recipient they were addressed to. Envelopes beyond the returned page
    // stay undelivered until a later page returns them. A request with no
    // cursor returns the first page, exactly as before this change.
    const returnedIds = visible
      .filter(row => row.recipient_actor_id === actorId && !row.delivered_at)
      .map(row => row.envelope_id)
    if (returnedIds.length > 0) {
      await this.db
        .updateTable('e2ee_envelopes')
        .set({delivered_at: now})
        .where('envelope_id', 'in', returnedIds)
        .execute()
    }
    const tombstones = await this.db
      .selectFrom('e2ee_tombstones')
      .select(['envelope_id', 'deleted_at'])
      .where('conversation_id', '=', conversationId)
      .execute()
    const lastRow = page.at(-1)
    return {
      items: visible.map(mapEnvelope),
      tombstones: tombstones.map(t => ({envelopeId: t.envelope_id, deletedAt: t.deleted_at})),
      nextCursor: hasMore && lastRow ? encodeEnvelopeCursor(new Date(lastRow.created_at), lastRow.envelope_id) : null,
      hasMore,
    }
  }

  /** Read starts the disappearing timer (section 7: after reading, not after sending). */
  async markRead(actorId: string, envelopeId: string) {
    const row = await this.db.selectFrom('e2ee_envelopes').selectAll().where('envelope_id', '=', envelopeId).executeTakeFirst()
    if (!row || row.recipient_actor_id !== actorId) fail('NOT_FOUND', 'Message not found')
    const now = new Date()
    const expiresAt = row.disappearing_seconds ? new Date(now.getTime() + row.disappearing_seconds * 1000) : row.expires_at
    await this.db
      .updateTable('e2ee_envelopes')
      .set({read_at: row.read_at ?? now, delivered_at: row.delivered_at ?? now, expires_at: expiresAt})
      .where('envelope_id', '=', envelopeId)
      .execute()
    return this.getEnvelope(envelopeId)
  }

  /**
   * Worker/test hook: delete ciphertext whose disappearing timer elapsed
   * (section 7). Bound blobs are denied by the download gate the moment
   * the envelope goes; the worker sweep, which owns the media root,
   * deletes their bytes and rows.
   */
  async sweepExpired(now = new Date()): Promise<number> {
    const result = await this.db
      .deleteFrom('e2ee_envelopes')
      .where('expires_at', 'is not', null)
      .where('expires_at', '<=', now)
      .executeTakeFirst()
    return Number(result.numDeletedRows ?? 0)
  }

  /**
   * Section 10.2 reporting by user-consented disclosure: the reporter sends
   * plaintext they decrypted on their own device and chose to share. This is
   * the only place disclosed content is stored, under report retention.
   */
  async createDisclosure(actorId: string, input: {reportedActorId: string; conversationId: string; disclosedMessages: Array<{envelopeId?: string; text: string; sentAt?: string}>}) {
    const {otherActorId} = await this.directConversation(input?.conversationId, actorId)
    if (typeof input?.reportedActorId !== 'string' || !input.reportedActorId) fail('VALIDATION_FAILED', 'Invalid reportedActorId')
    if (input.reportedActorId !== otherActorId) fail('VALIDATION_FAILED', 'reportedActorId must be the other participant in this conversation')
    if (!Array.isArray(input.disclosedMessages) || input.disclosedMessages.length === 0 || input.disclosedMessages.length > 50) {
      fail('VALIDATION_FAILED', 'Select at least one message to disclose')
    }
    for (const message of input.disclosedMessages) {
      if (!message || typeof message.text !== 'string' || message.text.length === 0 || message.text.length > 20_000) {
        fail('VALIDATION_FAILED', 'Invalid disclosed message')
      }
    }
    const disclosureId = randomUUID()
    await this.db
      .insertInto('e2ee_disclosures')
      .values({
        disclosure_id: disclosureId,
        reporter_actor_id: actorId,
        reported_actor_id: input.reportedActorId,
        conversation_id: input.conversationId,
        disclosed_messages: jsonb(input.disclosedMessages),
        created_at: new Date(),
      })
      .execute()
    return {disclosureId, reportedActorId: input.reportedActorId, conversationId: input.conversationId, disclosedCount: input.disclosedMessages.length}
  }
}

/** Opaque envelope page cursor: base64url of createdAt|envelopeId, the same shape the messaging service uses for its message pages. */
function encodeEnvelopeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url')
}

function decodeEnvelopeCursor(cursorRaw?: string): {at: Date; id: string} | null {
  if (!cursorRaw) return null
  let decoded: string
  try {
    decoded = Buffer.from(cursorRaw, 'base64url').toString('utf8')
  } catch {
    fail('INVALID_CURSOR', 'Invalid cursor')
  }
  const sep = decoded!.indexOf('|')
  const at = sep > 0 ? new Date(decoded!.slice(0, sep)) : new Date(Number.NaN)
  const id = sep > 0 ? decoded!.slice(sep + 1) : ''
  if (Number.isNaN(at.getTime()) || !id) fail('INVALID_CURSOR', 'Invalid cursor')
  return {at, id}
}

function mapEnvelope(row: any) {
  return {
    envelopeId: row.envelope_id,
    conversationId: row.conversation_id,
    senderActorId: row.sender_actor_id,
    senderDeviceId: row.sender_device_id,
    recipientActorId: row.recipient_actor_id,
    contentType: row.content_type,
    ciphertext: row.ciphertext,
    ephemeralPublic: row.ephemeral_public,
    targetEnvelopeId: row.target_envelope_id,
    disappearingSeconds: row.disappearing_seconds,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    expiresAt: row.expires_at,
  }
}
