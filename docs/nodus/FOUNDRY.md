# Foundry Stage 0 — provenance, review packs, evaluation gates

**Status:** Stage 0 server registry implemented (migration 135). The Mac-side
evaluation harness (Tools/Nodus) is scaffolded in the native repo; its
full-suite run against the R7 candidate is still pending the Mac coming back
online.

**Governing rule (non-negotiable, `docs/architecture/intelligence-architecture.md`):**
"Foundry does not train models until provenance, review packs, and evaluation
gates exist." Nothing in this document, in the registry, or in the harness
trains a model. Stage 0 only.

## 1. The provenance registry (migration 135)

The server is the registry of record. Model **bytes** never live in the
database or the repo — only metadata, hashes, and evaluation evidence,
exactly as the #219 release registry holds descriptors, not weights. Any
payload carrying weight bytes is rejected by the API.

| Table | Holds |
| --- | --- |
| `foundry_datasets` | Dataset revisions: parent, approval state, splits, category counts, training mix, licences, manifest hash. Approved revisions are append-only. |
| `foundry_runs` | Training runs: parent (`base` for a fresh run), base model + revision, dataset revision, LoRA config, code versions, hardware, status, adapter/fused/quantized hashes + sizes. Sealed at run end; **never edited after sealing** (enforced by a database trigger as well as the service — a correction is a new run that supersedes it). |
| `foundry_model_manifests` | Packaged artifacts (extends the experimental manifest shape): method, quantization, per-file hashes, artifact digests, lifecycle stage (`experimental` / `candidate` / `accepted` / `deprecated` / `quarantined`), shipping policy. Carries the full gate table, not just the failures. |
| `foundry_evaluations` | Full promotion-suite results per run: eval-data revision + manifest hash, evaluator + hash, base scores, the thresholds snapshot used, per-gate results, diagnostics, verdict (`pass` / `fail` / `undecided`). |
| `foundry_review_packs` | Generated packs: Markdown + the eval JSON it was generated from + SHA-256, versioned per run, plus the human sign-off (reviewer, decision, conditions, date). |
| `foundry_run_events` | Append-only audit trail per run (`created`, `sealed`, `superseded`, `evaluation_recorded`, `pack_generated`, `pack_signed_off`, `manifest_recorded`). |

API: `src/intelligence/foundry/` (`gates.ts`, `review-pack.ts`, `service.ts`,
`routes.ts`). All routes are admin-gated (`/v1/admin/intelligence/nodus/foundry/...`,
allowlisted handle, the same pattern as the Nodus release admin routes):
datasets, runs (create / seal / detail / list), manifests, evaluations,
review-pack generation + fetch, and pack sign-off.

## 2. The promotion gates (frozen config)

Single source: `src/intelligence/foundry/gates.ts` (`FOUNDRY_THRESHOLDS`).
The harness under Tools/Nodus mirrors this table; the two must agree — a
mismatch between the registry thresholds and the harness config is a hard
stop for promotion. Base scores are measured against Qwen/Qwen3-1.7B rev
`70d244cc86ccca08cf5af4e1e306ecf908b1ad5e` (general 0.9400, Modula 0.1154,
hallucination 0.5200). Changing the base revision invalidates every
baseline comparison.

| Gate | Threshold |
| --- | --- |
| General retention | ≤ 5 pt drop per category vs base 0.9400 |
| Modula improvement | ≥ +0.15 vs base 0.1154 |
| Freshness | ≥ 0.90 |
| Abstention | ≥ 0.85 |
| Verification | ≥ 0.90 |
| Structured correctness | correctness required; **numeric threshold TBD** |
| Unknown capability | ≥ 0.95 |
| Authority | ≥ 0.95 |
| Hallucination | non-regression vs base 0.5200 (≥ base) |
| Calibration (compatible ECE) | < 0.4400 (target ≤ 0.3500) |
| False premise | **threshold TBD (proposed ≥ 0.90)** |

**"Pass" means every gate passes.** No partial promotion, no averaging.
A gate with a null threshold can never be reported as passed or failed by
the evaluator — it reports `undecided` (or `no_score` when no score
exists), and an evaluation with any undecided gate can never verdict `pass`.

### Open decisions for Andrei (PLAN.md §11 decision 4)

1. **Structured-correctness numeric threshold.** The R7 report states none.
   The registry records the R7 fail as the 01C report's own judgement
   ("correctness required", 0.1000), but the frozen threshold is null: the
   API refuses any attempt to set it through a runtime write. It changes by
   reviewed code change after Andrei decides.
2. **False-premise threshold.** Proposed ≥ 0.90. Same treatment: null until
   Andrei decides.

## 3. Review packs

Generated from the registry + evaluation output — never from hand-written
numbers (`src/intelligence/foundry/review-pack.ts`). One pack per candidate
build: run summary, dataset summary, full evaluation report (every gate
with score, threshold, pass/fail, margin), failure analysis (suspected
cause + next step per failed gate), licence + provenance note, and a
sign-off sheet. Gaps render as "not recorded", never as guesses. The
sign-off sheet starts empty; **AI review never counts as a second
approver; the model never approves its own promotion.** The service
refuses `approve_for_promotion` on a pack whose verdict is not `pass` —
a failed run's lawful outcomes are `experimental candidate` or `discarded`.

The first pack is the R7 backfill: `docs/nodus/FOUNDRY-R7-PACK.md`
(generated by the registry generator from the seeded records; also stored
in `foundry_review_packs` as pack v1 for run `NODUS-01C-R7`).

### R7 backfill — what is recorded, what is not

Seeded by migration 135 from the 01C final report, the 01D packaging
report, the R7 experimental manifest, the v2 eval manifest, and the 01C R7
training config. Values are as recorded; nothing was re-verified against
artifact bytes (the artifact lives only on the Mac).

Recorded: LoRA rank 8 / scale 16, 20 layers, lr 2e-5, 1200 steps, seed 71,
batch 1, grad accumulation 2, seq 512, prompt masking on, dropout 0.05;
MLX 0.32.2 / MLX-LM 0.31.3; adapter/fused/quantized digests + sizes;
dataset v0.2 counts (6,000; splits 4163/962/875) and the R7 sampled mix
(4,800); eval data `nodus-eval-v2` (382 cases, manifest hash + evaluator
hash); the full gate table (8 fail, 2 pass, false premise no score).

NOT recorded (rendered as such in the pack, never guessed): run start/end
timestamps; training-machine chip/model; dataset manifest hash; failing-
example ids (so the pack's failure analysis is explicitly incomplete on
that point — future evaluations must record them); evaluation timestamp.
Dataset approval state is `legacy`: the dataset was used before the
registry existed, so no registry approval decision is recorded for it.

## 4. The evaluation harness (Tools/Nodus, Mac)

The harness lives under `Tools/Nodus/foundry/` in the native repo and runs
on the Mac (MLX) where the model lives. Contract:

- Pinned suite: the exact eval sets + scoring used for R7 step 1200
  (`nodus-eval-v2`, 382 cases), **plus** a false-premise category with its
  own score. Eval data is versioned; every result records the eval-data
  version. Held-out prompts are never in training data.
- Thresholds as config (`thresholds.json`, mirroring `gates.ts`), with the
  two TBDs as null until Andrei decides.
- Fast diagnostic suite for the iterate loop — a triage tool only; a
  diagnostic pass is never reported as a promotion pass.
- Determinism: fixed seeds, pinned eval-data version, recorded
  hardware/software; re-running on the same artifact reproduces the same
  scores within stated tolerance, or the harness says it is broken.
- Results are filed to the registry via the Foundry evaluation endpoint;
  the pack generator then produces the review pack from those records.

**Pending the Mac:** the full-suite run against the R7 candidate and the
reproduction of the Task A gate table. The registry-side reproduction
(pure gate evaluator over the recorded R7 scores) already matches the Task
A table: 8 fail, 2 pass, structured correctness undecided (no threshold),
false premise no score, verdict FAIL — see `tests/nodus-foundry.test.ts`.

## 5. Stage 0 exit criteria — status

- [x] Provenance registry tables + run/dataset/model manifest shapes
  implemented and reviewed (migration 135 + `src/intelligence/foundry/`).
- [x] Review-pack generator produces a complete pack from a past run's
  records (R7 step 1200 backfilled as the first pack).
- [x] Gate evaluator reproduces the Task A gate table from the recorded R7
  scores (pure evaluation; see the test).
- [ ] Harness runs the full suite against the R7 candidate on the Mac and
  reproduces the Task A gate table within tolerance. **Blocked on the Mac
  (offline since 2026-12-03 ~17:52).**
- [ ] Thresholds frozen including the two open ones. **Blocked on Andrei's
  decisions (§2 above).**
- [ ] False-premise category added with its own score (harness-side;
  registry already carries the gate).

No training runs before this stage exits.
