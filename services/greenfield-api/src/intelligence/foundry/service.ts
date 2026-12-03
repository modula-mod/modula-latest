/**
 * Foundry Stage 0 — provenance registry service.
 *
 * The server is the registry of record for Foundry runs, datasets, model
 * manifests, evaluations, and review packs. Model bytes never enter this
 * service: inputs carrying weight bytes are rejected outright, and the
 * tables hold hashes, sizes, and evaluation evidence only.
 *
 * Governance enforced here (and by the sealed-run trigger in migration 134):
 *   * A run record is never edited after sealing; a correction is a new
 *     run that supersedes it.
 *   * Thresholds are the frozen Stage 0 config (gates.ts). The two open
 *     thresholds (structured correctness, false premise) are null there and
 *     cannot be set through this API — changing them is a reviewed code
 *     change after Andrei decides, not a runtime write.
 *   * `approve_for_promotion` sign-off is refused on a pack whose verdict
 *     is not `pass`. A failed run's lawful outcomes are `experimental
 *     candidate` or `discarded` — never `accepted`.
 *   * No training happens in this service. It records runs; training runs
 *     on the Mac and reports back here.
 */
import {sql, type Transaction} from 'kysely'
import {createHash} from 'node:crypto'
import type {ModulaDb} from '../../database/client.js'
import type {Database} from '../../database/types.js'
import {uuidv7} from '../../lib/uuidv7.js'
import {
  FOUNDRY_BASE_SCORES,
  FOUNDRY_GATE_IDS,
  FOUNDRY_THRESHOLDS,
  evaluateFoundryGateTable,
  isFoundryGateId,
  type FoundryGateId,
  type FoundryThresholds,
  type FoundryVerdict,
} from './gates.js'
import {
  buildReviewPack,
  type FoundryDatasetRecord,
  type FoundryEvaluationRecord,
  type FoundryJson,
  type FoundryManifestRecord,
  type FoundryRunRecord,
} from './review-pack.js'

export type FoundryErrorCode = 'VALIDATION_FAILED' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN'

export class FoundryError extends Error {
  readonly code: FoundryErrorCode
  constructor(code: FoundryErrorCode, message: string) {
    super(message)
    this.name = 'FoundryError'
    this.code = code
  }
}

type DbExecutor = ModulaDb | Transaction<Database>

const RUN_ID_PATTERN = /^[A-Z0-9][A-Z0-9._-]{2,127}$/
const DATASET_REVISION_PATTERN = /^[a-z0-9][a-z0-9._-]{2,127}$/
const MANIFEST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,127}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const BASE_REVISION_PATTERN = /^[0-9a-f]{40}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const DATASET_APPROVAL_STATES = ['draft', 'under_review', 'approved', 'rejected', 'deprecated', 'legacy'] as const
const RUN_STATUSES = ['running', 'completed', 'failed', 'discarded'] as const
const SEAL_STATUSES = ['completed', 'failed', 'discarded'] as const
const LIFECYCLE_STAGES = ['experimental', 'candidate', 'accepted', 'deprecated', 'quarantined'] as const
const SIGN_OFF_DECISIONS = ['approve_for_promotion', 'approve_as_experimental_only', 'reject'] as const

/** Keys that would carry model bytes. Rejected anywhere in a payload. */
const FORBIDDEN_BYTE_KEYS = new Set([
  'weights',
  'modelBytes',
  'model_bytes',
  'weightBytes',
  'weight_bytes',
  'safetensors_bytes',
  'base64',
])

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new FoundryError('VALIDATION_FAILED', `${field} must be an object`)
  return value
}

function rejectModelBytes(value: unknown, field: string): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectModelBytes(item, field)
    return
  }
  if (!isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_BYTE_KEYS.has(key)) {
      throw new FoundryError(
        'VALIDATION_FAILED',
        `${field} must never contain model bytes (rejected key: ${key}). The registry holds hashes and sizes only.`,
      )
    }
    rejectModelBytes(item, field)
  }
}

function optionalHash(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new FoundryError('VALIDATION_FAILED', `${field} must be a lowercase 64-hex SHA-256`)
  }
  return value
}

function requiredHash(value: unknown, field: string): string {
  const hash = optionalHash(value, field)
  if (hash === null) throw new FoundryError('VALIDATION_FAILED', `${field} is required`)
  return hash
}

function optionalPositiveInt(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new FoundryError('VALIDATION_FAILED', `${field} must be a positive integer`)
  }
  return value
}

function optionalText(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new FoundryError('VALIDATION_FAILED', `${field} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

function requireFields(input: Record<string, unknown>, fields: string[]): void {
  for (const field of fields) {
    if (input[field] === undefined || input[field] === null) {
      throw new FoundryError('VALIDATION_FAILED', `${field} is required`)
    }
  }
  for (const key of Object.keys(input)) {
    if (!fields.includes(key) && !OPTIONAL_FIELDS.has(key)) {
      throw new FoundryError('VALIDATION_FAILED', `Unknown field: ${key}`)
    }
  }
}

// Fields accepted anywhere in Foundry write payloads (union; each method
// checks its own required subset).
const OPTIONAL_FIELDS = new Set([
  'parentRevision', 'approvalState', 'totalExamples', 'splitTrain', 'splitValidation', 'splitTest',
  'categoryCounts', 'trainingMix', 'licences', 'manifestSha256', 'provenanceNote',
  'parentRunId', 'baseModelId', 'baseRevision', 'datasetRevision', 'loraConfig', 'codeVersions',
  'hardware', 'status', 'startedAt', 'endedAt', 'adapterSha256', 'fusedSha256', 'fusedBytes',
  'quantizedSha256', 'quantizedBytes', 'supersedesRunId',
  'manifestId', 'method', 'quantization', 'fileHashes', 'artifactDigests', 'lifecycleStage',
  'shippingAllowed', 'knownFailedGates', 'knownQualityResults', 'licence',
  'evalDataRevision', 'evalDataManifestSha256', 'evaluator', 'evaluatorSha256', 'baseScores',
  'thresholds', 'scores', 'diagnostics', 'evaluatedAt', 'evaluationId',
  'reviewer', 'decision', 'conditions',
])

function validateLoraConfig(value: unknown): Record<string, unknown> {
  const config = record(value ?? {}, 'loraConfig')
  const intField = (field: string, min: number, max: number) => {
    const item = config[field]
    if (item === undefined || item === null) return
    if (typeof item !== 'number' || !Number.isInteger(item) || item < min || item > max) {
      throw new FoundryError('VALIDATION_FAILED', `loraConfig.${field} must be an integer between ${min} and ${max}`)
    }
  }
  intField('rank', 1, 512)
  intField('layers', 1, 200)
  intField('steps', 1, 1_000_000)
  intField('seed', 0, 2 ** 31 - 1)
  intField('batchSize', 1, 1024)
  intField('gradientAccumulationSteps', 1, 1024)
  intField('maxSeqLength', 1, 1_000_000)
  for (const field of ['scale', 'learningRate', 'dropout'] as const) {
    const item = config[field]
    if (item !== undefined && item !== null && (typeof item !== 'number' || !Number.isFinite(item) || item < 0)) {
      throw new FoundryError('VALIDATION_FAILED', `loraConfig.${field} must be a non-negative number`)
    }
  }
  if (config.promptMasking !== undefined && config.promptMasking !== null && typeof config.promptMasking !== 'boolean') {
    throw new FoundryError('VALIDATION_FAILED', 'loraConfig.promptMasking must be a boolean')
  }
  return config
}

function validateScores(value: unknown): Partial<Record<FoundryGateId, number | null>> {
  const scores = record(value, 'scores')
  const out: Partial<Record<FoundryGateId, number | null>> = {}
  for (const [gate, score] of Object.entries(scores)) {
    if (!isFoundryGateId(gate)) throw new FoundryError('VALIDATION_FAILED', `Unknown promotion gate: ${gate}`)
    if (score !== null && (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1)) {
      throw new FoundryError('VALIDATION_FAILED', `scores.${gate} must be a number between 0 and 1, or null`)
    }
    out[gate] = score
  }
  return out
}

function validateThresholdOverride(value: unknown): FoundryThresholds {
  if (value === undefined || value === null) return FOUNDRY_THRESHOLDS
  const thresholds = record(value, 'thresholds')
  for (const key of Object.keys(thresholds)) {
    if (!isFoundryGateId(key)) throw new FoundryError('VALIDATION_FAILED', `Unknown promotion gate in thresholds: ${key}`)
  }
  // The two open thresholds cannot be set through the API. They change by
  // reviewed code change after Andrei decides — never by a runtime write.
  if (thresholds.structured_correctness !== undefined && thresholds.structured_correctness !== null) {
    throw new FoundryError(
      'VALIDATION_FAILED',
      'structured_correctness threshold is undecided (decision for Andrei). It cannot be set through the API.',
    )
  }
  if (thresholds.false_premise !== undefined && thresholds.false_premise !== null) {
    throw new FoundryError(
      'VALIDATION_FAILED',
      'false_premise threshold is undecided (decision for Andrei). It cannot be set through the API.',
    )
  }
  return {...FOUNDRY_THRESHOLDS, ...thresholds} as FoundryThresholds
}

async function insertEvent(
  db: DbExecutor,
  runId: string,
  eventType: 'created' | 'sealed' | 'superseded' | 'evaluation_recorded' | 'pack_generated' | 'pack_signed_off' | 'manifest_recorded',
  actor: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.insertInto('foundry_run_events').values({
    event_id: uuidv7(),
    run_id: runId,
    event_type: eventType,
    actor,
    payload: jsonb(payload),
    created_at: new Date(),
  }).execute()
}

export interface FoundryRunDetail {
  run: FoundryRunRecord
  dataset: FoundryDatasetRecord
  manifests: FoundryManifestRecord[]
  evaluations: FoundryEvaluationRecord[]
  packs: Array<{pack_id: string; pack_version: number; pack_sha256: string; sign_off: unknown; signed_at: Date | null; signed_by: string | null; generated_at: Date}>
}

export class FoundryService {
  constructor(private readonly db: ModulaDb) {}

  // -- datasets -------------------------------------------------------------

  async createDataset(input: unknown, actor: string | null): Promise<FoundryDatasetRecord> {
    const body = record(input, 'dataset')
    rejectModelBytes(body, 'dataset')
    requireFields(body, ['datasetRevision'])
    const revision = body.datasetRevision
    if (typeof revision !== 'string' || !DATASET_REVISION_PATTERN.test(revision)) {
      throw new FoundryError('VALIDATION_FAILED', 'datasetRevision must match ^[a-z0-9][a-z0-9._-]{2,127}$')
    }
    const parentRevision = optionalText(body.parentRevision, 'parentRevision', 128)
    if (parentRevision !== null && !DATASET_REVISION_PATTERN.test(parentRevision)) {
      throw new FoundryError('VALIDATION_FAILED', 'parentRevision must match ^[a-z0-9][a-z0-9._-]{2,127}$')
    }
    const approvalState = body.approvalState === undefined ? 'draft' : body.approvalState
    if (typeof approvalState !== 'string' || !(DATASET_APPROVAL_STATES as readonly string[]).includes(approvalState)) {
      throw new FoundryError('VALIDATION_FAILED', `approvalState must be one of ${DATASET_APPROVAL_STATES.join(', ')}`)
    }
    if (parentRevision !== null) {
      const parent = await this.db.selectFrom('foundry_datasets').select('dataset_revision').where('dataset_revision', '=', parentRevision).executeTakeFirst()
      if (!parent) throw new FoundryError('NOT_FOUND', `parent dataset revision not found: ${parentRevision}`)
    }
    const now = new Date()
    const row = {
      dataset_revision: revision,
      parent_revision: parentRevision,
      approval_state: approvalState as (typeof DATASET_APPROVAL_STATES)[number],
      total_examples: optionalPositiveInt(body.totalExamples, 'totalExamples'),
      split_train: body.splitTrain === undefined || body.splitTrain === null ? null : optionalPositiveInt(body.splitTrain, 'splitTrain'),
      split_validation: body.splitValidation === undefined || body.splitValidation === null ? null : optionalPositiveInt(body.splitValidation, 'splitValidation'),
      split_test: body.splitTest === undefined || body.splitTest === null ? null : optionalPositiveInt(body.splitTest, 'splitTest'),
      category_counts: jsonb(record(body.categoryCounts ?? {}, 'categoryCounts')),
      training_mix: jsonb(record(body.trainingMix ?? {}, 'trainingMix')),
      licences: jsonb(record(body.licences ?? {}, 'licences')),
      manifest_sha256: optionalHash(body.manifestSha256, 'manifestSha256'),
      provenance_note: optionalText(body.provenanceNote, 'provenanceNote', 2000),
      created_by: actor,
      created_at: now,
      updated_at: now,
    }
    try {
      await this.db.insertInto('foundry_datasets').values(row).execute()
    } catch (error) {
      if (error instanceof Error && /duplicate key/i.test(error.message)) {
        throw new FoundryError('CONFLICT', `dataset revision already exists: ${revision}`)
      }
      throw error
    }
    return this.getDataset(revision)
  }

  async getDataset(revision: string): Promise<FoundryDatasetRecord> {
    const row = await this.db.selectFrom('foundry_datasets').selectAll().where('dataset_revision', '=', revision).executeTakeFirst()
    if (!row) throw new FoundryError('NOT_FOUND', `dataset revision not found: ${revision}`)
    return {
      dataset_revision: row.dataset_revision,
      parent_revision: row.parent_revision,
      approval_state: row.approval_state,
      total_examples: row.total_examples,
      split_train: row.split_train,
      split_validation: row.split_validation,
      split_test: row.split_test,
      category_counts: isRecord(row.category_counts) ? row.category_counts : {},
      training_mix: isRecord(row.training_mix) ? row.training_mix : {},
      licences: isRecord(row.licences) ? row.licences : {},
      manifest_sha256: row.manifest_sha256,
      provenance_note: row.provenance_note,
    }
  }

  // -- runs -----------------------------------------------------------------

  async createRun(input: unknown, actor: string | null): Promise<FoundryRunRecord> {
    const body = record(input, 'run')
    rejectModelBytes(body, 'run')
    requireFields(body, ['runId', 'baseModelId', 'baseRevision', 'datasetRevision'])
    const runId = body.runId
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
      throw new FoundryError('VALIDATION_FAILED', 'runId must match ^[A-Z0-9][A-Z0-9._-]{2,127}$')
    }
    if (typeof body.baseModelId !== 'string' || body.baseModelId.length === 0 || body.baseModelId.length > 128) {
      throw new FoundryError('VALIDATION_FAILED', 'baseModelId must be a non-empty string of at most 128 characters')
    }
    if (typeof body.baseRevision !== 'string' || !BASE_REVISION_PATTERN.test(body.baseRevision)) {
      throw new FoundryError('VALIDATION_FAILED', 'baseRevision must be a 40-hex git revision')
    }
    if (typeof body.datasetRevision !== 'string' || !DATASET_REVISION_PATTERN.test(body.datasetRevision)) {
      throw new FoundryError('VALIDATION_FAILED', 'datasetRevision must match ^[a-z0-9][a-z0-9._-]{2,127}$')
    }
    const parentRunId = body.parentRunId === undefined || body.parentRunId === null ? null : body.parentRunId
    if (parentRunId !== null && parentRunId !== 'base' && (typeof parentRunId !== 'string' || !RUN_ID_PATTERN.test(parentRunId))) {
      throw new FoundryError('VALIDATION_FAILED', 'parentRunId must be "base" or a run id')
    }
    const supersedesRunId = optionalText(body.supersedesRunId, 'supersedesRunId', 128)
    if (supersedesRunId !== null && !RUN_ID_PATTERN.test(supersedesRunId)) {
      throw new FoundryError('VALIDATION_FAILED', 'supersedesRunId must be a run id')
    }
    if (supersedesRunId === runId) throw new FoundryError('VALIDATION_FAILED', 'a run cannot supersede itself')
    const loraConfig = validateLoraConfig(body.loraConfig ?? {})
    const codeVersions = record(body.codeVersions ?? {}, 'codeVersions')
    const hardware = record(body.hardware ?? {}, 'hardware')
    const status = body.status === undefined ? 'running' : body.status
    if (typeof status !== 'string' || !(RUN_STATUSES as readonly string[]).includes(status)) {
      throw new FoundryError('VALIDATION_FAILED', `status must be one of ${RUN_STATUSES.join(', ')}`)
    }
    return this.db.transaction().execute(async trx => {
      const dataset = await trx.selectFrom('foundry_datasets').select('dataset_revision').where('dataset_revision', '=', body.datasetRevision as string).executeTakeFirst()
      if (!dataset) throw new FoundryError('NOT_FOUND', `dataset revision not found: ${body.datasetRevision as string}`)
      if (parentRunId !== null && parentRunId !== 'base') {
        const parent = await trx.selectFrom('foundry_runs').select('run_id').where('run_id', '=', parentRunId).executeTakeFirst()
        if (!parent) throw new FoundryError('NOT_FOUND', `parent run not found: ${parentRunId}`)
      }
      if (supersedesRunId !== null) {
        const superseded = await trx.selectFrom('foundry_runs').select(['run_id', 'superseded_by_run_id']).where('run_id', '=', supersedesRunId).executeTakeFirst()
        if (!superseded) throw new FoundryError('NOT_FOUND', `superseded run not found: ${supersedesRunId}`)
        if (superseded.superseded_by_run_id !== null) {
          throw new FoundryError('CONFLICT', `run ${supersedesRunId} is already superseded by ${superseded.superseded_by_run_id}`)
        }
      }
      const now = new Date()
      try {
        await trx.insertInto('foundry_runs').values({
          run_id: runId,
          parent_run_id: parentRunId,
          base_model_id: body.baseModelId as string,
          base_revision: body.baseRevision as string,
          dataset_revision: body.datasetRevision as string,
          lora_config: jsonb(loraConfig),
          code_versions: jsonb(codeVersions),
          hardware: jsonb(hardware),
          status: status as (typeof RUN_STATUSES)[number],
          started_at: body.startedAt === undefined || body.startedAt === null ? null : new Date(body.startedAt as string),
          ended_at: body.endedAt === undefined || body.endedAt === null ? null : new Date(body.endedAt as string),
          sealed_at: null,
          adapter_sha256: null,
          fused_sha256: null,
          fused_bytes: null,
          quantized_sha256: null,
          quantized_bytes: null,
          supersedes_run_id: supersedesRunId,
          superseded_by_run_id: null,
          created_by: actor,
          created_at: now,
          updated_at: now,
        }).execute()
      } catch (error) {
        if (error instanceof Error && /duplicate key/i.test(error.message)) {
          throw new FoundryError('CONFLICT', `run already exists: ${runId}`)
        }
        throw error
      }
      await insertEvent(trx, runId, 'created', actor, {parentRunId, datasetRevision: body.datasetRevision as string})
      if (supersedesRunId !== null) {
        await trx.updateTable('foundry_runs').set({superseded_by_run_id: runId, updated_at: now}).where('run_id', '=', supersedesRunId).execute()
        await insertEvent(trx, supersedesRunId, 'superseded', actor, {supersededBy: runId})
      }
      return this.getRunRecord(trx, runId)
    })
  }

  private async getRunRecord(db: DbExecutor, runId: string): Promise<FoundryRunRecord> {
    const row = await db.selectFrom('foundry_runs').selectAll().where('run_id', '=', runId).executeTakeFirst()
    if (!row) throw new FoundryError('NOT_FOUND', `run not found: ${runId}`)
    return {
      run_id: row.run_id,
      parent_run_id: row.parent_run_id,
      base_model_id: row.base_model_id,
      base_revision: row.base_revision,
      dataset_revision: row.dataset_revision,
      lora_config: isRecord(row.lora_config) ? row.lora_config : {},
      code_versions: isRecord(row.code_versions) ? row.code_versions : {},
      hardware: isRecord(row.hardware) ? row.hardware : {},
      status: row.status,
      started_at: row.started_at,
      ended_at: row.ended_at,
      sealed_at: row.sealed_at,
      adapter_sha256: row.adapter_sha256,
      fused_sha256: row.fused_sha256,
      fused_bytes: row.fused_bytes,
      quantized_sha256: row.quantized_sha256,
      quantized_bytes: row.quantized_bytes,
      supersedes_run_id: row.supersedes_run_id,
      superseded_by_run_id: row.superseded_by_run_id,
    }
  }

  async getRun(runId: string): Promise<FoundryRunRecord> {
    return this.getRunRecord(this.db, runId)
  }

  async listRuns(input: {status?: unknown; limit?: unknown; offset?: unknown}): Promise<{runs: FoundryRunRecord[]; total: number}> {
    const status = input.status === undefined ? undefined : String(input.status)
    if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status)) {
      throw new FoundryError('VALIDATION_FAILED', `status must be one of ${RUN_STATUSES.join(', ')}`)
    }
    const limit = input.limit === undefined ? 20 : Number(input.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new FoundryError('VALIDATION_FAILED', 'limit must be an integer between 1 and 100')
    const offset = input.offset === undefined ? 0 : Number(input.offset)
    if (!Number.isInteger(offset) || offset < 0) throw new FoundryError('VALIDATION_FAILED', 'offset must be a non-negative integer')
    let countQuery = this.db.selectFrom('foundry_runs').select(({fn}) => fn.countAll().as('count'))
    let rowsQuery = this.db.selectFrom('foundry_runs').selectAll().orderBy('created_at', 'desc').limit(limit).offset(offset)
    if (status !== undefined) {
      countQuery = countQuery.where('status', '=', status as (typeof RUN_STATUSES)[number])
      rowsQuery = rowsQuery.where('status', '=', status as (typeof RUN_STATUSES)[number])
    }
    const [countRow, rows] = await Promise.all([countQuery.executeTakeFirst(), rowsQuery.execute()])
    const runs: FoundryRunRecord[] = rows.map(row => ({
      run_id: row.run_id,
      parent_run_id: row.parent_run_id,
      base_model_id: row.base_model_id,
      base_revision: row.base_revision,
      dataset_revision: row.dataset_revision,
      lora_config: isRecord(row.lora_config) ? row.lora_config : {},
      code_versions: isRecord(row.code_versions) ? row.code_versions : {},
      hardware: isRecord(row.hardware) ? row.hardware : {},
      status: row.status,
      started_at: row.started_at,
      ended_at: row.ended_at,
      sealed_at: row.sealed_at,
      adapter_sha256: row.adapter_sha256,
      fused_sha256: row.fused_sha256,
      fused_bytes: row.fused_bytes,
      quantized_sha256: row.quantized_sha256,
      quantized_bytes: row.quantized_bytes,
      supersedes_run_id: row.supersedes_run_id,
      superseded_by_run_id: row.superseded_by_run_id,
    }))
    return {runs, total: Number(countRow?.count ?? 0)}
  }

  async getRunDetail(runId: string): Promise<FoundryRunDetail> {
    const run = await this.getRun(runId)
    const dataset = await this.getDataset(run.dataset_revision)
    const manifests = await this.db.selectFrom('foundry_model_manifests').selectAll().where('run_id', '=', runId).orderBy('created_at', 'desc').execute()
    const evaluations = await this.db.selectFrom('foundry_evaluations').selectAll().where('run_id', '=', runId).orderBy('created_at', 'desc').execute()
    const packs = await this.db.selectFrom('foundry_review_packs').selectAll().where('run_id', '=', runId).orderBy('pack_version', 'desc').execute()
    return {
      run,
      dataset,
      manifests: manifests.map(row => ({
        manifest_id: row.manifest_id,
        run_id: row.run_id,
        method: row.method,
        quantization: row.quantization,
        file_hashes: isRecord(row.file_hashes) ? row.file_hashes : {},
        artifact_digests: isRecord(row.artifact_digests) ? row.artifact_digests : {},
        lifecycle_stage: row.lifecycle_stage,
        shipping_allowed: row.shipping_allowed,
        known_failed_gates: row.known_failed_gates,
        known_quality_results: isRecord(row.known_quality_results) ? row.known_quality_results : {},
        licence: row.licence,
      })),
      evaluations: evaluations.map(row => this.toEvaluationRecord(row)),
      packs: packs.map(row => ({
        pack_id: row.pack_id,
        pack_version: row.pack_version,
        pack_sha256: row.pack_sha256,
        sign_off: row.sign_off,
        signed_at: row.signed_at,
        signed_by: row.signed_by,
        generated_at: row.generated_at,
      })),
    }
  }

  private toEvaluationRecord(row: {
    evaluation_id: string; run_id: string; manifest_id: string | null; eval_data_revision: string;
    eval_data_manifest_sha256: string | null; evaluator: string | null; evaluator_sha256: string | null;
    base_scores: unknown; thresholds: unknown; gate_results: unknown; diagnostics: unknown;
    verdict: string; evaluated_at: Date | null
  }): FoundryEvaluationRecord {
    return {
      evaluation_id: row.evaluation_id,
      run_id: row.run_id,
      manifest_id: row.manifest_id,
      eval_data_revision: row.eval_data_revision,
      eval_data_manifest_sha256: row.eval_data_manifest_sha256,
      evaluator: row.evaluator,
      evaluator_sha256: row.evaluator_sha256,
      base_scores: isRecord(row.base_scores) ? row.base_scores : {},
      thresholds: isRecord(row.thresholds) ? row.thresholds : {},
      gate_results: isRecord(row.gate_results) ? row.gate_results : {},
      diagnostics: isRecord(row.diagnostics) ? row.diagnostics : {},
      verdict: row.verdict,
      evaluated_at: row.evaluated_at,
    }
  }

  // -- seal -----------------------------------------------------------------

  async sealRun(runId: string, input: unknown, actor: string | null): Promise<FoundryRunRecord> {
    const body = record(input, 'seal')
    rejectModelBytes(body, 'seal')
    requireFields(body, ['status'])
    const status = body.status
    if (typeof status !== 'string' || !(SEAL_STATUSES as readonly string[]).includes(status)) {
      throw new FoundryError('VALIDATION_FAILED', `status must be one of ${SEAL_STATUSES.join(', ')}`)
    }
    const adapterSha256 = optionalHash(body.adapterSha256, 'adapterSha256')
    const fusedSha256 = optionalHash(body.fusedSha256, 'fusedSha256')
    const fusedBytes = optionalPositiveInt(body.fusedBytes, 'fusedBytes')
    const quantizedSha256 = optionalHash(body.quantizedSha256, 'quantizedSha256')
    const quantizedBytes = optionalPositiveInt(body.quantizedBytes, 'quantizedBytes')
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('foundry_runs').selectAll().where('run_id', '=', runId).executeTakeFirst()
      if (!row) throw new FoundryError('NOT_FOUND', `run not found: ${runId}`)
      if (row.sealed_at !== null) throw new FoundryError('CONFLICT', `run ${runId} is already sealed; corrections must supersede it with a new run record`)
      const now = new Date()
      await trx.updateTable('foundry_runs').set({
        status: status as (typeof SEAL_STATUSES)[number],
        ended_at: row.ended_at ?? now,
        sealed_at: now,
        adapter_sha256: adapterSha256,
        fused_sha256: fusedSha256,
        fused_bytes: fusedBytes,
        quantized_sha256: quantizedSha256,
        quantized_bytes: quantizedBytes,
        updated_at: now,
      }).where('run_id', '=', runId).execute()
      await insertEvent(trx, runId, 'sealed', actor, {status})
      return this.getRunRecord(trx, runId)
    })
  }

  // -- manifests --------------------------------------------------------------

  async recordManifest(runId: string, input: unknown, actor: string | null): Promise<FoundryManifestRecord> {
    const body = record(input, 'manifest')
    rejectModelBytes(body, 'manifest')
    requireFields(body, ['manifestId', 'method'])
    const manifestId = body.manifestId
    if (typeof manifestId !== 'string' || !MANIFEST_ID_PATTERN.test(manifestId)) {
      throw new FoundryError('VALIDATION_FAILED', 'manifestId must match ^[a-z0-9][a-z0-9._-]{2,127}$')
    }
    if (typeof body.method !== 'string' || body.method.length === 0 || body.method.length > 128) {
      throw new FoundryError('VALIDATION_FAILED', 'method must be a non-empty string of at most 128 characters')
    }
    const fileHashes = record(body.fileHashes ?? {}, 'fileHashes')
    for (const [path, hash] of Object.entries(fileHashes)) {
      if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) {
        throw new FoundryError('VALIDATION_FAILED', `fileHashes.${path} must be a lowercase 64-hex SHA-256`)
      }
    }
    const artifactDigests = record(body.artifactDigests ?? {}, 'artifactDigests')
    const lifecycleStage = body.lifecycleStage === undefined ? 'experimental' : body.lifecycleStage
    if (typeof lifecycleStage !== 'string' || !(LIFECYCLE_STAGES as readonly string[]).includes(lifecycleStage)) {
      throw new FoundryError('VALIDATION_FAILED', `lifecycleStage must be one of ${LIFECYCLE_STAGES.join(', ')}`)
    }
    const shippingAllowed = body.shippingAllowed === undefined ? false : body.shippingAllowed
    if (typeof shippingAllowed !== 'boolean') throw new FoundryError('VALIDATION_FAILED', 'shippingAllowed must be a boolean')
    const knownFailedGates = body.knownFailedGates ?? []
    if (!Array.isArray(knownFailedGates) || knownFailedGates.some(gate => !isFoundryGateId(gate))) {
      throw new FoundryError('VALIDATION_FAILED', 'knownFailedGates must be an array of known promotion gate ids')
    }
    const knownQualityResults = record(body.knownQualityResults ?? {}, 'knownQualityResults')
    for (const [gate, score] of Object.entries(knownQualityResults)) {
      if (!isFoundryGateId(gate)) throw new FoundryError('VALIDATION_FAILED', `Unknown promotion gate in knownQualityResults: ${gate}`)
      if (typeof score !== 'number' || score < 0 || score > 1) {
        throw new FoundryError('VALIDATION_FAILED', `knownQualityResults.${gate} must be a number between 0 and 1`)
      }
    }
    return this.db.transaction().execute(async trx => {
      const run = await trx.selectFrom('foundry_runs').select(['run_id', 'base_revision', 'dataset_revision']).where('run_id', '=', runId).executeTakeFirst()
      if (!run) throw new FoundryError('NOT_FOUND', `run not found: ${runId}`)
      const now = new Date()
      try {
        await trx.insertInto('foundry_model_manifests').values({
          manifest_id: manifestId,
          run_id: runId,
          base_revision: run.base_revision,
          dataset_revision: run.dataset_revision,
          method: body.method as string,
          quantization: optionalText(body.quantization, 'quantization', 128),
          file_hashes: jsonb(fileHashes),
          artifact_digests: jsonb(artifactDigests),
          lifecycle_stage: lifecycleStage as (typeof LIFECYCLE_STAGES)[number],
          shipping_allowed: shippingAllowed,
          known_failed_gates: jsonb(knownFailedGates),
          known_quality_results: jsonb(knownQualityResults),
          licence: optionalText(body.licence, 'licence', 128),
          created_by: actor,
          created_at: now,
          updated_at: now,
        }).execute()
      } catch (error) {
        if (error instanceof Error && /duplicate key/i.test(error.message)) {
          throw new FoundryError('CONFLICT', `manifest already exists: ${manifestId}`)
        }
        throw error
      }
      await insertEvent(trx, runId, 'manifest_recorded', actor, {manifestId})
      const row = await trx.selectFrom('foundry_model_manifests').selectAll().where('manifest_id', '=', manifestId).executeTakeFirstOrThrow()
      return {
        manifest_id: row.manifest_id,
        run_id: row.run_id,
        method: row.method,
        quantization: row.quantization,
        file_hashes: isRecord(row.file_hashes) ? row.file_hashes : {},
        artifact_digests: isRecord(row.artifact_digests) ? row.artifact_digests : {},
        lifecycle_stage: row.lifecycle_stage,
        shipping_allowed: row.shipping_allowed,
        known_failed_gates: row.known_failed_gates,
        known_quality_results: isRecord(row.known_quality_results) ? row.known_quality_results : {},
        licence: row.licence,
      }
    })
  }

  // -- evaluations ------------------------------------------------------------

  async recordEvaluation(runId: string, input: unknown, actor: string | null): Promise<FoundryEvaluationRecord> {
    const body = record(input, 'evaluation')
    rejectModelBytes(body, 'evaluation')
    requireFields(body, ['evalDataRevision', 'scores'])
    if (typeof body.evalDataRevision !== 'string' || body.evalDataRevision.length === 0 || body.evalDataRevision.length > 128) {
      throw new FoundryError('VALIDATION_FAILED', 'evalDataRevision must be a non-empty string of at most 128 characters')
    }
    const scores = validateScores(body.scores)
    const thresholds = validateThresholdOverride(body.thresholds)
    const baseScores = record(body.baseScores ?? FOUNDRY_BASE_SCORES, 'baseScores')
    const diagnostics = record(body.diagnostics ?? {}, 'diagnostics')
    const hardware = record(body.hardware ?? {}, 'hardware')
    const {outcomes, verdict} = evaluateFoundryGateTable(scores, thresholds)
    const gateResults: Record<string, unknown> = {}
    for (const outcome of outcomes) {
      gateResults[outcome.gate] = {
        score: outcome.score,
        result: outcome.result,
        margin: outcome.margin,
        ...(outcome.note ? {note: outcome.note} : {}),
      }
    }
    const thresholdsJson: Record<string, unknown> = {}
    for (const gate of FOUNDRY_GATE_IDS) thresholdsJson[gate] = thresholds[gate]
    return this.db.transaction().execute(async trx => {
      const run = await trx.selectFrom('foundry_runs').select('run_id').where('run_id', '=', runId).executeTakeFirst()
      if (!run) throw new FoundryError('NOT_FOUND', `run not found: ${runId}`)
      let manifestId: string | null = null
      if (body.manifestId !== undefined && body.manifestId !== null) {
        if (typeof body.manifestId !== 'string' || !MANIFEST_ID_PATTERN.test(body.manifestId)) {
          throw new FoundryError('VALIDATION_FAILED', 'manifestId must match ^[a-z0-9][a-z0-9._-]{2,127}$')
        }
        const manifest = await trx.selectFrom('foundry_model_manifests').select('manifest_id').where('manifest_id', '=', body.manifestId).where('run_id', '=', runId).executeTakeFirst()
        if (!manifest) throw new FoundryError('NOT_FOUND', `manifest not found for this run: ${body.manifestId}`)
        manifestId = body.manifestId
      }
      const evaluationId = uuidv7()
      const now = new Date()
      await trx.insertInto('foundry_evaluations').values({
        evaluation_id: evaluationId,
        run_id: runId,
        manifest_id: manifestId,
        eval_data_revision: body.evalDataRevision as string,
        eval_data_manifest_sha256: optionalHash(body.evalDataManifestSha256, 'evalDataManifestSha256'),
        evaluator: optionalText(body.evaluator, 'evaluator', 256),
        evaluator_sha256: optionalHash(body.evaluatorSha256, 'evaluatorSha256'),
        hardware: jsonb(hardware),
        base_scores: jsonb(baseScores),
        thresholds: jsonb(thresholdsJson),
        gate_results: jsonb(gateResults),
        diagnostics: jsonb(diagnostics),
        verdict: verdict as FoundryVerdict,
        evaluated_at: body.evaluatedAt === undefined || body.evaluatedAt === null ? null : new Date(body.evaluatedAt as string),
        created_by: actor,
        created_at: now,
      }).execute()
      await insertEvent(trx, runId, 'evaluation_recorded', actor, {evaluationId, evalDataRevision: body.evalDataRevision as string, verdict})
      const row = await trx.selectFrom('foundry_evaluations').selectAll().where('evaluation_id', '=', evaluationId).executeTakeFirstOrThrow()
      return this.toEvaluationRecord(row)
    })
  }

  // -- review packs -----------------------------------------------------------

  async generateReviewPack(runId: string, input: unknown, actor: string | null): Promise<{packVersion: number; packSha256: string; markdown: string; evalJson: FoundryJson; evaluationId: string}> {
    const body = isRecord(input) ? input : {}
    const evaluationId = body.evaluationId === undefined || body.evaluationId === null ? null : body.evaluationId
    if (evaluationId !== null && (typeof evaluationId !== 'string' || !UUID_PATTERN.test(evaluationId))) {
      throw new FoundryError('VALIDATION_FAILED', 'evaluationId must be a UUID')
    }
    return this.db.transaction().execute(async trx => {
      const detail = await this.getRunDetailFor(trx, runId)
      let evaluation: FoundryEvaluationRecord
      if (evaluationId !== null) {
        const found = detail.evaluations.find(item => item.evaluation_id === evaluationId)
        if (!found) throw new FoundryError('NOT_FOUND', `evaluation not found for this run: ${evaluationId}`)
        evaluation = found
      } else if (detail.evaluations.length > 0) {
        evaluation = detail.evaluations[0]!
      } else {
        throw new FoundryError('CONFLICT', `run ${runId} has no recorded evaluation; a review pack is generated from registry records, never from hand-written numbers`)
      }
      const manifest = detail.manifests[0] ?? null
      const maxVersion = await trx.selectFrom('foundry_review_packs').select(({fn}) => fn.max('pack_version').as('max')).where('run_id', '=', runId).executeTakeFirst()
      const packVersion = Number(maxVersion?.max ?? 0) + 1
      const now = new Date()
      const {markdown, evalJson, packSha256} = buildReviewPack({
        run: detail.run,
        dataset: detail.dataset,
        manifest,
        evaluation,
        packVersion,
        generatedAt: now,
      })
      const packId = uuidv7()
      await trx.insertInto('foundry_review_packs').values({
        pack_id: packId,
        run_id: runId,
        evaluation_id: evaluation.evaluation_id,
        pack_version: packVersion,
        pack_markdown: markdown,
        eval_json: jsonb(evalJson),
        pack_sha256: packSha256,
        sign_off: null,
        signed_at: null,
        signed_by: null,
        generated_by: actor,
        generated_at: now,
      }).execute()
      await insertEvent(trx, runId, 'pack_generated', actor, {packId, packVersion, evaluationId: evaluation.evaluation_id})
      return {packVersion, packSha256, markdown, evalJson, evaluationId: evaluation.evaluation_id}
    })
  }

  private async getRunDetailFor(trx: Transaction<Database>, runId: string): Promise<FoundryRunDetail> {
    const run = await this.getRunRecord(trx, runId)
    const datasetRow = await trx.selectFrom('foundry_datasets').selectAll().where('dataset_revision', '=', run.dataset_revision).executeTakeFirstOrThrow()
    const dataset: FoundryDatasetRecord = {
      dataset_revision: datasetRow.dataset_revision,
      parent_revision: datasetRow.parent_revision,
      approval_state: datasetRow.approval_state,
      total_examples: datasetRow.total_examples,
      split_train: datasetRow.split_train,
      split_validation: datasetRow.split_validation,
      split_test: datasetRow.split_test,
      category_counts: isRecord(datasetRow.category_counts) ? datasetRow.category_counts : {},
      training_mix: isRecord(datasetRow.training_mix) ? datasetRow.training_mix : {},
      licences: isRecord(datasetRow.licences) ? datasetRow.licences : {},
      manifest_sha256: datasetRow.manifest_sha256,
      provenance_note: datasetRow.provenance_note,
    }
    const manifests = await trx.selectFrom('foundry_model_manifests').selectAll().where('run_id', '=', runId).orderBy('created_at', 'desc').execute()
    const evaluations = await trx.selectFrom('foundry_evaluations').selectAll().where('run_id', '=', runId).orderBy('created_at', 'desc').execute()
    return {
      run,
      dataset,
      manifests: manifests.map(row => ({
        manifest_id: row.manifest_id,
        run_id: row.run_id,
        method: row.method,
        quantization: row.quantization,
        file_hashes: isRecord(row.file_hashes) ? row.file_hashes : {},
        artifact_digests: isRecord(row.artifact_digests) ? row.artifact_digests : {},
        lifecycle_stage: row.lifecycle_stage,
        shipping_allowed: row.shipping_allowed,
        known_failed_gates: row.known_failed_gates,
        known_quality_results: isRecord(row.known_quality_results) ? row.known_quality_results : {},
        licence: row.licence,
      })),
      evaluations: evaluations.map(row => this.toEvaluationRecord(row)),
      packs: [],
    }
  }

  async getReviewPack(runId: string, packVersion?: number): Promise<{packVersion: number; packSha256: string; markdown: string; evalJson: FoundryJson; signOff: unknown; signedAt: Date | null; signedBy: string | null; generatedAt: Date}> {
    let query = this.db.selectFrom('foundry_review_packs').selectAll().where('run_id', '=', runId)
    if (packVersion !== undefined) query = query.where('pack_version', '=', packVersion)
    const row = await query.orderBy('pack_version', 'desc').executeTakeFirst()
    if (!row) throw new FoundryError('NOT_FOUND', packVersion !== undefined ? `review pack v${packVersion} not found for run ${runId}` : `no review pack generated for run ${runId}`)
    return {
      packVersion: row.pack_version,
      packSha256: row.pack_sha256,
      markdown: row.pack_markdown,
      evalJson: isRecord(row.eval_json) ? row.eval_json : {},
      signOff: row.sign_off,
      signedAt: row.signed_at,
      signedBy: row.signed_by,
      generatedAt: row.generated_at,
    }
  }

  async signOffPack(runId: string, packVersion: number, input: unknown, actor: string | null): Promise<{packVersion: number; signOff: FoundryJson; signedAt: Date; signedBy: string}> {
    const body = record(input, 'signOff')
    requireFields(body, ['reviewer', 'decision'])
    const reviewer = body.reviewer
    if (typeof reviewer !== 'string' || reviewer.length === 0 || reviewer.length > 200) {
      throw new FoundryError('VALIDATION_FAILED', 'reviewer must be a named human reviewer (1–200 characters)')
    }
    const decision = body.decision
    if (typeof decision !== 'string' || !(SIGN_OFF_DECISIONS as readonly string[]).includes(decision)) {
      throw new FoundryError('VALIDATION_FAILED', `decision must be one of ${SIGN_OFF_DECISIONS.join(', ')}`)
    }
    const conditions = optionalText(body.conditions, 'conditions', 2000)
    return this.db.transaction().execute(async trx => {
      const row = await trx.selectFrom('foundry_review_packs').selectAll().where('run_id', '=', runId).where('pack_version', '=', packVersion).executeTakeFirst()
      if (!row) throw new FoundryError('NOT_FOUND', `review pack v${packVersion} not found for run ${runId}`)
      if (row.sign_off !== null) {
        throw new FoundryError('CONFLICT', `review pack v${packVersion} is already signed off; generate a new pack version for a new decision`)
      }
      const evalRow = row.evaluation_id === null
        ? null
        : await trx.selectFrom('foundry_evaluations').select('verdict').where('evaluation_id', '=', row.evaluation_id).executeTakeFirst()
      if (decision === 'approve_for_promotion' && evalRow?.verdict !== 'pass') {
        throw new FoundryError(
          'CONFLICT',
          `cannot approve for promotion: the pack evaluation verdict is ${evalRow?.verdict ?? 'unknown'}, not pass. The lawful outcomes are experimental candidate or discard.`,
        )
      }
      const now = new Date()
      const signOff: FoundryJson = {reviewer, decision, conditions, signedAt: now.toISOString()}
      await trx.updateTable('foundry_review_packs').set({sign_off: jsonb(signOff), signed_at: now, signed_by: reviewer}).where('pack_id', '=', row.pack_id).execute()
      await insertEvent(trx, runId, 'pack_signed_off', actor, {packVersion, reviewer, decision})
      return {packVersion, signOff, signedAt: now, signedBy: reviewer}
    })
  }
}
