import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

/**
 * Find 112, server slice: the caller's own server-recorded storage.
 *
 * This is deliberately not a device storage ledger. The only byte totals
 * returned are sizes the server already records: verified ready attachment
 * originals and Nodus backup snapshots. Declared sizes of non-ready uploads
 * are kept separate because an upload session is not stored content.
 * Derivative files and inline story files have no recorded byte size, so
 * they are counted with recordedBytes null rather than statted ad hoc or
 * estimated. Cache, packages, games, offline documents, quotas, eviction
 * and keep-for rules do not exist server-side yet and say so explicitly.
 */

type TotalRow = {count: string; recorded_bytes: string}
type KindRow = TotalRow & {kind: string}
type StatusRow = {status: string; count: string; declared_bytes: string}
type SurfaceRow = TotalRow & {surface: string}

const total = (row: TotalRow | undefined) => ({
  count: Number(row?.count ?? 0),
  recordedBytes: row?.recorded_bytes ?? '0',
})

/**
 * The one live-reservation definition, shared by the orphan-candidate and
 * surface queries so they cannot drift (attachment alias `a` in both).
 * Draft rows survive death — story-draft remove only sets deleted_at,
 * scheduled cancel keeps its content rows — so a bare EXISTS on the
 * binding table counts dead reservations as live. Live means an editing,
 * undeleted draft (mirroring domains/drafts/attachment-binding.ts, plus
 * the state test so sent/published drafts hold nothing), or a scheduled
 * post that is pending, publishing or failed. Publishing is in flight
 * and failed is retryable in place (the retry endpoint reuses the same
 * content rows), so both still hold their file and must never be offered
 * as clearable; binding itself only ever needs to refuse pending, but
 * storage honesty is wider. Cancelled and sent scheduled posts, and
 * deleted, sent or published drafts, are not live reservations — but
 * their surviving binding rows still make the existing delete refuse
 * the file (AttachmentService.removeOrphan rejects any row in the four
 * binding tables, live or dead). The summary therefore never presents
 * the orphan-candidate total as recoverable: it splits it into
 * deletable now (no binding row at all, mirroring every refusal check
 * in that delete) and blocked by dead rows (409 today, no purge date
 * promised — a cancelled scheduled post keeps its content rows
 * indefinitely). Widening deletion to clean dead bindings is a design
 * decision this summary does not take on its own.
 */
const liveReservation = () => sql<boolean>`(
  EXISTS (SELECT 1 FROM greenfield_post_draft_content r
          JOIN greenfield_post_drafts d ON d.draft_id = r.draft_id
          WHERE r.attachment_id = a.attachment_id
            AND d.deleted_at IS NULL AND d.state = 'editing')
  OR EXISTS (SELECT 1 FROM greenfield_inmail_draft_attachments r
             JOIN greenfield_inmail_drafts d ON d.draft_id = r.draft_id
             WHERE r.attachment_id = a.attachment_id
               AND d.deleted_at IS NULL AND d.state = 'editing')
  OR EXISTS (SELECT 1 FROM greenfield_story_drafts r
             WHERE r.media_attachment_id = a.attachment_id
               AND r.deleted_at IS NULL AND r.state = 'editing')
  OR EXISTS (SELECT 1 FROM greenfield_scheduled_post_content r
             JOIN greenfield_scheduled_posts s ON s.scheduled_post_id = r.scheduled_post_id
             WHERE r.attachment_id = a.attachment_id
               AND s.state IN ('pending', 'publishing', 'failed')))`

export class StorageSummaryService {
  constructor(private readonly db: ModulaDb) {}

  async ownSummary(accountId: string) {
    const [ready, byKind, attachmentState, nonReady, surfaces, backups, inlineStories] = await Promise.all([
      sql<TotalRow>`
        SELECT count(*)::text AS count, COALESCE(sum(byte_size), 0)::text AS recorded_bytes
        FROM attachments WHERE owner_account_id = ${accountId} AND status = 'ready'
      `.execute(this.db),
      sql<KindRow>`
        SELECT kind, count(*)::text AS count, COALESCE(sum(byte_size), 0)::text AS recorded_bytes
        FROM attachments WHERE owner_account_id = ${accountId} AND status = 'ready'
        GROUP BY kind ORDER BY kind
      `.execute(this.db),
      sql<{attached_count: string; attached_bytes: string; unattached_count: string; unattached_bytes: string;
        orphan_count: string; orphan_bytes: string; deletable_count: string; deletable_bytes: string;
        blocked_count: string; blocked_bytes: string; blocked_post_draft_count: string; blocked_post_draft_bytes: string;
        blocked_inmail_draft_count: string; blocked_inmail_draft_bytes: string;
        blocked_story_draft_count: string; blocked_story_draft_bytes: string;
        blocked_scheduled_count: string; blocked_scheduled_bytes: string;
        thumbnail_count: string; preview_count: string}>`
        SELECT
          count(*) FILTER (WHERE attached_at IS NOT NULL)::text AS attached_count,
          COALESCE(sum(byte_size) FILTER (WHERE attached_at IS NOT NULL), 0)::text AS attached_bytes,
          count(*) FILTER (WHERE attached_at IS NULL)::text AS unattached_count,
          COALESCE(sum(byte_size) FILTER (WHERE attached_at IS NULL), 0)::text AS unattached_bytes,
          count(*) FILTER (WHERE orphan)::text AS orphan_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan), 0)::text AS orphan_bytes,
          count(*) FILTER (WHERE orphan AND NOT bound)::text AS deletable_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan AND NOT bound), 0)::text AS deletable_bytes,
          count(*) FILTER (WHERE orphan AND bound)::text AS blocked_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan AND bound), 0)::text AS blocked_bytes,
          count(*) FILTER (WHERE orphan AND post_draft_row)::text AS blocked_post_draft_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan AND post_draft_row), 0)::text AS blocked_post_draft_bytes,
          count(*) FILTER (WHERE orphan AND inmail_draft_row)::text AS blocked_inmail_draft_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan AND inmail_draft_row), 0)::text AS blocked_inmail_draft_bytes,
          count(*) FILTER (WHERE orphan AND story_draft_row)::text AS blocked_story_draft_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan AND story_draft_row), 0)::text AS blocked_story_draft_bytes,
          count(*) FILTER (WHERE orphan AND scheduled_row)::text AS blocked_scheduled_count,
          COALESCE(sum(byte_size) FILTER (WHERE orphan AND scheduled_row), 0)::text AS blocked_scheduled_bytes,
          count(*) FILTER (WHERE thumbnail_key IS NOT NULL)::text AS thumbnail_count,
          count(*) FILTER (WHERE preview_key IS NOT NULL)::text AS preview_count
        FROM (
          SELECT flagged.*,
            (attached_at IS NULL AND NOT reserved) AS orphan,
            (post_draft_row OR inmail_draft_row OR story_draft_row OR scheduled_row) AS bound
          FROM (
            SELECT a.*,
              ${liveReservation()} AS reserved,
              EXISTS (SELECT 1 FROM greenfield_post_draft_content r
                      WHERE r.attachment_id = a.attachment_id) AS post_draft_row,
              EXISTS (SELECT 1 FROM greenfield_inmail_draft_attachments r
                      WHERE r.attachment_id = a.attachment_id) AS inmail_draft_row,
              EXISTS (SELECT 1 FROM greenfield_story_drafts r
                      WHERE r.media_attachment_id = a.attachment_id) AS story_draft_row,
              EXISTS (SELECT 1 FROM greenfield_scheduled_post_content r
                      WHERE r.attachment_id = a.attachment_id) AS scheduled_row
            FROM attachments a
            WHERE a.owner_account_id = ${accountId} AND a.status = 'ready'
          ) flagged
        ) own
      `.execute(this.db),
      sql<StatusRow>`
        SELECT status, count(*)::text AS count, COALESCE(sum(byte_size), 0)::text AS declared_bytes
        FROM attachments WHERE owner_account_id = ${accountId} AND status <> 'ready'
        GROUP BY status ORDER BY status
      `.execute(this.db),
      // Classification by current bindings only. A row can in principle
      // carry more than one binding, so surfaces may overlap and must
      // never be summed into the total; unclassified means none of the
      // named bindings was found, not that the file is safe to clear.
      sql<SurfaceRow>`
        WITH own AS (
          SELECT a.attachment_id, a.byte_size,
            (EXISTS (SELECT 1 FROM post_content c JOIN posts p ON p.id = c.post_id
                      WHERE c.attachment_id = a.attachment_id AND p.deleted_at IS NULL)
             OR EXISTS (SELECT 1 FROM greenfield_post_articles ar JOIN posts p ON p.id = ar.post_id
                      WHERE ar.header_image_attachment_id = a.attachment_id AND p.deleted_at IS NULL)) AS is_posts,
            EXISTS (SELECT 1 FROM greenfield_comments c
                    WHERE c.deleted_at IS NULL
                      AND c.media @> jsonb_build_array(jsonb_build_object('type', 'attachment', 'attachmentId', a.attachment_id))) AS is_comments,
            EXISTS (SELECT 1 FROM greenfield_story_items i JOIN greenfield_story_groups g ON g.group_id = i.group_id
                    WHERE i.attachment_id = a.attachment_id AND i.deleted_at IS NULL AND g.deleted_at IS NULL) AS is_stories,
            EXISTS (SELECT 1 FROM greenfield_message_attachments m
                    JOIN greenfield_conversation_messages cm ON cm.message_id = m.message_id
                    WHERE m.attachment_id = a.attachment_id AND cm.deleted_at IS NULL) AS is_messages,
            EXISTS (SELECT 1 FROM profile_media pm WHERE pm.attachment_id = a.attachment_id) AS is_identity,
            (EXISTS (SELECT 1 FROM greenfield_communities c WHERE c.deleted_at IS NULL
                      AND (c.icon_attachment_id = a.attachment_id OR c.cover_attachment_id = a.attachment_id))
             OR EXISTS (SELECT 1 FROM greenfield_community_events e
                      WHERE e.cover_attachment_id = a.attachment_id AND e.deleted_at IS NULL)) AS is_communities,
            ${liveReservation()} AS is_drafts,
            EXISTS (SELECT 1 FROM greenfield_finance_entries f
                    WHERE f.receipt_attachment_id = a.attachment_id AND f.deleted_at IS NULL) AS is_finance,
            EXISTS (SELECT 1 FROM greenfield_module_record_media_bindings b
                    WHERE b.asset_id = a.attachment_id) AS is_module_records
          FROM attachments a
          WHERE a.owner_account_id = ${accountId} AND a.status = 'ready'
        ), flagged AS (
          SELECT *, NOT (is_posts OR is_comments OR is_stories OR is_messages OR is_identity
            OR is_communities OR is_drafts OR is_finance OR is_module_records) AS is_unclassified
          FROM own
        )
        SELECT surface, count(*)::text AS count, COALESCE(sum(byte_size), 0)::text AS recorded_bytes
        FROM flagged
        CROSS JOIN LATERAL (VALUES
          ('posts', is_posts), ('comments', is_comments), ('stories', is_stories),
          ('messages', is_messages), ('identity', is_identity), ('communities', is_communities),
          ('draftOrScheduledReservations', is_drafts), ('financeReceipts', is_finance),
          ('moduleRecords', is_module_records), ('unclassified', is_unclassified)
        ) AS s(surface, applies)
        WHERE applies
        GROUP BY surface ORDER BY surface
      `.execute(this.db),
      sql<TotalRow>`
        SELECT count(*)::text AS count, COALESCE(sum(byte_size), 0)::text AS recorded_bytes
        FROM greenfield_nodus_backup_snapshots WHERE account_id = ${accountId}
      `.execute(this.db),
      sql<{count: string}>`
        SELECT count(*)::text AS count
        FROM greenfield_story_items i
        JOIN greenfield_story_groups g ON g.group_id = i.group_id
        JOIN actors a ON a.id = g.owner_actor_id
        WHERE a.account_id = ${accountId} AND i.attachment_id IS NULL
          AND i.media_file_name IS NOT NULL AND i.status = 'ready'
          AND i.deleted_at IS NULL AND g.deleted_at IS NULL
      `.execute(this.db),
    ])

    const readyTotal = total(ready.rows[0])
    const backupTotal = total(backups.rows[0])
    const state = attachmentState.rows[0]
    const part = (count: string | undefined, recordedBytes: string | undefined) => ({
      count: Number(count ?? 0), recordedBytes: recordedBytes ?? '0',
    })
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      scope: 'own-server-recorded' as const,
      // Ready originals plus backup snapshots only; unmeasured files below
      // are excluded, so this is a known floor, not a disk total.
      knownRecordedBytes: (BigInt(readyTotal.recordedBytes) + BigInt(backupTotal.recordedBytes)).toString(),
      attachments: {
        ready: readyTotal,
        byKind: byKind.rows.map(row => ({kind: row.kind, ...total(row)})),
        attached: {count: Number(state?.attached_count ?? 0), recordedBytes: state?.attached_bytes ?? '0'},
        unattached: {count: Number(state?.unattached_count ?? 0), recordedBytes: state?.unattached_bytes ?? '0'},
        orphanCandidates: {
          ...part(state?.orphan_count, state?.orphan_bytes),
          definition: 'ready, unattached, and held by no live reservation (an editing, undeleted draft, or a pending, publishing or failed scheduled post); deleted, cancelled, sent and published rows are not live reservations. This total is not recoverable storage: only deletableNow can be cleared today, and blockedByDeadRows cannot',
          deletableNow: {
            ...part(state?.deletable_count, state?.deletable_bytes),
            definition: 'orphan candidates with no post-draft, In-Mail-draft, story-draft or scheduled-post binding row at all, matching every refusal check in the existing single-attachment delete at summary time; this is the only part of the total that is recoverable today',
            deletion: 'existing-single-attachment-delete-only' as const,
          },
          blockedByDeadRows: {
            ...part(state?.blocked_count, state?.blocked_bytes),
            definition: 'orphan candidates still referenced by a non-live draft or scheduled-post row, for example a cancelled or sent scheduled post or a deleted, sent or published draft; the existing delete refuses these with 409, so these bytes are not recoverable through any current endpoint and no date when they will be is promised',
            reasons: [
              {reason: 'postDraftRow', ...part(state?.blocked_post_draft_count, state?.blocked_post_draft_bytes)},
              {reason: 'inMailDraftRow', ...part(state?.blocked_inmail_draft_count, state?.blocked_inmail_draft_bytes)},
              {reason: 'storyDraftRow', ...part(state?.blocked_story_draft_count, state?.blocked_story_draft_bytes)},
              {reason: 'scheduledPostRow', ...part(state?.blocked_scheduled_count, state?.blocked_scheduled_bytes)},
            ],
            // One file can carry more than one dead binding row, so the
            // reasons can add up to more than the blocked total, which
            // counts each file once.
            reasonsMayOverlap: true,
          },
        },
        surfaces: surfaces.rows.map(row => ({surface: row.surface, ...total(row)})),
        surfacesMayOverlap: true,
        derivatives: {
          thumbnailCount: Number(state?.thumbnail_count ?? 0),
          previewCount: Number(state?.preview_count ?? 0),
          recordedBytes: null,
          unavailableReason: 'derivative byte sizes are not recorded',
        },
        nonReady: nonReady.rows.map(row => ({
          status: row.status, count: Number(row.count), declaredBytes: row.declared_bytes,
        })),
      },
      nodusBackups: backupTotal,
      unmeasured: {
        inlineStoryFiles: {
          count: Number(inlineStories.rows[0]?.count ?? 0),
          recordedBytes: null,
          unavailableReason: 'inline story byte sizes are not recorded',
        },
      },
      unavailable: [
        {key: 'deviceCache', reason: 'no device storage ledger is reported to the server'},
        {key: 'packagesAndGames', reason: 'installed package and game bytes are device state, not own server storage'},
        {key: 'offlineAndLocalOnly', reason: 'unsynced and local-only content is invisible to the server and must never be auto-cleared from this summary'},
        {key: 'perChatAndPerModule', reason: 'surfaces are totals only; no per-chat or per-module breakdown yet'},
        {key: 'quota', reason: 'no own-storage quota exists'},
        {key: 'rulesAndEviction', reason: 'keep-for, max-cache, mobile-data and auto-clear rules need a storage ledger, sync checks and consent; none are faked here'},
        {key: 'actualDiskBytes', reason: 'totals are recorded sizes, not a live filesystem audit'},
      ],
    }
  }
}
