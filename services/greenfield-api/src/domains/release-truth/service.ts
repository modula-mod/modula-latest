import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'

import type {ModulaDb} from '../../database/client.js'
import {moduleError} from '../../modules/module-errors.js'
import {diagnoseDeclaredSurface, draftFingerprint} from './diagnostics.js'
import {
  COMPATIBILITY_LABELS,
  DEVICE_PROFILES,
  PLAYSTYLES,
  summarisePlayTimes,
  summarisePlayTimeStats,
  type DeviceProfile,
  type Playstyle,
} from './game-length.js'

const bad = (message: string) => moduleError('VALIDATION_FAILED', message)
const jsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw bad(`${name} must be 1..${max} characters`)
  }
  return value.trim()
}

function optionalText(value: unknown, name: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null
  return requiredText(value, name, max)
}

function deviceProfile(value: unknown): DeviceProfile {
  if (!DEVICE_PROFILES.includes(value as DeviceProfile)) {
    throw bad(`deviceProfile must be one of ${DEVICE_PROFILES.join(', ')}`)
  }
  return value as DeviceProfile
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString()
}

export class ReleaseTruthService {
  constructor(private readonly db: ModulaDb) {}

  // ---- 473: owner-private declared-surface diagnostic -------------------

  async runDiagnostic(ownerAccountId: string, draftId: string) {
    const draft = await this.db.selectFrom('forge_drafts').selectAll()
      .where('draft_id', '=', draftId)
      .where('owner_account_id', '=', ownerAccountId)
      .executeTakeFirst()
    if (!draft) throw moduleError('NOT_FOUND', 'Forge draft not found')

    const fingerprint = draftFingerprint(draft.draft_json, draft.generated_manifest_json)
    const existing = await this.db.selectFrom('forge_diagnostic_runs').selectAll()
      .where('draft_id', '=', draftId)
      .where('draft_fingerprint', '=', fingerprint)
      .where('mode', '=', 'declared-surface-static')
      .executeTakeFirst()
    if (existing) return diagnosticDto(existing, true)

    const result = diagnoseDeclaredSurface(draft.draft_json, draft.generated_manifest_json)
    // The 20-per-day limit is checked under a per-owner advisory lock in the
    // insert transaction, so parallel runs on different drafts cannot all
    // pass a count-then-insert race.
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'forge-diagnostic:' + ownerAccountId}, 0))`.execute(trx)
      const again = await trx.selectFrom('forge_diagnostic_runs').selectAll()
        .where('draft_id', '=', draftId)
        .where('draft_fingerprint', '=', fingerprint)
        .where('mode', '=', 'declared-surface-static')
        .executeTakeFirst()
      if (again) return diagnosticDto(again, true)
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const recent = await trx.selectFrom('forge_diagnostic_runs')
        .select(eb => eb.fn.countAll<number>().as('count'))
        .where('owner_account_id', '=', ownerAccountId)
        .where('created_at', '>=', since)
        .executeTakeFirst()
      if (Number(recent?.count ?? 0) >= 20) {
        throw moduleError('RATE_LIMITED', 'Diagnostic limit reached for today; unchanged drafts reuse their existing result')
      }
      const row = await trx.insertInto('forge_diagnostic_runs').values({
        run_id: randomUUID(),
        draft_id: draftId,
        owner_account_id: ownerAccountId,
        product_id: draft.module_id,
        version: draft.version,
        draft_fingerprint: fingerprint,
        mode: 'declared-surface-static',
        synthetic_identity: result.syntheticIdentity,
        findings: jsonb(result.findings),
        snapshots: jsonb(result.snapshots),
        coverage: jsonb(result.coverage),
        limitations: jsonb(result.limitations),
        created_at: new Date(),
      }).returningAll().executeTakeFirstOrThrow()
      return diagnosticDto(row, false)
    })
  }

  async listDiagnostics(ownerAccountId: string, draftId: string) {
    const draft = await this.db.selectFrom('forge_drafts').select('draft_id')
      .where('draft_id', '=', draftId)
      .where('owner_account_id', '=', ownerAccountId)
      .executeTakeFirst()
    if (!draft) throw moduleError('NOT_FOUND', 'Forge draft not found')
    const rows = await this.db.selectFrom('forge_diagnostic_runs').selectAll()
      .where('draft_id', '=', draftId)
      .where('owner_account_id', '=', ownerAccountId)
      .orderBy('created_at', 'desc').limit(20).execute()
    return {diagnosticNotApproval: true, certified: false, runs: rows.map(row => diagnosticDto(row, false))}
  }

  // ---- 474: exact-version device compatibility --------------------------

  private async exactRelease(productId: string, version: string) {
    const release = await this.db.selectFrom('greenfield_module_releases')
      .select(['release_id', 'module_id', 'version', 'release_state', 'created_at'])
      .where('module_id', '=', productId)
      .where('version', '=', version)
      .where('release_state', 'in', ['published', 'superseded'])
      .executeTakeFirst()
    if (!release) throw moduleError('NOT_FOUND', 'No published release exists for that exact product and version')
    return release
  }

  private async latestTest(releaseId: string, profile: DeviceProfile) {
    return this.db.selectFrom('greenfield_device_compatibility_tests').selectAll()
      .where('release_id', '=', releaseId)
      .where('device_profile', '=', profile)
      .where('invalidated_at', 'is', null)
      .orderBy('tested_at', 'desc').orderBy('created_at', 'desc')
      .executeTakeFirst()
  }

  async compatibility(productId: string, query: Record<string, unknown>) {
    const version = requiredText(query.version, 'version', 80)
    const profile = deviceProfile(query.deviceProfile)
    const release = await this.exactRelease(productId, version)
    return compatibilityDto(release, profile, await this.latestTest(release.release_id, profile))
  }

  async compatibilityList(query: Record<string, unknown>) {
    const profile = deviceProfile(query.deviceProfile)
    const outcome = optionalText(query.outcome, 'outcome', 40)
    if (outcome && !(outcome in COMPATIBILITY_LABELS)) throw bad('Unknown compatibility outcome')
    const limit = query.limit === undefined ? 100 : Number(query.limit)
    const offset = query.offset === undefined ? 0 : Number(query.offset)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw bad('limit must be 1..100')
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw bad('offset must be 0..100000')
    // One query: the latest active test is joined laterally, the outcome
    // filter (Not tested yet included, as absence of a test) applies in SQL
    // BEFORE the limit, and versions order by numeric segments -- 1.10 above
    // 1.9, a release above its prereleases -- never lexically.
    const filter = !outcome ? sql``
      : outcome === 'not_tested_yet' ? sql`AND t.test_id IS NULL`
      : sql`AND t.outcome = ${outcome}`
    const {rows} = await sql<any>`
      SELECT r.release_id, r.module_id, r.version, r.release_state,
        t.test_id, t.outcome, t.criteria_version, t.reasons, t.tested_at, t.host_version, t.os_version
      FROM greenfield_module_releases r
      LEFT JOIN LATERAL (
        SELECT * FROM greenfield_device_compatibility_tests
        WHERE release_id = r.release_id AND device_profile = ${profile} AND invalidated_at IS NULL
        ORDER BY tested_at DESC, created_at DESC LIMIT 1
      ) t ON TRUE
      WHERE r.release_state = 'published' ${filter}
      ORDER BY r.module_id ASC,
        (SELECT array_agg(COALESCE(NULLIF(x, '')::bigint, 0) ORDER BY ord)
           FROM unnest(string_to_array(regexp_replace(split_part(split_part(r.version, '-', 1), '+', 1), '[^0-9.]', '', 'g'), '.'))
             WITH ORDINALITY AS seg(x, ord)) DESC NULLS LAST,
        (position('-' in r.version) = 0) DESC,
        r.version DESC, r.release_id ASC
      LIMIT ${limit + 1} OFFSET ${offset}`.execute(this.db)
    const hasMore = rows.length > limit
    const items = rows.slice(0, limit).map(row =>
      compatibilityDto(row, profile, row.test_id ? row : undefined))
    return {deviceProfile: profile, availabilityUnaffected: true, limit, offset, hasMore, nextOffset: hasMore ? offset + limit : null, items}
  }

  async recordCompatibilityTest(testerAccountId: string, productId: string, bodyInput: unknown) {
    const body = record(bodyInput)
    const version = requiredText(body.version, 'version', 80)
    const profile = deviceProfile(body.deviceProfile)
    const outcome = body.outcome
    if (!['ready', 'works_with_adjustments', 'not_for_this_device'].includes(String(outcome))) {
      throw bad('outcome must be ready, works_with_adjustments or not_for_this_device; not tested is represented by having no test')
    }
    if (body.criteriaVersion !== '1') throw bad('criteriaVersion must be "1"')
    const reasonsInput = body.reasons ?? []
    if (!Array.isArray(reasonsInput) || reasonsInput.length > 12) throw bad('reasons must be an array of at most 12 strings')
    const reasons = reasonsInput.map(reason => requiredText(reason, 'reason', 240))
    if (outcome !== 'ready' && reasons.length === 0) throw bad('Adjustments and not-for-this-device results must name their reasons')
    const testedAt = new Date(requiredText(body.testedAt, 'testedAt', 60))
    if (Number.isNaN(testedAt.getTime()) || testedAt.getTime() > Date.now() + 5 * 60 * 1000) {
      throw bad('testedAt must be a real time that is not in the future')
    }
    const release = await this.exactRelease(productId, version)
    if (testedAt.getTime() < new Date(release.created_at).getTime()) {
      throw bad('testedAt cannot be before this exact release existed')
    }
    const row = await this.db.insertInto('greenfield_device_compatibility_tests').values({
      test_id: randomUUID(),
      release_id: release.release_id,
      product_id: release.module_id,
      version: release.version,
      device_profile: profile,
      outcome: outcome as 'ready' | 'works_with_adjustments' | 'not_for_this_device',
      criteria_version: '1',
      reasons: jsonb(reasons),
      evidence_note: requiredText(body.evidenceNote, 'evidenceNote', 1000),
      host_version: optionalText(body.hostVersion, 'hostVersion', 80),
      os_version: optionalText(body.osVersion, 'osVersion', 80),
      tested_at: testedAt,
      tester_account_id: testerAccountId,
      invalidated_at: null,
      invalidated_by_account_id: null,
      invalidation_reason: null,
      created_at: new Date(),
    }).returningAll().executeTakeFirstOrThrow()
    // Serve the truth: an older-dated record does not displace a newer
    // active test, and the response says whether this record is the served one.
    const served = await this.latestTest(release.release_id, profile)
    return {...compatibilityDto(release, profile, served), recordedTestId: row.test_id, recordedIsServed: served?.test_id === row.test_id}
  }

  async invalidateCompatibilityTest(adminAccountId: string, testId: string, bodyInput: unknown) {
    const reason = requiredText(record(bodyInput).reason, 'reason', 500)
    const row = await this.db.updateTable('greenfield_device_compatibility_tests')
      .set({invalidated_at: new Date(), invalidated_by_account_id: adminAccountId, invalidation_reason: reason})
      .where('test_id', '=', testId)
      .where('invalidated_at', 'is', null)
      .returningAll().executeTakeFirst()
    if (!row) throw moduleError('NOT_FOUND', 'No active compatibility test exists with that id')
    return {
      testId: row.test_id,
      productId: row.product_id,
      version: row.version,
      deviceProfile: row.device_profile,
      invalidatedAt: iso(row.invalidated_at),
      reason: row.invalidation_reason,
      note: 'With no other active test this exact version returns to Not tested yet.',
    }
  }

  // ---- 480: Modula's own opt-in game length ------------------------------

  private async publishedGame(gameId: string) {
    const game = await this.db.selectFrom('greenfield_game_catalogue_entries')
      .select(['game_id', 'publication_status'])
      .where('game_id', '=', gameId)
      .where('publication_status', '=', 'published')
      .executeTakeFirst()
    if (!game) throw moduleError('NOT_FOUND', 'Published Gubic game not found')
    return game
  }

  async putPlayTime(accountId: string, gameId: string, bodyInput: unknown) {
    await this.publishedGame(gameId)
    const body = record(bodyInput)
    if (!PLAYSTYLES.includes(body.playstyle as Playstyle)) throw bad(`playstyle must be one of ${PLAYSTYLES.join(', ')}`)
    const playstyle = body.playstyle as Playstyle
    if (typeof body.shareInAggregate !== 'boolean') {
      throw bad('shareInAggregate must be chosen explicitly; nothing is shared by default')
    }
    if (!['self_reported', 'recorded_sessions'].includes(String(body.source))) {
      throw bad('source must be self_reported or recorded_sessions')
    }
    const source = body.source as 'self_reported' | 'recorded_sessions'

    // A real library record anchors every submission to this account's own
    // Gubic history; recorded time is derived here, never accepted from the
    // client as if the server had measured it.
    const library = await this.db.selectFrom('greenfield_gubic_library_items').selectAll()
      .where('account_id', '=', accountId).where('game_id', '=', gameId).executeTakeFirst()
    if (!library) throw moduleError('CONFLICT', 'Add this game to your Gubic library before recording a time for it')

    let minutes: number | null
    if (source === 'recorded_sessions') {
      const seconds = Number(library.total_play_seconds)
      if (!Number.isFinite(seconds) || seconds < 60) throw bad('There is not yet a minute of recorded Gubic play for this game')
      minutes = Math.floor(seconds / 60)
    } else if (body.minutes === undefined || body.minutes === null) {
      minutes = null
    } else if (Number.isInteger(body.minutes) && Number(body.minutes) >= 1 && Number(body.minutes) <= 600000) {
      minutes = Number(body.minutes)
    } else {
      throw bad('minutes must be a whole number between 1 and 600000')
    }
    if (playstyle !== 'retired' && minutes === null) throw bad('A completion time needs minutes')

    const retiredReason = playstyle === 'retired'
      ? optionalText(body.retiredReason, 'retiredReason', 500)
      : null
    if (playstyle !== 'retired' && body.retiredReason !== undefined) throw bad('retiredReason belongs only to a retired record')

    const now = new Date()
    const values = {
      account_id: accountId,
      game_id: gameId,
      playstyle,
      minutes,
      source,
      share_in_aggregate: body.shareInAggregate,
      retired_reason: retiredReason,
      release_version: optionalText(body.releaseVersion, 'releaseVersion', 80),
      updated_at: now,
    }
    const row = await this.db.insertInto('greenfield_gubic_playtime_submissions')
      .values({...values, created_at: now})
      .onConflict(oc => oc.columns(['account_id', 'game_id', 'playstyle']).doUpdateSet(values))
      .returningAll().executeTakeFirstOrThrow()
    return playTimeDto(row)
  }

  async deletePlayTime(accountId: string, gameId: string, playstyleInput: string) {
    if (!PLAYSTYLES.includes(playstyleInput as Playstyle)) throw bad('Unknown playstyle')
    const result = await this.db.deleteFrom('greenfield_gubic_playtime_submissions')
      .where('account_id', '=', accountId)
      .where('game_id', '=', gameId)
      .where('playstyle', '=', playstyleInput as Playstyle)
      .executeTakeFirst()
    return {deleted: Number(result.numDeletedRows) > 0}
  }

  async myPlayTimes(accountId: string, gameId: string) {
    await this.publishedGame(gameId)
    const [rows, library] = await Promise.all([
      this.db.selectFrom('greenfield_gubic_playtime_submissions').selectAll()
        .where('account_id', '=', accountId).where('game_id', '=', gameId)
        .orderBy('playstyle', 'asc').execute(),
      this.db.selectFrom('greenfield_gubic_library_items').selectAll()
        .where('account_id', '=', accountId).where('game_id', '=', gameId).executeTakeFirst(),
    ])
    return {
      gameId,
      inLibrary: Boolean(library),
      recordedMinutes: library ? Math.floor(Number(library.total_play_seconds) / 60) : null,
      submissions: rows.map(playTimeDto),
    }
  }

  /** Percentiles in SQL for any number of games in one query; submissions never load row by row. */
  private async aggregateMany(gameIds: string[], weeklyMinutes?: number | null) {
    const byGame = new Map<string, Record<string, ReturnType<typeof summarisePlayTimeStats>>>()
    for (const gameId of gameIds) {
      byGame.set(gameId, Object.fromEntries((['main', 'main_plus_extras', 'completionist'] as const)
        .map(playstyle => [playstyle, summarisePlayTimeStats({sampleCount: 0, median: null, q1: null, q3: null}, weeklyMinutes)])))
    }
    if (gameIds.length === 0) return byGame
    const {rows} = await sql<any>`
      SELECT game_id, playstyle, count(*)::int AS n,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes) AS median,
        percentile_cont(0.25) WITHIN GROUP (ORDER BY minutes) AS q1,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY minutes) AS q3
      FROM greenfield_gubic_playtime_submissions
      WHERE game_id IN (${sql.join(gameIds)}) AND share_in_aggregate
        AND playstyle <> 'retired' AND minutes IS NOT NULL
      GROUP BY game_id, playstyle`.execute(this.db)
    for (const row of rows) {
      const entry = byGame.get(row.game_id)
      if (entry && row.playstyle in entry) {
        entry[row.playstyle] = summarisePlayTimeStats(
          {sampleCount: Number(row.n), median: row.median === null ? null : Number(row.median),
           q1: row.q1 === null ? null : Number(row.q1), q3: row.q3 === null ? null : Number(row.q3)}, weeklyMinutes)
      }
    }
    return byGame
  }

  private async aggregate(gameId: string, weeklyMinutes?: number | null) {
    return (await this.aggregateMany([gameId], weeklyMinutes)).get(gameId)!
  }

  async gameLength(gameId: string, query: Record<string, unknown>) {
    await this.publishedGame(gameId)
    const weekly = query.weeklyMinutes === undefined ? null : Number(query.weeklyMinutes)
    if (weekly !== null && (!Number.isFinite(weekly) || weekly <= 0 || weekly > 10080)) {
      throw bad('weeklyMinutes must be between 1 and 10080')
    }
    return {
      gameId,
      source: 'Modula players who explicitly chose to share a time',
      externalDataUsed: false,
      retiredReasonsShown: false,
      playstyles: await this.aggregate(gameId, weekly),
    }
  }

  async backlogByTime(accountId: string, query: Record<string, unknown>) {
    const available = Number(query.availableMinutes)
    if (!Number.isFinite(available) || available <= 0 || available > 600000) {
      throw bad('availableMinutes must be a positive number')
    }
    const library = await this.db.selectFrom('greenfield_gubic_library_items')
      .select(['game_id', 'total_play_seconds', 'favourite'])
      .where('account_id', '=', accountId)
      .where('hidden', '=', false)
      .orderBy('updated_at', 'desc').limit(50).execute()
    const aggregates = await this.aggregateMany(library.map(item => item.game_id))
    const items = []
    for (const item of library) {
      const playstyles = aggregates.get(item.game_id)!
      const main = playstyles.main as ReturnType<typeof summarisePlayTimes>
      items.push({
        gameId: item.game_id,
        favourite: item.favourite,
        recordedMinutes: Math.floor(Number(item.total_play_seconds) / 60),
        main,
        fitsAvailableTime: main.available && main.medianMinutes !== null
          ? main.medianMinutes <= available
          : null,
      })
    }
    // Known fits first, then known longer games, then honest unknowns.
    // Unknowns are never hidden or given an invented length.
    items.sort((a, b) => {
      const rank = (item: typeof a) => item.fitsAvailableTime === true ? 0 : item.fitsAvailableTime === false ? 1 : 2
      return rank(a) - rank(b)
        || (a.main.medianMinutes ?? Number.MAX_SAFE_INTEGER) - (b.main.medianMinutes ?? Number.MAX_SAFE_INTEGER)
        || a.gameId.localeCompare(b.gameId)
    })
    return {availableMinutes: available, limit: 50, items}
  }
}

function diagnosticDto(row: any, reused: boolean) {
  return {
    runId: row.run_id,
    draftId: row.draft_id,
    productId: row.product_id,
    version: row.version,
    draftFingerprint: row.draft_fingerprint,
    mode: row.mode,
    syntheticIdentity: row.synthetic_identity,
    diagnosticNotApproval: true,
    certified: false,
    runtimeExecuted: false,
    deviceScreenshotsCaptured: false,
    reusedForUnchangedDraft: reused,
    findings: row.findings,
    snapshots: row.snapshots,
    coverage: row.coverage,
    limitations: row.limitations,
    createdAt: iso(row.created_at),
  }
}

function compatibilityDto(release: any, profile: DeviceProfile, test: any | undefined) {
  if (!test) {
    return {
      productId: release.module_id,
      version: release.version,
      deviceProfile: profile,
      outcome: 'not_tested_yet' as const,
      label: COMPATIBILITY_LABELS.not_tested_yet,
      criteriaVersion: '1',
      reasons: [] as string[],
      testedAt: null,
      hostVersion: null,
      osVersion: null,
      testId: null,
      availabilityUnaffected: true,
      qualityOrSafetyCertification: false,
    }
  }
  return {
    productId: release.module_id,
    version: release.version,
    deviceProfile: profile,
    outcome: test.outcome as keyof typeof COMPATIBILITY_LABELS,
    label: COMPATIBILITY_LABELS[test.outcome as keyof typeof COMPATIBILITY_LABELS],
    criteriaVersion: test.criteria_version,
    reasons: test.reasons as string[],
    testedAt: iso(test.tested_at),
    hostVersion: test.host_version,
    osVersion: test.os_version,
    testId: test.test_id,
    availabilityUnaffected: true,
    qualityOrSafetyCertification: false,
  }
}

function playTimeDto(row: any) {
  return {
    gameId: row.game_id,
    playstyle: row.playstyle,
    minutes: row.minutes,
    source: row.source,
    shareInAggregate: row.share_in_aggregate,
    retiredReason: row.retired_reason,
    releaseVersion: row.release_version,
    updatedAt: iso(row.updated_at),
  }
}
