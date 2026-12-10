import {createHash, randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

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
    if (devices.length === 0) fail('NOT_FOUND', 'No device keys found for this user')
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

  private async directConversation(conversationId: string, actorId: string) {
    const conversation = await this.db
      .selectFrom('greenfield_conversations')
      .select(['conversation_id', 'kind', 'encryption'])
      .where('conversation_id', '=', conversationId)
      .executeTakeFirst()
    if (!conversation || conversation.kind !== 'direct') fail('NOT_FOUND', 'Conversation not found')
    const members = await this.db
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

  async enableForConversation(actorId: string, conversationId: string) {
    const {conversation} = await this.directConversation(conversationId, actorId)
    if (conversation.encryption !== 'e2ee') {
      await this.db
        .updateTable('greenfield_conversations')
        .set({encryption: 'e2ee', updated_at: new Date()})
        .where('conversation_id', '=', conversationId)
        .execute()
    }
    return {conversationId, encryption: 'e2ee' as const}
  }

  async sendEnvelope(actorId: string, conversationId: string, input: {
    senderDeviceId: string
    contentType: E2eeContentType
    ciphertext: string
    ephemeralPublic?: string | null
    targetEnvelopeId?: string | null
    disappearingSeconds?: number | null
  }) {
    const {conversation, otherActorId} = await this.directConversation(conversationId, actorId)
    if (conversation.encryption !== 'e2ee') fail('FORBIDDEN', 'Conversation is not end-to-end encrypted')
    if (!E2EE_CONTENT_TYPES.includes(input?.contentType)) fail('VALIDATION_FAILED', 'Invalid contentType')
    // Ciphertext is opaque bytes (base64 on the wire). The relay validates
    // shape and size only; it never inspects content (section 6.1).
    if (!isBase64(input?.ciphertext, 1, 200_000)) fail('VALIDATION_FAILED', 'Invalid ciphertext')
    const senderDeviceId = boundedText(input?.senderDeviceId, 128, 'senderDeviceId')
    const blocked = await this.db
      .selectFrom('blocks')
      .select('id')
      .where('deleted_at', 'is', null)
      .where(eb => eb.or([
        eb.and([eb('blocker_actor_id', '=', actorId), eb('blocked_actor_id', '=', otherActorId)]),
        eb.and([eb('blocker_actor_id', '=', otherActorId), eb('blocked_actor_id', '=', actorId)]),
      ]))
      .executeTakeFirst()
    if (blocked) fail('FORBIDDEN', 'Messages cannot be delivered to this conversation')
    const disappearing = input.disappearingSeconds ?? null
    if (disappearing !== null && !(E2EE_DISAPPEARING_SECONDS as readonly number[]).includes(disappearing)) {
      fail('VALIDATION_FAILED', 'Invalid disappearingSeconds')
    }
    const targetEnvelopeId = input.targetEnvelopeId ?? null
    if (input.contentType === 'edit' || input.contentType === 'delete') {
      if (!targetEnvelopeId) fail('VALIDATION_FAILED', 'targetEnvelopeId is required')
      const target = await this.db
        .selectFrom('e2ee_envelopes')
        .selectAll()
        .where('envelope_id', '=', targetEnvelopeId)
        .where('conversation_id', '=', conversationId)
        .executeTakeFirst()
      if (!target) fail('NOT_FOUND', 'Message not found')
      if (input.contentType === 'edit') {
        if (target.sender_actor_id !== actorId) fail('FORBIDDEN', 'Only the sender can edit a message')
        if (Date.now() - new Date(target.created_at).getTime() > E2EE_EDIT_WINDOW_MS) fail('FORBIDDEN', 'The edit window has closed')
        const edits = await this.db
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
        await this.db.transaction().execute(async trx => {
          await trx.deleteFrom('e2ee_envelopes').where('envelope_id', '=', targetEnvelopeId).execute()
          await trx
            .insertInto('e2ee_tombstones')
            .values({envelope_id: targetEnvelopeId, conversation_id: conversationId, deleted_by_actor_id: actorId, deleted_at: new Date()})
            .onConflict(oc => oc.column('envelope_id').doNothing())
            .execute()
        })
      }
    }
    const envelopeId = randomUUID()
    const now = new Date()
    await this.db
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
      .execute()
    return this.getEnvelope(envelopeId)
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

  /** Worker/test hook: delete ciphertext whose disappearing timer elapsed (section 7). */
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
