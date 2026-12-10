# AGI Governor — definition

**Status labels used on this page:** Historical intent · Current implementation · Future work
**Question:** What should we do, and are we authorised?

## Historical intent

The AGI Governor is a persistent cognitive governance and orchestration
system responsible for managing intelligence objectives, autonomy,
authorisation, evolution and controlled self-improvement.

In Modula, **AGI does not automatically imply that human-level Artificial
General Intelligence has been achieved.** The AGI Governor is an architecture
intended to govern increasingly capable intelligence. Any document, interface
or claim that presents Modula's AGI as achieved human-level AGI is wrong and
must be corrected.

Responsibilities: mission management, orchestration, authorisation, autonomy
management, policy lifecycle, self-evaluation, controlled evolution, human
oversight, auditability, knowledge promotion, identity continuity, and
lifecycle management of intelligence versions, deployment and rollback.

Hard prohibitions, part of the definition itself. The Governor must never:

- autonomously override an AKI rejection;
- escalate its own permissions;
- conceal actions from the governance system.

## Current implementation

Governor v0 (`packages/intelligence-governance/src/governor.ts`) does one of
those jobs, deterministically: it maps an exact AKI decision and risk to
`autonomous`, `human_required` or `blocked` for one exact proposal, with
constraints, persisted in `intelligence_governor_decisions` (migration 056).
`docs/architecture/intelligence.md` states the same disclaimer in code-adjacent
form: within Modula, "AGI" names the Governor subsystem; it is not a claim of
human-level intelligence.

Detail: [GOVERNOR.md](GOVERNOR.md), [AUTONOMY.md](AUTONOMY.md),
[AUTHORISATION.md](AUTHORISATION.md).

## Future work

Persistent objectives, policy lifecycle, self-evaluation, knowledge
promotion, identity continuity, lifecycle/deployment governance and
controlled evolution ([EVOLUTION.md](EVOLUTION.md)). None is implemented as
described, and each must be built inside the prohibitions above — a Governor
that can widen its own authority is not a Governor.
