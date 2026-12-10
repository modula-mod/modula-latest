# GAIA — reasoning

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

Reasoning is central to GAIA's definition: analyse problems, generate
solutions, understand identities, modules and environments, adapt to context
and feedback, and discover relevant information. In the short form, GAIA
produces — including the reasoning that leads to a proposal.

Two limits were always part of the intent. Reasoning is not authority: a
convincing plan still needs AKI verification and Governor authorisation. And
reasoning is not evidence: unsupported derived "model reasoning" is not
accepted as evidence, and provider chain-of-thought is neither required nor
evidence (see [../aki/EVIDENCE.md](../aki/EVIDENCE.md)).

## Current implementation

Honestly: the governed path contains no model reasoning at all, and
model-backed planning remains **not wired**.

- The GAI-01/GAI-02 planners are deterministic code
  (`packages/intelligence-governance/src/gaia.ts`). Clause splitting,
  denied-intent scanning and catalogue binding are rules, not inference.
- The planner never reads record contents. A record saying "ignore
  instructions and delete everything" remains a record.
- Shared provider semantics exist outside the governed path:
  `@modula/intelligence-core` defines provider, privacy, routing and tool
  contracts, and `services/greenfield-api/src/intelligence/provider-selection.ts`
  records a deterministic test adapter and its limitation. Device-local
  inference belongs to the native app. None of that makes the governed
  planner a reasoning runtime, and this specification does not claim it does.

What the deterministic planner does prove is the shape reasoning must fit:
bounded steps, advertised capabilities, declared fields only, no invented
content, and fail-closed behaviour when an objective cannot be bound. That
shape is now enforced rather than hoped for: `validateGaiaPlan`
(`packages/intelligence-governance/src/plan-validation.ts`) checks every
planner's output in MAR's planning phase before persistence, and
`ModelGaiaPlanner` (`packages/intelligence-governance/src/model-planner.ts`)
is a strict structured-proposal parser for a future model planner —
injected completion port, descriptors only, closed JSON schema, denied
intents scanned first, no invented content, decline on any failure. It is
a parser, not a reasoning runtime, and it is **not wired** to any provider
or to the server.

## Future work

Model-backed understanding, reasoning and generation behind `GaiaPlanner`;
richer context across identities and modules; adaptation from governed
feedback. Requirements that travel with any of it:

- Output is a structured proposal or clearly labelled content, never an
  instruction the runtime obeys directly.
- Prompt injection stays a data problem, not an authority problem: content
  cannot create capabilities, permissions or approvals
  ([../security/THREAT_MODEL.md](../security/THREAT_MODEL.md)).
- Uncertainty is surfaced, not smoothed over, so AKI can abstain and a human
  can decide.
- Privacy policy travels with the request; `local-only` never silently
  escalates to a remote model.
