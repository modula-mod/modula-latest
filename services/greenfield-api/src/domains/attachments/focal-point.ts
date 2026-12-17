import type {AttachmentFocalPointDto} from '@modula/api-contracts'
import type {ModulaDb} from '../../database/client.js'
import {domainError} from './policy.js'

/**
 * Find 856 — Keep This in Frame.
 *
 * The author of an image chooses one normalised point a crop must not
 * lose. The point lives in the attachment's existing `metadata` JSONB
 * (migration 057), so this needs no new column: upload-time client hints
 * in that object are stripped to width/height/pageCount/duration by
 * `clientMetadata`, so a focal point can only ever arrive through the
 * validated owner endpoint below, never smuggled in at upload.
 *
 * Coordinates are in the image as displayed — orientation already
 * applied by the client that showed the editor — with (0, 0) at the
 * top-left and (1, 1) at the bottom-right. The server stores the
 * author's choice and nothing else: no face or subject detection, the
 * original bytes are unchanged, and a focal point is not redaction.
 * Opaque (encrypted) blobs are kind `unknown`, never `image`, so they
 * can never carry one.
 */

const METADATA_KEY = 'focalPoint'

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function coordinate(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null
  // Four decimals is finer than any crop; quantising keeps the stored
  // value exactly what the API returns, with no float tail.
  return Math.round(value * 10_000) / 10_000
}

/** Validate a client-supplied point, or throw VALIDATION_FAILED. */
export function parseFocalPointInput(input: unknown): AttachmentFocalPointDto {
  const body = plainObject(input)
  const x = coordinate(body?.x)
  const y = coordinate(body?.y)
  if (!body || x === null || y === null || Object.keys(body).some(key => key !== 'x' && key !== 'y')) {
    throw domainError('focal point must be exactly {x, y}, each a number between 0 and 1', 'VALIDATION_FAILED')
  }
  return {x, y}
}

/**
 * The stored point, or undefined. Anything malformed in the JSONB —
 * a hand-edited row, a future shape — reads as no focal point rather
 * than a guessed one.
 */
export function focalPointFromMetadata(metadata: unknown): AttachmentFocalPointDto | undefined {
  const stored = plainObject(plainObject(metadata)?.[METADATA_KEY])
  if (!stored) return undefined
  const x = coordinate(stored.x)
  const y = coordinate(stored.y)
  return x === null || y === null ? undefined : {x, y}
}

export class AttachmentFocalPointService {
  constructor(private readonly db: ModulaDb) {}

  async set(accountId: string, attachmentId: string, input: unknown): Promise<AttachmentFocalPointDto> {
    const point = parseFocalPointInput(input)
    await this.update(accountId, attachmentId, metadata => ({...metadata, [METADATA_KEY]: point}))
    return point
  }

  /** Idempotent: clearing an image with no focal point still succeeds. */
  async clear(accountId: string, attachmentId: string): Promise<void> {
    await this.update(accountId, attachmentId, metadata => {
      const next = {...metadata}
      delete next[METADATA_KEY]
      return next
    })
  }

  private async update(
    accountId: string,
    attachmentId: string,
    change: (metadata: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('attachments')
        .select(['owner_account_id', 'kind', 'status', 'metadata'])
        .where('attachment_id', '=', attachmentId)
        .forUpdate().executeTakeFirst()
      // Missing and someone else's read the same: knowing an attachment
      // id never confirms the attachment exists.
      if (!row || row.owner_account_id !== accountId) throw domainError('Attachment not found', 'NOT_FOUND')
      if (row.kind !== 'image') throw domainError('Only an image can have a focal point', 'VALIDATION_FAILED')
      if (row.status !== 'ready') throw domainError('Attachment is not ready', 'CONFLICT')
      await trx.updateTable('attachments').set({
        // Existing hints in the object are preserved; only our key moves.
        metadata: change(plainObject(row.metadata) ?? {}),
        updated_at: new Date(),
      }).where('attachment_id', '=', attachmentId).execute()
    })
  }
}
