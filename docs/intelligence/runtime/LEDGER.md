# Ledger

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work

## Historical intent

The Ledger is accountability, evidence and decision history: the black-box
recorder that lets a person ask what the intelligence did, why, on whose
authority, and with what result — and get an answer from records, not from a
model's recollection.

## Current implementation

- `intelligence_ledger_events` (migration 056) is append-only: a PostgreSQL
  trigger raises `intelligence ledger is append-only` on update or delete.
- `IntelligenceLedgerEvent` (`packages/intelligence-contracts/src/domain.ts`)
  carries schema version `1.0.0`, type, timestamp, actor
  (`user | gaia | aki | governor | command | runtime | system`), mission,
  correlation, owner and workspace, and linked proposal, AKI decision,
  Governor decision, approval, execution and artefact identifiers.
- Event types cover the whole mission: creation, planning, plan and proposal,
  AKI verification and decision, Governor authorisation, approval requested /
  approved / rejected / expired, execution started / completed / failed /
  blocked, artefact created, and mission completed / failed / cancelled /
  blocked.
- Approval rows keep current state while approval events remain separate
  immutable facts. Ledger payload keys matching secrets, credentials, tokens,
  passwords or API keys are redacted before persistence; metrics use structural
  counters, status and duration only, never objective text or record content
  as labels.
- Read access is owner-scoped: `GET /v1/intelligence/missions/:missionId/ledger`,
  with opt-in pagination and ordering.

Honest limit: this is the governed-mission Ledger, not a complete history of
every intelligence surface. Kaizen keeps its own append-only proposal events
(migration 104) and Foundry its own run events (migration 135), deliberately.

## Future work

Replay, cross-surface accountability views, and Ledger-fed Kaizen and Atlas
work. Rules that travel: append-only means append-only, redaction before
persistence, owner-scoped reads, and no retrospective editing to make a
decision look better than it was. Corrections are new events.

**Physical erasure is still required design work.** V1 tombstones (below) are
logical redaction; retention rules, physical or cryptographic erasure,
backup interaction and legal-hold rules remain undecided. See
[../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).

## Tombstones and read redaction, implemented in this change

*Implemented in this change, not deployed by it* (migration 179,
`MODULA_INTELLIGENCE_LEDGER_PRIVACY_ENABLED` default off). The owner of a
terminal mission can record one tombstone
(`POST /v1/intelligence/missions/:missionId/erasure`, idempotent;
`GET .../erasure` for status). Scope is `mission_payloads` and reason is
`user_erasure`; neither is client-set. The schema also names a `retention`
reason, but **no sweep runs and no retention period exists** — retention
periods are a legal and founder decision.

The append-only trigger and grants are untouched and no history is rewritten.
When a tombstone exists, every API read path for that mission — mission lists
and pages, detail, Ledger and Ledger page, decisions, approvals, evidence,
the cross-mission approvals queue, and the idempotent cancel and execute
paths — serves accountability without private content: event identity, type,
timestamps, actor, correlation and linked decision, approval and execution
identifiers with `payload: {redacted: true, reason}`; verdicts, risks, tiers,
checks and reason codes; evidence kinds and hashes, not notes, source
identifiers or URIs. Objective, plan and step text, proposal input, approval
reason, execution result and artefact metadata stop being served. Read
redaction is never behind the flag: turning the feature off must not un-redact
an existing tombstone. Separate records a mission merely cites — a persistent
objective, a Circuit, a claim — are not mission payloads and keep their own
lifecycles.

Honest limit, in these words: **the stored rows remain, access-controlled and
append-only; physical erasure is required design work.** V1 is not deletion,
not cryptographic erasure, and says nothing about backups or legal hold. If
physical erasure is wanted, it needs its own design with the trigger, grants,
backups and audit proof considered together.
