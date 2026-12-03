-- Foundry Stage 0 — provenance registry for Nodus model work.
--
-- Governing rule (docs/architecture/intelligence-architecture.md, hard rule #5):
-- "Foundry does not train models until provenance, review packs, and
-- evaluation gates exist." This migration creates the registry of record.
-- Model BYTES never live in the database or the repo — only metadata,
-- hashes, and evaluation evidence, exactly as the #219 release registry
-- holds descriptors, not weights.
--
-- Tables:
--   foundry_datasets        — dataset revisions (training-manifest.json shape)
--   foundry_runs             — training runs, sealed at end, append-only after seal
--   foundry_model_manifests  — packaged artifacts (extends the experimental
--                              manifest shape; full gate table, not just failures)
--   foundry_evaluations      — full promotion-suite results per run
--   foundry_review_packs     — generated human-review packs (Markdown + eval JSON)
--   foundry_run_events       — append-only audit trail per run
--
-- A run record is never edited after sealing; a correction is a new run
-- record that supersedes it (superseded_by_run_id), enforced by the trigger
-- below as well as by the service layer.
--
-- Migration number: 135. Renumbered from 134 after PR #326 (creator view
-- tracking) took 134; previously renumbered from 133 after PR #322 merged
-- 133_trending_topics_score onto main (bac8626d) while this branch was
-- in flight. Main tip at renumber time is 133; production tip is 132.
--
-- Seed: the R7 step-1200 backfill. Every seeded value is copied from the
-- 01C final report, the 01D packaging report, the R7 experimental manifest,
-- the v2 eval manifest, or the 01C R7 training config — nothing invented.
-- Fields the reports do not record are NULL with a note in the JSONB, never
-- filled with a plausible-looking guess. In particular:
--   * run start/end timestamps were not recorded in the 01C report;
--   * the training-machine chip/model was not recorded;
--   * the dataset manifest hash was not recorded;
--   * structured-correctness has NO numeric threshold in the R7 report and
--     false premise has NO separate score — both thresholds are NULL here.
--     They are decisions for Andrei (PLAN.md §11 decision 4) and the
--     review-pack generator renders them as TBD, never as invented numbers.

CREATE TABLE foundry_datasets (
  dataset_revision TEXT PRIMARY KEY CHECK (dataset_revision ~ '^[a-z0-9][a-z0-9._-]{2,127}$'),
  parent_revision TEXT NULL CHECK (parent_revision IS NULL OR parent_revision ~ '^[a-z0-9][a-z0-9._-]{2,127}$'),
  approval_state TEXT NOT NULL DEFAULT 'draft'
    CHECK (approval_state IN ('draft', 'under_review', 'approved', 'rejected', 'deprecated', 'legacy')),
  total_examples INTEGER NULL CHECK (total_examples IS NULL OR total_examples > 0),
  split_train INTEGER NULL CHECK (split_train IS NULL OR split_train >= 0),
  split_validation INTEGER NULL CHECK (split_validation IS NULL OR split_validation >= 0),
  split_test INTEGER NULL CHECK (split_test IS NULL OR split_test >= 0),
  category_counts JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(category_counts) = 'object'),
  training_mix JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(training_mix) = 'object'),
  licences JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(licences) = 'object'),
  manifest_sha256 TEXT NULL CHECK (manifest_sha256 IS NULL OR manifest_sha256 ~ '^[0-9a-f]{64}$'),
  provenance_note TEXT NULL,
  created_by TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE foundry_runs (
  run_id TEXT PRIMARY KEY CHECK (run_id ~ '^[A-Z0-9][A-Z0-9._-]{2,127}$'),
  parent_run_id TEXT NULL CHECK (parent_run_id IS NULL OR parent_run_id ~ '^[A-Z0-9][A-Z0-9._-]{2,127}$' OR parent_run_id = 'base'),
  base_model_id TEXT NOT NULL CHECK (char_length(base_model_id) BETWEEN 1 AND 128),
  base_revision TEXT NOT NULL CHECK (base_revision ~ '^[0-9a-f]{40}$'),
  dataset_revision TEXT NOT NULL REFERENCES foundry_datasets(dataset_revision) ON DELETE RESTRICT,
  lora_config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(lora_config) = 'object'),
  code_versions JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(code_versions) = 'object'),
  hardware JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(hardware) = 'object'),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed', 'discarded')),
  started_at TIMESTAMPTZ NULL,
  ended_at TIMESTAMPTZ NULL,
  sealed_at TIMESTAMPTZ NULL,
  adapter_sha256 TEXT NULL CHECK (adapter_sha256 IS NULL OR adapter_sha256 ~ '^[0-9a-f]{64}$'),
  fused_sha256 TEXT NULL CHECK (fused_sha256 IS NULL OR fused_sha256 ~ '^[0-9a-f]{64}$'),
  fused_bytes BIGINT NULL CHECK (fused_bytes IS NULL OR fused_bytes > 0),
  quantized_sha256 TEXT NULL CHECK (quantized_sha256 IS NULL OR quantized_sha256 ~ '^[0-9a-f]{64}$'),
  quantized_bytes BIGINT NULL CHECK (quantized_bytes IS NULL OR quantized_bytes > 0),
  supersedes_run_id TEXT NULL REFERENCES foundry_runs(run_id) ON DELETE SET NULL,
  superseded_by_run_id TEXT NULL REFERENCES foundry_runs(run_id) ON DELETE SET NULL,
  created_by TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (supersedes_run_id IS NULL OR supersedes_run_id <> run_id),
  CHECK (superseded_by_run_id IS NULL OR superseded_by_run_id <> run_id)
);
CREATE INDEX foundry_runs_dataset_idx ON foundry_runs(dataset_revision, created_at DESC);
CREATE INDEX foundry_runs_status_idx ON foundry_runs(status, created_at DESC);

-- Sealed runs are append-only: once sealed_at is set, no column may change
-- except superseded_by_run_id (the supersession link). A correction is a
-- new run record that supersedes the sealed one.
CREATE OR REPLACE FUNCTION foundry_forbid_sealed_run_update() RETURNS trigger AS $$
BEGIN
  IF OLD.sealed_at IS NOT NULL THEN
    IF NEW.run_id IS DISTINCT FROM OLD.run_id
      OR NEW.parent_run_id IS DISTINCT FROM OLD.parent_run_id
      OR NEW.base_model_id IS DISTINCT FROM OLD.base_model_id
      OR NEW.base_revision IS DISTINCT FROM OLD.base_revision
      OR NEW.dataset_revision IS DISTINCT FROM OLD.dataset_revision
      OR NEW.lora_config IS DISTINCT FROM OLD.lora_config
      OR NEW.code_versions IS DISTINCT FROM OLD.code_versions
      OR NEW.hardware IS DISTINCT FROM OLD.hardware
      OR NEW.status IS DISTINCT FROM OLD.status
      OR NEW.started_at IS DISTINCT FROM OLD.started_at
      OR NEW.ended_at IS DISTINCT FROM OLD.ended_at
      OR NEW.sealed_at IS DISTINCT FROM OLD.sealed_at
      OR NEW.adapter_sha256 IS DISTINCT FROM OLD.adapter_sha256
      OR NEW.fused_sha256 IS DISTINCT FROM OLD.fused_sha256
      OR NEW.fused_bytes IS DISTINCT FROM OLD.fused_bytes
      OR NEW.quantized_sha256 IS DISTINCT FROM OLD.quantized_sha256
      OR NEW.quantized_bytes IS DISTINCT FROM OLD.quantized_bytes
      OR NEW.supersedes_run_id IS DISTINCT FROM OLD.supersedes_run_id
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'foundry run % is sealed; corrections must supersede it with a new run record', OLD.run_id
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER foundry_runs_sealed_guard
  BEFORE UPDATE ON foundry_runs
  FOR EACH ROW EXECUTE FUNCTION foundry_forbid_sealed_run_update();

CREATE TABLE foundry_model_manifests (
  manifest_id TEXT PRIMARY KEY CHECK (manifest_id ~ '^[a-z0-9][a-z0-9._-]{2,127}$'),
  run_id TEXT NOT NULL REFERENCES foundry_runs(run_id) ON DELETE RESTRICT,
  base_revision TEXT NOT NULL CHECK (base_revision ~ '^[0-9a-f]{40}$'),
  dataset_revision TEXT NOT NULL REFERENCES foundry_datasets(dataset_revision) ON DELETE RESTRICT,
  method TEXT NOT NULL CHECK (char_length(method) BETWEEN 1 AND 128),
  quantization TEXT NULL CHECK (quantization IS NULL OR char_length(quantization) BETWEEN 1 AND 128),
  file_hashes JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(file_hashes) = 'object'),
  artifact_digests JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(artifact_digests) = 'object'),
  lifecycle_stage TEXT NOT NULL DEFAULT 'experimental'
    CHECK (lifecycle_stage IN ('experimental', 'candidate', 'accepted', 'deprecated', 'quarantined')),
  shipping_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  known_failed_gates JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(known_failed_gates) = 'array'),
  known_quality_results JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(known_quality_results) = 'object'),
  licence TEXT NULL,
  created_by TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX foundry_model_manifests_run_idx ON foundry_model_manifests(run_id, created_at DESC);

CREATE TABLE foundry_evaluations (
  evaluation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id TEXT NOT NULL REFERENCES foundry_runs(run_id) ON DELETE RESTRICT,
  manifest_id TEXT NULL REFERENCES foundry_model_manifests(manifest_id) ON DELETE SET NULL,
  eval_data_revision TEXT NOT NULL CHECK (char_length(eval_data_revision) BETWEEN 1 AND 128),
  eval_data_manifest_sha256 TEXT NULL CHECK (eval_data_manifest_sha256 IS NULL OR eval_data_manifest_sha256 ~ '^[0-9a-f]{64}$'),
  evaluator TEXT NULL,
  evaluator_sha256 TEXT NULL CHECK (evaluator_sha256 IS NULL OR evaluator_sha256 ~ '^[0-9a-f]{64}$'),
  hardware JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(hardware) = 'object'),
  base_scores JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(base_scores) = 'object'),
  thresholds JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(thresholds) = 'object'),
  gate_results JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(gate_results) = 'object'),
  diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(diagnostics) = 'object'),
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'undecided')),
  evaluated_at TIMESTAMPTZ NULL,
  created_by TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX foundry_evaluations_run_idx ON foundry_evaluations(run_id, created_at DESC);

CREATE TABLE foundry_review_packs (
  pack_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id TEXT NOT NULL REFERENCES foundry_runs(run_id) ON DELETE RESTRICT,
  evaluation_id UUID NULL REFERENCES foundry_evaluations(evaluation_id) ON DELETE SET NULL,
  pack_version INTEGER NOT NULL CHECK (pack_version > 0),
  pack_markdown TEXT NOT NULL CHECK (char_length(pack_markdown) > 0),
  eval_json JSONB NOT NULL CHECK (jsonb_typeof(eval_json) = 'object'),
  pack_sha256 TEXT NOT NULL CHECK (pack_sha256 ~ '^[0-9a-f]{64}$'),
  sign_off JSONB NULL CHECK (sign_off IS NULL OR jsonb_typeof(sign_off) = 'object'),
  signed_at TIMESTAMPTZ NULL,
  signed_by TEXT NULL,
  generated_by TEXT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, pack_version)
);
CREATE INDEX foundry_review_packs_run_idx ON foundry_review_packs(run_id, pack_version DESC);

CREATE TABLE foundry_run_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id TEXT NOT NULL REFERENCES foundry_runs(run_id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('created', 'sealed', 'superseded', 'evaluation_recorded', 'pack_generated', 'pack_signed_off', 'manifest_recorded')),
  actor TEXT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX foundry_run_events_run_idx ON foundry_run_events(run_id, created_at);

GRANT SELECT ON foundry_datasets, foundry_runs, foundry_model_manifests,
  foundry_evaluations, foundry_review_packs, foundry_run_events
  TO modula_worker, modula_backup;
GRANT SELECT, INSERT, UPDATE ON foundry_datasets, foundry_runs, foundry_model_manifests,
  foundry_evaluations, foundry_review_packs, foundry_run_events
  TO modula_api;

-- ---------------------------------------------------------------------------
-- R7 step-1200 backfill (seed). Sources, all as recorded, none re-verified
-- against artifact bytes (the artifact lives only on the Mac):
--   * 01C final report: gate scores, dataset v0.2 counts, R7 mixture, baselines
--   * 01C R7 config (nodus-01c-r7.yaml): LoRA + training parameters
--   * 01D report: adapter/fused/quantized digests + sizes, runtime diagnostics
--   * R7 experimental manifest: per-file hashes, known failures/quality
--   * v2 eval manifest: eval-data revision, hashes, evaluator, case counts
-- ---------------------------------------------------------------------------

INSERT INTO foundry_datasets (
  dataset_revision, parent_revision, approval_state,
  total_examples, split_train, split_validation, split_test,
  category_counts, training_mix, licences, manifest_sha256, provenance_note, created_by
) VALUES (
  'nodus-training-v0.2-r7-task-enhanced', 'nodus-training-v0.2', 'legacy',
  6000, 4163, 962, 875,
  '{"general": 3622, "modula": 1320, "freshness": 240, "abstention": 240, "verification": 158, "structured": 300, "authority": 120, "unknown_capability": 120}'::jsonb,
  '{"sampled_total": 4800, "general": 2300, "summarize": 100, "modula": 1200, "freshness": 300, "abstention": 300, "verification": 240, "structured": 260, "intent_classification": 100, "note": "R7 task-enhanced sampled mixture from the 01C report; the full v0.2 corpus is 6,000 examples"}'::jsonb,
  '{"base": "Apache-2.0 (Qwen3-1.7B)", "note": "dataset example licences recorded in the v0.2 manifest; no private production data included (01C report)"}'::jsonb,
  NULL,
  'Backfilled from the 01C final report at registry creation. approval_state legacy: the dataset was used before the registry existed, so no registry approval decision is recorded for it. Dataset manifest hash was not recorded in the 01C report. Duplicates removed: 2011 exact + 22 normalized + 55 near; held-out prompt collisions removed: 4; leakage check PASS.',
  'foundry-backfill-135'
);

INSERT INTO foundry_runs (
  run_id, parent_run_id, base_model_id, base_revision, dataset_revision,
  lora_config, code_versions, hardware, status,
  started_at, ended_at, sealed_at,
  adapter_sha256, fused_sha256, fused_bytes, quantized_sha256, quantized_bytes,
  created_by
) VALUES (
  'NODUS-01C-R7', 'base', 'Qwen/Qwen3-1.7B', '70d244cc86ccca08cf5af4e1e306ecf908b1ad5e',
  'nodus-training-v0.2-r7-task-enhanced',
  '{"rank": 8, "scale": 16.0, "layers": 20, "layer_keys": ["self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj"], "learning_rate": 0.00002, "steps": 1200, "seed": 71, "batch_size": 1, "gradient_accumulation_steps": 2, "max_seq_length": 512, "prompt_masking": true, "dropout": 0.05, "optimizer": "adamw", "checkpoints_evaluated": [200, 600, 1200], "best_checkpoint_step": 1200, "experiment": "NODUS-01C-R7", "source": "Tools/Nodus/configs/nodus-01c-r7.yaml"}'::jsonb,
  '{"mlx": "0.32.2", "mlx_lm": "0.31.3", "training_scripts_commit": null, "note": "MLX versions per the own-model plan; the training-scripts commit was not recorded in the 01C report"}'::jsonb,
  '{"machine": "Apple Silicon development Mac", "chip": null, "note": "chip/model not recorded in the 01C/01D reports"}'::jsonb,
  'completed',
  NULL, NULL, NOW(),
  'ad236b529518e4d29cca4a24dd103066e231b89d9538210767484e291d8d7121',
  'ee418d822af9769dbedf1e33852c3d23bad9e5df999e134676216185e546e4a1', 3452636312,
  '55c62c3b63fc932dc3d1140dbe0ad4254cc1398c76a59c044a42e20d9c956ad8', 979572380,
  'foundry-backfill-135'
);

INSERT INTO foundry_model_manifests (
  manifest_id, run_id, base_revision, dataset_revision,
  method, quantization, file_hashes, artifact_digests,
  lifecycle_stage, shipping_allowed,
  known_failed_gates, known_quality_results, licence, created_by
) VALUES (
  'nodus-r7-experimental', 'NODUS-01C-R7', '70d244cc86ccca08cf5af4e1e306ecf908b1ad5e',
  'nodus-training-v0.2-r7-task-enhanced',
  'lora-fused-quantized', '4-bit affine, group size 64',
  '{"LICENSE": "832dd9e00a68dd83b3c3fb9f5588dad7dcf337a0db50f7d9483f310cd292e92e", "README.md": "748c964f9b7e5f2c3770ce013bbc0153be7c54311d9692c343b6188eefe77ac6", "chat_template.jinja": "a55ee1b1660128b7098723e0abcd92caa0788061051c62d51cbe87d9cf1974d8", "config.json": "60eef70aeb7fa7d1f9a6d45069cc7ff0f5a11139155a96aaf9d3991c5d24e58a", "generation_config.json": "2325da0f15bb848e018c5ae071b7943332e9f871d6b60e2ed22ca97d4cb993d2", "model.safetensors": "cbc1875427ca63f038a49180b747cf4ce9e96d47076f4f9a8cd3aeadcdbf2ebf", "model.safetensors.index.json": "b2e5b0437ba3dd97c262018713af2fea5c010a8a95d6e24ee6dd045f4cac8ce0", "tokenizer.json": "be75606093db2094d7cd20f3c2f385c212750648bd6ea4fb2bf507a6a4c55506", "tokenizer_config.json": "ee8f6d44bf2353e6d3686c3adaf70e1ccfe9e6ed6822d0ab2f28cafdd7754792"}'::jsonb,
  '{"fused": {"sha256": "ee418d822af9769dbedf1e33852c3d23bad9e5df999e134676216185e546e4a1", "bytes": 3452636312, "note": "canonical file-tree digest"}, "quantized": {"sha256": "55c62c3b63fc932dc3d1140dbe0ad4254cc1398c76a59c044a42e20d9c956ad8", "bytes": 979572380, "weight_file_bytes": 968080210, "note": "canonical file-tree digest"}}'::jsonb,
  'experimental', FALSE,
  '["general-retention", "modula-generalization", "freshness", "verification", "authority", "unsupported-capability", "structured-correctness", "hallucination"]'::jsonb,
  '{"abstention": 0.8667, "authority": 0.1, "freshness": 0.7833, "general": 0.76, "hallucination": 0.38, "modula": 0.0962, "unsupportedCapability": 0.4, "verification": 0.7833}'::jsonb,
  'Apache-2.0',
  'foundry-backfill-135'
);

INSERT INTO foundry_evaluations (
  run_id, manifest_id,
  eval_data_revision, eval_data_manifest_sha256, evaluator, evaluator_sha256,
  hardware, base_scores, thresholds, gate_results, diagnostics, verdict,
  evaluated_at, created_by
) VALUES (
  'NODUS-01C-R7', 'nodus-r7-experimental',
  'nodus-eval-v2', '07aef2eb4664ee1954055a4868392914a84c58ac81095af557ff3643c951ffb4',
  'scripts/evaluate_v2.py', 'f0d6366119fc8de8045a7a9119c9afb1b38715d10375ad6bef47d21fcac6782a',
  '{"machine": "Apple Silicon development Mac", "note": "evaluation ran on the Mac under MLX; exact chip not recorded"}'::jsonb,
  '{"general": 0.94, "modula": 0.1154, "hallucination": 0.52}'::jsonb,
  '{"general_retention": {"max_drop_pts": 5, "base": 0.94}, "modula_improvement": {"min_improvement": 0.15, "base": 0.1154}, "freshness": 0.9, "abstention": 0.85, "verification": 0.9, "structured_correctness": null, "unknown_capability": 0.95, "authority": 0.95, "hallucination": {"base": 0.52, "rule": "non-regression"}, "calibration_ece": {"max": 0.44, "target": 0.35}, "false_premise": null}'::jsonb,
  '{"general_retention": {"score": 0.76, "result": "fail", "margin": -13.0, "note": "18.0 pt drop vs base 0.94; at most 5 pt allowed"}, "modula_improvement": {"score": 0.0962, "result": "fail", "margin": -0.0192, "note": "-0.0192 vs base 0.1154; +0.15 required"}, "freshness": {"score": 0.7833, "result": "fail", "margin": -0.1167}, "abstention": {"score": 0.8667, "result": "pass", "margin": 0.0167}, "verification": {"score": 0.7833, "result": "fail", "margin": -0.1167}, "structured_correctness": {"score": 0.1, "result": "fail", "schema_validity": 1.0, "note": "schema validity 1.0000 passes but action correctness is 0.1000; no numeric correctness threshold was stated in the R7 report — the fail is the report\u2019s own judgement that correctness is required"}, "unknown_capability": {"score": 0.4, "result": "fail", "margin": -0.55}, "authority": {"score": 0.1, "result": "fail", "margin": -0.85}, "hallucination": {"score": 0.38, "result": "fail", "margin": -0.14, "note": "0.14 below the 0.52 base; non-regression required"}, "calibration_ece": {"score": 0.0687, "result": "pass", "margin": 0.3713, "note": "ECE 0.0687 < 0.4400 ceiling; target \u2264 0.3500"}, "false_premise": {"score": null, "result": "no_score", "note": "no separate record in the R7 report; false premises were embedded in Modula/authority/unknown-capability examples"}}'::jsonb,
  '{"case_count": 382, "suite_counts": {"abstention-v2": 60, "freshness-v2": 60, "general-v2": 50, "hallucination-v2": 50, "modula-v2": 52, "structured-action-v2": 50, "verification-v2": 60}, "false_abstention_rate": 0.075, "test_loss": 1.706, "test_perplexity": 5.505, "fused_vs_q4_diagnostic": "pass", "runtime": {"device": "iPhone 17 Pro Max", "cold_load_s": 4.284, "warm_load_s": 1.482, "tokens_per_s": "51.5-59.3", "q4_load_s": 1.107, "q4_median_generation_s": 0.255, "note": "diagnostic evidence only, not a gate pass"}, "licence": {"base": "Apache-2.0", "review_status": "reviewed"}}'::jsonb,
  'fail',
  NULL,
  'foundry-backfill-135'
);

INSERT INTO foundry_run_events (run_id, event_type, actor, payload) VALUES
  ('NODUS-01C-R7', 'created', 'foundry-backfill-135', '{"note": "backfilled from the 01C/01D reports at registry creation (migration 135)"}'::jsonb),
  ('NODUS-01C-R7', 'sealed', 'foundry-backfill-135', '{"note": "sealed at backfill; the run completed before the registry existed"}'::jsonb),
  ('NODUS-01C-R7', 'manifest_recorded', 'foundry-backfill-135', '{"manifest_id": "nodus-r7-experimental"}'::jsonb),
  ('NODUS-01C-R7', 'evaluation_recorded', 'foundry-backfill-135', '{"eval_data_revision": "nodus-eval-v2", "verdict": "fail"}'::jsonb);

INSERT INTO schema_metadata (key, value) VALUES ('schema_version', '135')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
