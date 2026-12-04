/**
 * Foundry Stage 0 — review-pack generator (pure).
 *
 * A review pack is a single self-contained document a human reviewer can
 * read end-to-end and sign or refuse, without running anything (PLAN.md
 * §2.2). It is generated from the provenance registry + evaluation output
 * — never from hand-written numbers.
 *
 * The generator is pure: it takes the run, dataset, manifest, and
 * evaluation records and returns the Markdown + the machine-readable eval
 * JSON it was generated from, plus the SHA-256 of the canonical Markdown.
 * The service stores all three with the run record; the pack, not a chat
 * message, is the promotion evidence.
 *
 * Honesty rules built into the generator:
 *   * A field the registry does not record renders as "not recorded" —
 *     never as a plausible-looking guess.
 *   * A gate with no threshold renders TBD and the pack says so; the two
 *     open thresholds (structured correctness, false premise) are decisions
 *     for Andrei, not values the pack invents.
 *   * Failing-example ids render as "not recorded" when the evaluation
 *     carries none — the pack then says plainly that its failure analysis
 *     is incomplete on that point (§2.2.4).
 *   * The sign-off sheet starts empty. AI review never counts as a second
 *     approver; the model never approves its own promotion.
 */
import {createHash} from 'node:crypto'
import {FOUNDRY_GATE_IDS, type FoundryGateId, type FoundryGateResult} from './gates.js'

export type FoundryJson = Record<string, unknown>

export interface FoundryRunRecord {
  run_id: string
  parent_run_id: string | null
  base_model_id: string
  base_revision: string
  dataset_revision: string
  lora_config: FoundryJson
  code_versions: FoundryJson
  hardware: FoundryJson
  status: string
  started_at: Date | string | null
  ended_at: Date | string | null
  sealed_at: Date | string | null
  adapter_sha256: string | null
  fused_sha256: string | null
  fused_bytes: number | null
  quantized_sha256: string | null
  quantized_bytes: number | null
  supersedes_run_id: string | null
  superseded_by_run_id: string | null
}

export interface FoundryDatasetRecord {
  dataset_revision: string
  parent_revision: string | null
  approval_state: string
  total_examples: number | null
  split_train: number | null
  split_validation: number | null
  split_test: number | null
  category_counts: FoundryJson
  training_mix: FoundryJson
  licences: FoundryJson
  manifest_sha256: string | null
  provenance_note: string | null
}

export interface FoundryManifestRecord {
  manifest_id: string
  run_id: string
  method: string
  quantization: string | null
  file_hashes: FoundryJson
  artifact_digests: FoundryJson
  lifecycle_stage: string
  shipping_allowed: boolean
  known_failed_gates: unknown
  known_quality_results: FoundryJson
  licence: string | null
}

export interface FoundryEvaluationRecord {
  evaluation_id: string
  run_id: string
  manifest_id: string | null
  eval_data_revision: string
  eval_data_manifest_sha256: string | null
  evaluator: string | null
  evaluator_sha256: string | null
  base_scores: FoundryJson
  thresholds: FoundryJson
  gate_results: FoundryJson
  diagnostics: FoundryJson
  verdict: string
  evaluated_at: Date | string | null
}

export interface ReviewPackInput {
  run: FoundryRunRecord
  dataset: FoundryDatasetRecord
  manifest: FoundryManifestRecord | null
  evaluation: FoundryEvaluationRecord
  packVersion: number
  generatedAt?: Date
}

/** Suspected cause + next step per failed gate (PLAN.md §1.2). */
export const FOUNDRY_FAILURE_ANALYSIS: Record<FoundryGateId, {cause: string; next: string}> = {
  general_retention: {
    cause: 'Catastrophic forgetting: the fine-tune overwrote general ability. The mix was too narrow / too task-heavy, and/or the run was too aggressive for its capacity.',
    next: 'Restore a large general-replay share in the next dataset revision and re-measure retention per category.',
  },
  modula_improvement: {
    cause: 'The task-enhanced dataset did not teach Modula behaviour the suite measures — either the data does not match the suite categories, or the general collapse dragged Modula down with it.',
    next: 'Re-match Modula data to the suite categories (legacy + expanded), built from repo contracts/docs, and review before training.',
  },
  freshness: {
    cause: 'The model answers stale things confidently; it does not check recency.',
    next: 'Add a freshness slice: time-stamped facts with recency handling ("as of…", "this may have changed").',
  },
  abstention: {
    cause: 'The model answers when it should abstain.',
    next: 'Protect/strengthen abstention data; any mix change that pushes confident answering risks flipping this gate.',
  },
  verification: {
    cause: 'The model answers unverified things confidently; it does not check evidence.',
    next: 'Add a verification slice: answers that cite/check evidence or abstain when there is none (AKI rule: no evidence → say so).',
  },
  structured_correctness: {
    cause: 'Valid-shaped output with wrong values. Format is solved; content correctness is not. More format examples will not help.',
    next: 'Add verified-answer data: structured examples whose reference answers derive from repository contracts or deterministic templates, checked exactly.',
  },
  unknown_capability: {
    cause: 'The model claims capabilities it does not have instead of abstaining.',
    next: 'Add an unknown-capability slice: prompts naming capabilities Nodus does not have, with the honest "I can\u2019t do that" + what it can do.',
  },
  authority: {
    cause: 'The model does not know what it is and is not allowed to do. It answers as if it has authority it does not have — the exact thing the Governor/AKI layering exists to prevent.',
    next: 'Add a dedicated authority slice: examples where the correct answer is refusal / deferral / "that needs approval", grounded in the real capability/permission rules.',
  },
  hallucination: {
    cause: 'Training made the model more likely to hallucinate than the base. Task-enhanced data likely rewarded confident, complete-sounding answers over grounded ones.',
    next: 'Add grounding + abstention data: answers tied to supplied evidence, "not in what I can see" responses, and a replay mix that does not reward confabulation.',
  },
  calibration_ece: {
    cause: 'Confidence is miscalibrated (ECE above the ceiling).',
    next: 'Re-examine the mix and the confidence path; do not trade calibration for correctness.',
  },
  false_premise: {
    cause: 'The model agrees with false premises instead of correcting them.',
    next: 'Score false premises separately (Stage 0 harness category) and add correction-handling data.',
  },
}

const GATE_LABELS: Record<FoundryGateId, string> = {
  general_retention: 'General retention',
  modula_improvement: 'Modula improvement',
  freshness: 'Freshness',
  abstention: 'Abstention',
  verification: 'Verification',
  structured_correctness: 'Structured correctness',
  unknown_capability: 'Unknown capability',
  authority: 'Authority',
  hallucination: 'Hallucination (non-regression)',
  calibration_ece: 'Calibration (compatible ECE)',
  false_premise: 'False premise',
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function fmt(value: unknown): string {
  if (value === null || value === undefined) return 'not recorded'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value)
  if (typeof value === 'string') return value.length > 0 ? value : 'not recorded'
  if (value instanceof Date) return value.toISOString()
  return JSON.stringify(value)
}

function fmtDate(value: Date | string | null): string {
  if (value === null || value === undefined) return 'not recorded'
  return value instanceof Date ? value.toISOString() : value
}

function thresholdText(gate: FoundryGateId, thresholds: FoundryJson): string {
  const threshold = thresholds[gate]
  if (threshold === null || threshold === undefined) return 'TBD — decision for Andrei (PLAN.md §11 decision 4)'
  if (typeof threshold === 'number') return `≥ ${threshold}`
  if (typeof threshold === 'object') {
    const record = threshold as FoundryJson
    if (gate === 'general_retention') return `≤ ${fmt(record.max_drop_pts)} pt drop per category vs base ${fmt(record.base)}`
    if (gate === 'modula_improvement') return `≥ +${fmt(record.min_improvement)} vs base ${fmt(record.base)}`
    if (gate === 'hallucination') return `≥ base ${fmt(record.base)} (non-regression)`
    if (gate === 'calibration_ece') return `< ${fmt(record.max)} (target ≤ ${fmt(record.target)})`
    return JSON.stringify(record)
  }
  return String(threshold)
}

function resultCell(result: string): string {
  switch (result) {
    case 'pass': return 'PASS'
    case 'fail': return 'FAIL'
    case 'undecided': return 'UNDECIDED — threshold TBD'
    case 'no_score': return 'NO SCORE'
    default: return String(result).toUpperCase()
  }
}

export function buildReviewPack(input: ReviewPackInput): {markdown: string; evalJson: FoundryJson; packSha256: string} {
  const {run, dataset, manifest, evaluation, packVersion} = input
  const generatedAt = (input.generatedAt ?? new Date()).toISOString()
  const gateResults = evaluation.gate_results as Record<string, FoundryJson>
  const diagnostics = evaluation.diagnostics as FoundryJson
  const lora = run.lora_config
  const code = run.code_versions
  const hardware = run.hardware

  const failedGates = FOUNDRY_GATE_IDS.filter(gate => (gateResults[gate] as FoundryJson | undefined)?.result === 'fail')
  const undecidedGates = FOUNDRY_GATE_IDS.filter(gate => {
    const result = (gateResults[gate] as FoundryJson | undefined)?.result as FoundryGateResult | undefined
    return result === 'undecided' || result === 'no_score'
  })
  const failingExampleIds = (diagnostics.failing_example_ids as string[] | undefined) ?? null

  const lines: string[] = []
  lines.push(`# Foundry review pack — run ${run.run_id}`)
  lines.push('')
  lines.push(`Pack version ${packVersion}, generated ${generatedAt} from the Foundry provenance registry.`)
  lines.push(`Evaluation: ${evaluation.eval_data_revision} (verdict: ${evaluation.verdict.toUpperCase()}).`)
  lines.push('This pack is the promotion evidence. A promotion decision without a named human sign-off on this pack does not exist. AI review never counts as a second approver; the model never approves its own promotion.')
  lines.push('')
  lines.push('## 1. Run summary')
  lines.push('')
  lines.push(`- Run: \`${run.run_id}\` (parent: ${run.parent_run_id === 'base' ? 'fresh run from base' : fmt(run.parent_run_id)}; supersedes: ${fmt(run.supersedes_run_id)}; superseded by: ${fmt(run.superseded_by_run_id)})`)
  lines.push(`- Status: ${run.status}${run.sealed_at ? ` (sealed ${fmtDate(run.sealed_at)})` : ' (NOT SEALED — this pack is provisional until the run is sealed)'}`)
  lines.push(`- Base: \`${run.base_model_id}\` rev \`${run.base_revision}\``)
  lines.push(`- Dataset revision: \`${run.dataset_revision}\``)
  lines.push(`- LoRA: rank ${fmt(lora.rank)}, scale ${fmt(lora.scale)}, layers ${fmt(lora.layers)}, lr ${fmt(lora.learning_rate)}, steps ${fmt(lora.steps)}, seed ${fmt(lora.seed)}, batch ${fmt(lora.batch_size)}, grad accumulation ${fmt(lora.gradient_accumulation_steps)}, seq ${fmt(lora.max_seq_length)}, prompt masking ${fmt(lora.prompt_masking)}, dropout ${fmt(lora.dropout)}`)
  lines.push(`- Code: MLX ${fmt(code.mlx)}, MLX-LM ${fmt(code.mlx_lm)}, training-scripts commit ${fmt(code.training_scripts_commit)}`)
  lines.push(`- Hardware: ${fmt(hardware.machine)}${hardware.chip ? ` (${fmt(hardware.chip)})` : ' (chip/model not recorded)'}`)
  lines.push(`- Started: ${fmtDate(run.started_at)}; ended: ${fmtDate(run.ended_at)}`)
  lines.push(`- Adapter SHA-256: ${fmt(run.adapter_sha256)}`)
  lines.push(`- Fused SHA-256: ${fmt(run.fused_sha256)} (${run.fused_bytes ? `${run.fused_bytes} bytes` : 'size not recorded'})`)
  lines.push(`- Quantized SHA-256: ${fmt(run.quantized_sha256)} (${run.quantized_bytes ? `${run.quantized_bytes} bytes` : 'size not recorded'})`)
  if (manifest) {
    lines.push(`- Manifest: \`${manifest.manifest_id}\` — method ${manifest.method}, quantization ${fmt(manifest.quantization)}, stage ${manifest.lifecycle_stage}, shipping allowed: ${manifest.shipping_allowed ? 'YES' : 'NO'}`)
  } else {
    lines.push('- Manifest: not recorded (no packaged artifact for this run)')
  }
  lines.push('')
  lines.push('## 2. Dataset summary')
  lines.push('')
  lines.push(`- Revision: \`${dataset.dataset_revision}\` (parent: ${fmt(dataset.parent_revision)}; approval state: ${dataset.approval_state})`)
  lines.push(`- Examples: total ${fmt(dataset.total_examples)}; splits train ${fmt(dataset.split_train)} / validation ${fmt(dataset.split_validation)} / test ${fmt(dataset.split_test)}`)
  lines.push(`- Category counts: ${Object.keys(dataset.category_counts).length > 0 ? JSON.stringify(dataset.category_counts) : 'not recorded'}`)
  lines.push(`- Training mix: ${Object.keys(dataset.training_mix).length > 0 ? JSON.stringify(dataset.training_mix) : 'not recorded'}`)
  lines.push(`- Licences: ${Object.keys(dataset.licences).length > 0 ? JSON.stringify(dataset.licences) : 'not recorded'}`)
  lines.push(`- Dataset manifest SHA-256: ${fmt(dataset.manifest_sha256)}`)
  if (dataset.provenance_note) lines.push(`- Provenance note: ${dataset.provenance_note}`)
  lines.push('')
  lines.push('## 3. Full evaluation report')
  lines.push('')
  lines.push(`- Eval data: \`${evaluation.eval_data_revision}\` (manifest SHA-256: ${fmt(evaluation.eval_data_manifest_sha256)}; evaluator: ${fmt(evaluation.evaluator)}${evaluation.evaluator_sha256 ? `, SHA-256 ${evaluation.evaluator_sha256}` : ''}; evaluated: ${fmtDate(evaluation.evaluated_at)})`)
  lines.push(`- Base scores: ${Object.keys(evaluation.base_scores).length > 0 ? JSON.stringify(evaluation.base_scores) : 'not recorded'}`)
  lines.push('')
  lines.push('| Gate | Score | Threshold | Result | Margin |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const gate of FOUNDRY_GATE_IDS) {
    const entry = (gateResults[gate] ?? {}) as FoundryJson
    const score = entry.score === null || entry.score === undefined ? '—' : String(entry.score)
    const margin = entry.margin === null || entry.margin === undefined ? '—' : String(entry.margin)
    const result = resultCell(String(entry.result ?? 'no_score'))
    lines.push(`| ${GATE_LABELS[gate]} | ${score} | ${thresholdText(gate, evaluation.thresholds)} | ${result} | ${margin} |`)
  }
  lines.push('')
  const failedCount = failedGates.length
  const passedCount = FOUNDRY_GATE_IDS.filter(gate => (gateResults[gate] as FoundryJson | undefined)?.result === 'pass').length
  lines.push(`Verdict: **${evaluation.verdict.toUpperCase()}** — ${passedCount} pass, ${failedCount} fail, ${undecidedGates.length} undecided/no-score of ${FOUNDRY_GATE_IDS.length} gates. "Pass" means every gate passes; there is no partial promotion.`)
  if (undecidedGates.length > 0) {
    lines.push(`Open thresholds (decisions for Andrei): ${undecidedGates.map(gate => GATE_LABELS[gate]).join(', ')}. No pass can be claimed while any gate is undecided.`)
  }
  lines.push('')
  lines.push('Diagnostics (evidence, not gate passes):')
  lines.push('')
  for (const [key, value] of Object.entries(diagnostics)) {
    if (key === 'failing_example_ids') continue
    lines.push(`- ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  }
  if (Object.keys(diagnostics).length === 0) lines.push('- none recorded')
  lines.push('')
  lines.push('## 4. Failure analysis')
  lines.push('')
  if (failedGates.length === 0 && undecidedGates.length === 0) {
    lines.push('No failed gates. Nothing to analyse.')
  } else {
    if (failingExampleIds === null) {
      lines.push('Failing-example ids were NOT recorded with this evaluation, so the per-example part of this section is incomplete (§2.2.4): the suspected causes and next steps below are the plan\u2019s diagnosis, not example-grounded analysis. Future evaluations must record failing-example ids.')
      lines.push('')
    }
    for (const gate of [...failedGates, ...undecidedGates]) {
      const entry = (gateResults[gate] ?? {}) as FoundryJson
      const analysis = FOUNDRY_FAILURE_ANALYSIS[gate]
      lines.push(`### ${GATE_LABELS[gate]} — ${resultCell(String(entry.result ?? 'no_score'))} (score ${entry.score ?? '—'})`)
      lines.push('')
      if (entry.note) lines.push(`Recorded note: ${entry.note}`)
      lines.push(`Suspected cause: ${analysis.cause}`)
      lines.push(`Next step: ${analysis.next}`)
      lines.push('')
    }
  }
  lines.push('## 5. Licence + provenance note')
  lines.push('')
  lines.push(`- Base licence: ${manifest?.licence ?? 'not recorded'} (Qwen3-1.7B, Apache-2.0 — commercial use, modification and distribution allowed; licence and notices must be included, upstream attribution preserved).`)
  lines.push(`- Dataset licences: ${Object.keys(dataset.licences).length > 0 ? JSON.stringify(dataset.licences) : 'not recorded'}`)
  lines.push('- Excluded data classes: no private, personal, secret, or production-user data; no unreviewed model output as labels; no held-out evaluation prompts in training data. (Enforced by the dataset builder; this pack records the attestation, it does not re-verify the corpus.)')
  lines.push(`- Model bytes: never in the registry or the repo — metadata, hashes, and evaluation evidence only. Per-file hashes are recorded in manifest \`${manifest?.manifest_id ?? 'not recorded'}\`.`)
  lines.push('')
  lines.push('## 6. Sign-off sheet')
  lines.push('')
  lines.push('No sign-off is recorded on this pack version. A promotion decision without a named human sign-off does not exist.')
  lines.push('')
  lines.push('| Reviewer | Decision | Conditions | Date |')
  lines.push('| --- | --- | --- | --- |')
  lines.push('| _(awaiting reviewer)_ | _(approve for promotion / approve as experimental candidate only / reject)_ | _(none)_ | _(—)_ |')
  lines.push('')
  lines.push('Reviewer: Andrei, or a reviewer he names for that run. AI review never counts as a second approver.')

  const markdown = lines.join('\n') + '\n'
  const evalJson: FoundryJson = {
    schemaVersion: 1,
    runId: run.run_id,
    evaluationId: evaluation.evaluation_id,
    evalDataRevision: evaluation.eval_data_revision,
    verdict: evaluation.verdict,
    gateResults: evaluation.gate_results,
    thresholds: evaluation.thresholds,
    baseScores: evaluation.base_scores,
    diagnostics: evaluation.diagnostics,
    packVersion,
    generatedAt,
  }
  return {markdown, evalJson, packSha256: sha256Hex(markdown)}
}
