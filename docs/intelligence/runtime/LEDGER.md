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

**Erasure-aware design is required work.** The Ledger must not silently rewrite
history, but user sovereignty requires deletion or erasure of private content
where applicable. Simple immutability is not sufficient: tombstones, retention
rules, redaction and possibly cryptographic erasure must let accountability for
the fact and authority of an action survive erasure of its private content.
See [../INTELLIGENCE_CONSTITUTION.md](../INTELLIGENCE_CONSTITUTION.md).
