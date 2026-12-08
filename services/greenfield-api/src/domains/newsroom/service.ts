// Newsroom phase 1 PR 3 — compose API + fan-out (NEWSROOM-DESIGN.md §4/§6/§7).
//
// One compose, two channels: a send fans out to one mail job per recipient
// (external email, template `newsroom-send`, personalised sender) and one
// In-Mail thread per recipient (via the existing composeInMail path). The
// fan-out claims per (edition, recipient) in greenfield_newsroom_sends
// BEFORE inserting either leg, so re-running a send inserts zero rows —
// the same claim pattern the digest pass uses. Batches of 500 recipients
// per pass; each pass renders the edition once through the real render
// path and refuses to queue a render that fails design conformance.
//
// The API owns the fan-out because composeInMail lives in the API package
// (the worker does not depend on it). Immediate sends run the passes
// inline in the send request; scheduled sends and held/crashed editions
// are picked up by the due-sweep timer (runDueSendsOnce).
//
// Phase 2 (NEWSROOM-DESIGN.md §7 phase 2): module authors compose release
// notes for their own module only (createReleaseNote + requireOwnedModule —
// the publisher console's ownership check, ReleaseJobService
// .requireOwnedModule, re-applied here), to that module's installers only
// (the audience is derived from greenfield_extension_installations, never
// typed in). A release note starts pending admin review and cannot be
// scheduled or sent until an admin approves it (reviewEdition mirrors the
// Moliboo marketplace creator-submit + admin-review flow: approve/reject +
// note, reviewed_by/at recorded; editing a rejected draft resubmits it).
import {sql, type Selectable} from 'kysely'
import {moduleIdFamily, resolveCanonicalModuleId} from '@modula/greenfield-contracts'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {DeveloperService} from '../../developers/service.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {insertNewsroomMailJob} from '../../mail/service.js'
import {
  NEWSROOM_HEADLINE_MAX,
  NEWSROOM_SUBJECT_MAX,
  assertNewsroomDesignConformance,
  forceDarkPreview,
  renderNewsroomEdition,
  type NewsroomBlock,
  type NewsroomOptOut,
  type NewsroomRender,
  type NewsroomRenderContext,
} from '../../mail/newsroom.js'
import {NOT_INSTALLED_STATUSES} from '../../modules/installation-status.js'
import {INMAIL_BODY_MAX, MessagingService} from '../messaging/service.js'
import type {InMailCategory} from '../messaging/inmail-folders.js'

export type NewsroomEditionKind = 'morning-paper' | 'week-in-review' | 'announcement' | 'module-release-note'
export type NewsroomAudience = 'digest-readers' | 'everyone' | 'test-group' | 'module-installers'
export type NewsroomEditionStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled'

/** Admin review (phase 2): a release note starts 'pending'; admin editions are approved at creation. */
export type NewsroomReviewStatus = 'pending' | 'approved' | 'rejected'

export type NewsroomReviewInput = {
  decision: unknown
  note?: unknown
}

export const NEWSROOM_EDITION_KINDS: readonly NewsroomEditionKind[] = ['morning-paper', 'week-in-review', 'announcement', 'module-release-note']
export const NEWSROOM_AUDIENCES: readonly NewsroomAudience[] = ['digest-readers', 'everyone', 'test-group', 'module-installers']

/**
 * The platform actor's profile handle. Verified at build time against the
 * live API (GET /v1/profiles/modula.digital → profile
 * profile-019feda2-9968-700b-a23d-e4981023eda0): the profile exists — but
 * it is Andrei's personal profile, not a distinct platform account. The
 * fan-out therefore resolves it at runtime (and fails loudly if it ever
 * stops resolving) instead of hard-coding an actor id, and composeInMail's
 * allowSelfSend covers the platform actor as its own recipient. A dedicated
 * Modula platform actor is a follow-up decision, not something this PR
 * invents: creating it is a production-data decision for Andrei.
 */
export const NEWSROOM_PLATFORM_ACTOR_HANDLE = 'modula.digital'

/** Test-send recipient: Andrei's Gmail, the address used for all template test sends. */
export const NEWSROOM_TEST_SEND_ADDRESS = 'msjoy.andre@gmail.com'

/** Fan-out bound (design §6): one pass claims at most this many recipients. */
export const NEWSROOM_FANOUT_BATCH = 500

/** Runaway guard for the inline send loop; the due sweep continues past it. */
const NEWSROOM_SEND_MAX_PASSES = 200

export type NewsroomComposeInput = {
  kind: unknown
  headline: unknown
  subject: unknown
  standfirst?: unknown
  blocks: unknown
  audience: unknown
}

export type NewsroomEditionDto = {
  editionId: string
  kind: NewsroomEditionKind
  status: NewsroomEditionStatus
  authorAccountId: string
  moduleId: string | null
  headline: string
  subject: string
  standfirst: string | null
  blocks: NewsroomBlock[]
  audience: NewsroomAudience
  scheduledFor: string | null
  testSentAt: string | null
  sentAt: string | null
  /** Admin review (phase 2): release notes start pending; admin editions are approved at creation. */
  review: {status: NewsroomReviewStatus; note: string | null; reviewedBy: string | null; reviewedAt: string | null}
  createdAt: string
  updatedAt: string
  sends: {total: number; queued: number; failed: number; claimed: number}
}

export type NewsroomPreviewDto = {
  editionId: string
  subject: string
  textBody: string
  /** Light preview: the real render (media query included). */
  htmlBody: string
  /** Dark preview: the same render with the dark media-query rules forced on. */
  htmlBodyDark: string
}

export type NewsroomTestSendDto = {
  editionId: string
  mailJobId: string
  to: string
  testSentAt: string
}

export type NewsroomFanOutPassResult = {
  editionId: string
  /** Recipients newly claimed by this pass. */
  claimed: number
  /** Partial sends rows (claimed, legs missing) completed by this pass. */
  resumed: number
  /** Recipients for whom both legs are now queued (or thread-only, no email). */
  queued: number
  /** Recipients in quiet hours: held, not skipped — left unclaimed for a later pass. */
  held: number
  /** Recipients with no verified email: thread created, mail leg skipped. */
  noEmail: number
  /** Recipients permanently failed this pass (blocked, deleted, unresolvable). */
  failed: number
  /** Audience members still without a sends row after this pass (held ones included). */
  remaining: number
  /** True when the edition was already sent/cancelled: the pass is a no-op. */
  alreadyFinished: boolean
}

export type NewsroomDueSendsResult = {
  started: number
  completed: number
  editionIds: string[]
}

type EditionRow = Selectable<Database['greenfield_newsroom_editions']>

/** Kysely jsonb value helper (same one-liner as the mail service and the tests). */
const jsonb = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

/**
 * The handle composeInMail can resolve: the account's current profile
 * handle (via its actor), falling back to primary_handle. primary_handle
 * can go stale (handle changes, directly-seeded accounts), and resolving
 * a stale handle fails the thread leg with NOT_FOUND — so the fan-out
 * delivers to the live profile, not the possibly-stale account field.
 */
function recipientHandleSql(accountIdColumn: string) {
  return sql`COALESCE((SELECT p.handle FROM profiles p JOIN actors ac ON ac.id = p.actor_id WHERE ac.account_id = ${sql.ref(accountIdColumn)} AND p.deleted_at IS NULL AND ac.deleted_at IS NULL ORDER BY p.created_at LIMIT 1), ${sql.ref('a.primary_handle')})`
}

type FanOutRecipient = {
  account_id: string
  handle: string
  email: string | null
  quiet_hours: unknown
}

type PartialSend = FanOutRecipient & {
  mail_job_id: string | null
  inmail_conversation_id: string | null
}

function validation(message: string): Error {
  return Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), {code: 'NOT_FOUND'})
}

function conflict(message: string): Error {
  return Object.assign(new Error(message), {code: 'CONFLICT'})
}

function forbidden(message: string): Error {
  return Object.assign(new Error(message), {code: 'FORBIDDEN'})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw validation(`${label} is required`)
  return value.trim()
}

/**
 * True while the member's quiet hours (Settings → Notifications → Quiet
 * Hours) are on. The window is read from the canonical push-preferences store
 * (migration 162), shaped exactly as the worker's digest pass shapes it.
 * Mirrors inQuietHours in the worker's digest pass exactly:
 * the fan-out holds these recipients (does not claim them) so a later pass
 * picks them up once quiet hours end. Held, not skipped.
 */
export function inQuietHours(quietHours: unknown, now: Date): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false
  const value = quietHours as {enabled?: unknown; start?: unknown; end?: unknown; timezone?: unknown}
  if (value.enabled !== true || typeof value.start !== 'string' || typeof value.end !== 'string') return false
  const toMinutes = (clock: string) => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(clock)
    if (!match) return null
    const hours = Number(match[1]), minutes = Number(match[2])
    return hours < 24 && minutes < 60 ? hours * 60 + minutes : null
  }
  const start = toMinutes(value.start), end = toMinutes(value.end)
  if (start === null || end === null || start === end) return false
  let zone = typeof value.timezone === 'string' ? value.timezone : 'UTC'
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-GB', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now)
  } catch {
    zone = 'UTC'
    parts = new Intl.DateTimeFormat('en-GB', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(now)
  }
  const minute = Number(parts.find(p => p.type === 'hour')?.value ?? 0) * 60 + Number(parts.find(p => p.type === 'minute')?.value ?? 0)
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}

export class NewsroomService {
  /** Per-edition in-process mutex: the send endpoint and the due-sweep timer share one service instance, and this closes the in-process race where two passes resume the same partial sends row. The claim-first insert is the cross-process guard. */
  private readonly fanOutLocks = new Map<string, Promise<NewsroomFanOutPassResult>>()

  constructor(
    private readonly db: ModulaDb,
    private readonly messaging: MessagingService,
    private readonly options: {
      publicWebUrl: string
      supportEmail?: string
      securityEmail?: string
      /** Publisher console access check (phase 2 release notes). Required when authors compose; the admin routes pass it. */
      developers?: DeveloperService
    },
  ) {}

  // ---- editions ---------------------------------------------------------

  async createEdition(authorAccountId: string, input: NewsroomComposeInput): Promise<NewsroomEditionDto> {
    const parsed = this.parseComposeInput(input)
    // Render now: a draft that cannot render (bad blocks, headline too
    // long, plain-text twin over INMAIL_BODY_MAX) is refused at compose
    // time, never stored.
    this.renderForEdition(parsed.kind, parsed.subject, parsed.blocks)
    const now = new Date()
    const editionId = `newsroom-${uuidv7()}`
    await this.db
      .insertInto('greenfield_newsroom_editions')
      .values({
        edition_id: editionId,
        kind: parsed.kind,
        status: 'draft',
        author_account_id: authorAccountId,
        module_id: null,
        headline: parsed.headline,
        subject: parsed.subject,
        standfirst: parsed.standfirst,
        blocks: jsonb(parsed.blocks),
        audience: parsed.audience,
        scheduled_for: null,
        test_sent_at: null,
        sent_at: null,
        // Admin-composed editions are approved at creation: the admin is
        // the reviewer, so no review step applies to them.
        review_status: 'approved',
        review_note: null,
        reviewed_by_account_id: authorAccountId,
        reviewed_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute()
    return this.getEdition(editionId)
  }

  /**
   * Phase 2 — a module author composes a release note for a module they
   * publish (NEWSROOM-DESIGN.md §7 phase 2). The kind and audience are
   * forced, never author input: kind is always 'module-release-note',
   * audience is always 'module-installers', and the From is the env value
   * (never author input). The author proves ownership through the same
   * check the publisher console enforces (requireOwnedModule); the
   * audience is derived from the install table at fan-out time, never
   * typed in. The note starts pending admin review — it cannot be
   * scheduled or sent until an admin approves it. A release note carries
   * no opt-out line: uninstalling the module stops it, and that is the
   * opt-out (the announcements pref covers announcements, not installs).
   */
  async createReleaseNote(authorAccountId: string, moduleIdRaw: unknown, input: NewsroomComposeInput): Promise<NewsroomEditionDto> {
    const owned = await this.requireOwnedModule(authorAccountId, moduleIdRaw)
    const parsed = this.parseReleaseNoteInput(input)
    this.renderForEdition('module-release-note', parsed.subject, parsed.blocks)
    const now = new Date()
    const editionId = `newsroom-${uuidv7()}`
    await this.db
      .insertInto('greenfield_newsroom_editions')
      .values({
        edition_id: editionId,
        kind: 'module-release-note',
        status: 'draft',
        author_account_id: authorAccountId,
        module_id: owned.moduleId,
        headline: parsed.headline,
        subject: parsed.subject,
        standfirst: parsed.standfirst,
        blocks: jsonb(parsed.blocks),
        audience: 'module-installers',
        scheduled_for: null,
        test_sent_at: null,
        sent_at: null,
        review_status: 'pending',
        review_note: null,
        reviewed_by_account_id: null,
        reviewed_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    return this.getEdition(editionId)
  }

  /**
   * The publisher console's ownership check (ReleaseJobService
   * .requireOwnedModule, re-applied here — same resolution, same
   * refusals): the module's publisher ids come from its releases (the
   * canonical id or a registered alias) and its developer product; no
   * publisher means the module does not exist (NOT_FOUND); disagreeing
   * publishers mean it is never self-servable (FORBIDDEN); otherwise the
   * caller's listing-level publisher access is checked
   * (DeveloperService.requirePublisherListingAccess: direct owner, or an
   * ACTIVE org membership with OWNER, ADMIN, DEVELOPER, RELEASE_MANAGER
   * or DESIGNER). DESIGNER is admitted here because drafting a release
   * note is a listing action, not publishing — the note still needs admin
   * approval before it can be scheduled or sent — while the publisher
   * console's own requirePublisherAccess keeps DESIGNER out.
   */
  async requireOwnedModule(accountId: string, rawModuleId: unknown): Promise<{moduleId: string; publisherId: string}> {
    const developers = this.options.developers
    if (!developers) throw new Error('Newsroom release notes need the publisher service configured')
    const moduleId = resolveCanonicalModuleId(String(rawModuleId ?? '').trim().toLowerCase())
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(moduleId) || moduleId.length > 160) throw notFound('Module not found')
    const family = [...moduleIdFamily(moduleId)]
    const [releases, product] = await Promise.all([
      this.db.selectFrom('greenfield_module_releases').select(['publisher_id']).where('module_id', 'in', family).execute(),
      this.db.selectFrom('greenfield_developer_products').select(['publisher_id']).where('product_id', '=', moduleId).executeTakeFirst(),
    ])
    const publisherIds = new Set(releases.map(row => row.publisher_id))
    if (product) publisherIds.add(product.publisher_id)
    if (publisherIds.size === 0) throw notFound('Module not found')
    if (publisherIds.size > 1) throw forbidden('Module publisher ownership is ambiguous; contact registry operations')
    const publisherId = [...publisherIds][0]!
    await developers.requirePublisherListingAccess(accountId, publisherId)
    return {moduleId, publisherId}
  }

  /**
   * Phase 2 admin review (the Moliboo marketplace creator-submit +
   * admin-review flow, reused: approve/reject + note, reviewed_by/at
   * recorded; a rejection needs a reason). Only a pending release note
   * can be reviewed; admin-composed editions are approved at creation
   * and never enter review.
   */
  async reviewEdition(adminAccountId: string, editionId: string, input: NewsroomReviewInput): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.kind !== 'module-release-note') throw validation('Only module release notes go through admin review')
    if (edition.review_status !== 'pending') throw conflict(`Only a pending release note can be reviewed (review is ${edition.review_status})`)
    if (!isRecord(input)) throw validation('Review input is required')
    const decision = input.decision
    if (decision !== 'approve' && decision !== 'reject') throw validation(`decision must be 'approve' or 'reject'`)
    let note: string | null = null
    if (input.note !== undefined && input.note !== null) {
      if (typeof input.note !== 'string') throw validation('note must be a string')
      note = input.note.trim() || null
    }
    if (note && note.length > 1000) throw validation('note must be at most 1000 characters')
    if (decision === 'reject' && !note) throw validation('A rejection reason is required')
    const now = new Date()
    await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({
        review_status: decision === 'approve' ? 'approved' : 'rejected',
        review_note: note,
        reviewed_by_account_id: adminAccountId,
        reviewed_at: now,
        updated_at: now,
      })
      .where('edition_id', '=', editionId)
      .where('review_status', '=', 'pending')
      .execute()
    return this.getEdition(editionId)
  }

  /** A release note as its author sees it; anyone else gets NOT_FOUND — no existence leak. */
  async getReleaseNote(authorAccountId: string, editionId: string): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.kind !== 'module-release-note' || edition.author_account_id !== authorAccountId) throw notFound('Edition not found')
    return this.toDto(edition, await this.sendCounts(editionId))
  }

  async listReleaseNotes(authorAccountId: string, limit = 50): Promise<NewsroomEditionDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_newsroom_editions')
      .selectAll()
      .where('kind', '=', 'module-release-note')
      .where('author_account_id', '=', authorAccountId)
      .orderBy('created_at', 'desc')
      .orderBy('edition_id', 'desc')
      .limit(Math.max(1, Math.min(limit, 100)))
      .execute()
    const counts = await this.sendCountsFor(rows.map(row => row.edition_id))
    return rows.map(row => this.toDto(row, counts.get(row.edition_id) ?? {total: 0, queued: 0, failed: 0, claimed: 0}))
  }

  async updateEdition(authorAccountId: string, editionId: string, input: Partial<NewsroomComposeInput>): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.status !== 'draft') throw conflict(`Only a draft edition can be edited (status is ${edition.status}); a correction is a new edition, never an edit`)
    if (edition.author_account_id !== authorAccountId) throw validation('Only the edition author can edit it')
    const merged: NewsroomComposeInput = {
      kind: input.kind ?? edition.kind,
      headline: input.headline ?? edition.headline,
      subject: input.subject ?? edition.subject,
      standfirst: input.standfirst ?? edition.standfirst,
      blocks: input.blocks ?? (edition.blocks as NewsroomBlock[]),
      audience: input.audience ?? edition.audience,
    }
    // A release note keeps its forced kind/audience (they are never input);
    // anything else goes through the admin compose validation.
    const isReleaseNote = edition.kind === 'module-release-note'
    const parsed = isReleaseNote ? this.parseReleaseNoteInput(merged) : this.parseComposeInput(merged)
    this.renderForEdition(parsed.kind, parsed.subject, parsed.blocks)
    await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({
        kind: parsed.kind,
        headline: parsed.headline,
        subject: parsed.subject,
        standfirst: parsed.standfirst,
        blocks: jsonb(parsed.blocks),
        audience: parsed.audience,
        updated_at: new Date(),
      })
      .where('edition_id', '=', editionId)
      .execute()
    if (isReleaseNote && edition.review_status === 'rejected') {
      // Editing a rejected release note resubmits it for review (the
      // marketplace flow: a rejected submission returns to the queue when
      // the creator revises it); a pending note stays pending.
      await this.db
        .updateTable('greenfield_newsroom_editions')
        .set({review_status: 'pending', review_note: null, reviewed_by_account_id: null, reviewed_at: null, updated_at: new Date()})
        .where('edition_id', '=', editionId)
        .execute()
    }
    return this.getEdition(editionId)
  }

  async getEdition(editionId: string): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    return this.toDto(edition, await this.sendCounts(editionId))
  }

  async listEditions(limit = 50): Promise<NewsroomEditionDto[]> {
    const rows = await this.db
      .selectFrom('greenfield_newsroom_editions')
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('edition_id', 'desc')
      .limit(Math.max(1, Math.min(limit, 100)))
      .execute()
    const counts = await this.sendCountsFor(rows.map(row => row.edition_id))
    return rows.map(row => this.toDto(row, counts.get(row.edition_id) ?? {total: 0, queued: 0, failed: 0, claimed: 0}))
  }

  async previewEdition(editionId: string): Promise<NewsroomPreviewDto> {
    const edition = await this.requireEdition(editionId)
    const rendered = this.renderForEdition(edition.kind, edition.subject, edition.blocks as NewsroomBlock[])
    return {
      editionId,
      subject: rendered.subject,
      textBody: rendered.textBody,
      htmlBody: rendered.htmlBody,
      htmlBodyDark: forceDarkPreview(rendered.htmlBody),
    }
  }

  /**
   * Test-send: renders through the real render path and queues exactly one
   * one-off mail job to Andrei's Gmail (the address used for all template
   * test sends). No fan-out runs, no edition send starts, no automation is
   * triggered — the single mail.deliver job is the delivery mechanism for
   * the test email itself, because the API has no SMTP transport (only the
   * worker sends, from stored bodies). test_sent_at is recorded when the
   * job is durably queued. Nothing is executed against a real address by
   * the tests: they assert on the queued row, with no worker running.
   */
  async testSendEdition(authorAccountId: string, editionId: string): Promise<NewsroomTestSendDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.status === 'sent') throw conflict('A sent edition is immutable; test-send a new edition instead')
    if (edition.status === 'cancelled') throw conflict('A cancelled edition cannot be test-sent')
    if (edition.author_account_id !== authorAccountId) throw validation('Only the edition author can test-send it')
    const rendered = this.renderForEdition(edition.kind, edition.subject, edition.blocks as NewsroomBlock[])
    const now = new Date()
    const correlationId = `newsroom-test:${editionId}`
    const mailJobId = await this.db.transaction().execute(async trx => {
      const queued = await insertNewsroomMailJob(trx, {
        to: NEWSROOM_TEST_SEND_ADDRESS,
        recipientAccountId: authorAccountId,
        subject: rendered.subject,
        textBody: rendered.textBody,
        htmlBody: rendered.htmlBody,
        correlationId,
        availableAt: now,
      })
      await trx
        .updateTable('greenfield_newsroom_editions')
        .set({test_sent_at: now, updated_at: now})
        .where('edition_id', '=', editionId)
        .execute()
      return queued.mailJobId
    })
    return {editionId, mailJobId, to: NEWSROOM_TEST_SEND_ADDRESS, testSentAt: now.toISOString()}
  }

  async scheduleEdition(authorAccountId: string, editionId: string, scheduledFor: unknown): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.status !== 'draft' && edition.status !== 'scheduled') {
      throw conflict(`Only a draft or scheduled edition can be scheduled (status is ${edition.status})`)
    }
    if (edition.author_account_id !== authorAccountId) throw validation('Only the edition author can schedule it')
    if (!edition.test_sent_at) {
      throw validation('Scheduling requires a successful test-send for this edition first')
    }
    if (edition.review_status !== 'approved') {
      throw validation(
        edition.review_status === 'pending'
          ? 'Scheduling requires admin review first — this edition is still pending review'
          : 'Scheduling requires admin review first — this edition was rejected; edit it to resubmit',
      )
    }
    if (typeof scheduledFor !== 'string' || !scheduledFor.trim()) throw validation('scheduledFor is required')
    const when = new Date(scheduledFor)
    if (Number.isNaN(when.getTime())) throw validation('scheduledFor must be an ISO timestamp')
    if (when.getTime() <= Date.now()) throw validation('scheduledFor must be in the future')
    await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({status: 'scheduled', scheduled_for: when, updated_at: new Date()})
      .where('edition_id', '=', editionId)
      .execute()
    return this.getEdition(editionId)
  }

  async cancelEdition(authorAccountId: string, editionId: string): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.status !== 'draft' && edition.status !== 'scheduled') {
      throw conflict(`Only a draft or scheduled edition can be cancelled (status is ${edition.status})`)
    }
    if (edition.author_account_id !== authorAccountId) throw validation('Only the edition author can cancel it')
    await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({status: 'cancelled', updated_at: new Date()})
      .where('edition_id', '=', editionId)
      .execute()
    return this.getEdition(editionId)
  }

  /**
   * Send now. Refused without a prior successful test-send for this edition
   * (server-side, not just in the UI). Runs fan-out passes inline until
   * every recipient is queued or the only ones left are held in quiet
   * hours; the due sweep continues held editions. A scheduled edition sent
   * this way sends now, ignoring its scheduled time.
   */
  async sendEdition(authorAccountId: string, editionId: string): Promise<NewsroomEditionDto> {
    const edition = await this.requireEdition(editionId)
    if (edition.status !== 'draft' && edition.status !== 'scheduled') {
      throw conflict(`Only a draft or scheduled edition can be sent (status is ${edition.status})`)
    }
    if (edition.author_account_id !== authorAccountId) throw validation('Only the edition author can send it')
    if (!edition.test_sent_at) {
      throw validation('Send requires a successful test-send for this edition first')
    }
    if (edition.review_status !== 'approved') {
      throw validation(
        edition.review_status === 'pending'
          ? 'Send requires admin review first — this edition is still pending review'
          : 'Send requires admin review first — this edition was rejected; edit it to resubmit',
      )
    }
    const now = new Date()
    await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({status: 'sending', updated_at: now})
      .where('edition_id', '=', editionId)
      .where('status', 'in', ['draft', 'scheduled'])
      .execute()
    let remaining = Number.POSITIVE_INFINITY
    for (let pass = 0; pass < NEWSROOM_SEND_MAX_PASSES; pass += 1) {
      const result = await this.runFanOutPass(editionId, {now})
      remaining = result.remaining
      if (remaining === 0) break
      if (result.claimed === 0 && result.resumed === 0) break // only held recipients left; the sweep continues them
    }
    if (remaining === 0) await this.markSent(editionId, new Date())
    return this.getEdition(editionId)
  }

  // ---- fan-out -----------------------------------------------------------

  /**
   * One fan-out pass: at most NEWSROOM_FANOUT_BATCH recipients. Resumes
   * partial sends rows first (claimed, legs missing), then claims new
   * recipients — the claim is INSERT ... ON CONFLICT DO NOTHING on the
   * (edition, recipient) primary key, so concurrent passes never
   * double-deliver. Recipients in quiet hours are left unclaimed (held,
   * not skipped). The edition is rendered once per pass and the render is
   * conformance-checked before any job is inserted: a render that fails
   * design conformance cannot be queued.
   */
  async runFanOutPass(editionId: string, options: {now?: Date; limit?: number} = {}): Promise<NewsroomFanOutPassResult> {
    const running = this.fanOutLocks.get(editionId)
    if (running) return running
    const run = this.runFanOutPassInner(editionId, options).finally(() => {
      if (this.fanOutLocks.get(editionId) === run) this.fanOutLocks.delete(editionId)
    })
    this.fanOutLocks.set(editionId, run)
    return run
  }

  private async runFanOutPassInner(editionId: string, options: {now?: Date; limit?: number}): Promise<NewsroomFanOutPassResult> {
    const now = options.now ?? new Date()
    const limit = Math.max(1, Math.min(options.limit ?? NEWSROOM_FANOUT_BATCH, NEWSROOM_FANOUT_BATCH))
    const edition = await this.requireEdition(editionId)
    const empty: NewsroomFanOutPassResult = {
      editionId, claimed: 0, resumed: 0, queued: 0, held: 0, noEmail: 0, failed: 0,
      remaining: 0, alreadyFinished: false,
    }
    if (edition.status === 'sent' || edition.status === 'cancelled') {
      return {...empty, remaining: 0, alreadyFinished: true}
    }
    if (edition.status !== 'sending') {
      throw conflict(`Fan-out needs a sending edition (status is ${edition.status})`)
    }
    const rendered = this.renderForEdition(edition.kind, edition.subject, edition.blocks as NewsroomBlock[])
    const sendAt = edition.scheduled_for && edition.scheduled_for.getTime() <= now.getTime() ? edition.scheduled_for : now
    const platformActorId = await this.resolvePlatformActorId()
    // Release notes are update news about an installed module, so they land
    // in updates like announcements; the paper stays in primary.
    const category: InMailCategory = edition.kind === 'announcement' || edition.kind === 'module-release-note' ? 'updates' : 'primary'
    const result: NewsroomFanOutPassResult = {...empty}
    let budget = limit

    // Resume partial rows first: a crash between the thread creation and
    // the mail job insert leaves a claimed row with one leg recorded; the
    // recorded leg is never re-created.
    const partials = await this.partialSends(editionId, budget)
    for (const partial of partials) {
      budget -= 1
      result.resumed += 1
      const outcome = await this.deliverToRecipient(edition, rendered, partial, sendAt, platformActorId, category, partial)
      result.queued += outcome === 'queued' ? 1 : 0
      result.noEmail += outcome === 'no-email' ? 1 : 0
      result.failed += outcome === 'failed' ? 1 : 0
    }

    // Claim new recipients, then deliver to each claimed one. Held
    // recipients must not consume the pass: the fetch is ordered, so a
    // run of held recipients at its head would otherwise fill the whole
    // window and stall the pass (and the edition) indefinitely — with a
    // small limit, two held recipients at the head are enough. Keep
    // fetching past them, each seen once per pass, until the budget is
    // filled or no unclaimed recipients remain.
    const seenHeld = new Set<string>()
    let remainingBudget = budget
    while (remainingBudget > 0) {
      const batch = await this.unclaimedRecipients(edition, remainingBudget, seenHeld)
      if (batch.length === 0) break
      for (const recipient of batch) {
        if (inQuietHours(recipient.quiet_hours, now)) {
          result.held += 1
          seenHeld.add(recipient.account_id)
          continue
        }
        const claimed = await this.claimRecipient(editionId, recipient.account_id)
        if (!claimed) continue // another pass claimed them first
        remainingBudget -= 1
        result.claimed += 1
        const outcome = await this.deliverToRecipient(edition, rendered, recipient, sendAt, platformActorId, category, null)
        result.queued += outcome === 'queued' ? 1 : 0
        result.noEmail += outcome === 'no-email' ? 1 : 0
        result.failed += outcome === 'failed' ? 1 : 0
      }
    }
    result.remaining = await this.countUnclaimed(edition)
    return result
  }

  /**
   * The due sweep: starts due scheduled editions and resumes stuck
   * `sending` editions (crash mid-send, or held recipients whose quiet
   * hours ended). One pass per edition per tick; an edition is marked
   * `sent` when no recipient is left unclaimed. Only editions with a
   * successful test-send (test_sent_at set) are started — an untested
   * scheduled edition stays scheduled and is never fanned out (§7/§13:
   * no sending without a test-send for that edition).
   */
  async runDueSendsOnce(options: {now?: Date} = {}): Promise<NewsroomDueSendsResult> {
    const now = options.now ?? new Date()
    const due = await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({status: 'sending', updated_at: now})
      .where('status', '=', 'scheduled')
      .where('scheduled_for', '<=', now)
      .where('test_sent_at', 'is not', null)
      .returning('edition_id')
      .execute()
    const stuck = await this.db
      .selectFrom('greenfield_newsroom_editions')
      .select('edition_id')
      .where('status', '=', 'sending')
      .execute()
    const ids = [...new Set([...due.map(row => row.edition_id), ...stuck.map(row => row.edition_id)])]
    let completed = 0
    for (const editionId of ids) {
      const result = await this.runFanOutPass(editionId, {now})
      if (result.remaining === 0 && !result.alreadyFinished) {
        await this.markSent(editionId, new Date())
        completed += 1
      }
    }
    return {started: ids.length, completed, editionIds: ids}
  }

  // ---- internals --------------------------------------------------------

  private async markSent(editionId: string, now: Date): Promise<void> {
    await this.db
      .updateTable('greenfield_newsroom_editions')
      .set({status: 'sent', sent_at: now, updated_at: now})
      .where('edition_id', '=', editionId)
      .where('status', '=', 'sending')
      .execute()
  }

  private async requireEdition(editionId: string): Promise<EditionRow> {
    const row = await this.db
      .selectFrom('greenfield_newsroom_editions')
      .selectAll()
      .where('edition_id', '=', editionId)
      .executeTakeFirst()
    if (!row) throw notFound('Edition not found')
    return row
  }

  private async sendCounts(editionId: string): Promise<NewsroomEditionDto['sends']> {
    return (await this.sendCountsFor([editionId])).get(editionId) ?? {total: 0, queued: 0, failed: 0, claimed: 0}
  }

  private async sendCountsFor(editionIds: string[]): Promise<Map<string, NewsroomEditionDto['sends']>> {
    const counts = new Map<string, NewsroomEditionDto['sends']>()
    for (const id of editionIds) counts.set(id, {total: 0, queued: 0, failed: 0, claimed: 0})
    if (editionIds.length === 0) return counts
    const rows = await this.db
      .selectFrom('greenfield_newsroom_sends')
      .select(['edition_id', 'status', sql<number>`count(*)`.as('count')])
      .where('edition_id', 'in', editionIds)
      .groupBy(['edition_id', 'status'])
      .execute()
    for (const row of rows) {
      const entry = counts.get(row.edition_id)!
      const n = Number(row.count)
      entry.total += n
      if (row.status === 'queued' || row.status === 'sent') entry.queued += n
      else if (row.status === 'failed') entry.failed += n
      else entry.claimed += n
    }
    return counts
  }

  private toDto(row: EditionRow, sends: NewsroomEditionDto['sends']): NewsroomEditionDto {
    return {
      editionId: row.edition_id,
      kind: row.kind,
      status: row.status,
      authorAccountId: row.author_account_id,
      moduleId: row.module_id,
      headline: row.headline,
      subject: row.subject,
      standfirst: row.standfirst,
      blocks: (row.blocks ?? []) as NewsroomBlock[],
      audience: row.audience,
      scheduledFor: row.scheduled_for ? row.scheduled_for.toISOString() : null,
      testSentAt: row.test_sent_at ? row.test_sent_at.toISOString() : null,
      sentAt: row.sent_at ? row.sent_at.toISOString() : null,
      review: {
        status: row.review_status,
        note: row.review_note,
        reviewedBy: row.reviewed_by_account_id,
        reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
      },
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      sends,
    }
  }

  /**
   * Validates a release note's blocks. The kind and audience are forced,
   * never input: a release note is always kind 'module-release-note' to
   * audience 'module-installers' (the module itself is set by
   * createReleaseNote, never by the caller).
   */
  private parseReleaseNoteInput(input: NewsroomComposeInput): {kind: 'module-release-note'; headline: string; subject: string; standfirst: string | null; blocks: NewsroomBlock[]; audience: 'module-installers'} {
    const headline = asNonEmptyString(input.headline, 'headline')
    if (headline.length > NEWSROOM_HEADLINE_MAX) throw validation(`headline must be at most ${NEWSROOM_HEADLINE_MAX} characters`)
    const subject = asNonEmptyString(input.subject, 'subject')
    if (subject.length > NEWSROOM_SUBJECT_MAX) throw validation(`subject must be at most ${NEWSROOM_SUBJECT_MAX} characters`)
    const standfirst = input.standfirst === undefined || input.standfirst === null ? null : asNonEmptyString(input.standfirst, 'standfirst')
    if (!Array.isArray(input.blocks)) throw validation('blocks must be an array')
    return {kind: 'module-release-note', headline, subject, standfirst, blocks: input.blocks as NewsroomBlock[], audience: 'module-installers'}
  }

  /** Validates kind/audience pairing (§6: exactly three audiences in v1) and the §3 block rules. */
  private parseComposeInput(input: NewsroomComposeInput): {kind: NewsroomEditionKind; headline: string; subject: string; standfirst: string | null; blocks: NewsroomBlock[]; audience: NewsroomAudience} {
    const kindRaw = asNonEmptyString(input.kind, 'kind')
    if (!(NEWSROOM_EDITION_KINDS as readonly string[]).includes(kindRaw)) throw validation(`kind must be one of ${NEWSROOM_EDITION_KINDS.join(', ')}`)
    const kind = kindRaw as NewsroomEditionKind
    if (kind === 'module-release-note') throw validation('Module release notes are composed by the module author, not via the admin console')
    const audienceRaw = asNonEmptyString(input.audience, 'audience')
    if (!(NEWSROOM_AUDIENCES as readonly string[]).includes(audienceRaw)) throw validation(`audience must be one of ${NEWSROOM_AUDIENCES.join(', ')}`)
    const audience = audienceRaw as NewsroomAudience
    if (audience === 'module-installers') throw validation('The module-installers audience is for release notes, composed by the module author')
    if ((kind === 'morning-paper' || kind === 'week-in-review') && audience !== 'digest-readers') {
      throw validation(`The ${kind} paper is for digest-readers, not ${audience}`)
    }
    if (kind === 'announcement' && audience !== 'everyone' && audience !== 'test-group') {
      throw validation(`An announcement goes to everyone or test-group, not ${audience}`)
    }
    const headline = asNonEmptyString(input.headline, 'headline')
    if (headline.length > NEWSROOM_HEADLINE_MAX) throw validation(`headline must be at most ${NEWSROOM_HEADLINE_MAX} characters`)
    const subject = asNonEmptyString(input.subject, 'subject')
    if (subject.length > NEWSROOM_SUBJECT_MAX) throw validation(`subject must be at most ${NEWSROOM_SUBJECT_MAX} characters`)
    const standfirst = input.standfirst === undefined || input.standfirst === null ? null : asNonEmptyString(input.standfirst, 'standfirst')
    if (!Array.isArray(input.blocks)) throw validation('blocks must be an array')
    const blocks = input.blocks as NewsroomBlock[]
    return {kind, headline, subject, standfirst, blocks, audience}
  }

  /**
   * Renders an edition through the real render path and enforces the two
   * queue-time gates: the render must pass design conformance, and the
   * plain-text twin must fit INMAIL_BODY_MAX — editions longer than that
   * are refused at compose time, never truncated silently (§4).
   */
  private renderForEdition(kind: NewsroomEditionKind, subject: string, blocks: NewsroomBlock[]): NewsroomRender {
    const context = this.renderContextFor(kind, subject)
    let rendered: NewsroomRender
    try {
      rendered = renderNewsroomEdition(blocks, context)
      assertNewsroomDesignConformance(rendered.htmlBody)
    } catch (error) {
      // Block/conformance failures are compose-time input errors (400),
      // not server faults: the caller's blocks are invalid.
      if ((error as {code?: unknown} | null)?.code) throw error
      throw validation((error as Error)?.message ?? 'Edition could not be rendered')
    }
    if (rendered.textBody.length > INMAIL_BODY_MAX) {
      throw validation(`Edition plain text is ${rendered.textBody.length} characters — over the ${INMAIL_BODY_MAX} In-Mail limit; shorten it, it is never truncated`)
    }
    return rendered
  }

  private renderContextFor(kind: NewsroomEditionKind, subject: string): NewsroomRenderContext {
    const webUrl = this.options.publicWebUrl
    const context: NewsroomRenderContext = {
      subject,
      webUrl,
      supportEmail: this.options.supportEmail,
      securityEmail: this.options.securityEmail,
    }
    // The paper keeps the digest's existing opt-out line; announcements
    // get their own opt-out (D8). Release notes carry no opt-out line —
    // uninstalling the module is their opt-out.
    const optOut: NewsroomOptOut | undefined =
      kind === 'morning-paper'
        ? {reason: 'You get this because you turned on the morning summary.', where: 'Settings → Notifications → Digests', settingsUrl: `${webUrl.replace(/\/$/, '')}/settings`}
        : kind === 'week-in-review'
          ? {reason: 'You get this because you turned on the weekly digest.', where: 'Settings → Notifications → Digests', settingsUrl: `${webUrl.replace(/\/$/, '')}/settings`}
          : kind === 'announcement'
            ? {reason: 'You get announcements from Modula.', where: 'Settings → Notifications → Announcements', settingsUrl: `${webUrl.replace(/\/$/, '')}/settings`}
            : undefined
    if (optOut) context.optOut = optOut
    return context
  }

  private async resolvePlatformActorId(): Promise<string> {
    const row = await this.db
      .selectFrom('profiles as p')
      .innerJoin('actors as a', 'a.id', 'p.actor_id')
      .innerJoin('greenfield_accounts as ga', 'ga.account_id', 'a.account_id')
      .select('p.actor_id')
      .where('p.handle', '=', NEWSROOM_PLATFORM_ACTOR_HANDLE)
      .where('p.deleted_at', 'is', null)
      .where('a.deleted_at', 'is', null)
      .where('ga.status', '=', 'active')
      .executeTakeFirst()
    if (!row) throw notFound(`Newsroom platform actor @${NEWSROOM_PLATFORM_ACTOR_HANDLE} not found — the platform profile must exist before a send can fan out`)
    return row.actor_id
  }

  /** The claim: one row per (edition, recipient), inserted before either leg. */
  private async claimRecipient(editionId: string, recipientAccountId: string): Promise<boolean> {
    const claimed = await sql<{recipient_account_id: string}>`
      INSERT INTO greenfield_newsroom_sends (edition_id, recipient_account_id, status, created_at)
      VALUES (${editionId}, ${recipientAccountId}, 'claimed', ${new Date()})
      ON CONFLICT DO NOTHING RETURNING recipient_account_id
    `.execute(this.db)
    return claimed.rows.length > 0
  }

  /** Sends rows claimed but missing a leg (crash resume); at most `limit`. */
  private async partialSends(editionId: string, limit: number): Promise<PartialSend[]> {
    const rows = await sql<PartialSend>`
      SELECT s.recipient_account_id AS account_id, ${recipientHandleSql('s.recipient_account_id')} AS handle,
        (SELECT i.identifier FROM greenfield_auth_identities i WHERE i.account_id = s.recipient_account_id AND i.kind = 'email' AND i.verified_at IS NOT NULL ORDER BY i.created_at LIMIT 1) AS email,
        (SELECT jsonb_build_object('enabled', pp.quiet_hours_enabled, 'start', pp.quiet_hours_start, 'end', pp.quiet_hours_end, 'timezone', pp.timezone) FROM push_notification_preferences pp JOIN actors ac ON ac.id = pp.actor_id WHERE ac.account_id = s.recipient_account_id LIMIT 1) AS quiet_hours,
        s.mail_job_id, s.inmail_conversation_id
      FROM greenfield_newsroom_sends s
      JOIN greenfield_accounts a ON a.account_id = s.recipient_account_id
      WHERE s.edition_id = ${editionId} AND s.status = 'claimed'
      ORDER BY s.recipient_account_id LIMIT ${limit}
    `.execute(this.db)
    return rows.rows
  }

  /**
   * The audience predicate, shared by the claim fetch and the remaining
   * count so the two can never disagree about who is in the audience.
   * module-installers is derived from the install table: accounts with a
   * live installation (any status except the three not-installed ones) of
   * any release of the module (canonical id or a registered alias) — the
   * same join the module update feed uses
   * (greenfield_extension_installations × greenfield_module_releases on
   * extension_version_id). Uninstalling (status 'removed' / 'uninstalled' /
   * 'notInstalled') removes the account from the audience.
   */
  private audiencePredicate(edition: EditionRow) {
    if (edition.audience === 'test-group') return sql`a.account_id = ${edition.author_account_id}`
    if (edition.audience === 'digest-readers') {
      return sql`((p.preferences->>'digests.weekly') = 'true' OR (p.preferences->>'digests.morning') = 'true')`
    }
    if (edition.audience === 'module-installers') {
      const family = [...moduleIdFamily(resolveCanonicalModuleId(edition.module_id ?? ''))]
      return sql`EXISTS (
        SELECT 1 FROM greenfield_extension_installations i
        JOIN greenfield_module_releases r ON r.extension_version_id = i.extension_version_id
        WHERE i.account_id = a.account_id
          AND r.module_id IN (${sql.join(family.map(id => sql`${id}`))})
          AND i.status NOT IN (${sql.join(NOT_INSTALLED_STATUSES.map(status => sql`${status}`))})
      )`
    }
    // D8: announcements to everyone respect the announcements opt-out —
    // an explicit false excludes the recipient from both legs. The pref
    // defaults to true, so a missing prefs row (NULL) or an unset key
    // still receives (IS DISTINCT FROM, not =). Test-group sends are the
    // author's own test and are never excluded; release notes are gated
    // by uninstall, not by this pref.
    if (edition.kind === 'announcement' && edition.audience === 'everyone') {
      return sql`(p.preferences->>'announcements') IS DISTINCT FROM 'false'`
    }
    return sql`TRUE`
  }

  /**
   * Audience members with no sends row yet; at most `limit`.
   * `excludeAccountIds` skips already-seen held recipients, so a pass can
   * fetch past them instead of stalling on the same held head rows.
   */
  private async unclaimedRecipients(edition: EditionRow, limit: number, excludeAccountIds: ReadonlySet<string> = new Set()): Promise<FanOutRecipient[]> {
    const predicate = this.audiencePredicate(edition)
    const excluded = [...excludeAccountIds]
    const rows = await sql<FanOutRecipient>`
      WITH audience AS (
        SELECT a.account_id, ${recipientHandleSql('a.account_id')} AS handle,
          (SELECT i.identifier FROM greenfield_auth_identities i WHERE i.account_id = a.account_id AND i.kind = 'email' AND i.verified_at IS NOT NULL ORDER BY i.created_at LIMIT 1) AS email,
          (SELECT jsonb_build_object('enabled', pp.quiet_hours_enabled, 'start', pp.quiet_hours_start, 'end', pp.quiet_hours_end, 'timezone', pp.timezone) FROM push_notification_preferences pp JOIN actors ac ON ac.id = pp.actor_id WHERE ac.account_id = a.account_id LIMIT 1) AS quiet_hours
        FROM greenfield_accounts a
        LEFT JOIN greenfield_account_app_preferences p ON p.account_id = a.account_id
        WHERE a.status = 'active' AND ${predicate}
      )
      SELECT account_id, handle, email, quiet_hours FROM audience
      WHERE NOT EXISTS (
        SELECT 1 FROM greenfield_newsroom_sends s
        WHERE s.edition_id = ${edition.edition_id} AND s.recipient_account_id = audience.account_id
      )
      ${excluded.length > 0 ? sql`AND audience.account_id NOT IN (${sql.join(excluded.map(id => sql`${id}`))})` : sql``}
      ORDER BY account_id LIMIT ${limit}
    `.execute(this.db)
    return rows.rows
  }

  /** Audience members still without a sends row (held ones included). */
  private async countUnclaimed(edition: EditionRow): Promise<number> {
    const predicate = this.audiencePredicate(edition)
    const rows = await sql<{count: string}>`
      WITH audience AS (
        SELECT a.account_id
        FROM greenfield_accounts a
        LEFT JOIN greenfield_account_app_preferences p ON p.account_id = a.account_id
        WHERE a.status = 'active' AND ${predicate}
      )
      SELECT count(*) AS count FROM audience
      WHERE NOT EXISTS (
        SELECT 1 FROM greenfield_newsroom_sends s
        WHERE s.edition_id = ${edition.edition_id} AND s.recipient_account_id = audience.account_id
      )
    `.execute(this.db)
    return Number(rows.rows[0]?.count ?? 0)
  }

  /**
   * Delivers both legs to one claimed recipient, resuming whatever legs a
   * previous attempt already recorded. Returns 'queued' when both legs are
   * done (or the thread alone, when there is no verified email), 'no-email'
   * when only the thread was possible, and 'failed' when the recipient
   * permanently cannot receive (blocked, deleted, unresolvable handle).
   * The In-Mail conversation id is recorded the moment the thread exists,
   * so a crash after thread creation cannot double-create it on resume.
   * A transient failure throws and aborts the pass — the claim survives,
   * so the next pass resumes this recipient.
   */
  private async deliverToRecipient(
    edition: EditionRow,
    rendered: NewsroomRender,
    recipient: FanOutRecipient,
    sendAt: Date,
    platformActorId: string,
    category: InMailCategory,
    existing: PartialSend | null,
  ): Promise<'queued' | 'no-email' | 'failed'> {
    try {
      let conversationId = existing?.inmail_conversation_id ?? null
      if (!conversationId) {
        const composed = await this.messaging.composeInMail(
          platformActorId,
          {to: recipient.handle, subject: edition.headline, body: rendered.textBody},
          {broadcastCategory: category, allowSelfSend: true},
        )
        conversationId = composed.thread.id
        await this.db
          .updateTable('greenfield_newsroom_sends')
          .set({inmail_conversation_id: conversationId})
          .where('edition_id', '=', edition.edition_id)
          .where('recipient_account_id', '=', recipient.account_id)
          .execute()
      }
      let mailJobId = existing?.mail_job_id ?? null
      if (!mailJobId && recipient.email) {
        const queued = await this.db.transaction().execute(async trx => {
          const job = await insertNewsroomMailJob(trx, {
            to: recipient.email!,
            recipientAccountId: recipient.account_id,
            subject: rendered.subject,
            textBody: rendered.textBody,
            htmlBody: rendered.htmlBody,
            correlationId: edition.edition_id,
            availableAt: sendAt,
          })
          await trx
            .updateTable('greenfield_newsroom_sends')
            .set({mail_job_id: job.mailJobId, status: 'queued'})
            .where('edition_id', '=', edition.edition_id)
            .where('recipient_account_id', '=', recipient.account_id)
            .execute()
          return job
        })
        mailJobId = queued.mailJobId
      }
      if (!mailJobId) {
        // No verified email: the thread is the whole delivery.
        await this.db
          .updateTable('greenfield_newsroom_sends')
          .set({status: 'queued'})
          .where('edition_id', '=', edition.edition_id)
          .where('recipient_account_id', '=', recipient.account_id)
          .execute()
        return 'no-email'
      }
      return 'queued'
    } catch (error) {
      const code = (error as {code?: unknown} | null)?.code
      if (code === 'FORBIDDEN' || code === 'NOT_FOUND' || code === 'VALIDATION_FAILED') {
        // Permanent for this recipient (blocked, deleted, unresolvable):
        // record it and move on instead of failing the whole pass.
        await this.db
          .updateTable('greenfield_newsroom_sends')
          .set({status: 'failed'})
          .where('edition_id', '=', edition.edition_id)
          .where('recipient_account_id', '=', recipient.account_id)
          .execute()
          .catch(() => undefined)
        return 'failed'
      }
      throw error
    }
  }
}
