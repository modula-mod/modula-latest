# Kaizen for Nodus — self-evolving Nodus (server side)

**Status:** NODUS-KAIZEN-01, migration 104. **Rule:** Nodus proposes, the
user approves. The model never rewrites its own brain.
**Design report:** `~/workspace/nodus-kaizen/PLAN.md` (outside the repo).

Kaizen is the improvement engine in
`docs/architecture/intelligence-architecture.md` ("Kaizen later evaluates
friction") and `docs/architecture/intelligence.md` ("retained for later
Kaizen capture/classify/investigate/propose workflows"). Until this build it
had zero server code. This build gives it a server side; the native side
(capture UI, proposals UI, applied-state pull) waits for the Mac.

## The loop

```
capture → classify → investigate → propose → approve/reject → apply
```

- **Capture** — the device sends friction events, opt-in only
  (`settings.frictionSharing`, default off). Events carry kinds, hashes,
  counts, and only user-approved short texts. No raw prompt/answer text is
  ever sent or stored.
- **Classify** — a deterministic pure function
  (`src/intelligence/kaizen/classify.ts`). No model call, no network.
  Proposal summaries are deterministic templates, never model-generated.
- **Investigate** — deterministic grouping by `signalKey` plus complete
  evidence (friction event IDs, occurrence counts, linked mission IDs,
  ineligibility reasons). No autonomous investigation.
- **Propose** — proposals are stored `pending`. One open proposal per
  (account, signal key); repeat friction is absorbed (`occurrenceCount++`).
- **Approve / reject** — the user decides. Approval applies the change in
  the same transaction (memory row / persona activation / tuning activation /
  hash-only dataset filing). A failed apply leaves the proposal pending.
- **Apply** — the only place server state changes.

## What evolves (only via an approved proposal)

| Proposal kind | Effect when approved |
|---|---|
| `memory_add` | Server-mirror memory row (kind/scope/text 8–200 chars). The device pulls it and imports it into `NodusMemoryStore`; it then participates in `retrieve()`. |
| `memory_correct` | Replaces an active server-mirror memory; the old wording is kept as superseded. |
| `persona_guidance` | One active ≤400-char guidance string per account (versioned). The device passes it as the per-conversation persona string (existing `setChatFlags` path). It never rewrites the base system prompt. |
| `retrieval_tuning` | One bounded, named hint: `memory_top_k` (6–10, native default 5), `prefer_global_memory` (bool), `freshness_weight` (0–1). Proposed only after a measured pattern: every 3rd abstention in 7 days. Reversible. |
| `dataset_candidate` | Hash-only filing (`pending_review`). No text stored. No training, evaluation, or promotion path exists in this PR. |

## Hard lines

- **No autonomous retraining.** Foundry does not train until provenance,
  review, and evaluation gates exist. A dataset candidate's only status in
  v1 is `pending_review`.
- **No autonomous code / policy / prompt changes** (GAI-01 rule).
- **Local-first privacy.** Three consent switches, all default off:
  `frictionSharing` (may the device send friction), `serverMemorySync`
  (may approved memory/persona text be mirrored on the server — with sync
  off, approvals still work but apply on-device only and the server keeps
  hashes + audit only), `datasetSharing` (master switch for training
  review; each filing still needs per-item `shareForTraining` and an
  eligible privacy class). Personal/private corrections are never eligible
  for dataset filing, mirroring the on-device learning pipeline.
- **The GAI-01 Ledger is never written to by Kaizen.** Ledger events are
  mission-scoped; Kaizen keeps its own append-only audit table
  (`nodus_kaizen_proposal_events`). A `missionId` on a friction event is a
  correlation link only, validated as owned and real.

## Classification rules (deterministic)

| Friction | Proposal |
|---|---|
| `correction` + approved `correctedText` | `memory_add` (`memory_correct` when `correctsMemoryId` names an active memory). |
| `correction` + `shareForTraining` + `privacyClass` in (`public_data`, `internal_non_secret`) + `datasetSharing` on | Also `dataset_candidate`. Other classes → ineligible, reason recorded on the memory proposal. |
| `guidance_request` + approved `text` | `persona_guidance`. |
| `abstention` | Counted. On every 3rd in a trailing 7 days with no open tuning proposal: `retrieval_tuning` — `memory_top_k` +1 (cap 10), then `prefer_global_memory: true`. At both caps, no proposal. |
| `repeated_question` + approved `candidateText` | `memory_add`. Without approved text: counted only — the server will not invent a memory from a hash. |
| `wrong_answer` / `rating` without correction text | Stored + counted; no proposal. A later correction with the same `interactionId`/`questionHash` links them into its evidence. |
| `rating: good` | Stored only. |

## Endpoints

All under `/v1/intelligence/nodus/kaizen`, Bearer session auth, shared
success/failure envelope. `409 CONFLICT` when friction sharing is off.

| Method | Path | Purpose |
|---|---|---|
| GET | `/settings` | Consent settings (absent = all off). |
| PUT | `/settings` | Set `frictionSharing`, `serverMemorySync`, `datasetSharing`. |
| POST | `/friction` | Submit a batch (≤25 events). Returns created events + created/updated proposals. |
| GET | `/proposals` | List (`status`, `limit` ≤100, `offset`). |
| GET | `/proposals/:proposalId` | Detail incl. evidence. |
| POST | `/proposals/:proposalId/approve` | Approve + apply in one transaction. Returns proposal + `appliedEffect`. |
| POST | `/proposals/:proposalId/reject` | Reject (optional `reason` ≤500). |
| GET | `/applied` | **Device pull:** active persona guidance, active memories, active tuning, counts. |
| GET | `/dataset-candidates` | Filed candidates (`pending_review` only). |

## The Nodus learning contract (native side waits for the Mac)

**Device sends** (`POST /friction`, only when `frictionSharing` is true;
the server enforces the switch anyway). Per event:

```json
{
  "kind": "correction",
  "occurredAt": "2026-11-28T18:00:00.000Z",
  "interactionId": "11111111-1111-4111-8111-111111111111",
  "questionHash": "<sha256 of lowercased trimmed question>",
  "confidenceBand": "low",
  "rating": "wrong",
  "missionId": null,
  "detail": {
    "correctedText": "My birthday is 3 May.",
    "kind": "personReference",
    "scope": "global",
    "correctsMemoryId": null,
    "conversationId": null,
    "shareForTraining": false,
    "privacyClass": "personal",
    "note": null,
    "originalAnswerHash": null,
    "verifiedAnswerHash": null,
    "sourceVerificationId": null
  }
}
```

Rules: `questionHash` is a SHA-256, never the question. `detail` is a
closed shape — unknown fields are rejected in code. `correctedText` /
`candidateText` are 8–200 chars; guidance `text` is 1–400 chars;
conversation scope requires `conversationId`. Ratings use the NODUS-01D
enum (`good` / `wrong` / `unsure` / `outdated` / `hallucinated`). The
device never sends prompt or answer text, unapproved memory text,
verification evidence, or unshared dataset candidates.

**Device receives** (`GET /applied`):

```json
{
  "personaGuidance": {"text": "Always answer briefly.", "version": 1, "proposalId": "..."},
  "memories": [{"id": "...", "kind": "preference", "scope": "global", "text": "...", "conversationId": null, "proposalId": "..."}],
  "tuning": {"memoryTopK": 6, "preferGlobalMemory": false, "freshnessWeight": null},
  "counts": {"pendingProposals": 2, "activeMemories": 5}
}
```

The device applies it as: persona text → the per-conversation persona
string (existing `setChatFlags` path, 400-char cap — no new native API);
memories → imported into `NodusMemoryStore` with a server-kaizen source,
participating in `retrieve()` like any item; tuning → retrieval hints.
Pull at conversation start (and after an approval, when returning to Nodus).

**What stays on-device:** all raw history, ratings, verification missions
and reconciliations, learning candidates and dataset revisions
(`NodusVerificationStore` / `NodusLearningPipeline`, unchanged), memory
text not approved for sync, verification evidence. Local memory remains
the source of truth; the server mirror is backup/sync only. A local delete
wins locally; tombstone sync for server-mirror deletes is not in v1.

**Honesty rules for the future UI:** the proposals screen shows the exact
change before the user decides; nothing is ever shown as "learned" until
the server returns `applied`; an applied memory shows its source proposal;
dataset candidates are shown as "filed for review — not training", never
as "training Nodus".

## Cloud default

The v1 classifier makes no model call, so no provider default is needed
here. If a future Kaizen step drafts proposal copy with a model, the
default order is Anthropic → Gemini → OpenAI (adapters in PR #218),
behind local-first, never as a silent fallback, and never for approval
decisions. Kaizen stays provider-neutral; this build does not depend on
PR #218.
