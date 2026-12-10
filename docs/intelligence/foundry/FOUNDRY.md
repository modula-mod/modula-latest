# Foundry

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

The Foundry is the model-development factory: data preparation, training,
evaluation and promotion. Its governing rule was set before any of it existed
and still governs: **Foundry does not train models until provenance, review
packs and evaluation gates exist.**

## Current implementation

Stage 0 only: the provenance registry, review packs and evaluation gates
(migration 135, `services/greenfield-api/src/intelligence/foundry/`,
`docs/nodus/FOUNDRY.md`). Nothing in the registry trains a model.

- Tables: `foundry_datasets`, `foundry_runs`, `foundry_model_manifests`,
  `foundry_evaluations`, `foundry_review_packs`, `foundry_run_events`. Model
  bytes never live in the database or the repository — only metadata, hashes
  and evaluation evidence; payloads carrying weight bytes are rejected.
- Runs are sealed at the end and never edited after sealing, enforced by a
  database trigger; a correction is a new run that supersedes the old one.
  Run events are an append-only audit trail.
- Manifest lifecycle stages: `experimental`, `candidate`, `accepted`,
  `deprecated`, `quarantined`. That `quarantined` is a Foundry stage, not an
  AKI verdict.
- Frozen promotion gates in `foundry/gates.ts` (`FOUNDRY_GATE_IDS`,
  `FOUNDRY_THRESHOLDS`): general retention, Modula improvement, freshness,
  abstention, verification, structured correctness, unknown capability,
  authority, hallucination, calibration and false premise. Two thresholds are
  deliberately null decisions for Andrei; an evaluation with any undecided
  gate can never verdict `pass`.
- All routes are admin-gated under `/v1/admin/intelligence/nodus/foundry/...`:
  datasets, runs, seal, manifests, evaluations, review-pack generation and
  sign-off.

## Future work

Any actual training pipeline, and promotion of a candidate that passes every
gate with human sign-off. The gates exist so that a model can fail them; a
Foundry whose gates always pass would be decoration. Threshold decisions are
recorded in [../OPEN_DECISIONS.md](../OPEN_DECISIONS.md).
