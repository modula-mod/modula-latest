# Moliboo — definition

**Status labels used on this page:** Historical intent · Current implementation · Proposal · Future work
**Question:** How can I serve my user?

## Historical intent

A Moliboo is a person's personal AI agent, identity and user-facing companion.
Where GAIA, AKI and the Governor are responsibilities, the Moliboo is who the
person actually lives with: an individual with continuity, character and a
relationship, served by the governed architecture rather than exempt from it.

Personality shapes how a Moliboo communicates. It never overrides safety,
factual accuracy, user instructions or permission boundaries.

## Current implementation

Moliboo is a separate existing system; this specification records its place
and verified server facts, and does not re-specify the ecosystem.

- **Genesis** — a Personal Moliboo is born at registration, not chosen:
  registry identity `MLB-GEN-[UUID]`, Certificate of Origin `MLB-CERT-[UUID]`,
  migrations 099–100 (`docs/moliboo/GENESIS.md`). The companion is private and
  non-transferable; private memory never appears in a certificate or a public
  verification response.
- **Provider-neutral identity** — `services/greenfield-api/src/ai/moliboo-identity.ts`
  assembles identity from the Genesis companion record, never in provider
  state and never per-provider, so the same identity reaches every provider.
  A Moliboo's identity is not tied permanently to any single model. The
  standing guardrail is in code: personality never overrides safety, factual
  accuracy, user instructions or permission boundaries.
- **Governed actions** — nothing about being a companion shortens the path to
  execution. Consequential actions belong in governed missions: proposal, AKI
  verification, Governor authorisation, approval where required, Command
  revalidation, Ledger.

Note on sources: `docs/moliboo/GENESIS.md` still describes its branch-time
status. This specification cites it for design and schema facts, and
[../IMPLEMENTATION_STATUS.md](../IMPLEMENTATION_STATUS.md) for status.

## Future work

The full capability-learning lifecycle ([CAPABILITY_LIFECYCLE.md](CAPABILITY_LIFECYCLE.md)),
richer personal intelligence through Nodus, and Moliboo participation in
Circuit Memory and Kaizen — all under the same governance. A Moliboo that
could bypass AKI for its user would not be serving them.

## Proposal: model-independent identity

A Moliboo should not be defined by whichever model powers it. Its identity
should persist independently of its intelligence provider, through its
relationship with the user, governed memory, accumulated knowledge, permissions
and personal history. Replacing an underlying model should be closer to
upgrading a Moliboo's cognitive capabilities than replacing the Moliboo itself.

| Component | Role within Moliboo |
| --- | --- |
| Moliboo | Identity and personality |
| GAIA | Ability to think and reason |
| AKI | Ability to distinguish evidence from assumptions |
| Governor | Boundaries of autonomy |
| MAR | Ability to act, through the revalidating Command Layer |
| Circuit Memory | Continuity of experience |
| Nodus | Access to contextual knowledge |
| Ledger | Accountability |
| Kaizen | Governed development |

*Status.* Genesis identity and provider-neutral identity assembly exist today;
Circuit continuity, full AKI evidence distinction and governed development do
not. The table is architecture, not a feature list.

**Continuity needs evidence.** Persisting memory and permissions is necessary
but not sufficient; model and provider changes can alter behaviour. Before any
change may claim a Moliboo is unchanged, continuity evaluations must cover
identity, personality, memory use, permissions, refusal and abstention
behaviour, and relationship history — with failures visible and rollback
possible. Identity is model-independent as a principle; proving it, per change,
is future work.
