import {sql, type Kysely, type Transaction} from 'kysely'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {parseImport, type ImportFormat, type ParsedImport} from './parsers.js'

/**
 * SWITCHING-01: dry run, commit, undo, provenance.
 *
 * There is no first-party contacts, calendar or notes domain on the server
 * today (checked live 2026-12-12: no such domain, no vCard/iCalendar code
 * anywhere), so imported records live in their own account-private library
 * and are readable through this API. They are not written into Vault Notes
 * or any module's records behind that module's back; a module adopting
 * imported records is a later, consented step. Nothing here pretends a
 * contacts app exists.
 *
 * * Dry run parses and stores nothing at all — not even the file hash.
 * * Commit re-parses the same bytes server-side. A client preview is never
 *   trusted, so what was previewed and what lands cannot diverge by tampering.
 * * The same file committed twice returns the first batch instead of
 *   duplicating a life. Records already present from another file are
 *   counted as duplicates by content hash, never by the file's own UID.
 * * Undo hard-deletes the batch's records and keeps a tombstone batch row
 *   (filename, file hash, counts, when) so the person can still see what
 *   they imported and removed. Undo only ever touches records that batch
 *   created: a record that already existed belongs to its first batch.
 * * Every record carries its provenance: batch, source position, source UID,
 *   parser version (on the batch), file hash (on the batch).
 */

type Exec = Kysely<Database> | Transaction<Database>

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export type ImportInput = {format: unknown; filename: unknown; content: unknown}

type BatchRow = {
  id: string
  format: string
  source_filename: string
  file_sha256: string
  parser_version: string
  record_count: number
  skipped_count: number
  duplicate_count: number
  status: string
  created_at: Date
  undone_at: Date | null
}

function toBatch(row: BatchRow) {
  return {
    id: row.id,
    format: row.format as ImportFormat,
    sourceFilename: row.source_filename,
    fileSha256: row.file_sha256,
    parserVersion: row.parser_version,
    recordCount: row.record_count,
    skippedCount: row.skipped_count,
    duplicateCount: row.duplicate_count,
    status: row.status,
    createdAt: row.created_at,
    undoneAt: row.undone_at,
  }
}

const BATCH_COLUMNS = sql`id, format, source_filename, file_sha256, parser_version,
  record_count, skipped_count, duplicate_count, status, created_at, undone_at`

function preview(parsed: ParsedImport, alreadyPresent: number) {
  return {
    format: parsed.format,
    sourceFilename: parsed.sourceFilename,
    fileSha256: parsed.fileSha256,
    parserVersion: parsed.parserVersion,
    // A bounded sample, so a dry run of 1,000 contacts is a preview and not
    // an echo of the whole file back over the wire.
    sample: parsed.records.slice(0, 10).map(r => ({
      kind: r.kind, sourceIndex: r.sourceIndex, sourceUid: r.sourceUid, payload: r.payload,
    })),
    importableCount: parsed.records.length - alreadyPresent,
    alreadyPresentCount: alreadyPresent,
    duplicateCountWithinFile: parsed.duplicateCountWithinFile,
    skippedCount: parsed.skippedCount,
    errors: parsed.errors,
    warnings: parsed.warnings,
  }
}

export class ImportsService {
  constructor(private readonly db: ModulaDb) {}

  private async presentHashes(db: Exec, accountId: string, hashes: string[]): Promise<Set<string>> {
    if (hashes.length === 0) return new Set()
    const rows = await sql<{content_sha256: string}>`
      SELECT content_sha256 FROM greenfield_imported_records
      WHERE account_id = ${accountId} AND content_sha256 = ANY(${hashes})`.execute(db)
    return new Set(rows.rows.map(r => r.content_sha256))
  }

  async dryRun(accountId: string, input: ImportInput) {
    const parsed = parseImport(input.format, input.filename, input.content)
    const present = await this.presentHashes(this.db, accountId, parsed.records.map(r => r.contentSha256))
    const existing = await this.committedBatch(this.db, accountId, parsed)
    return {...preview(parsed, present.size), alreadyImportedBatchId: existing?.id ?? null, stored: false}
  }

  private async committedBatch(db: Exec, accountId: string, parsed: ParsedImport): Promise<BatchRow | null> {
    const rows = await sql<BatchRow>`
      SELECT ${BATCH_COLUMNS} FROM greenfield_import_batches
      WHERE account_id = ${accountId} AND format = ${parsed.format}
        AND file_sha256 = ${parsed.fileSha256} AND status = 'committed'`.execute(db)
    return rows.rows[0] ?? null
  }

  async commit(accountId: string, input: ImportInput) {
    const parsed = parseImport(input.format, input.filename, input.content)
    return this.db.transaction().execute(async trx => {
      // One import at a time per account: the partial unique index is the
      // backstop, the lock keeps the duplicate counts honest under a race.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'imports:' + accountId}))`.execute(trx)
      const existing = await this.committedBatch(trx, accountId, parsed)
      if (existing) return {batch: toBatch(existing), created: false, errors: parsed.errors, warnings: parsed.warnings}
      const present = await this.presentHashes(trx, accountId, parsed.records.map(r => r.contentSha256))
      const fresh = parsed.records.filter(r => !present.has(r.contentSha256))
      const usage = await sql<{batches: number; records: number}>`
        SELECT (SELECT count(*)::int FROM greenfield_import_batches WHERE account_id = ${accountId} AND undone_at IS NULL) AS batches,
               (SELECT count(*)::int FROM greenfield_imported_records WHERE account_id = ${accountId}) AS records`.execute(trx)
      if (usage.rows[0]!.batches >= 100 || usage.rows[0]!.records + fresh.length > 10000) {
        fail('CONFLICT', 'Undo an earlier import before adding more records')
      }
      const id = uuidv7()
      const duplicateCount = present.size + parsed.duplicateCountWithinFile
      const inserted = await sql<BatchRow>`
        INSERT INTO greenfield_import_batches
          (id, account_id, format, source_filename, file_sha256, parser_version,
           record_count, skipped_count, duplicate_count)
        VALUES (${id}, ${accountId}, ${parsed.format}, ${parsed.sourceFilename},
                ${parsed.fileSha256}, ${parsed.parserVersion}, ${fresh.length},
                ${parsed.skippedCount}, ${duplicateCount})
        RETURNING ${BATCH_COLUMNS}`.execute(trx)
      for (const record of fresh) {
        await sql`
          INSERT INTO greenfield_imported_records
            (id, batch_id, account_id, kind, source_index, source_uid, content_sha256, payload)
          VALUES (${uuidv7()}, ${id}, ${accountId}, ${record.kind}, ${record.sourceIndex},
                  ${record.sourceUid}, ${record.contentSha256}, ${JSON.stringify(record.payload)}::jsonb)
          ON CONFLICT (account_id, kind, content_sha256) DO NOTHING`.execute(trx)
      }
      return {batch: toBatch(inserted.rows[0]!), created: true, errors: parsed.errors, warnings: parsed.warnings}
    })
  }

  async listBatches(accountId: string, limit: number) {
    const rows = await sql<BatchRow>`
      SELECT ${BATCH_COLUMNS} FROM greenfield_import_batches
      WHERE account_id = ${accountId} ORDER BY created_at DESC, id DESC LIMIT ${limit}`.execute(this.db)
    return {items: rows.rows.map(toBatch)}
  }

  async listRecords(accountId: string, kind: string | null, limit: number) {
    if (kind !== null && !['contact', 'event', 'note'].includes(kind)) {
      fail('VALIDATION_FAILED', 'Kind must be contact, event or note')
    }
    const rows = await sql<{
      id: string; batch_id: string; kind: string; source_index: number
      source_uid: string | null; payload: Record<string, unknown>; created_at: Date
      source_filename: string; file_sha256: string; parser_version: string; format: string
    }>`
      SELECT r.id, r.batch_id, r.kind, r.source_index, r.source_uid, r.payload, r.created_at,
             b.source_filename, b.file_sha256, b.parser_version, b.format
      FROM greenfield_imported_records r
      JOIN greenfield_import_batches b ON b.id = r.batch_id
      WHERE r.account_id = ${accountId} AND (${kind}::text IS NULL OR r.kind = ${kind})
      ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit}`.execute(this.db)
    return {
      items: rows.rows.map(r => ({
        id: r.id,
        kind: r.kind,
        payload: r.payload,
        importedAt: r.created_at,
        provenance: {
          batchId: r.batch_id,
          format: r.format,
          sourceFilename: r.source_filename,
          fileSha256: r.file_sha256,
          parserVersion: r.parser_version,
          sourceIndex: r.source_index,
          sourceUid: r.source_uid,
        },
      })),
    }
  }

  async undo(accountId: string, batchId: string) {
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'imports:' + accountId}))`.execute(trx)
      const rows = await sql<BatchRow>`
        SELECT ${BATCH_COLUMNS} FROM greenfield_import_batches
        WHERE id = ${batchId} AND account_id = ${accountId} FOR UPDATE`.execute(trx)
      const batch = rows.rows[0]
      if (!batch) fail('NOT_FOUND', 'Import not found')
      if (batch.status === 'undone') return {batch: toBatch(batch), removedCount: 0}
      const deleted = await sql`
        DELETE FROM greenfield_imported_records
        WHERE batch_id = ${batchId} AND account_id = ${accountId}`.execute(trx)
      const updated = await sql<BatchRow>`
        UPDATE greenfield_import_batches
        SET status = 'undone', undone_at = NOW()
        WHERE id = ${batchId} AND account_id = ${accountId}
        RETURNING ${BATCH_COLUMNS}`.execute(trx)
      return {batch: toBatch(updated.rows[0]!), removedCount: Number(deleted.numAffectedRows ?? 0)}
    })
  }
}
