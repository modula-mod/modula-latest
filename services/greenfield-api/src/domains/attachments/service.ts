import {createHash, randomUUID} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir, open, rename, rm, stat} from 'node:fs/promises'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import type {AttachmentDto} from '@modula/api-contracts'
import {sql} from 'kysely'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {derivativeKey, derivativeUrl, generateImageDerivatives, generateVideoPoster, type DerivativeKind} from './derivatives.js'
import {focalPointFromMetadata} from './focal-point.js'
import {probeImageDisplayDimensions} from './image-metadata.js'
import {storedPlaceholder} from './placeholder.js'
import {AttachmentPolicy, domainError} from './policy.js'
import {probeVideoMetadata} from './video-probe.js'

type UploadBody = Buffer | Uint8Array | AsyncIterable<Buffer | Uint8Array>

/**
 * A stored original or derivative, statted and ready to serve with byte
 * ranges. The filesystem path stays inside this service: callers get the
 * exact size, a stable validator and a stream factory for the whole file or
 * one inclusive range, never a path they could widen.
 */
export type StoredAttachmentFile = {
  contentType: string
  size: number
  /** Strong ETag, or null when no reliable validator exists. */
  etag: string | null
  openStream: (range?: {start: number; end: number}) => ReturnType<typeof createReadStream>
}

export class AttachmentService {
  constructor(private readonly db: ModulaDb, private readonly config: AppConfig) {}

  async createUpload(accountId: string, input: {
    filename?: string
    mimeType?: string
    size?: number
    checksum?: string
    metadata?: Record<string, unknown>
  }) {
    const filename = AttachmentPolicy.safeFilename(typeof input?.filename === 'string' ? input.filename : '')
    const definition = AttachmentPolicy.definition(typeof input?.mimeType === 'string' ? input.mimeType : '')
    const size = typeof input?.size === 'number' ? input.size : Number.NaN
    AttachmentPolicy.validateSize(definition, size)
    // An opaque blob never carries a client name server-side, not even
    // between upload and claim: the real name exists only inside the
    // ciphertext, and an abandoned blob keeps nothing to leak.
    const storedFilename = definition.kind === 'unknown' ? 'blob.bin' : filename
    const checksum = normalizeChecksum(input?.checksum)
    const now = new Date()
    const attachmentId = randomUUID()
    const uploadId = randomUUID()
    const expiresAt = new Date(now.getTime() + AttachmentPolicy.uploadSessionTtlMs)
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('attachments').values({
        attachment_id: attachmentId,
        owner_account_id: accountId,
        kind: definition.kind,
        mime_type: definition.mimeType,
        original_filename: storedFilename,
        byte_size: String(size),
        checksum,
        storage_key: null,
        storage_provider: 'filesystem',
        status: 'created',
        // Client hints remain provenance only. Canonical media metadata is
        // populated only by server inspection/processing.
        width: null,
        height: null,
        duration_seconds: null,
        page_count: null,
        thumbnail_key: null,
        preview_key: null,
        metadata: clientMetadata(input.metadata),
        attached_at: null,
        created_at: now,
        updated_at: now,
      }).execute()
      await trx.insertInto('attachment_upload_sessions').values({
        upload_id: uploadId,
        attachment_id: attachmentId,
        owner_account_id: accountId,
        expected_byte_size: String(size),
        expected_mime_type: definition.mimeType,
        expected_checksum: checksum,
        state: 'created',
        expires_at: expiresAt,
        completed_at: null,
        created_at: now,
        updated_at: now,
      }).execute()
    })
    return {
      uploadId,
      attachmentId,
      upload: {
        method: 'PUT' as const,
        url: `/v1/attachments/uploads/${uploadId}/content`,
        headers: {'Content-Type': 'application/octet-stream'},
      },
      expiresAt: expiresAt.toISOString(),
      policy: {kind: definition.kind, maxBytes: definition.maxBytes},
    }
  }

  async upload(accountId: string, uploadId: string, body: UploadBody): Promise<AttachmentDto> {
    const session = await this.db.selectFrom('attachment_upload_sessions').selectAll()
      .where('upload_id', '=', uploadId).executeTakeFirst()
    if (!session) throw domainError('Upload session not found', 'NOT_FOUND')
    if (session.owner_account_id !== accountId) throw domainError('Upload session unavailable', 'FORBIDDEN')
    if (session.expires_at <= new Date()) {
      await this.markExpired(session.attachment_id, uploadId)
      throw domainError('Upload session expired', 'CONFLICT')
    }
    if (session.state !== 'created' && session.state !== 'failed') {
      throw domainError('Upload session was already used', 'CONFLICT')
    }
    const attachment = await this.db.selectFrom('attachments').selectAll()
      .where('attachment_id', '=', session.attachment_id).executeTakeFirstOrThrow()
    const definition = AttachmentPolicy.definition(session.expected_mime_type)
    const directory = join(this.config.mediaRoot, 'attachments')
    await mkdir(directory, {recursive: true})
    const tempKey = `${attachment.attachment_id}.uploading`
    const finalKey = `${attachment.attachment_id}.${definition.extension}`
    const tempPath = join(directory, tempKey)
    const finalPath = join(directory, finalKey)
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const claim = await trx.updateTable('attachment_upload_sessions').set({state: 'uploading', updated_at: now})
        .where('upload_id', '=', uploadId)
        .where('state', 'in', ['created', 'failed'])
        .executeTakeFirst()
      if (claim.numUpdatedRows !== 1n) throw domainError('Upload session is already in use', 'CONFLICT')
      await trx.updateTable('attachments').set({status: 'uploading', updated_at: now})
        .where('attachment_id', '=', attachment.attachment_id).execute()
    })

    const hash = createHash('sha256')
    let bytes = 0
    const handle = await open(tempPath, 'w', 0o600)
    try {
      const source = Buffer.isBuffer(body) || body instanceof Uint8Array ? Readable.from([body]) : body
      for await (const value of source) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        bytes += chunk.length
        if (bytes > Number(session.expected_byte_size) || bytes > definition.maxBytes) {
          throw domainError('Uploaded bytes exceed declared size or policy', 'VALIDATION_FAILED')
        }
        hash.update(chunk)
        await handle.write(chunk)
      }
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(tempPath, {force: true})
      await this.markFailed(attachment.attachment_id, uploadId)
      throw error
    }
    await handle.close()
    try {
      if (bytes !== Number(session.expected_byte_size)) throw domainError('Uploaded byte count does not match session', 'VALIDATION_FAILED')
      const digest = hash.digest('hex')
      if (session.expected_checksum && digest !== session.expected_checksum) throw domainError('Attachment checksum mismatch', 'VALIDATION_FAILED')
      // Opaque blobs (kind 'unknown', application/octet-stream) are
      // ciphertext by design (P14 R2): their bytes are never inspected —
      // no signature verification and no dimension probe — and
      // generateDerivatives below is a no-op for the kind, so no
      // thumbnail or poster is ever produced for them.
      const opaque = definition.kind === 'unknown'
      const inspectionBytes = opaque ? null : await readPrefix(tempPath, 64 * 1024)
      if (inspectionBytes) verifyAttachmentSignature(definition.mimeType, inspectionBytes)
      const headerDimensions = inspectionBytes ? inspectImageDimensions(definition.mimeType, inspectionBytes) : null
      if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(definition.mimeType) && !headerDimensions) {
        throw domainError('Image dimensions are missing or outside policy', 'VALIDATION_FAILED')
      }
      await rename(tempPath, finalPath)
      // Canonical video metadata comes from the stored bytes (bounded
      // ffprobe: container duration, display dimensions with rotation),
      // never from the client hints recorded at session creation. A failed
      // probe is logged and leaves the columns null for the backfill script;
      // like a missing derivative tool it must not fail an upload whose
      // bytes passed signature and size policy.
      const video = definition.kind === 'video'
        ? await probeVideoMetadata(finalPath)
        : null
      if (video && !video.ok) {
        console.warn(JSON.stringify({
          level: 'warn', msg: 'attachment video probe failed; canonical metadata left unset',
          attachmentId: attachment.attachment_id, reason: video.reason,
        }))
      }
      const canonical = video?.ok ? video.metadata : null
      // Same rule for stills: canonical dimensions are the display size
      // of the stored bytes (HEIC included, EXIF/container rotation
      // applied, one frame for an animation), so they agree with the
      // rotated derivatives instead of the coded header size. Metadata
      // only, best-effort, new uploads only; a failed probe keeps the
      // header dimensions rather than failing the upload.
      const image = definition.kind === 'image'
        ? await probeImageDisplayDimensions(finalPath, definition.mimeType)
        : null
      if (definition.kind === 'image' && !image) {
        console.warn(JSON.stringify({
          level: 'warn', msg: 'attachment image probe failed; header dimensions kept',
          attachmentId: attachment.attachment_id, mimeType: definition.mimeType,
        }))
      }
      const dimensions = image ?? headerDimensions
      const completedAt = new Date()
      await this.db.transaction().execute(async trx => {
        const completed = await trx.updateTable('attachment_upload_sessions').set({
          state: 'completed', completed_at: completedAt, updated_at: completedAt,
        }).where('upload_id', '=', uploadId).where('state', '=', 'uploading').executeTakeFirst()
        if (completed.numUpdatedRows !== 1n) throw domainError('Upload session expired during transfer', 'CONFLICT')
        await trx.updateTable('attachments').set({
          byte_size: String(bytes), checksum: digest, storage_key: finalKey, status: 'ready',
          width: canonical?.width ?? dimensions?.width ?? null,
          height: canonical?.height ?? dimensions?.height ?? null,
          duration_seconds: canonical?.durationSeconds ?? null,
          updated_at: completedAt,
        }).where('attachment_id', '=', attachment.attachment_id).execute()
      })
      // Derivatives are best-effort: a missing tool or a corrupt frame must
      // never fail the original upload. The DTO below simply omits the URLs
      // until the keys exist.
      await this.generateDerivatives(attachment.attachment_id, finalPath, definition)
      return await this.requireDto(accountId, attachment.attachment_id)
    } catch (error) {
      await rm(tempPath, {force: true})
      await rm(finalPath, {force: true})
      await this.markFailed(attachment.attachment_id, uploadId)
      throw error
    }
  }

  async status(accountId: string, attachmentId: string): Promise<AttachmentDto> {
    return this.requireDto(accountId, attachmentId)
  }

  /**
   * Stat a ready original for range serving. Authorisation is the route's
   * job and must happen before this is called, so size and ETag never leak
   * for a private attachment. The size is the file's, not the row's: the
   * bytes on disk are what a range is answered from. The ETag is the SHA-256
   * digest verified at upload completion, so it is stable for exactly these
   * bytes; a row without a well-formed digest gets no validator rather than
   * an invented one.
   */
  async openStored(attachmentId: string): Promise<StoredAttachmentFile | null> {
    const row = await this.db.selectFrom('attachments').selectAll().where('attachment_id', '=', attachmentId)
      .where('status', '=', 'ready').executeTakeFirst()
    if (!row?.storage_key || !/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(row.storage_key)) return null
    const etag = row.checksum && /^[a-f0-9]{64}$/i.test(row.checksum)
      ? `"sha256-${row.checksum.toLowerCase()}"`
      : null
    return storedFile(join(this.config.mediaRoot, 'attachments', row.storage_key), row.mime_type, etag)
  }

  /**
   * Open a generated derivative for streaming. The stored key must equal the
   * key this service would have written for the attachment and kind; anything
   * else is treated as absent so a tampered row can never escape the
   * attachments directory.
   */
  async openDerivative(attachmentId: string, kind: DerivativeKind): Promise<StoredAttachmentFile | null> {
    const row = await this.db.selectFrom('attachments').select(['status', 'thumbnail_key', 'preview_key'])
      .where('attachment_id', '=', attachmentId).executeTakeFirst()
    if (!row || row.status !== 'ready') return null
    const key = kind === 'thumbnail' ? row.thumbnail_key : row.preview_key
    if (!key || key !== derivativeKey(attachmentId, kind)) return null
    // No digest is stored for a derivative, so its validator is the usual
    // size-and-mtime pair, derived inside storedFile from the same stat.
    return storedFile(join(this.config.mediaRoot, 'attachments', key), 'image/jpeg', undefined)
  }

  async removeOrphan(accountId: string, attachmentId: string): Promise<void> {
    const keys = await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('attachments').selectAll().where('attachment_id', '=', attachmentId)
        .forUpdate().executeTakeFirst()
      if (!row) return null
      if (row.owner_account_id !== accountId) throw domainError('Attachment unavailable', 'FORBIDDEN')
      if (row.attached_at) throw domainError('Published attachments cannot be removed here', 'CONFLICT')
      const draftReservation = await trx.selectFrom('greenfield_post_draft_content').select('draft_id')
        .where('attachment_id', '=', attachmentId).executeTakeFirst()
      if (draftReservation) throw domainError('Draft attachments must be removed from the draft first', 'CONFLICT')
      const inmailDraftReservation = await trx.selectFrom('greenfield_inmail_draft_attachments').select('attachment_id')
        .where('attachment_id', '=', attachmentId).executeTakeFirst()
      if (inmailDraftReservation) throw domainError('Draft attachments must be removed from the draft first', 'CONFLICT')
      const storyDraftReservation = await trx.selectFrom('greenfield_story_drafts').select('draft_id')
        .where('media_attachment_id', '=', attachmentId).executeTakeFirst()
      if (storyDraftReservation) throw domainError('Draft attachments must be removed from the draft first', 'CONFLICT')
      const scheduledReservation = await trx.selectFrom('greenfield_scheduled_post_content').select('scheduled_post_id')
        .where('attachment_id', '=', attachmentId).executeTakeFirst()
      if (scheduledReservation) throw domainError('Scheduled post attachments must be removed from the scheduled post first', 'CONFLICT')
      const collectReservation = await trx.selectFrom('greenfield_collect_submissions').select('submission_id')
        .where('attachment_id', '=', attachmentId).executeTakeFirst()
      if (collectReservation) throw domainError('Submitted Collect files cannot be removed here', 'CONFLICT')
      const reviewReservation = await trx.selectFrom('greenfield_review_room_versions').select('room_id')
        .where('attachment_id', '=', attachmentId).executeTakeFirst()
      if (reviewReservation) throw domainError('Review room videos cannot be removed here', 'CONFLICT')
      await trx.deleteFrom('attachments').where('attachment_id', '=', attachmentId).execute()
      return {storageKey: row.storage_key, thumbnailKey: row.thumbnail_key, previewKey: row.preview_key}
    })
    if (!keys) return
    const directory = join(this.config.mediaRoot, 'attachments')
    for (const key of [keys.storageKey, keys.thumbnailKey, keys.previewKey]) {
      if (key) await rm(join(directory, key), {force: true})
    }
  }

  private async requireDto(accountId: string, attachmentId: string): Promise<AttachmentDto> {
    const row = await this.db.selectFrom('attachments').selectAll().where('attachment_id', '=', attachmentId).executeTakeFirst()
    if (!row) throw domainError('Attachment not found', 'NOT_FOUND')
    if (row.owner_account_id !== accountId) throw domainError('Attachment unavailable', 'FORBIDDEN')
    return toDto(row, this.config.publicApiUrl)
  }

  /**
   * Generate the thumbnail + preview for a just-completed upload and record
   * their keys. Never throws: any failure (missing tool, undecodable frame)
   * leaves the attachment `ready` with the derivative URLs omitted.
   */
  private async generateDerivatives(
    attachmentId: string,
    sourcePath: string,
    definition: {kind: string; mimeType: string},
  ): Promise<void> {
    try {
      const attachmentsDir = join(this.config.mediaRoot, 'attachments')
      const input = {attachmentsDir, attachmentId, sourcePath, mimeType: definition.mimeType}
      const result = definition.kind === 'image'
        ? await generateImageDerivatives(input)
        : definition.kind === 'video'
          ? await generateVideoPoster(input)
          : null
      if (!result) return
      await this.db.updateTable('attachments').set({
        thumbnail_key: result.thumbnailKey, preview_key: result.previewKey, updated_at: new Date(),
        // Find 992, in the existing metadata JSONB: client hints beside it
        // survive, and upload hints are stripped to width/height/pageCount/
        // duration, so a placeholder can only be the server's own reading
        // of the stored pixels, never smuggled in at upload.
        ...(result.placeholder ? {
          metadata: sql<unknown>`(case when jsonb_typeof(metadata) = 'object' then metadata else '{}'::jsonb end) || ${JSON.stringify({placeholder: result.placeholder})}::jsonb`,
        } : {}),
      }).where('attachment_id', '=', attachmentId).where('status', '=', 'ready').execute()
    } catch {
      // The original upload is already `ready`; derivatives stay absent.
    }
  }

  private async markFailed(attachmentId: string, uploadId: string) {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      const failed = await trx.updateTable('attachment_upload_sessions').set({state: 'failed', updated_at: now})
        .where('upload_id', '=', uploadId).where('state', '=', 'uploading').executeTakeFirst()
      if (failed.numUpdatedRows === 1n) {
        await trx.updateTable('attachments').set({status: 'failed', updated_at: now})
          .where('attachment_id', '=', attachmentId).where('status', '=', 'uploading').execute()
      }
    })
  }

  private async markExpired(attachmentId: string, uploadId: string) {
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('attachments').set({status: 'expired', updated_at: now}).where('attachment_id', '=', attachmentId).execute()
      await trx.updateTable('attachment_upload_sessions').set({state: 'expired', updated_at: now}).where('upload_id', '=', uploadId).execute()
    })
  }
}

export function toDto(row: any, publicApiUrl: string): AttachmentDto {
  const url = row.status === 'ready' ? `${publicApiUrl.replace(/\/+$/, '')}/v1/attachments/${row.attachment_id}/content` : undefined
  return {
    id: row.attachment_id, kind: row.kind, mimeType: row.mime_type, filename: row.original_filename,
    byteSize: Number(row.byte_size), checksum: row.checksum ?? undefined, status: row.status,
    width: row.width ?? undefined, height: row.height ?? undefined, duration: row.duration_seconds ?? undefined,
    pageCount: row.page_count ?? undefined, originalURL: url,
    previewURL: row.preview_key ? `${publicApiUrl.replace(/\/+$/, '')}/v1/attachments/${row.attachment_id}/preview` : undefined,
    thumbnailURL: row.thumbnail_key ? `${publicApiUrl.replace(/\/+$/, '')}/v1/attachments/${row.attachment_id}/thumbnail` : undefined,
    // Find 856: only an image can carry one, and only a well-formed
    // stored point is ever advertised.
    focalPoint: row.kind === 'image' ? focalPointFromMetadata(row.metadata) : undefined,
    // Only a ready image or video, and only on a DTO the caller was
    // already authorised to read: the placeholder is never more public
    // than the picture, and there is no placeholder endpoint.
    placeholder: row.status === 'ready' && (row.kind === 'image' || row.kind === 'video')
      ? storedPlaceholder(row.metadata) ?? undefined
      : undefined,
  }
}

export type AttachmentMediaFacts = {
  thumbnailURL?: string
  previewURL?: string
  /** Canonical display dimensions; both set or both omitted. */
  width?: number
  height?: number
}

/**
 * Derivative URLs and canonical display dimensions for a batch of ready
 * attachments, keyed by attachment id. A URL is included only when its
 * key is set, so callers never advertise a thumbnail/preview that would
 * 404; dimensions are included even without derivatives (a HEIC whose
 * pixel decoder was absent still has a truthful size), and only as a
 * pair. Used by story DTOs, which embed attachments without going
 * through {@link toDto}; authorisation stays the caller's job and must
 * happen before any of this is emitted for an item.
 */
export async function mediaFactsForAttachments(
  db: ModulaDb,
  publicApiUrl: string,
  attachmentIds: (string | null | undefined)[],
): Promise<Map<string, AttachmentMediaFacts>> {
  const facts = new Map<string, AttachmentMediaFacts>()
  const ids = [...new Set(attachmentIds.filter((id): id is string => Boolean(id)))]
  if (ids.length === 0) return facts
  const rows = await db.selectFrom('attachments')
    .select(['attachment_id', 'thumbnail_key', 'preview_key', 'width', 'height'])
    .where('attachment_id', 'in', ids).where('status', '=', 'ready').execute()
  for (const row of rows) {
    const entry: AttachmentMediaFacts = {}
    if (row.thumbnail_key) entry.thumbnailURL = derivativeUrl(publicApiUrl, row.attachment_id, 'thumbnail')
    if (row.preview_key) entry.previewURL = derivativeUrl(publicApiUrl, row.attachment_id, 'preview')
    if (row.width !== null && row.height !== null && row.width > 0 && row.height > 0) {
      entry.width = row.width
      entry.height = row.height
    }
    if (entry.thumbnailURL || entry.previewURL || entry.width !== undefined) facts.set(row.attachment_id, entry)
  }
  return facts
}

/**
 * Stat one stored file. `etag` is the caller's reliable validator, null for
 * none, or undefined to derive a size-and-mtime validator from the stat.
 * A missing path, or anything that is not a regular file, is absent.
 */
async function storedFile(
  path: string,
  contentType: string,
  etag: string | null | undefined,
): Promise<StoredAttachmentFile | null> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch {
    return null
  }
  if (!info.isFile()) return null
  return {
    contentType,
    size: info.size,
    etag: etag === undefined ? `"${info.size}-${Math.trunc(info.mtimeMs)}"` : etag,
    openStream: range => range
      ? createReadStream(path, {start: range.start, end: range.end})
      : createReadStream(path),
  }
}

async function readPrefix(path: string, byteCount = 32): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(byteCount)
    const result = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, result.bytesRead)
  } finally {
    await handle.close()
  }
}

export function verifyAttachmentSignature(mime: string, bytes: Buffer): void {
  const ascii = bytes.toString('ascii')
  const hex = bytes.toString('hex')
  const isoBrand = ascii.slice(8, 12)
  const mp4VideoBrands = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V '])
  const mp4AudioBrands = new Set(['M4A ', 'M4B ', 'isom', 'mp41', 'mp42'])
  const ok =
    (mime === 'image/jpeg' && hex.startsWith('ffd8ff')) ||
    (mime === 'image/png' && hex.startsWith('89504e470d0a1a0a')) ||
    (mime === 'image/webp' && ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') ||
    (mime === 'image/gif' && (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a'))) ||
    (mime === 'image/heic' && ascii.slice(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(isoBrand)) ||
    (mime === 'video/mp4' && ascii.slice(4, 8) === 'ftyp' && mp4VideoBrands.has(isoBrand)) ||
    (mime === 'video/quicktime' && ascii.slice(4, 8) === 'ftyp' && isoBrand === 'qt  ') ||
    (mime === 'audio/mp4' && ascii.slice(4, 8) === 'ftyp' && mp4AudioBrands.has(isoBrand)) ||
    (mime === 'audio/mpeg' && (ascii.startsWith('ID3') || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0))) ||
    (mime === 'audio/wav' && ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WAVE') ||
    (mime === 'application/pdf' && ascii.startsWith('%PDF-')) ||
    ((mime.includes('openxmlformats') || ['application/msword', 'application/vnd.ms-powerpoint', 'application/vnd.ms-excel'].includes(mime)) &&
      (hex.startsWith('504b0304') || hex.startsWith('d0cf11e0a1b11ae1'))) ||
    (mime === 'application/zip' && hex.startsWith('504b0304')) ||
    ((mime === 'text/rtf' || mime === 'application/rtf') && ascii.startsWith('{\\rtf')) ||
    (mime === 'text/plain' && !bytes.includes(0))
  if (!ok) throw domainError('Attachment bytes do not match declared MIME type', 'VALIDATION_FAILED')
}

/**
 * Extract coded image dimensions from a bounded prefix rather than trusting
 * client metadata. This is the upload gate for JPEG/PNG/WebP; the canonical
 * stored size is the display size from image-metadata.ts (which also covers
 * HEIC and applies rotation), with this as its fallback.
 */
export function inspectImageDimensions(mime: string, bytes: Buffer): {width: number; height: number} | null {
  if (mime === 'image/gif' && bytes.length >= 10 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    // Logical screen descriptor: canvas width/height, little-endian.
    return validDimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
  }
  if (mime === 'image/png' && bytes.length >= 24 && bytes.subarray(12, 16).toString('ascii') === 'IHDR') {
    return validDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  }
  if (mime === 'image/jpeg') {
    let offset = 2
    const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue }
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
      const marker = bytes[offset]
      offset += 1
      if (marker === undefined || marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) break
      const length = bytes.readUInt16BE(offset)
      if (length < 2 || offset + length > bytes.length) break
      if (startOfFrame.has(marker) && length >= 7) {
        return validDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))
      }
      offset += length
    }
  }
  if (mime === 'image/webp' && bytes.length >= 30) {
    const chunk = bytes.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X') {
      const width = 1 + bytes.readUIntLE(24, 3)
      const height = 1 + bytes.readUIntLE(27, 3)
      return validDimensions(width, height)
    }
    if (chunk === 'VP8 ' && bytes.subarray(23, 26).toString('hex') === '9d012a') {
      return validDimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f && bytes.length >= 25) {
      const width = 1 + (bytes[21] ?? 0) + (((bytes[22] ?? 0) & 0x3f) << 8)
      const height = 1 + (((bytes[22] ?? 0) & 0xc0) >> 6) + ((bytes[23] ?? 0) << 2) + (((bytes[24] ?? 0) & 0x0f) << 10)
      return validDimensions(width, height)
    }
  }
  return null
}

function validDimensions(width: number, height: number): {width: number; height: number} | null {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 && width <= 100_000 && height <= 100_000
    ? {width, height}
    : null
}

function normalizeChecksum(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) throw domainError('Checksum must be SHA-256 hex', 'VALIDATION_FAILED')
  return value.toLowerCase()
}

function clientMetadata(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const source = value as Record<string, unknown>
  const output: Record<string, number> = {}
  for (const key of ['width', 'height', 'pageCount'] as const) {
    const candidate = source[key]
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0) output[key] = candidate
  }
  if (typeof source.duration === 'number' && Number.isFinite(source.duration) && source.duration >= 0) {
    output.duration = source.duration
  }
  return output
}
