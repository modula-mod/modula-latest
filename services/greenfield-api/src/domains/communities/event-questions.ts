import {randomUUID} from 'node:crypto'
import type {ModulaDb} from '../../database/client.js'
import {domainError} from '../attachments/policy.js'

/**
 * Find 559 — event questions are versioned, on the real community events
 * and RSVP responses from migration 086. Publishing questions creates an
 * immutable form version; it never edits what earlier guests were asked.
 * A submission records the exact form version and, when that version
 * carries terms, the time those terms were accepted. Earlier guests may
 * optionally answer a newer version — declining is simply not answering,
 * and their old submission stays. Questions removed from later versions
 * keep their answers and stay in the host export. Text questions only,
 * capped, with a plain over-collection warning; answers are host-only
 * (event creator or community owner/admin/moderator), exports are logged.
 */

export type EventQuestion = {id: string; label: string; required: boolean}
export const EVENT_QUESTIONS_WARNING =
  'Ask only what you need to run this event. Answers are personal data, visible to event hosts and included in exports.'

export function validateEventQuestions(input: unknown): EventQuestion[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 10) {
    throw domainError('questions must be 1 to 10 questions', 'VALIDATION_FAILED')
  }
  const seen = new Set<string>()
  return input.map(raw => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id : ''
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id) || seen.has(id)) {
      throw domainError('each question needs a unique slug id', 'VALIDATION_FAILED')
    }
    if (!label || label.length > 200) throw domainError('each question label must be 1 to 200 characters', 'VALIDATION_FAILED')
    seen.add(id)
    return {id, label, required: item.required === true}
  })
}

export function validateEventAnswers(questions: EventQuestion[], input: unknown): Record<string, string> {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
  const known = new Set(questions.map(question => question.id))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw domainError(`Unknown question: ${key}`, 'VALIDATION_FAILED')
  }
  const answers: Record<string, string> = {}
  for (const question of questions) {
    const value = typeof raw[question.id] === 'string' ? (raw[question.id] as string).trim() : ''
    if (question.required && !value) throw domainError(`Answer required: ${question.id}`, 'VALIDATION_FAILED')
    if (value.length > 500) throw domainError('answers must be at most 500 characters', 'VALIDATION_FAILED')
    if (value) answers[question.id] = value
  }
  return answers
}

/** CSV cell: quoted, and spreadsheet formula prefixes neutralised. */
export function eventCsvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return `"${safe.replaceAll('"', '""')}"`
}

export class CommunityEventQuestionsService {
  constructor(private readonly db: ModulaDb) {}

  /** Same visibility rule as CommunityService, then active member only. */
  private async access(communityId: string, eventId: string, actorId: string) {
    const community = await this.db.selectFrom('greenfield_communities').selectAll()
      .where('community_id', '=', communityId).where('deleted_at', 'is', null).executeTakeFirst()
    if (!community) throw domainError('Community not found', 'NOT_FOUND')
    const membership = await this.db.selectFrom('greenfield_community_memberships').selectAll()
      .where('community_id', '=', communityId).where('actor_id', '=', actorId).executeTakeFirst()
    if (community.visibility === 'private' && membership?.status !== 'active') {
      throw domainError('Community not found', 'NOT_FOUND')
    }
    if (!membership || membership.status !== 'active' || membership.role === 'restricted') {
      throw domainError('Active community membership is required', 'FORBIDDEN')
    }
    const event = await this.db.selectFrom('greenfield_community_events').selectAll()
      .where('community_id', '=', communityId).where('event_id', '=', eventId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!event) throw domainError('Community event not found', 'NOT_FOUND')
    const host = event.creator_actor_id === actorId
      || ['owner', 'admin', 'moderator'].includes(membership.role)
    return {event, membership, host}
  }

  private async forms(eventId: string) {
    return this.db.selectFrom('greenfield_community_event_form_versions').selectAll()
      .where('event_id', '=', eventId).orderBy('form_version').execute()
  }

  async publishForm(actorId: string, communityId: string, eventId: string, input: Record<string, unknown>) {
    const {event, host} = await this.access(communityId, eventId, actorId)
    if (!host) throw domainError('Only an event host can publish questions', 'FORBIDDEN')
    if (event.status === 'cancelled') throw domainError('Cancelled events do not accept questions', 'CONFLICT')
    const questions = validateEventQuestions(input.questions)
    const terms = typeof input.terms === 'string' ? input.terms.trim() : ''
    if (terms.length > 2000) throw domainError('terms must be at most 2000 characters', 'VALIDATION_FAILED')
    const existing = await this.forms(eventId)
    if (existing.length >= 50) throw domainError('Form version limit reached', 'CONFLICT')
    const formVersion = (existing.at(-1)?.form_version ?? 0) + 1
    await this.db.insertInto('greenfield_community_event_form_versions').values({
      event_id: eventId, form_version: formVersion, questions: JSON.stringify(questions) as any,
      terms: terms || null, created_by_actor_id: actorId, created_at: new Date(),
    }).execute()
    return {formVersion, questions, terms: terms || null, warning: EVENT_QUESTIONS_WARNING,
      appliesTo: 'new_submissions_only' as const}
  }

  async currentForm(actorId: string, communityId: string, eventId: string) {
    await this.access(communityId, eventId, actorId)
    const forms = await this.forms(eventId)
    const current = forms.at(-1)
    const mine = await this.db.selectFrom('greenfield_community_event_form_submissions').selectAll()
      .where('event_id', '=', eventId).where('actor_id', '=', actorId).orderBy('form_version').execute()
    return {
      form: current ? formDto(current) : null,
      // A guest always sees exactly what they submitted, per version.
      mySubmissions: mine.map(submissionDto),
      newerVersionOptional: Boolean(current && mine.length > 0
        && !mine.some(row => row.form_version === current.form_version)),
    }
  }

  async submit(actorId: string, communityId: string, eventId: string, input: Record<string, unknown>) {
    const {event} = await this.access(communityId, eventId, actorId)
    if (event.status === 'cancelled') throw domainError('Cancelled events do not accept answers', 'CONFLICT')
    const rsvp = await this.db.selectFrom('greenfield_community_event_responses').selectAll()
      .where('event_id', '=', eventId).where('actor_id', '=', actorId).executeTakeFirst()
    if (!rsvp) throw domainError('Respond to the event before answering its questions', 'CONFLICT')
    const current = (await this.forms(eventId)).at(-1)
    if (!current) throw domainError('This event has no questions', 'NOT_FOUND')
    if (Number(input.formVersion) !== current.form_version) {
      throw domainError('The questions changed; load the current version first', 'CONFLICT')
    }
    if (current.terms && input.acceptTerms !== true) {
      throw domainError('These questions come with terms that must be accepted', 'VALIDATION_FAILED')
    }
    const answers = validateEventAnswers(questionsOf(current), input.answers)
    const now = new Date()
    try {
      await this.db.insertInto('greenfield_community_event_form_submissions').values({
        event_id: eventId, actor_id: actorId, form_version: current.form_version,
        answers: JSON.stringify(answers) as any,
        terms_accepted_at: current.terms ? now : null, submitted_at: now,
      }).execute()
    } catch (error) {
      if ((error as {code?: string})?.code === '23505') {
        throw domainError('You already answered this version', 'CONFLICT')
      }
      throw error
    }
    return {formVersion: current.form_version, answers,
      termsVersion: current.terms ? current.form_version : null,
      termsAcceptedAt: current.terms ? now.toISOString() : null, submittedAt: now.toISOString()}
  }

  private async hostData(actorId: string, communityId: string, eventId: string) {
    const {host} = await this.access(communityId, eventId, actorId)
    if (!host) throw domainError('Only an event host can see answers', 'FORBIDDEN')
    const [forms, submissions, responses] = await Promise.all([
      this.forms(eventId),
      this.db.selectFrom('greenfield_community_event_form_submissions').selectAll()
        .where('event_id', '=', eventId).orderBy('submitted_at').execute(),
      this.db.selectFrom('greenfield_community_event_responses').select('actor_id')
        .where('event_id', '=', eventId).execute(),
    ])
    return {forms, submissions, rsvpCount: responses.length}
  }

  async hostView(actorId: string, communityId: string, eventId: string) {
    const {forms, submissions, rsvpCount} = await this.hostData(actorId, communityId, eventId)
    return {
      rsvpCount, warning: EVENT_QUESTIONS_WARNING,
      versions: forms.map(form => {
        const asked = submissions.filter(row => row.form_version === form.form_version).length
        return {...formDto(form), submissions: asked, askedLabel: `answered by ${asked} of ${rsvpCount} guests`}
      }),
      submissions: submissions.map(submissionDto),
    }
  }

  /** Every version's questions are columns, so deleted questions export too. */
  async exportCsv(actorId: string, communityId: string, eventId: string): Promise<string> {
    const {forms, submissions} = await this.hostData(actorId, communityId, eventId)
    await this.db.insertInto('greenfield_community_event_form_exports').values({
      export_id: randomUUID(), event_id: eventId, actor_id: actorId, exported_at: new Date(),
    }).execute()
    const columns = forms.flatMap(form => questionsOf(form).map(question => ({
      version: form.form_version, ...question,
    })))
    const header = ['actorId', 'formVersion', 'submittedAt', 'termsAcceptedAt',
      ...columns.map(column => `v${column.version}:${column.id} ${column.label}`)]
    const lines = [header.map(eventCsvCell).join(',')]
    for (const row of submissions) {
      const answers = answersOf(row)
      lines.push([row.actor_id, String(row.form_version), row.submitted_at.toISOString(),
        row.terms_accepted_at?.toISOString() ?? '',
        ...columns.map(column => column.version === row.form_version ? answers[column.id] ?? '' : ''),
      ].map(eventCsvCell).join(','))
    }
    return lines.join('\n') + '\n'
  }
}

function questionsOf(form: {questions: unknown}): EventQuestion[] {
  return Array.isArray(form.questions) ? form.questions as EventQuestion[] : []
}
function answersOf(row: {answers: unknown}): Record<string, string> {
  return row.answers && typeof row.answers === 'object' ? row.answers as Record<string, string> : {}
}
function formDto(form: {form_version: number; questions: unknown; terms: string | null; created_at: Date}) {
  return {formVersion: form.form_version, questions: questionsOf(form), terms: form.terms,
    createdAt: form.created_at.toISOString()}
}
function submissionDto(row: {
  actor_id: string; form_version: number; answers: unknown
  terms_accepted_at: Date | null; submitted_at: Date
}) {
  return {actorId: row.actor_id, formVersion: row.form_version, answers: answersOf(row),
    termsAcceptedAt: row.terms_accepted_at?.toISOString() ?? null,
    submittedAt: row.submitted_at.toISOString()}
}
