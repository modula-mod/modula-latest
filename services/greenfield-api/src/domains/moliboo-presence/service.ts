import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'

/**
 * Matei's ideas 4-8, server first slice (migration 187, provisional).
 *
 * 4 Stillness — absence is stillness, not a secret life. The only things
 *   reported on return are real rows: governed intelligence runs that
 *   finished while the person was away. No mood, no decay, no guilt copy
 *   is produced here; `factualLine` states dates and counts only.
 * 5 Communication Passport — explicit preferences only, never a diagnosis.
 *   Consumed by the AI Moliboo fragment loader (see passportInstruction).
 * 6 Quiet Company — an explicit, time-bounded quiet session. It suppresses
 *   Moliboo-care push (push/service.ts) and instructs the Moliboo fragment
 *   to offer no advice, goals or sales unless asked. It is company, not
 *   treatment; no therapy claim is made anywhere in this module.
 * 7 Our Dictionary — private by construction (no visibility column, no
 *   cross-account route). Only use_in_chat entries reach the owner's own
 *   Moliboo fragment, capped.
 * 8 Keys on the Ring — the real grants that exist today:
 *   greenfield_module_permission_states (module permissions, enforced at
 *   activation and service call) plus the AI remote-cloud permission.
 *   Removing a key revokes the underlying row; there is no decorative copy.
 *   Moliboo tool grants do not exist as user-held rows yet, so none are
 *   invented here.
 */

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code})
}

export const STILL_AFTER_DAYS = 14
export const QUIET_MAX_HOURS = 72
export const DICTIONARY_CAP = 500
export const DICTIONARY_FRAGMENT_CAP = 20

const iso = (v: Date | string | null | undefined) =>
  v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString()

export type Passport = {
  language: 'system' | 'en' | 'ro' | 'ro-en'
  plainLanguage: boolean
  pace: 'slow' | 'normal' | 'fast'
  verbosity: 'brief' | 'normal' | 'detailed'
  captions: 'always' | 'on-request' | 'off'
  humour: 'off' | 'gentle' | 'playful'
  literalFirst: boolean
  updatedAt: string | null
}

export const DEFAULT_PASSPORT: Passport = {
  language: 'system', plainLanguage: false, pace: 'normal', verbosity: 'normal',
  captions: 'on-request', humour: 'gentle', literalFirst: false, updatedAt: null,
}

/** Pure: passport -> instruction text. Default passport adds nothing. */
export function passportInstruction(p: Passport): string | undefined {
  const parts: string[] = []
  if (p.language === 'ro') parts.push('Reply in Romanian unless asked otherwise.')
  if (p.language === 'en') parts.push('Reply in English unless asked otherwise.')
  if (p.language === 'ro-en') parts.push('The user mixes Romanian and English; mirror that mix naturally.')
  if (p.plainLanguage) parts.push('Use plain language: short sentences, common words, explain any technical term.')
  if (p.literalFirst) parts.push('Be literal first; say what you mean directly before any figure of speech.')
  if (p.pace === 'slow') parts.push('One thing at a time; do not stack questions.')
  if (p.verbosity === 'brief') parts.push('Keep replies brief.')
  if (p.verbosity === 'detailed') parts.push('Detailed replies are welcome.')
  if (p.humour === 'off') parts.push('No jokes or teasing.')
  if (p.humour === 'playful') parts.push('Playful humour is welcome, never about body, money, failure or grief.')
  if (p.captions === 'always') parts.push('Describe images and audio in text as well.')
  return parts.length ? `Communication passport (the user set this): ${parts.join(' ')}` : undefined
}

export const QUIET_INSTRUCTION =
  'Quiet Company is on, by the user\'s choice: be present and brief. Offer no advice, goals, reminders, suggestions or anything for sale unless the user explicitly asks. Do not comment on their absence or mood.'

export function dictionaryInstruction(entries: Array<{term: string; meaning: string}>): string | undefined {
  if (!entries.length) return undefined
  const lines = entries.slice(0, DICTIONARY_FRAGMENT_CAP)
    .map(e => `"${e.term}" means ${e.meaning}`).join('; ')
  return `Our Dictionary (private words the user chose to share with you; use sparingly, never in public text): ${lines}.`
}

type PresenceRow = {last_active_at: Date | null; quiet_started_at: Date | null; quiet_until: Date | null}

export class MolibooPresenceService {
  constructor(private readonly db: ModulaDb) {}

  private async row(accountId: string): Promise<PresenceRow | undefined> {
    const r = await sql<PresenceRow>`
      SELECT last_active_at, quiet_started_at, quiet_until
      FROM greenfield_moliboo_presence_state WHERE account_id = ${accountId}`.execute(this.db)
    return r.rows[0]
  }

  async isQuiet(accountId: string, now = new Date()): Promise<boolean> {
    const r = await this.row(accountId)
    return Boolean(r?.quiet_until && new Date(r.quiet_until) > now)
  }

  async getPresence(accountId: string, now = new Date()) {
    const r = await this.row(accountId)
    const quiet = Boolean(r?.quiet_until && new Date(r.quiet_until) > now)
    const daysAway = r?.last_active_at
      ? Math.floor((now.getTime() - new Date(r.last_active_at).getTime()) / 86_400_000) : null
    return {
      lastActiveAt: iso(r?.last_active_at),
      daysAway,
      state: quiet ? 'quiet' : daysAway === null ? 'unknown' : daysAway >= STILL_AFTER_DAYS ? 'still' : 'present',
      quiet: quiet ? {startedAt: iso(r!.quiet_started_at), until: iso(r!.quiet_until)} : null,
    }
  }

  /**
   * Stillness return: read the previous last_active_at, report only real
   * governed runs that finished in between, then stamp now. First ever
   * call reports nothing about an absence that was never recorded.
   */
  async recordReturn(accountId: string, now = new Date()) {
    const before = await this.row(accountId)
    const previous = before?.last_active_at ? new Date(before.last_active_at) : null
    let total = 0
    let jobs: Array<{executionId: string; objective: string; status: string; completedAt: string | null}> = []
    if (previous) {
      const r = await sql<{total: number; execution_id: string; objective: string; status: string; completed_at: Date | null}>`
        SELECT count(*) OVER ()::int AS total, r.execution_id, m.objective, r.status, r.completed_at
        FROM intelligence_runs r JOIN intelligence_missions m ON m.mission_id = r.mission_id
        WHERE m.owner_account_id = ${accountId}
          AND r.completed_at IS NOT NULL AND r.completed_at > ${previous} AND r.completed_at <= ${now}
        ORDER BY r.completed_at ASC LIMIT 50`.execute(this.db)
      total = r.rows[0]?.total ?? 0
      jobs = r.rows.map(x => ({executionId: x.execution_id, objective: x.objective, status: x.status, completedAt: iso(x.completed_at)}))
    }
    await sql`
      INSERT INTO greenfield_moliboo_presence_state (account_id, last_active_at)
      VALUES (${accountId}, ${now})
      ON CONFLICT (account_id) DO UPDATE SET last_active_at = ${now}, updated_at = NOW()`.execute(this.db)
    const daysAway = previous ? Math.floor((now.getTime() - previous.getTime()) / 86_400_000) : null
    return {
      previousActiveAt: iso(previous),
      daysAway,
      wasStill: daysAway !== null && daysAway >= STILL_AFTER_DAYS,
      jobsWhileAway: jobs, totalJobsWhileAway: total, truncated: total > jobs.length,
      // Factual only. Nothing happened is a complete and honest answer.
      factualLine: previous === null ? null
        : jobs.length === 0 ? 'Nothing ran while you were away.'
        : `${total} job${total === 1 ? '' : 's'} finished while you were away.`,
    }
  }

  async startQuiet(accountId: string, hours: unknown, now = new Date()) {
    const h = typeof hours === 'number' ? hours : Number(hours)
    if (!Number.isFinite(h) || h <= 0 || h > QUIET_MAX_HOURS) {
      fail('VALIDATION_FAILED', `hours must be between 0 and ${QUIET_MAX_HOURS}`)
    }
    const until = new Date(now.getTime() + h * 3_600_000)
    await sql`
      INSERT INTO greenfield_moliboo_presence_state (account_id, quiet_started_at, quiet_until)
      VALUES (${accountId}, ${now}, ${until})
      ON CONFLICT (account_id) DO UPDATE SET quiet_started_at = ${now}, quiet_until = ${until}, updated_at = NOW()`.execute(this.db)
    return this.getPresence(accountId, now)
  }

  async endQuiet(accountId: string) {
    await sql`UPDATE greenfield_moliboo_presence_state
      SET quiet_started_at = NULL, quiet_until = NULL, updated_at = NOW()
      WHERE account_id = ${accountId}`.execute(this.db)
    return this.getPresence(accountId)
  }

  async getPassport(accountId: string): Promise<Passport> {
    const r = await sql<any>`SELECT * FROM greenfield_moliboo_communication_passport WHERE account_id = ${accountId}`.execute(this.db)
    const x = r.rows[0]
    if (!x) return {...DEFAULT_PASSPORT}
    return {
      language: x.language, plainLanguage: x.plain_language, pace: x.pace, verbosity: x.verbosity,
      captions: x.captions, humour: x.humour, literalFirst: x.literal_first, updatedAt: iso(x.updated_at),
    }
  }

  async setPassport(accountId: string, input: Partial<Passport>): Promise<Passport> {
    const cur = await this.getPassport(accountId)
    const pick = <T,>(v: T | undefined, allowed: readonly T[], fallback: T, field: string): T => {
      if (v === undefined) return fallback
      if (!allowed.includes(v)) fail('VALIDATION_FAILED', `${field} is not a known value`)
      return v
    }
    const bool = (v: unknown, fallback: boolean, field: string) => {
      if (v === undefined) return fallback
      if (typeof v !== 'boolean') fail('VALIDATION_FAILED', `${field} must be a boolean`)
      return v
    }
    const p: Passport = {
      language: pick(input.language, ['system', 'en', 'ro', 'ro-en'] as const, cur.language, 'language'),
      pace: pick(input.pace, ['slow', 'normal', 'fast'] as const, cur.pace, 'pace'),
      verbosity: pick(input.verbosity, ['brief', 'normal', 'detailed'] as const, cur.verbosity, 'verbosity'),
      captions: pick(input.captions, ['always', 'on-request', 'off'] as const, cur.captions, 'captions'),
      humour: pick(input.humour, ['off', 'gentle', 'playful'] as const, cur.humour, 'humour'),
      plainLanguage: bool(input.plainLanguage, cur.plainLanguage, 'plainLanguage'),
      literalFirst: bool(input.literalFirst, cur.literalFirst, 'literalFirst'),
      updatedAt: cur.updatedAt,
    }
    await sql`
      INSERT INTO greenfield_moliboo_communication_passport
        (account_id, language, plain_language, pace, verbosity, captions, humour, literal_first)
      VALUES (${accountId}, ${p.language}, ${p.plainLanguage}, ${p.pace}, ${p.verbosity}, ${p.captions}, ${p.humour}, ${p.literalFirst})
      ON CONFLICT (account_id) DO UPDATE SET language = EXCLUDED.language, plain_language = EXCLUDED.plain_language,
        pace = EXCLUDED.pace, verbosity = EXCLUDED.verbosity, captions = EXCLUDED.captions,
        humour = EXCLUDED.humour, literal_first = EXCLUDED.literal_first, updated_at = NOW()`.execute(this.db)
    return this.getPassport(accountId)
  }

  private entryDto(x: any) {
    return {entryId: x.entry_id, term: x.term, meaning: x.meaning, note: x.note ?? null,
      useInChat: x.use_in_chat, createdAt: iso(x.created_at), updatedAt: iso(x.updated_at)}
  }

  async listDictionary(accountId: string) {
    const r = await sql<any>`SELECT * FROM greenfield_moliboo_dictionary_entries
      WHERE account_id = ${accountId} ORDER BY lower(term) ASC LIMIT ${DICTIONARY_CAP}`.execute(this.db)
    return {entries: r.rows.map(x => this.entryDto(x))}
  }

  async upsertDictionaryEntry(accountId: string, input: {term?: unknown; meaning?: unknown; note?: unknown; useInChat?: unknown}) {
    const term = typeof input.term === 'string' ? input.term.trim() : ''
    const meaning = typeof input.meaning === 'string' ? input.meaning.trim() : ''
    if (!term || term.length > 80) fail('VALIDATION_FAILED', 'term must be 1-80 characters')
    if (!meaning || meaning.length > 400) fail('VALIDATION_FAILED', 'meaning must be 1-400 characters')
    const note = input.note == null ? null : typeof input.note === 'string' && input.note.length <= 400 ? input.note.trim() || null
      : fail('VALIDATION_FAILED', 'note must be text of at most 400 characters')
    if (input.useInChat !== undefined && typeof input.useInChat !== 'boolean') fail('VALIDATION_FAILED', 'useInChat must be a boolean')
    const count = await sql<{n: string}>`SELECT count(*)::text AS n FROM greenfield_moliboo_dictionary_entries
      WHERE account_id = ${accountId} AND lower(term) <> lower(${term})`.execute(this.db)
    if (Number(count.rows[0]?.n ?? 0) >= DICTIONARY_CAP) fail('VALIDATION_FAILED', `Dictionary is full (${DICTIONARY_CAP} entries)`)
    const r = await sql<any>`
      INSERT INTO greenfield_moliboo_dictionary_entries (entry_id, account_id, term, meaning, note, use_in_chat)
      VALUES (${`dict_${randomUUID()}`}, ${accountId}, ${term}, ${meaning}, ${note}, ${input.useInChat ?? false})
      ON CONFLICT (account_id, lower(term)) DO UPDATE SET term = EXCLUDED.term, meaning = EXCLUDED.meaning,
        note = EXCLUDED.note, use_in_chat = EXCLUDED.use_in_chat, updated_at = NOW()
      RETURNING *`.execute(this.db)
    return this.entryDto(r.rows[0])
  }

  async deleteDictionaryEntry(accountId: string, entryId: string) {
    const r = await sql`DELETE FROM greenfield_moliboo_dictionary_entries
      WHERE account_id = ${accountId} AND entry_id = ${entryId} RETURNING entry_id`.execute(this.db)
    if (!r.rows.length) fail('NOT_FOUND', 'Dictionary entry not found')
    return {deleted: true, entryId}
  }

  /** Keys: real grants only, exact text inside. */
  async listKeys(accountId: string) {
    const perms = await sql<any>`
      SELECT permission_state_id, installation_id, module_id, permission, state, required, risk,
             policy_mode, reason, granted_at, revoked_at, last_used_at
      FROM greenfield_module_permission_states
      WHERE account_id = ${accountId} AND state IN ('granted','revoked')
      ORDER BY module_id, permission`.execute(this.db)
    const keys = perms.rows.map(x => ({
      keyId: `module-permission:${x.permission_state_id}`,
      kind: 'module-permission' as const,
      holder: x.module_id, permission: x.permission, state: x.state,
      required: x.required, risk: x.risk, policyMode: x.policy_mode,
      exactText: x.reason, installationId: x.installation_id,
      grantedAt: iso(x.granted_at), revokedAt: iso(x.revoked_at), lastUsedAt: iso(x.last_used_at),
    }))
    const ai = await sql<any>`SELECT allow_remote_cloud, updated_at FROM greenfield_ai_account_preferences
      WHERE account_id = ${accountId}`.execute(this.db)
    if (ai.rows[0]?.allow_remote_cloud) {
      keys.push({
        keyId: 'ai-remote-cloud', kind: 'ai-remote-cloud' as any, holder: 'Modula AI',
        permission: 'ai.remote-cloud', state: 'granted', required: false, risk: null,
        policyMode: null, exactText: 'Cloud AI providers may be selected for this account.',
        installationId: null, grantedAt: null, revokedAt: null, lastUsedAt: null,
      })
    }
    return {keys, note: 'Only grants that exist as server rows are shown. Moliboo tool grants are not user-held rows yet.'}
  }

  /** Remove = revoke the underlying row. Required keys say so, and still revoke. */
  async revokeKey(accountId: string, keyId: string) {
    return this.db.transaction().execute(async trx => {
      const result = await new MolibooPresenceService(trx).revokeStoredKey(accountId, keyId)
      await trx.insertInto('moliboo_core_events').values({
        event_id: randomUUID(), account_id: accountId, event_type: 'key.revoked',
        subject: keyId, from_state: 'granted', to_state: 'revoked', detail: {}, created_at: new Date(),
      }).execute()
      return result
    })
  }

  private async revokeStoredKey(accountId: string, keyId: string) {
    if (keyId === 'ai-remote-cloud') {
      const r = await sql`UPDATE greenfield_ai_account_preferences SET allow_remote_cloud = FALSE, updated_at = NOW()
        WHERE account_id = ${accountId} AND allow_remote_cloud = TRUE RETURNING account_id`.execute(this.db)
      if (!r.rows.length) fail('NOT_FOUND', 'Key not found or already revoked')
      return {keyId, state: 'revoked', required: false}
    }
    const prefix = 'module-permission:'
    if (!keyId.startsWith(prefix)) fail('VALIDATION_FAILED', 'Unknown key')
    const r = await sql<any>`
      UPDATE greenfield_module_permission_states SET state = 'revoked', revoked_at = NOW(), updated_at = NOW()
      WHERE account_id = ${accountId} AND permission_state_id = ${keyId.slice(prefix.length)} AND state = 'granted'
      RETURNING permission, module_id, required`.execute(this.db)
    if (!r.rows.length) fail('NOT_FOUND', 'Key not found or already revoked')
    const x = r.rows[0]
    return {keyId, state: 'revoked', permission: x.permission, holder: x.module_id, required: x.required,
      consequence: x.required ? 'This permission was required: the module will not activate and its service calls are denied until it is granted again.'
        : 'Service calls needing this permission are denied until it is granted again.'}
  }

  /** Fragment extras for the AI loader; never throws into identity by itself. */
  async fragmentExtras(accountId: string): Promise<string[]> {
    const [passport, quiet, dict] = await Promise.all([
      this.getPassport(accountId), this.isQuiet(accountId),
      sql<any>`SELECT term, meaning FROM greenfield_moliboo_dictionary_entries
        WHERE account_id = ${accountId} AND use_in_chat = TRUE ORDER BY updated_at DESC LIMIT ${DICTIONARY_FRAGMENT_CAP}`.execute(this.db),
    ])
    return [passportInstruction(passport), quiet ? QUIET_INSTRUCTION : undefined,
      dictionaryInstruction(dict.rows)].filter((x): x is string => Boolean(x))
  }
}

/** Push gate: is this actor's account in Quiet Company right now? */
export async function isActorInQuietCompany(db: ModulaDb, actorId: string): Promise<boolean> {
  const r = await sql<{ok: boolean}>`
    SELECT EXISTS (
      SELECT 1 FROM actors a
      LEFT JOIN greenfield_moliboo_presence_state p ON p.account_id = a.account_id
      LEFT JOIN moliboo_doors d ON d.account_id = a.account_id AND d.domain = 'care'
      WHERE a.id = ${actorId} AND (p.quiet_until > NOW() OR d.state IN ('never','ask_first'))
    ) AS ok`.execute(db)
  return Boolean(r.rows[0]?.ok)
}
