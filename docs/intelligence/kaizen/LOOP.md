# Kaizen — the loop

**Status labels used on this page:** Current implementation · Future work

## Current implementation

```text
capture → classify → investigate → propose → approve/reject → apply
```

Verified against migration 104, `services/greenfield-api/src/intelligence/kaizen/`
(`classify.ts`, `service.ts`, `routes.ts`) and `docs/nodus/KAIZEN.md`:

- **Capture** — opt-in friction events only (`wrong_answer`, `correction`,
  `repeated_question`, `abstention`, `rating`, `guidance_request`), carrying
  kinds, hashes, counts and only user-approved short texts. Routes:
  `GET`/`PUT /v1/intelligence/nodus/kaizen/settings`,
  `POST /v1/intelligence/nodus/kaizen/friction`.
- **Classify** — a deterministic pure function. No model call, no network;
  proposal summaries are deterministic templates, never model-generated.
- **Investigate** — deterministic grouping by signal key plus complete
  evidence (event ids, occurrence counts, linked mission ids, ineligibility
  reasons). No autonomous investigation.
- **Propose** — proposals are stored `pending`, one open proposal per account
  and signal key. Kinds: `memory_add`, `memory_correct`, `persona_guidance`,
  `retrieval_tuning`, `dataset_candidate`.
- **Approve / reject** — the user decides
  (`POST .../proposals/:proposalId/approve` and `/reject`). Approval applies
  the change in the same transaction; a failed apply leaves the proposal
  pending.
- **Apply** — the only place server state changes, and only in bounded forms:
  a server-mirror memory row, one active versioned persona-guidance string
  (at most 400 characters), one bounded named retrieval hint, or a hash-only
  dataset filing that stays `pending_review`.

Proposal transitions are guarded in PostgreSQL, and
`nodus_kaizen_proposal_events` is append-only by trigger. Applied state and
dataset candidates are readable at `/v1/intelligence/nodus/kaizen/applied` and
`.../dataset-candidates`.

## Future work

Native capture and proposals interfaces live outside this repository. Wider
Kaizen — governed-mission friction, Circuit improvement, capability quality —
must reuse this shape: consent first, deterministic or verifiable
classification, proposals with evidence, human decision, bounded application,
append-only audit. A loop that skips the human is not Kaizen in Modula's sense.
