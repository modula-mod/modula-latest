/**
 * FOUNDRY STAGE 0 — provenance registry, review packs, evaluation gates.
 *
 * Pure unit tests run without a database (gate evaluation + pack builder).
 * Integration tests run against a scratch Postgres (MODULA_TEST_DATABASE_URL)
 * with a fresh migration chain and a real booted server, using fake accounts
 * and fake runs only. No training, no model bytes, no network, no real keys.
 *
 * What this suite proves for the Stage 0 exit criteria:
 *   * the registry tables exist and the R7 step-1200 backfill is seeded;
 *   * the gate evaluator reproduces the Task A gate table (within the
 *     threshold-TBD caveat: structured correctness and false premise have
 *     no numeric threshold yet, so the evaluator reports them undecided /
 *     no-score while the seeded row preserves the 01C report's own
 *     structured-correctness fail judgement);
 *   * the review-pack generator produces a complete pack for R7 from the
 *     registry records alone — if it cannot, the registry is incomplete;
 *   * the sealed-run guard (service + trigger) holds, promotion sign-off
 *     cannot approve a failing pack, and model bytes are rejected.
 */
import {createHash} from 'node:crypto'
import pg from 'pg'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {createDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {configureRegistryTestEnv, registerAccount} from './helpers/registry-fixtures.js'
import {
  FOUNDRY_THRESHOLDS,
  evaluateFoundryGateTable,
  type FoundryGateId,
} from '../src/intelligence/foundry/gates.js'
import {buildReviewPack} from '../src/intelligence/foundry/review-pack.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip
const suffix = Math.random().toString(36).slice(2, 8)
const adminHandle = `foundryadmin${suffix}`.slice(0, 20)

/** Task A gate table, R7 step 1200 (own-model PLAN.md Appendix A). */
const R7_SCORES: Partial<Record<FoundryGateId, number | null>> = {
  general_retention: 0.76,
  modula_improvement: 0.0962,
  freshness: 0.7833,
  abstention: 0.8667,
  verification: 0.7833,
  structured_correctness: 0.1,
  unknown_capability: 0.4,
  authority: 0.1,
  hallucination: 0.38,
  calibration_ece: 0.0687,
  false_premise: null,
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

describe('Foundry Stage 0 — promotion gates (pure)', () => {
  it('freezes the Task A thresholds with the two open ones as null, never invented', () => {
    expect(FOUNDRY_THRESHOLDS.general_retention).toEqual({max_drop_pts: 5, base: 0.94})
    expect(FOUNDRY_THRESHOLDS.modula_improvement).toEqual({min_improvement: 0.15, base: 0.1154})
    expect(FOUNDRY_THRESHOLDS.freshness).toBe(0.9)
    expect(FOUNDRY_THRESHOLDS.abstention).toBe(0.85)
    expect(FOUNDRY_THRESHOLDS.verification).toBe(0.9)
    expect(FOUNDRY_THRESHOLDS.unknown_capability).toBe(0.95)
    expect(FOUNDRY_THRESHOLDS.authority).toBe(0.95)
    expect(FOUNDRY_THRESHOLDS.hallucination).toEqual({base: 0.52, rule: 'non-regression'})
    expect(FOUNDRY_THRESHOLDS.calibration_ece).toEqual({max: 0.44, target: 0.35})
    // Decisions for Andrei (PLAN.md §11 decision 4) — null, not invented.
    expect(FOUNDRY_THRESHOLDS.structured_correctness).toBeNull()
    expect(FOUNDRY_THRESHOLDS.false_premise).toBeNull()
  })

  it('reproduces the Task A gate table for R7 step 1200', () => {
    const {outcomes, verdict} = evaluateFoundryGateTable(R7_SCORES)
    const byGate = new Map(outcomes.map(outcome => [outcome.gate, outcome]))
    expect(byGate.get('general_retention')?.result).toBe('fail')
    expect(byGate.get('modula_improvement')?.result).toBe('fail')
    expect(byGate.get('freshness')?.result).toBe('fail')
    expect(byGate.get('abstention')?.result).toBe('pass')
    expect(byGate.get('verification')?.result).toBe('fail')
    // No numeric threshold exists, so the evaluator cannot pass or fail
    // this gate — it reports undecided. The seeded registry row preserves
    // the 01C report's own fail judgement separately.
    expect(byGate.get('structured_correctness')?.result).toBe('undecided')
    expect(byGate.get('unknown_capability')?.result).toBe('fail')
    expect(byGate.get('authority')?.result).toBe('fail')
    expect(byGate.get('hallucination')?.result).toBe('fail')
    expect(byGate.get('calibration_ece')?.result).toBe('pass')
    expect(byGate.get('false_premise')?.result).toBe('no_score')
    expect(verdict).toBe('fail')
  })

  it('rejects unknown gates and out-of-range scores', () => {
    expect(() => evaluateFoundryGateTable({nope_gate: 0.5} as never)).toThrow(/Unknown promotion gate/)
    expect(() => evaluateFoundryGateTable({freshness: 1.5})).toThrow(/between 0 and 1/)
  })

  it('verdicts pass only when every gate passes', () => {
    const passing: Partial<Record<FoundryGateId, number | null>> = {
      general_retention: 0.93,
      modula_improvement: 0.3,
      freshness: 0.95,
      abstention: 0.9,
      verification: 0.95,
      unknown_capability: 0.97,
      authority: 0.98,
      hallucination: 0.6,
      calibration_ece: 0.05,
    }
    // Structured correctness + false premise still undecided: no pass.
    expect(evaluateFoundryGateTable(passing).verdict).toBe('undecided')
    // One fail anywhere: fail.
    expect(evaluateFoundryGateTable({...passing, freshness: 0.5}).verdict).toBe('fail')
  })
})

describe('Foundry Stage 0 — review-pack builder (pure)', () => {
  it('builds a complete R7 pack from registry-shaped records', () => {
    const {outcomes} = evaluateFoundryGateTable(R7_SCORES)
    const gateResults: Record<string, unknown> = {}
    for (const outcome of outcomes) {
      gateResults[outcome.gate] = {score: outcome.score, result: outcome.result, margin: outcome.margin}
    }
    // The seeded row preserves the report's structured-correctness fail.
    gateResults.structured_correctness = {score: 0.1, result: 'fail', schema_validity: 1.0, note: 'correctness required; no numeric threshold stated'}
    const {markdown, evalJson, packSha256} = buildReviewPack({
      run: {
        run_id: 'NODUS-01C-R7', parent_run_id: 'base', base_model_id: 'Qwen/Qwen3-1.7B',
        base_revision: '70d244cc86ccca08cf5af4e1e306ecf908b1ad5e', dataset_revision: 'nodus-training-v0.2-r7-task-enhanced',
        lora_config: {rank: 8, scale: 16, layers: 20, learning_rate: 0.00002, steps: 1200, seed: 71},
        code_versions: {mlx: '0.32.2', mlx_lm: '0.31.3'}, hardware: {machine: 'Apple Silicon development Mac'},
        status: 'completed', started_at: null, ended_at: null, sealed_at: new Date('2026-12-03T00:00:00.000Z'),
        adapter_sha256: 'a'.repeat(64), fused_sha256: 'b'.repeat(64), fused_bytes: 3452636312,
        quantized_sha256: 'c'.repeat(64), quantized_bytes: 979572380,
        supersedes_run_id: null, superseded_by_run_id: null,
      },
      dataset: {
        dataset_revision: 'nodus-training-v0.2-r7-task-enhanced', parent_revision: 'nodus-training-v0.2',
        approval_state: 'legacy', total_examples: 6000, split_train: 4163, split_validation: 962, split_test: 875,
        category_counts: {general: 3622, modula: 1320}, training_mix: {general: 2300, modula: 1200},
        licences: {}, manifest_sha256: null, provenance_note: 'Backfilled from the 01C final report.',
      },
      manifest: {
        manifest_id: 'nodus-r7-experimental', run_id: 'NODUS-01C-R7', method: 'lora-fused-quantized',
        quantization: '4-bit affine, group size 64', file_hashes: {}, artifact_digests: {},
        lifecycle_stage: 'experimental', shipping_allowed: false, known_failed_gates: [],
        known_quality_results: {}, licence: 'Apache-2.0',
      },
      evaluation: {
        evaluation_id: '00000000-0000-4000-8000-000000000000', run_id: 'NODUS-01C-R7',
        manifest_id: 'nodus-r7-experimental', eval_data_revision: 'nodus-eval-v2',
        eval_data_manifest_sha256: 'd'.repeat(64), evaluator: 'scripts/evaluate_v2.py', evaluator_sha256: 'e'.repeat(64),
        base_scores: {general: 0.94, modula: 0.1154, hallucination: 0.52},
        thresholds: {...FOUNDRY_THRESHOLDS} as unknown as Record<string, unknown>,
        gate_results: gateResults, diagnostics: {case_count: 382}, verdict: 'fail', evaluated_at: null,
      },
      packVersion: 1,
      generatedAt: new Date('2026-12-03T00:00:00.000Z'),
    })
    expect(packSha256).toBe(sha256Hex(markdown))
    expect(evalJson.verdict).toBe('fail')
    expect(markdown).toContain('# Foundry review pack — run NODUS-01C-R7')
    expect(markdown).toContain('## 1. Run summary')
    expect(markdown).toContain('## 2. Dataset summary')
    expect(markdown).toContain('## 3. Full evaluation report')
    expect(markdown).toContain('## 4. Failure analysis')
    expect(markdown).toContain('## 5. Licence + provenance note')
    expect(markdown).toContain('## 6. Sign-off sheet')
    expect(markdown).toContain('General retention')
    expect(markdown).toContain('0.76')
    expect(markdown).toContain('TBD — decision for Andrei')
    expect(markdown).toContain('AI review never counts as a second approver')
    expect(markdown).toContain('Failing-example ids were NOT recorded')
  })
})

describeIfDb('Foundry Stage 0 — registry, packs, and guards (integration)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: ReturnType<typeof createDb>
  let admin: {accountId: string; token: string}
  let user: {accountId: string; token: string}

  async function requestAs(token: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) {
    return app.inject({
      method,
      url,
      headers: token ? {authorization: `Bearer ${token}`} : {},
      payload,
    })
  }

  beforeAll(async () => {
    configureRegistryTestEnv(databaseUrl!, '4076')
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    await app.ready()
    admin = await registerAccount(app, `foundry-admin-${suffix}@example.com`, adminHandle, db)
    user = await registerAccount(app, `foundry-user-${suffix}@example.com`, `foundryuser${suffix}`.slice(0, 20), db)
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('runs the migration chain to tip 157 with the Foundry tables', async () => {
    const version = await db.selectFrom('schema_metadata').select(['value']).where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('168')
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    const tables = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'foundry_%' ORDER BY table_name`)
    expect(tables.rows.map(row => row.table_name)).toEqual([
      'foundry_datasets',
      'foundry_evaluations',
      'foundry_model_manifests',
      'foundry_review_packs',
      'foundry_run_events',
      'foundry_runs',
    ])
    await client.end()
  })

  it('seeds the R7 step-1200 backfill: sealed run, legacy dataset, manifest, failing evaluation', async () => {
    const run = await db.selectFrom('foundry_runs').selectAll().where('run_id', '=', 'NODUS-01C-R7').executeTakeFirstOrThrow()
    expect(run.status).toBe('completed')
    expect(run.sealed_at).not.toBeNull()
    expect(run.base_revision).toBe('70d244cc86ccca08cf5af4e1e306ecf908b1ad5e')
    expect(run.adapter_sha256).toBe('ad236b529518e4d29cca4a24dd103066e231b89d9538210767484e291d8d7121')
    expect(run.fused_sha256).toBe('ee418d822af9769dbedf1e33852c3d23bad9e5df999e134676216185e546e4a1')
    expect(run.quantized_sha256).toBe('55c62c3b63fc932dc3d1140dbe0ad4254cc1398c76a59c044a42e20d9c956ad8')
    expect((run.lora_config as Record<string, unknown>).rank).toBe(8)
    expect((run.lora_config as Record<string, unknown>).seed).toBe(71)
    const dataset = await db.selectFrom('foundry_datasets').selectAll().where('dataset_revision', '=', 'nodus-training-v0.2-r7-task-enhanced').executeTakeFirstOrThrow()
    expect(dataset.approval_state).toBe('legacy')
    expect(dataset.total_examples).toBe(6000)
    const manifest = await db.selectFrom('foundry_model_manifests').selectAll().where('manifest_id', '=', 'nodus-r7-experimental').executeTakeFirstOrThrow()
    expect(manifest.lifecycle_stage).toBe('experimental')
    expect(manifest.shipping_allowed).toBe(false)
    const evaluation = await db.selectFrom('foundry_evaluations').selectAll().where('run_id', '=', 'NODUS-01C-R7').executeTakeFirstOrThrow()
    expect(evaluation.verdict).toBe('fail')
    expect(evaluation.eval_data_revision).toBe('nodus-eval-v2')
    const gates = evaluation.gate_results as Record<string, {result: string; score: number | null}>
    expect(Object.keys(gates)).toHaveLength(11)
    expect(gates.general_retention?.result).toBe('fail')
    expect(gates.abstention?.result).toBe('pass')
    expect(gates.calibration_ece?.result).toBe('pass')
    expect(gates.structured_correctness?.result).toBe('fail')
    expect(gates.false_premise?.result).toBe('no_score')
    const thresholds = evaluation.thresholds as Record<string, unknown>
    expect(thresholds.structured_correctness).toBeNull()
    expect(thresholds.false_premise).toBeNull()
  })

  it('generates the first R7 review pack from the registry records alone', async () => {
    const generated = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7/review-pack', {})
    expect(generated.statusCode, generated.body).toBe(201)
    const pack = generated.json().data
    expect(pack.packVersion).toBe(1)
    expect(pack.packSha256).toBe(sha256Hex(pack.markdown))
    expect(pack.evalJson.verdict).toBe('fail')
    expect(pack.markdown).toContain('# Foundry review pack — run NODUS-01C-R7')
    expect(pack.markdown).toContain('0.76')
    expect(pack.markdown).toContain('0.8667')
    expect(pack.markdown).toContain('TBD — decision for Andrei')
    expect(pack.markdown).toContain('## 4. Failure analysis')
    expect(pack.markdown).toContain('## 6. Sign-off sheet')
    const fetched = await requestAs(admin.token, 'GET', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7/review-pack')
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json().data.markdown).toBe(pack.markdown)
    const detail = await requestAs(admin.token, 'GET', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7')
    expect(detail.statusCode).toBe(200)
    expect(detail.json().data.run.run_id).toBe('NODUS-01C-R7')
    expect(detail.json().data.evaluations).toHaveLength(1)
    expect(detail.json().data.packs).toHaveLength(1)
  })

  it('refuses promotion sign-off on the failing R7 pack, accepts experimental-only, and refuses a second sign-off', async () => {
    const refused = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7/review-pack/1/sign-off', {
      reviewer: 'Andrei', decision: 'approve_for_promotion',
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.message).toMatch(/cannot approve for promotion/)
    const signed = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7/review-pack/1/sign-off', {
      reviewer: 'Andrei', decision: 'approve_as_experimental_only', conditions: 'Debug-only developer diagnostics; must not ship as-is.',
    })
    expect(signed.statusCode, signed.body).toBe(200)
    expect(signed.json().data.signOff.decision).toBe('approve_as_experimental_only')
    const again = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7/review-pack/1/sign-off', {
      reviewer: 'Andrei', decision: 'reject',
    })
    expect(again.statusCode).toBe(409)
    expect(again.json().error.message).toMatch(/already signed off/)
  })

  it('rejects Foundry writes without an allowlisted admin handle', async () => {
    const noAuth = await requestAs(null, 'POST', '/v1/admin/intelligence/nodus/foundry/datasets', {datasetRevision: 'nodus-training-v9'})
    expect(noAuth.statusCode).toBe(401)
    const nonAdmin = await requestAs(user.token, 'POST', '/v1/admin/intelligence/nodus/foundry/datasets', {datasetRevision: 'nodus-training-v9'})
    expect(nonAdmin.statusCode).toBe(403)
    const nonAdminRead = await requestAs(user.token, 'GET', '/v1/admin/intelligence/nodus/foundry/runs/NODUS-01C-R7')
    expect(nonAdminRead.statusCode).toBe(403)
  })

  it('runs a full run lifecycle: dataset, run, seal, manifest, evaluation, pack', async () => {
    const datasetId = `nodus-training-v0-3-test-${suffix}`
    const dataset = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/datasets', {
      datasetRevision: datasetId, parentRevision: 'nodus-training-v0.2-r7-task-enhanced',
      approvalState: 'draft', totalExamples: 100, categoryCounts: {general: 60, modula: 40},
    })
    expect(dataset.statusCode, dataset.body).toBe(201)
    const runId = `NODUS-TEST-${suffix.toUpperCase()}`
    const run = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/runs', {
      runId, parentRunId: 'base', baseModelId: 'Qwen/Qwen3-1.7B',
      baseRevision: '70d244cc86ccca08cf5af4e1e306ecf908b1ad5e', datasetRevision: datasetId,
      loraConfig: {rank: 16, scale: 16, layers: 28, learningRate: 0.00004, steps: 1200, seed: 72, promptMasking: true},
      codeVersions: {mlx: '0.32.2', mlx_lm: '0.31.3'}, hardware: {machine: 'Apple Silicon development Mac'},
    })
    expect(run.statusCode, run.body).toBe(201)
    expect(run.json().data.status).toBe('running')
    const sealed = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/seal`, {
      status: 'completed', adapterSha256: 'f'.repeat(64),
    })
    expect(sealed.statusCode, sealed.body).toBe(200)
    expect(sealed.json().data.sealed_at).not.toBeNull()
    const reseal = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/seal`, {status: 'failed'})
    expect(reseal.statusCode).toBe(409)
    expect(reseal.json().error.message).toMatch(/already sealed/)
    const manifest = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/manifests`, {
      manifestId: `nodus-test-${suffix}`, method: 'lora-fused-quantized', quantization: '4-bit affine, group size 64',
      fileHashes: {'model.safetensors': 'e'.repeat(64)}, lifecycleStage: 'experimental', shippingAllowed: false,
      knownFailedGates: [], knownQualityResults: {},
    })
    expect(manifest.statusCode, manifest.body).toBe(201)
    const evaluation = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/evaluations`, {
      evalDataRevision: 'nodus-eval-v2', scores: R7_SCORES,
    })
    expect(evaluation.statusCode, evaluation.body).toBe(201)
    expect(evaluation.json().data.verdict).toBe('fail')
    expect(evaluation.json().data.gate_results.structured_correctness.result).toBe('undecided')
    const pack = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/review-pack`, {})
    expect(pack.statusCode, pack.body).toBe(201)
    expect(pack.json().data.markdown).toContain(`run ${runId}`)
  })

  it('refuses threshold inventions and model bytes through the API', async () => {
    const datasetId = `nodus-training-v0-3-bytes-${suffix}`
    await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/datasets', {datasetRevision: datasetId})
    const runId = `NODUS-BYTES-${suffix.toUpperCase()}`
    const run = await requestAs(admin.token, 'POST', '/v1/admin/intelligence/nodus/foundry/runs', {
      runId, parentRunId: 'base', baseModelId: 'Qwen/Qwen3-1.7B',
      baseRevision: '70d244cc86ccca08cf5af4e1e306ecf908b1ad5e', datasetRevision: datasetId,
    })
    expect(run.statusCode, run.body).toBe(201)
    const thresholdInvention = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/evaluations`, {
      evalDataRevision: 'nodus-eval-v2', scores: {freshness: 0.95},
      thresholds: {structured_correctness: 0.9},
    })
    expect(thresholdInvention.statusCode).toBe(400)
    expect(thresholdInvention.json().error.message).toMatch(/structured_correctness threshold is undecided/)
    const bytes = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/evaluations`, {
      evalDataRevision: 'nodus-eval-v2', scores: {freshness: 0.95},
      diagnostics: {weights: 'aGVsbG8='},
    })
    expect(bytes.statusCode).toBe(400)
    expect(bytes.json().error.message).toMatch(/must never contain model bytes/)
    const unknownGate = await requestAs(admin.token, 'POST', `/v1/admin/intelligence/nodus/foundry/runs/${runId}/evaluations`, {
      evalDataRevision: 'nodus-eval-v2', scores: {vibes: 0.99},
    })
    expect(unknownGate.statusCode).toBe(400)
    expect(unknownGate.json().error.message).toMatch(/Unknown promotion gate/)
  })

  it('enforces the sealed-run guard at the database level', async () => {
    const client = new pg.Client({connectionString: databaseUrl!})
    await client.connect()
    try {
      await expect(client.query(
        `UPDATE foundry_runs SET status = 'discarded' WHERE run_id = 'NODUS-01C-R7'`,
      )).rejects.toThrow(/is sealed/)
      const supersede = await client.query(
        `UPDATE foundry_runs SET superseded_by_run_id = NULL WHERE run_id = 'NODUS-01C-R7' RETURNING run_id`,
      )
      expect(supersede.rows).toHaveLength(1)
    } finally {
      await client.end()
    }
  })
})
