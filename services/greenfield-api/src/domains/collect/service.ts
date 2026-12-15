/**
 * Collect links (X find 498) -- authenticated slice only.
 *
 * A Collect link lets an account ask other Modula accounts for files
 * without giving anyone a folder: the token names one request, the
 * submitter sees only that request and their own submissions, and every
 * submission lands QUARANTINED (metadata only for the owner, no preview,
 * no download) until the owner explicitly accepts it.
 *
 * Anonymous upload is deliberately NOT implemented. There is no malware
 * scanning, CSAM/illegal-content pipeline, or anonymous abuse
 * infrastructure in this codebase today (verified 2026-12-15), so no
 * route here works without an authenticated session. See
 * docs/security/collect-links-threat-model.md for the review and the
 * gates anonymous upload must pass first.
 *
 * Bytes never pass through this service on the way in: the submitter
 * uploads through the ordinary attachment pipeline first (declared size,
 * signature verification, checksum, per-kind limits) and then submits
 * the ready, still-private attachment. This service only binds it.
 */
import {createHash, randomBytes} from 'node:crypto'
import {sql} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'

const MiB = 1024 * 1024
export const COLLECT_MAX_FILE_BYTES = 25 * MiB
export const COLLECT_MAX_TOTAL_BYTES = 500 * MiB
export const COLLECT_MAX_FILES = 200
export const COLLECT_MAX_PER_SUBMITTER = 20
export const COLLECT_MAX_EXPIRY_HOURS = 30 * 24
export const COLLECT_MAX_ACTIVE_LINKS = 50

/**
 * Conservative subset of the attachment policy. Excluded on purpose:
 * application/octet-stream (opaque, never signature-checked),
 * application/zip (unscanned archives), legacy Office (macros) and
 * OOXML/RTF. Nothing here is malware-scanned; the list only keeps the
 * worst carriers out until scanning exists.
 */
export const COLLECT_ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/heic',
  'video/mp4', 'video/quicktime',
  'audio/mpeg', 'audio/mp4', 'audio/wav',
  'application/pdf', 'text/plain',
] as const

export class CollectError extends Error {
  constructor(readonly code: 'VALIDATION_FAILED' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', message: string) {
    super(message)
    this.name = 'CollectError'
  }
}
function fail(code: CollectError['code'], message: string): never { throw new CollectError(code, message) }

export function hashCollectToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** 256 bits, base64url. Shown once at creation; only its hash is stored. */
export function newCollectToken(): string { return randomBytes(32).toString('base64url') }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('VALIDATION_FAILED', 'Request body must be an object')
  return value as Record<string, unknown>
}
function closed(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) fail('VALIDATION_FAILED', `Unknown field: ${key}`)
}
function text(input: Record<string, unknown>, key: string, max: number, required = true): string | null {
  const value = input[key]
  if (value === undefined || value === null) {
    if (required) fail('VALIDATION_FAILED', `${key} is required`)
    return null
  }
  if (typeof value !== 'string' || value.trim().length === 0 || [...value].length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('VALIDATION_FAILED', `${key} must be 1 to ${max} characters with no control characters`)
  }
  return value.trim()
}
function intIn(input: Record<string, unknown>, key: string, min: number, max: number, fallback: number): number {
  const value = input[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('VALIDATION_FAILED', `${key} must be an integer from ${min} to ${max}`)
  }
  return value
}

export interface CreateCollectLinkInput {
  title: string; instructions: string | null; allowedMimeTypes: string[]
  maxFileBytes: number; maxFiles: number; maxTotalBytes: number; expiresInHours: number
}

export function parseCreateCollectLink(value: unknown): CreateCollectLinkInput {
  const input = record(value)
  closed(input, ['title', 'instructions', 'allowedMimeTypes', 'maxFileBytes', 'maxFiles', 'maxTotalBytes', 'expiresInHours'])
  const rawTypes = input.allowedMimeTypes
  if (!Array.isArray(rawTypes) || rawTypes.length < 1 || rawTypes.length > COLLECT_ALLOWED_MIME_TYPES.length
    || rawTypes.some(t => typeof t !== 'string' || !(COLLECT_ALLOWED_MIME_TYPES as readonly string[]).includes(t))
    || new Set(rawTypes).size !== rawTypes.length) {
    fail('VALIDATION_FAILED', 'allowedMimeTypes must be a distinct non-empty subset of the Collect types (no archives, no opaque blobs, no Office documents)')
  }
  const maxFileBytes = intIn(input, 'maxFileBytes', 1, COLLECT_MAX_FILE_BYTES, COLLECT_MAX_FILE_BYTES)
  const maxTotalBytes = intIn(input, 'maxTotalBytes', 1, COLLECT_MAX_TOTAL_BYTES, COLLECT_MAX_TOTAL_BYTES)
  if (maxTotalBytes < maxFileBytes) fail('VALIDATION_FAILED', 'maxTotalBytes must be at least maxFileBytes')
  return {
    title: text(input, 'title', 160)!,
    instructions: text(input, 'instructions', 1000, false),
    allowedMimeTypes: rawTypes as string[],
    maxFileBytes,
    maxFiles: intIn(input, 'maxFiles', 1, COLLECT_MAX_FILES, 50),
    maxTotalBytes,
    // Expiry is mandatory and bounded; there is no never-expiring link.
    expiresInHours: intIn(input, 'expiresInHours', 1, COLLECT_MAX_EXPIRY_HOURS, 7 * 24),
  }
}

export function parseTokenBody(value: unknown, extra: readonly string[] = []): Record<string, unknown> {
  const input = record(value)
  closed(input, ['token', ...extra])
  if (typeof input.token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(input.token)) {
    // Same answer as an unknown token: shape reveals nothing.
    fail('NOT_FOUND', 'Collect link not found')
  }
  return input
}

type LinkRow = {
  link_id: string; owner_account_id: string; title: string; instructions: string | null
  allowed_mime_types: unknown; max_file_bytes: string; max_files: number; max_total_bytes: string
  expires_at: Date; revoked_at: Date | null; created_at: Date
}

function linkState(row: LinkRow, now = new Date()): 'active' | 'expired' | 'revoked' {
  if (row.revoked_at) return 'revoked'
  return row.expires_at <= now ? 'expired' : 'active'
}
function ownerLinkDto(row: LinkRow) {
  return {
    linkId: row.link_id, title: row.title, instructions: row.instructions,
    allowedMimeTypes: row.allowed_mime_types as string[],
    maxFileBytes: Number(row.max_file_bytes), maxFiles: row.max_files,
    maxTotalBytes: Number(row.max_total_bytes), state: linkState(row),
    expiresAt: row.expires_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    // Honest, in every response: no scanning exists yet.
    scanning: 'none' as const, anonymousUpload: 'not_enabled' as const,
  }
}

export class CollectService {
  constructor(private readonly db: ModulaDb) {}

  async createLink(ownerAccountId: string, value: unknown) {
    const input = parseCreateCollectLink(value)
    const now = new Date()
    const token = newCollectToken()
    const linkId = uuidv7()
    const row = await this.db.transaction().execute(async trx => {
      // Lock the owner account row first: counting alone under read
      // committed lets concurrent creates all pass the active-links cap.
      const account = await trx.selectFrom('greenfield_accounts').select('account_id')
        .where('account_id', '=', ownerAccountId).forUpdate().executeTakeFirst()
      if (!account) fail('NOT_FOUND', 'Account not found')
      const active = await trx.selectFrom('greenfield_collect_links').select('link_id')
        .where('owner_account_id', '=', ownerAccountId).where('revoked_at', 'is', null)
        .where('expires_at', '>', now).execute()
      if (active.length >= COLLECT_MAX_ACTIVE_LINKS) fail('CONFLICT', 'Too many active Collect links; revoke one first')
      return trx.insertInto('greenfield_collect_links').values({
        link_id: linkId, owner_account_id: ownerAccountId, title: input.title,
        instructions: input.instructions, token_hash: hashCollectToken(token),
        allowed_mime_types: sql`${JSON.stringify(input.allowedMimeTypes)}::jsonb`,
        max_file_bytes: String(input.maxFileBytes), max_files: input.maxFiles,
        max_total_bytes: String(input.maxTotalBytes),
        expires_at: new Date(now.getTime() + input.expiresInHours * 3_600_000),
        revoked_at: null, created_at: now, updated_at: now,
      }).returningAll().executeTakeFirstOrThrow()
    })
    // The token appears in this response only. It is never stored, never
    // logged by this service, and cannot be shown again.
    return {...ownerLinkDto(row as LinkRow), token}
  }

  async listLinks(ownerAccountId: string) {
    const rows = await this.db.selectFrom('greenfield_collect_links').selectAll()
      .where('owner_account_id', '=', ownerAccountId).orderBy('created_at', 'desc').limit(100).execute()
    return {links: rows.map(r => ownerLinkDto(r as LinkRow))}
  }

  /** Instant revocation: one UPDATE, checked on every resolve/submit. */
  async revokeLink(ownerAccountId: string, linkId: string) {
    const now = new Date()
    const row = await this.db.updateTable('greenfield_collect_links')
      .set({revoked_at: now, updated_at: now})
      .where('link_id', '=', linkId).where('owner_account_id', '=', ownerAccountId)
      .where('revoked_at', 'is', null).returningAll().executeTakeFirst()
    if (row) return ownerLinkDto(row as LinkRow)
    const existing = await this.db.selectFrom('greenfield_collect_links').selectAll()
      .where('link_id', '=', linkId).where('owner_account_id', '=', ownerAccountId).executeTakeFirst()
    if (!existing) fail('NOT_FOUND', 'Collect link not found')
    return ownerLinkDto(existing as LinkRow) // already revoked: idempotent
  }

  private async linkByToken(db: ModulaDb | any, token: string, forUpdate = false): Promise<LinkRow> {
    let q = db.selectFrom('greenfield_collect_links').selectAll()
      .where('token_hash', '=', hashCollectToken(token))
    if (forUpdate) q = q.forUpdate()
    const row = await q.executeTakeFirst()
    // Unknown, expired and revoked are one answer to a token holder.
    if (!row || linkState(row as LinkRow) !== 'active') fail('NOT_FOUND', 'Collect link not found')
    return row as LinkRow
  }

  /** What an authenticated token holder may see: the request, nothing else. */
  async resolveToken(value: unknown) {
    const input = parseTokenBody(value)
    const row = await this.linkByToken(this.db, input.token as string)
    const owner = await this.db.selectFrom('greenfield_accounts').select('primary_handle')
      .where('account_id', '=', row.owner_account_id).executeTakeFirst()
    return {
      title: row.title, instructions: row.instructions,
      // The real handle, so a link cannot impersonate someone else.
      requestedByHandle: owner?.primary_handle ?? null,
      allowedMimeTypes: row.allowed_mime_types as string[],
      maxFileBytes: Number(row.max_file_bytes), expiresAt: row.expires_at.toISOString(),
      whoSeesIt: 'Only the account that created this link sees submissions, and only after review. Other submitters see nothing.',
      scanning: 'none' as const,
    }
  }

  async submit(submitterAccountId: string, value: unknown) {
    const input = parseTokenBody(value, ['attachmentId'])
    if (typeof input.attachmentId !== 'string' || input.attachmentId.length > 64) {
      fail('VALIDATION_FAILED', 'attachmentId is required')
    }
    const now = new Date()
    return this.db.transaction().execute(async trx => {
      // FOR UPDATE on the link serialises quota checks: two concurrent
      // submissions cannot both slip under a cap.
      const link = await this.linkByToken(trx, input.token as string, true)
      const attachment = await trx.selectFrom('attachments').selectAll()
        .where('attachment_id', '=', input.attachmentId as string).forUpdate().executeTakeFirst()
      if (!attachment || attachment.owner_account_id !== submitterAccountId) fail('NOT_FOUND', 'Attachment not found')
      if (attachment.status !== 'ready') fail('CONFLICT', 'Attachment upload has not completed')
      if (attachment.attached_at) fail('CONFLICT', 'Attachment is already published somewhere; upload a private copy')
      // attached_at null is not free: drafts and scheduled posts reserve
      // without setting it (the same reservations removeOrphan refuses),
      // and bound rows are checked too in case attached_at was ever cleared
      // under one. A reserved file must not be submitted.
      const reserved = await sql<{found: boolean}>`SELECT (
        EXISTS (SELECT 1 FROM greenfield_post_draft_content WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_inmail_draft_attachments WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_story_drafts WHERE media_attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_scheduled_post_content WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM post_content WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM profile_media WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_story_items WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_message_attachments WHERE attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_module_record_media_bindings WHERE asset_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_post_articles WHERE header_image_attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_finance_entries WHERE receipt_attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_communities WHERE icon_attachment_id = ${attachment.attachment_id} OR cover_attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_community_events WHERE cover_attachment_id = ${attachment.attachment_id})
        OR EXISTS (SELECT 1 FROM greenfield_comments WHERE deleted_at IS NULL
             AND media @> ${JSON.stringify([{type: 'attachment', attachmentId: attachment.attachment_id}])}::jsonb)
      ) AS found`.execute(trx)
      if (reserved.rows[0]?.found) fail('CONFLICT', 'Attachment is reserved by a draft, scheduled post or another surface; upload a private copy')
      const allowed = link.allowed_mime_types as string[]
      if (!allowed.includes(attachment.mime_type)) fail('VALIDATION_FAILED', 'That file type is not accepted by this Collect link')
      const bytes = Number(attachment.byte_size)
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > Number(link.max_file_bytes)) {
        fail('VALIDATION_FAILED', 'File is larger than this Collect link accepts')
      }
      const existing = await trx.selectFrom('greenfield_collect_submissions')
        .select(['submitter_account_id', 'byte_size', 'attachment_id'])
        .where('link_id', '=', link.link_id).execute()
      const alreadyBound = await trx.selectFrom('greenfield_collect_submissions').select('submission_id')
        .where('attachment_id', '=', attachment.attachment_id).executeTakeFirst()
      if (alreadyBound) fail('CONFLICT', 'That file was already submitted')
      // Rejected rows still count: rejection must not become a quota reset.
      if (existing.length >= link.max_files) fail('CONFLICT', 'This Collect link is full')
      if (existing.filter(s => s.submitter_account_id === submitterAccountId).length >= COLLECT_MAX_PER_SUBMITTER) {
        fail('CONFLICT', 'You have reached this link\u2019s per-person limit')
      }
      if (existing.reduce((sum, s) => sum + Number(s.byte_size), 0) + bytes > Number(link.max_total_bytes)) {
        fail('CONFLICT', 'This Collect link has reached its total size limit')
      }
      // Reserve atomically in this transaction. attached_at is what posts,
      // stories, comments, drafts, scheduling, messages and the worker
      // orphan cleanup all treat as bound, so a quarantined file cannot be
      // published, storied, scheduled or expired out from under the inbox.
      // It grants no view access: canViewAttachment authorises by binding
      // rows, and a Collect submission is not one of them.
      const bound = await trx.updateTable('attachments').set({attached_at: now, updated_at: now})
        .where('attachment_id', '=', attachment.attachment_id)
        .where('status', '=', 'ready').where('attached_at', 'is', null)
        .returning('attachment_id').executeTakeFirst()
      if (!bound) fail('CONFLICT', 'Attachment is already published somewhere; upload a private copy')
      const submissionId = uuidv7()
      await trx.insertInto('greenfield_collect_submissions').values({
        submission_id: submissionId, link_id: link.link_id,
        submitter_account_id: submitterAccountId, attachment_id: attachment.attachment_id,
        status: 'quarantined', byte_size: String(bytes), mime_type: attachment.mime_type,
        decided_at: null, created_at: now, updated_at: now,
      }).execute()
      return {submissionId, status: 'quarantined' as const, receipt: 'Received and waiting for review. Only the link owner can see it.'}
    })
  }

  /** Owner review inbox: metadata only, never a URL or preview. */
  async listSubmissions(ownerAccountId: string, linkId: string) {
    const link = await this.db.selectFrom('greenfield_collect_links').select('link_id')
      .where('link_id', '=', linkId).where('owner_account_id', '=', ownerAccountId).executeTakeFirst()
    if (!link) fail('NOT_FOUND', 'Collect link not found')
    const rows = await this.db.selectFrom('greenfield_collect_submissions as s')
      .innerJoin('attachments as a', 'a.attachment_id', 's.attachment_id')
      .innerJoin('greenfield_accounts as acct', 'acct.account_id', 's.submitter_account_id')
      .select(['s.submission_id', 's.status', 's.byte_size', 's.mime_type', 's.created_at', 's.decided_at',
        'a.original_filename', 'a.checksum', 'acct.primary_handle'])
      .where('s.link_id', '=', linkId).orderBy('s.created_at', 'desc').limit(200).execute()
    return {submissions: rows.map(r => ({
      submissionId: r.submission_id, status: r.status, filename: r.original_filename,
      mimeType: r.mime_type, byteSize: Number(r.byte_size), sha256: r.checksum,
      submitterHandle: r.primary_handle, scanning: 'none' as const,
      submittedAt: r.created_at.toISOString(), decidedAt: r.decided_at?.toISOString() ?? null,
    }))}
  }

  async mySubmissions(submitterAccountId: string) {
    const rows = await this.db.selectFrom('greenfield_collect_submissions as s')
      .innerJoin('greenfield_collect_links as l', 'l.link_id', 's.link_id')
      .select(['s.submission_id', 's.status', 's.byte_size', 's.mime_type', 's.created_at', 'l.title'])
      .where('s.submitter_account_id', '=', submitterAccountId)
      .orderBy('s.created_at', 'desc').limit(100).execute()
    return {submissions: rows.map(r => ({
      submissionId: r.submission_id, status: r.status, linkTitle: r.title,
      mimeType: r.mime_type, byteSize: Number(r.byte_size), submittedAt: r.created_at.toISOString(),
    }))}
  }

  async decide(ownerAccountId: string, submissionId: string, decision: 'accepted' | 'rejected') {
    const now = new Date()
    const owned = await this.db.selectFrom('greenfield_collect_submissions as s')
      .innerJoin('greenfield_collect_links as l', 'l.link_id', 's.link_id')
      .select(['s.submission_id', 's.status'])
      .where('s.submission_id', '=', submissionId).where('l.owner_account_id', '=', ownerAccountId)
      .executeTakeFirst()
    if (!owned) fail('NOT_FOUND', 'Submission not found')
    if (owned.status !== 'quarantined') fail('CONFLICT', 'Submission was already decided')
    const updated = await this.db.updateTable('greenfield_collect_submissions')
      .set({status: decision, decided_at: now, updated_at: now})
      .where('submission_id', '=', submissionId).where('status', '=', 'quarantined')
      .returningAll().executeTakeFirst()
    if (!updated) fail('CONFLICT', 'Submission was already decided')
    return {submissionId, status: decision, scanning: 'none' as const,
      warning: decision === 'accepted' ? 'This file was not malware-scanned. It passed type, size and signature checks only.' : null}
  }

  /** Authorisation for download: owner, accepted only. Returns ids, no path. */
  async acceptedAttachment(ownerAccountId: string, submissionId: string) {
    const row = await this.db.selectFrom('greenfield_collect_submissions as s')
      .innerJoin('greenfield_collect_links as l', 'l.link_id', 's.link_id')
      .innerJoin('attachments as a', 'a.attachment_id', 's.attachment_id')
      .select(['s.attachment_id', 's.status', 'a.original_filename'])
      .where('s.submission_id', '=', submissionId).where('l.owner_account_id', '=', ownerAccountId)
      .executeTakeFirst()
    if (!row) fail('NOT_FOUND', 'Submission not found')
    if (row.status !== 'accepted') fail('FORBIDDEN', 'Quarantined and rejected files cannot be downloaded')
    return {attachmentId: row.attachment_id, filename: row.original_filename}
  }
}
