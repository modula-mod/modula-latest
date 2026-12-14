# 10 — Replication reconciliation and repair (GF-D07-01, first slice)

Status: decision core implemented and tested
(`packages/greenfield-federation/src/reconciliation.ts`); **no transport,
no tables, no peers**. D01 required "tombstones and reconciliation"
(04-transport.md) without defining them. This document defines the
semantics a receiver uses after a partition, an outage, or a delivery
dead-letter, when it compares its durable state for an aggregate with
the origin's advertised head.

## Inputs (verified before planning)

The planner consumes only evidence that already passed D03 envelope
verification, D05 payload binding, and D06 trust checks:

- local observations per aggregate: sequence, event id, envelope digest,
  payload digest when bound, and state (`applied` / `held` / `received`,
  the D05 inbox states);
- the remote head: origin node, authority epoch, head sequence, head
  digest when carried, tombstone sequence when final.

An unsigned or untrusted head advertisement is not input. The signed
head/cursor exchange itself is later D07 work and needs M2's production
migration plus a real peer; this slice deliberately does not invent a
wire format ahead of that.

## Semantics

1. **Authority first.** Older epoch: stale, re-fetch authority, never
   repair from a fenced writer. Newer epoch: authority moved; a verified
   handoff (D09) must be applied before any repair — a bigger number is
   not proof. Same epoch, different origin: conflict, because an epoch
   has one authoritative writer per aggregate.
2. **Forks quarantine.** One sequence with two events/digests/payload
   digests, or one event at two sequences, quarantines the aggregate.
   No last-write-wins, no clock tiebreak: a forked signed history is an
   operator/handoff decision, and application for that aggregate stops
   while other aggregates continue.
3. **Applied is contiguous and final.** Applied state is a prefix from
   1; an applied sequence beyond a gap is corruption. A remote head
   below applied history, or local sequences beyond the advertised
   head, is a head regression — applied history is never un-applied on
   a peer claim. A disagreeing head digest is a fork.
4. **Tombstones are final.** The tombstone sequence is the last sequence
   of the aggregate. Local or remote sequences after it are conflicts.
   A tombstone beyond the advertised head is a self-contradictory
   advertisement — a final aggregate's head is its tombstone — and is
   rejected as invalid input; repair never reaches for sequences the
   head does not advertise. When head and tombstone agree, repair still
   fills gaps up to and including the tombstone, so a receiver learns
   the deletion in order rather than by skipping.
5. **Repair is exact and bounded — including the planning itself.**
   Otherwise the plan is the missing sequences up to the head, as
   ranges, at most 500 sequences per request by default (hard cap
   5000), with truncation stated. The missing count and ranges are
   computed arithmetically from the sorted observations, never by
   enumerating sequences up to the head, so planning time and memory
   depend only on the observations supplied and the repair bound: a
   faulty or hostile head near `Number.MAX_SAFE_INTEGER` plans as fast
   as a head of 5. Held envelopes are never re-requested; when nothing
   is missing, held work drains in order (D03/D05 inbox behaviour).
   Batch planning yields exactly one plan per aggregate; an aggregate
   supplied more than once is rejected as invalid rather than planned
   twice or resolved by input order, while other aggregates plan
   normally.

## What this does not do

- No production migration, tables, routes, worker, peers or flags.
- No account migration, handoff, or authority change (D09/M6).
- No widening of the D03 eligibility allowlist; private/system payloads
  stay off public federation channels.
- No claim that federation runs in production: D03–D06 remain proofs on
  disposable databases until M1/M2 and a real second node exist.

## Acceptance (this slice)

Pure tests in `services/greenfield-api/tests/gf-d07-reconciliation.test.ts`
run in the blanket API suite: in-sync, exact ranges, bounded repair,
held drain, duplicate collapse, sequence/payload/event forks, applied
gap, origin and head-digest mismatch, head regression, epoch gating,
tombstone finality and tombstone-beyond-head rejection, invalid input,
deterministic batch planning with duplicate-aggregate rejection, and
huge-head (`Number.MAX_SAFE_INTEGER`) planning that stays fast and
bounded.
