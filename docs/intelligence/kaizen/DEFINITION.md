# Kaizen — definition

**Status labels used on this page:** Historical intent · Current implementation · Future work
**Question:** How can we improve?

## Historical intent

Kaizen is continuous, measurable and controlled improvement: the improvement
engine that later evaluates friction and proposes better behaviour. In the
capability lifecycle, Kaizen is the step where performance is measured and
potential improvements are proposed for further verification — proposed, not
applied by the measuring.

## Current implementation

The Nodus Kaizen server loop (NODUS-KAIZEN-01, migration 104,
`services/greenfield-api/src/intelligence/kaizen/`, design note
`docs/nodus/KAIZEN.md`). Its rule, in its own words: Nodus proposes, the user
approves; the model never rewrites its own brain.

Hard lines, enforced in the migration and the service:

- No autonomous retraining. A dataset candidate's only status in v1 is
  `pending_review`; no training, evaluation or promotion path exists.
- No autonomous code, policy or prompt changes. The only prompt-adjacent
  effect is a bounded, user-approved persona-guidance string.
- Local-first privacy. Three consent switches (`friction_sharing`,
  `server_memory_sync`, `dataset_sharing`) default off; an absent settings row
  means all off. The server stores no raw prompt or answer text.
- Kaizen never writes the mission Ledger. It keeps its own append-only audit
  table (`nodus_kaizen_proposal_events`).

Detail: [LOOP.md](LOOP.md).

## Future work

Kaizen beyond Nodus: mission-outcome evaluation across the governed runtime,
Circuit and capability improvement proposals, and measured product friction —
each entering as proposals for AKI verification, Governor authorisation and
human approval. The consent and no-autonomous-change lines are not v1
limitations to outgrow; they are the design.
