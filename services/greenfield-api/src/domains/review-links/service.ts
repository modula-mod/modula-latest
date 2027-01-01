import {createHash, randomBytes, randomUUID} from 'node:crypto'
import type {AppConfig} from '../../config/index.js'
import type {ModulaDb} from '../../database/client.js'
import {AttachmentService, type StoredAttachmentFile} from '../attachments/service.js'
import {domainError} from '../attachments/policy.js'

/**
 * Find 555 — private time-coded review links, each with its own
 * permissions. Authenticated slice only, following the collect-links
 * precedent (#514): no anonymous abuse infrastructure exists, so every
 * route needs a session and the token travels in POST bodies, never URLs.
 *
 * A room versions an owner's own unpublished video attachments. Notes and
 * approvals stay on the exact version they were made against. Download
 * and approval are off by default; earlier versions are hidden by default.
 *
 * Eligibility is not a one-time check. Own + ready + video + never
 * attached (unpublished) is required when a version is added and is
 * re-checked on every reviewer request — access, note, approval and
 * playback alike, immediately before any bytes are opened. If the owner
 * later publishes that attachment (attached_at set) or it leaves the
 * ready state, the version stops being available through the link.
 *
 * Revocation and expiry are checked on every request, including every
 * playback/range request, so a revoked link is refused from the next
 * request on. Honest limit: a response already streaming when the owner
 * revokes cannot be recalled, and the download flag controls the
 * Content-Disposition only — streamed bytes are not DRM.
 */

export const REVIEW_LINK_WARNING =
  'Anyone signed in who has this link can watch what it allows until it expires or you revoke it.'

const MAX_ROOMS = 100
const MAX_ACTIVE_LINKS_PER_ROOM = 20
const MAX_NOTES_PER_LINK = 500
const MAX_VERSIONS = 100
const DAY_MS = 86_400_000

export function hashReviewToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export type ReviewLinkPermissions = {
  canComment: boolean
  canDownload: boolean
  canApprove: boolean
  canSeeEarlierVersions: boolean
}

/** Defaults: commenting on, download/approval/earlier versions off. */
export function reviewLinkPermissions(input: Record<string, unknown>): ReviewLinkPermissions {
  const flag = (key: string, fallback: boolean) =>
    typeof input[key] === 'boolean' ? input[key] as boolean : fallback
  return {
    canComment: flag('canComment', true),
    canDownload: flag('canDownload', false),
    canApprove: flag('canApprove', false),
    canSeeEarlierVersions: flag('canSeeEarlierVersions', false),
  }
}

export function reviewLinkExpiry(input: unknown, now = new Date()): Date {
  const days = input === undefined ? 7 : Number(input)
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw domainError('expiresInDays must be a whole number from 1 to 30', 'VALIDATION_FAILED')
  }
  return new Date(now.getTime() + days * DAY_MS)
}

/** A note must land inside the real duration when the probe knows it. */
export function validateNoteOffset(atSeconds: unknown, durationSeconds: number | null): number {
  const at = Number(atSeconds)
  if (!Number.isFinite(at) || at < 0 || at > 86_400) {
    throw domainError('atSeconds must be between 0 and 86400', 'VALIDATION_FAILED')
  }
  if (durationSeconds !== null && at > durationSeconds) {
    throw domainError('atSeconds is past the end of this version', 'VALIDATION_FAILED')
  }
  return at
}

function cleanText(value: unknown, label: string, max: number): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max) throw domainError(`${label} must be 1 to ${max} characters`, 'VALIDATION_FAILED')
  return text
}

const notFound = () => domainError('Review link not found', 'NOT_FOUND')

export class ReviewLinkService {
  private readonly attachments: AttachmentService

  constructor(private readonly db: ModulaDb, config: AppConfig) {
    this.attachments = new AttachmentService(db, config)
  }

  /**
   * The single eligibility rule, used at version-add time and re-run on
   * every reviewer request: the room owner's own attachment, ready,
   * a video, and still unpublished (never attached to anything).
   */
  private async eligibleAttachment(ownerAccountId: string, attachmentId: string) {
    const row = await this.db.selectFrom('attachments').selectAll()
      .where('attachment_id', '=', attachmentId).executeTakeFirst()
    if (!row || row.owner_account_id !== ownerAccountId || row.status !== 'ready'
      || row.kind !== 'video' || row.attached_at !== null) return null
    return row
  }

  private async ownedRoom(accountId: string, roomId: string) {
    const room = await this.db.selectFrom('greenfield_review_rooms').selectAll()
      .where('room_id', '=', roomId).where('owner_account_id', '=', accountId).executeTakeFirst()
    if (!room) throw domainError('Review room not found', 'NOT_FOUND')
    return room
  }

  private async versionRows(roomId: string) {
    return this.db.selectFrom('greenfield_review_room_versions').selectAll()
      .where('room_id', '=', roomId).orderBy('version').execute()
  }

  async createRoom(accountId: string, input: Record<string, unknown>) {
    const title = cleanText(input.title, 'title', 120)
    const attachmentId = cleanText(input.attachmentId, 'attachmentId', 128)
    if (!(await this.eligibleAttachment(accountId, attachmentId))) {
      throw domainError('Only your own ready, unpublished video can open a review room', 'VALIDATION_FAILED')
    }
    const rooms = await this.db.selectFrom('greenfield_review_rooms').select('room_id')
      .where('owner_account_id', '=', accountId).execute()
    if (rooms.length >= MAX_ROOMS) throw domainError('Review room limit reached', 'CONFLICT')
    const roomId = randomUUID()
    const now = new Date()
    await this.db.transaction().execute(async trx => {
      await trx.insertInto('greenfield_review_rooms').values({
        room_id: roomId, owner_account_id: accountId, title, created_at: now, updated_at: now,
      }).execute()
      await trx.insertInto('greenfield_review_room_versions').values({
        room_id: roomId, version: 1, attachment_id: attachmentId, created_at: now,
      }).execute()
    })
    return this.getRoom(accountId, roomId)
  }

  async addVersion(accountId: string, roomId: string, input: Record<string, unknown>) {
    await this.ownedRoom(accountId, roomId)
    const attachmentId = cleanText(input.attachmentId, 'attachmentId', 128)
    if (!(await this.eligibleAttachment(accountId, attachmentId))) {
      throw domainError('Only your own ready, unpublished video can be a review version', 'VALIDATION_FAILED')
    }
    const versions = await this.versionRows(roomId)
    if (versions.length >= MAX_VERSIONS) throw domainError('Version limit reached', 'CONFLICT')
    if (versions.some(row => row.attachment_id === attachmentId)) {
      throw domainError('That video is already a version of this room', 'CONFLICT')
    }
    await this.db.insertInto('greenfield_review_room_versions').values({
      room_id: roomId, version: (versions.at(-1)?.version ?? 0) + 1,
      attachment_id: attachmentId, created_at: new Date(),
    }).execute()
    return this.getRoom(accountId, roomId)
  }

  async getRoom(accountId: string, roomId: string) {
    const room = await this.ownedRoom(accountId, roomId)
    const [versions, links, notes, approvals] = await Promise.all([
      this.versionRows(roomId),
      this.db.selectFrom('greenfield_review_links').selectAll()
        .where('room_id', '=', roomId).orderBy('created_at', 'desc').execute(),
      this.db.selectFrom('greenfield_review_notes').selectAll()
        .where('room_id', '=', roomId).orderBy('version').orderBy('at_seconds').execute(),
      this.db.selectFrom('greenfield_review_approvals').selectAll()
        .where('room_id', '=', roomId).orderBy('version').execute(),
    ])
    const versionDtos = []
    for (const row of versions) {
      const attachment = await this.eligibleAttachment(accountId, row.attachment_id)
      versionDtos.push({
        version: row.version, attachmentId: row.attachment_id,
        // Plainly shown, never silently dropped: a version whose video
        // was later published is no longer reachable through any link.
        availableThroughLinks: attachment !== null,
        durationSeconds: attachment?.duration_seconds ?? null,
        createdAt: row.created_at.toISOString(),
      })
    }
    return {
      roomId: room.room_id, title: room.title, warning: REVIEW_LINK_WARNING,
      versions: versionDtos,
      links: links.map(link => ({
        linkId: link.link_id, name: link.name,
        canComment: link.can_comment, canDownload: link.can_download,
        canApprove: link.can_approve, canSeeEarlierVersions: link.can_see_earlier_versions,
        expiresAt: link.expires_at.toISOString(),
        revokedAt: link.revoked_at?.toISOString() ?? null,
      })),
      notes: notes.map(noteDto),
      approvals: approvals.map(row => ({
        version: row.version, approverAccountId: row.approver_account_id,
        approvedAt: row.approved_at.toISOString(),
      })),
    }
  }

  async createLink(accountId: string, roomId: string, input: Record<string, unknown>) {
    await this.ownedRoom(accountId, roomId)
    const name = cleanText(input.name, 'name', 80)
    const permissions = reviewLinkPermissions(input)
    const now = new Date()
    const expiresAt = reviewLinkExpiry(input.expiresInDays, now)
    const links = await this.db.selectFrom('greenfield_review_links').selectAll()
      .where('room_id', '=', roomId).execute()
    const active = links.filter(link => !link.revoked_at && link.expires_at > now)
    if (active.length >= MAX_ACTIVE_LINKS_PER_ROOM) throw domainError('Active review link limit reached', 'CONFLICT')
    const token = randomBytes(32).toString('base64url')
    const linkId = randomUUID()
    await this.db.insertInto('greenfield_review_links').values({
      link_id: linkId, room_id: roomId, name, token_sha256: hashReviewToken(token),
      can_comment: permissions.canComment, can_download: permissions.canDownload,
      can_approve: permissions.canApprove,
      can_see_earlier_versions: permissions.canSeeEarlierVersions,
      expires_at: expiresAt, revoked_at: null, created_at: now,
    }).execute()
    // The token is shown exactly once; only its SHA-256 is stored.
    return {linkId, name, token, ...permissions, expiresAt: expiresAt.toISOString(), warning: REVIEW_LINK_WARNING}
  }

  async revokeLink(accountId: string, roomId: string, linkId: string) {
    await this.ownedRoom(accountId, roomId)
    const updated = await this.db.updateTable('greenfield_review_links')
      .set({revoked_at: new Date()})
      .where('room_id', '=', roomId).where('link_id', '=', linkId)
      .where('revoked_at', 'is', null).executeTakeFirst()
    if (updated.numUpdatedRows !== 1n) {
      const existing = await this.db.selectFrom('greenfield_review_links').select('link_id')
        .where('room_id', '=', roomId).where('link_id', '=', linkId).executeTakeFirst()
      if (!existing) throw notFound()
    }
    return {linkId, revoked: true}
  }

  /** Unknown, expired and revoked tokens are one indistinguishable 404. */
  private async resolveLink(token: unknown) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw notFound()
    const link = await this.db.selectFrom('greenfield_review_links').selectAll()
      .where('token_sha256', '=', hashReviewToken(token)).executeTakeFirst()
    if (!link || link.revoked_at || link.expires_at <= new Date()) throw notFound()
    const room = await this.db.selectFrom('greenfield_review_rooms').selectAll()
      .where('room_id', '=', link.room_id).executeTakeFirst()
    if (!room) throw notFound()
    return {link, room}
  }

  /**
   * Versions this link may reach right now: the latest only unless the
   * link allows earlier ones, and only while each attachment still passes
   * the unpublished eligibility rule.
   */
  private async visibleVersions(room: {room_id: string; owner_account_id: string}, earlier: boolean) {
    const versions = await this.versionRows(room.room_id)
    const candidates = earlier ? versions : versions.slice(-1)
    const visible = []
    for (const row of candidates) {
      const attachment = await this.eligibleAttachment(room.owner_account_id, row.attachment_id)
      if (attachment) visible.push({row, attachment})
    }
    return visible
  }

  private async visibleVersion(token: unknown, versionInput: unknown) {
    const {link, room} = await this.resolveLink(token)
    const version = Number(versionInput)
    const visible = await this.visibleVersions(room, link.can_see_earlier_versions)
    const found = visible.find(item => item.row.version === version)
    if (!found) throw notFound()
    return {link, room, ...found}
  }

  async access(token: unknown) {
    const {link, room} = await this.resolveLink(token)
    const visible = await this.visibleVersions(room, link.can_see_earlier_versions)
    const notes = visible.length === 0 ? [] : await this.db.selectFrom('greenfield_review_notes').selectAll()
      .where('room_id', '=', room.room_id)
      .where('version', 'in', visible.map(item => item.row.version))
      .orderBy('version').orderBy('at_seconds').execute()
    return {
      title: room.title, linkName: link.name,
      canComment: link.can_comment, canDownload: link.can_download,
      canApprove: link.can_approve, canSeeEarlierVersions: link.can_see_earlier_versions,
      expiresAt: link.expires_at.toISOString(),
      versions: visible.map(item => ({
        version: item.row.version,
        durationSeconds: item.attachment.duration_seconds,
        createdAt: item.row.created_at.toISOString(),
      })),
      notes: notes.map(noteDto),
    }
  }

  async addNote(accountId: string, input: Record<string, unknown>) {
    const {link, room, row, attachment} = await this.visibleVersion(input.token, input.version)
    if (!link.can_comment) throw domainError('This link does not allow comments', 'FORBIDDEN')
    const atSeconds = validateNoteOffset(input.atSeconds, attachment.duration_seconds)
    const body = cleanText(input.body, 'body', 1000)
    const existing = await this.db.selectFrom('greenfield_review_notes').select('note_id')
      .where('link_id', '=', link.link_id).execute()
    if (existing.length >= MAX_NOTES_PER_LINK) throw domainError('Note limit reached for this link', 'CONFLICT')
    const noteId = randomUUID()
    const now = new Date()
    await this.db.insertInto('greenfield_review_notes').values({
      note_id: noteId, room_id: room.room_id, version: row.version, link_id: link.link_id,
      reviewer_account_id: accountId, at_seconds: atSeconds, body, created_at: now,
    }).execute()
    return {noteId, version: row.version, atSeconds, body, reviewerAccountId: accountId, createdAt: now.toISOString()}
  }

  async approve(accountId: string, input: Record<string, unknown>) {
    const {link, room, row} = await this.visibleVersion(input.token, input.version)
    if (!link.can_approve) throw domainError('This link does not allow approval', 'FORBIDDEN')
    const now = new Date()
    await this.db.insertInto('greenfield_review_approvals').values({
      room_id: room.room_id, version: row.version, link_id: link.link_id,
      approver_account_id: accountId, approved_at: now,
    }).onConflict(oc => oc.columns(['room_id', 'version', 'approver_account_id']).doNothing()).execute()
    const stored = await this.db.selectFrom('greenfield_review_approvals').selectAll()
      .where('room_id', '=', room.room_id).where('version', '=', row.version)
      .where('approver_account_id', '=', accountId).executeTakeFirstOrThrow()
    // Approval names who approved which version, and when they first did.
    return {version: row.version, approverAccountId: accountId, approvedAt: stored.approved_at.toISOString()}
  }

  /**
   * Playback bytes. The link (revocation, expiry, version visibility) and
   * the attachment's unpublished eligibility are re-checked on this very
   * request, and eligibility is checked again after the file is opened,
   * before anything is sent. A video published since the link was made is
   * refused here, not served.
   */
  async playback(input: Record<string, unknown>): Promise<{file: StoredAttachmentFile; download: boolean; filename: string}> {
    const {link, room, row} = await this.visibleVersion(input.token, input.version)
    const download = input.download === true
    if (download && !link.can_download) throw domainError('This link does not allow download', 'FORBIDDEN')
    const before = await this.eligibleAttachment(room.owner_account_id, row.attachment_id)
    if (!before) throw notFound()
    const file = await this.attachments.openStored(row.attachment_id)
    if (!file) throw notFound()
    const after = await this.eligibleAttachment(room.owner_account_id, row.attachment_id)
    if (!after) throw notFound()
    return {file, download, filename: after.original_filename}
  }
}

function noteDto(row: {
  note_id: string; version: number; reviewer_account_id: string
  at_seconds: number; body: string; created_at: Date
}) {
  return {
    noteId: row.note_id, version: row.version, reviewerAccountId: row.reviewer_account_id,
    atSeconds: Number(row.at_seconds), body: row.body, createdAt: row.created_at.toISOString(),
  }
}
