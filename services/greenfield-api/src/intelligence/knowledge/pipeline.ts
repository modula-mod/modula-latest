import {createHash} from 'node:crypto'
import {sql} from 'kysely'
import type {KnowledgeAssessment} from '@modula/intelligence-contracts'
import type {ModulaDb} from '../../database/client.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {IntelligenceKnowledgeService} from './service.js'
import {KnowledgeError, record} from './validate.js'

/**
 * The AKI claim pipeline: text in, assessed claims out, proof persisted.
 *
 * The Python AKI engine (backend/open_webui/aki/engine) had a real
 * pipeline shape — decompose, debate, critique, verify, synthesize,
 * gate — but its stages were templates: the "debate" was three canned
 * stances with fixed confidences and the "verification" checked claim
 * text against the problem text it came from. Greenfield already has
 * the real verification machinery: the Claims Graph plus the
 * deterministic AKI assessment (`assessKnowledgeClaim`), which weighs a
 * claim's evidence and detects contradicting claims on the same
 * subject/predicate. This pipeline is the honest composition:
 *
 * 1. DECOMPOSE — the submitted text is split into statements and each
 *    statement is decomposed into a (subject, predicate, value, polarity)
 *    claim by the small deterministic rule below. The rule is a
 *    heuristic and is documented as one: it finds the first copula or
 *    modal marker (negated forms first, so polarity is never lost),
 *    splits subject/value around it, and falls back to a `states`
 *    predicate when no marker exists. Statements it cannot decompose
 *    within the claim field bounds are recorded as skipped, with the
 *    reason, in the run — never silently dropped or force-fit.
 * 2. ASSESS — each decomposed claim is created in the Claims Graph as a
 *    `third_party_claim` (the submitter's assertion, not the owner's
 *    own knowledge) and assessed through the existing knowledge service.
 *    The assessment's outcome, reason codes and contradiction counts
 *    are whatever the deterministic AKI fabric computes from the
 *    claim's evidence and graph neighbourhood — for a bare assertion
 *    with no corroboration that is honestly `insufficient`, and a
 *    second claim contradicting an earlier one on the same
 *    subject/predicate is surfaced as `conflicting` with the incumbent's
 *    id. Nothing here promotes or validates a claim: assessment is the
 *    AKI verdict, and the lifecycle beyond it (validate, promote,
 *    challenge) stays with the owner's deliberate acts on the claim
 *    routes.
 * 3. PROOF — the run is persisted (source text + SHA-256, per-claim
 *    results, summary counts) as one row in
 *    `intelligence_aki_pipeline_runs`: the proof artifact a reader can
 *    later fetch to see exactly what a text produced and why.
 */

export type DecomposedClaim = {
  statement: string
  subject: string
  predicate: string
  value: string
  polarity: 'affirm' | 'deny'
}

export type DecompositionResult = DecomposedClaim | {statement: string; skipped: string}

const MARKERS: Array<{marker: string; predicate: string; polarity: 'affirm' | 'deny'}> = [
  // Negated forms first: losing a negation flips a claim's meaning.
  {marker: ' is not ', predicate: 'is', polarity: 'deny'},
  {marker: " isn't ", predicate: 'is', polarity: 'deny'},
  {marker: ' are not ', predicate: 'are', polarity: 'deny'},
  {marker: " aren't ", predicate: 'are', polarity: 'deny'},
  {marker: ' was not ', predicate: 'was', polarity: 'deny'},
  {marker: " wasn't ", predicate: 'was', polarity: 'deny'},
  {marker: ' were not ', predicate: 'were', polarity: 'deny'},
  {marker: " weren't ", predicate: 'were', polarity: 'deny'},
  {marker: ' has not ', predicate: 'has', polarity: 'deny'},
  {marker: " hasn't ", predicate: 'has', polarity: 'deny'},
  {marker: ' have not ', predicate: 'have', polarity: 'deny'},
  {marker: " haven't ", predicate: 'have', polarity: 'deny'},
  {marker: ' cannot ', predicate: 'can', polarity: 'deny'},
  {marker: " can't ", predicate: 'can', polarity: 'deny'},
  {marker: ' will not ', predicate: 'will', polarity: 'deny'},
  {marker: " won't ", predicate: 'will', polarity: 'deny'},
  {marker: ' should not ', predicate: 'should', polarity: 'deny'},
  {marker: " shouldn't ", predicate: 'should', polarity: 'deny'},
  {marker: ' must not ', predicate: 'must', polarity: 'deny'},
  {marker: " mustn't ", predicate: 'must', polarity: 'deny'},
  {marker: ' is ', predicate: 'is', polarity: 'affirm'},
  {marker: ' are ', predicate: 'are', polarity: 'affirm'},
  {marker: ' was ', predicate: 'was', polarity: 'affirm'},
  {marker: ' were ', predicate: 'were', polarity: 'affirm'},
  {marker: ' has ', predicate: 'has', polarity: 'affirm'},
  {marker: ' have ', predicate: 'have', polarity: 'affirm'},
  {marker: ' can ', predicate: 'can', polarity: 'affirm'},
  {marker: ' could ', predicate: 'could', polarity: 'affirm'},
  {marker: ' should ', predicate: 'should', polarity: 'affirm'},
  {marker: ' must ', predicate: 'must', polarity: 'affirm'},
  {marker: ' will ', predicate: 'will', polarity: 'affirm'},
  {marker: ' does ', predicate: 'does', polarity: 'affirm'},
  {marker: ' do ', predicate: 'do', polarity: 'affirm'},
]

export function splitStatements(text: string): string[] {
  const seen = new Set<string>()
  const statements: string[] = []
  for (const part of text.split(/(?<=[.!?])\s+|\n+/)) {
    const statement = part.trim()
    if (!statement) continue
    const dedupeKey = statement.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    statements.push(statement)
  }
  return statements
}

export function decomposeStatement(statement: string): DecompositionResult {
  if (statement.split(/\s+/).filter(Boolean).length < 2) return {statement, skipped: 'STATEMENT_TOO_SHORT'}
  const lower = statement.toLowerCase()
  let best: {index: number; order: number; marker: (typeof MARKERS)[number]} | null = null
  MARKERS.forEach((entry, order) => {
    const index = lower.indexOf(entry.marker)
    if (index < 0) return
    if (!best || index < best.index || (index === best.index && order < best.order)) best = {index, order, marker: entry}
  })
  if (best) {
    const {index, marker} = best as {index: number; marker: (typeof MARKERS)[number]}
    const subject = statement.slice(0, index).trim()
    const value = statement.slice(index + marker.marker.length).trim().replace(/[.!?]+$/, '')
    if (subject && value) {
      if (subject.length > 200) return {statement, skipped: 'SUBJECT_TOO_LONG'}
      if (value.length > 500) return {statement, skipped: 'VALUE_TOO_LONG'}
      return {statement, subject, predicate: marker.predicate, value, polarity: marker.polarity}
    }
  }
  const clean = statement.replace(/[.!?]+$/, '').trim()
  if (clean.length > 200) return {statement, skipped: 'SUBJECT_TOO_LONG'}
  return {statement, subject: clean, predicate: 'states', value: clean, polarity: 'affirm'}
}

export type PipelineClaimResult = {
  statement: string
  skipped?: string
  claimId?: string
  subject?: string
  predicate?: string
  value?: string
  polarity?: 'affirm' | 'deny'
  state?: string
  assessment?: Pick<KnowledgeAssessment, 'outcome' | 'reasonCodes' | 'supporting' | 'contradicting' | 'independentSources' | 'conflictingClaimIds'>
}

export type AkiPipelineRun = {
  id: string
  sourceText: string
  sourceHash: string
  claims: PipelineClaimResult[]
  summary: {
    statements: number
    created: number
    skipped: number
    conflicting: number
    outcomes: Record<'eligible' | 'insufficient' | 'conflicting' | 'rejected', number>
  }
  createdAt: string
}

const MAX_TEXT_LENGTH = 20_000
const MAX_STATEMENTS = 25

function parsePipelineInput(body: unknown): {text: string} {
  const input = record(body)
  for (const key of Object.keys(input)) {
    if (key !== 'text') throw new KnowledgeError('VALIDATION_FAILED', 'UNKNOWN_FIELD', `Unknown field: ${key}`)
  }
  const text = input.text
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new KnowledgeError('VALIDATION_FAILED', 'FIELD_REQUIRED', 'text is required and must be a non-empty string')
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new KnowledgeError('VALIDATION_FAILED', 'TEXT_TOO_LONG', `text must be at most ${MAX_TEXT_LENGTH} characters`)
  }
  return {text}
}

type RunRow = {
  run_id: string
  source_text: string
  source_hash: string
  claims: unknown
  summary: unknown
  created_at: Date
}

function toRun(row: RunRow): AkiPipelineRun {
  return {
    id: row.run_id,
    sourceText: row.source_text,
    sourceHash: row.source_hash,
    claims: row.claims as PipelineClaimResult[],
    summary: row.summary as AkiPipelineRun['summary'],
    createdAt: row.created_at.toISOString(),
  }
}

export class AkiClaimPipelineService {
  private readonly knowledge: IntelligenceKnowledgeService

  constructor(private readonly db: ModulaDb) {
    this.knowledge = new IntelligenceKnowledgeService(db)
  }

  async run(accountId: string, body: unknown): Promise<AkiPipelineRun> {
    const {text} = parsePipelineInput(body)
    const statements = splitStatements(text)
    const results: PipelineClaimResult[] = []
    for (const [index, statement] of statements.entries()) {
      if (index >= MAX_STATEMENTS) {
        results.push({statement, skipped: 'RUN_STATEMENT_LIMIT'})
        continue
      }
      const decomposed = decomposeStatement(statement)
      if ('skipped' in decomposed) {
        results.push({statement, skipped: decomposed.skipped})
        continue
      }
      const created = await this.knowledge.createClaim(accountId, {
        scope: 'personal',
        kind: 'third_party_claim',
        subject: decomposed.subject,
        predicate: decomposed.predicate,
        value: decomposed.value,
        polarity: decomposed.polarity,
        statement: decomposed.statement,
      })
      const assessed = await this.knowledge.assess(accountId, created.claim.id, {})
      const assessment = assessed.assessment
      results.push({
        statement,
        claimId: created.claim.id,
        subject: decomposed.subject,
        predicate: decomposed.predicate,
        value: decomposed.value,
        polarity: decomposed.polarity,
        state: assessed.claim.state,
        assessment: {
          outcome: assessment.outcome,
          reasonCodes: assessment.reasonCodes,
          supporting: assessment.supporting,
          contradicting: assessment.contradicting,
          independentSources: assessment.independentSources,
          conflictingClaimIds: assessment.conflictingClaimIds,
        },
      })
    }
    const outcomes: AkiPipelineRun['summary']['outcomes'] = {eligible: 0, insufficient: 0, conflicting: 0, rejected: 0}
    let createdCount = 0
    let conflictingCount = 0
    for (const result of results) {
      if (result.assessment) {
        createdCount += 1
        outcomes[result.assessment.outcome] += 1
        // A claim is conflicting when the AKI outcome says so: either
        // contradicting evidence or a contradicting claim in the graph
        // (conflictingClaimIds) — the assessment surfaces both under the
        // 'conflicting' outcome.
        if (result.assessment.outcome === 'conflicting' || result.assessment.conflictingClaimIds.length > 0) conflictingCount += 1
      }
    }
    const summary: AkiPipelineRun['summary'] = {
      statements: statements.length,
      created: createdCount,
      skipped: results.length - createdCount,
      conflicting: conflictingCount,
      outcomes,
    }
    const row = await this.db
      .insertInto('intelligence_aki_pipeline_runs')
      .values({
        run_id: uuidv7(),
        owner_account_id: accountId,
        source_text: text,
        source_hash: createHash('sha256').update(text).digest('hex'),
        // JSONB via the codebase's explicit cast pattern: a raw JS array
        // would be sent as a Postgres array literal, not JSON.
        claims: sql`${JSON.stringify(results)}::jsonb`,
        summary: sql`${JSON.stringify(summary)}::jsonb`,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return toRun(row as RunRow)
  }

  async getRun(accountId: string, runId: string): Promise<AkiPipelineRun> {
    const row = await this.db
      .selectFrom('intelligence_aki_pipeline_runs')
      .selectAll()
      .where('run_id', '=', runId)
      .where('owner_account_id', '=', accountId)
      .executeTakeFirst()
    if (!row) throw new KnowledgeError('NOT_FOUND', 'PIPELINE_RUN_NOT_FOUND', 'AKI pipeline run not found')
    return toRun(row as RunRow)
  }

  async listRuns(accountId: string, limit = 25): Promise<{items: AkiPipelineRun[]}> {
    const rows = await this.db
      .selectFrom('intelligence_aki_pipeline_runs')
      .selectAll()
      .where('owner_account_id', '=', accountId)
      .orderBy('created_at', 'desc')
      .limit(Math.min(Math.max(limit, 1), 100))
      .execute()
    return {items: rows.map(row => toRun(row as RunRow))}
  }
}
