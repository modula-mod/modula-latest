# AKI — verdict contract

**Status labels used on this page:** Current implementation · Proposal · Future work

## Current implementation

The live contract is `AkiVerdict` in
`packages/intelligence-contracts/src/domain.ts`, mirrored by the check
constraint on `intelligence_aki_decisions.verdict` in migration 056:

```text
allow | allow_with_conditions | require_approval | deny | abstain
```

| Verdict | Meaning today | Produced by AKI v0? |
| --- | --- | --- |
| `allow` | Checks pass; read-only risk. | Yes |
| `allow_with_conditions` | Reserved: allowed subject to stated conditions. | No — never emitted |
| `require_approval` | Non-read-only risk; condition `HUMAN_APPROVAL_REQUIRED`. | Yes |
| `deny` | Invalid schema, missing permission, policy denied, or financial. | Yes |
| `abstain` | Unregistered, unknown risk, or insufficient/conflicting evidence. | Yes |

Downstream semantics are part of the contract: `GovernorV0` maps `deny` to
`blocked`, `abstain` to `human_required`, and only `allow` plus `read_only`
to `autonomous`. A hypothetical read-only `allow_with_conditions` would
currently fall through to `blocked` — one more reason the first producer of a
reserved value must arrive with its Governor and Command semantics and tests.

A decision is more than its verdict: `AkiDecision` carries risk,
reversibility, checks with stable reason codes, evidence, evidence state,
conflicts, conditions and optional confidence. Clients must not reduce AKI to
a boolean.

## Proposal

The recovered source recommends standardising on:

```text
PASS | DENY | ABSTAIN | QUARANTINE
```

- **PASS / Verified** — evidence and applicable policies sufficiently support
  the proposal.
- **DENY / Rejected** — the proposal violates policy, contains material
  contradictions or fails verification.
- **ABSTAIN / Insufficient certainty** — AKI cannot establish a sufficiently
  reliable conclusion.
- **QUARANTINE / Isolated** — knowledge or capabilities are withheld pending
  further investigation.

This is a new recommendation, not the current contract, and not a recovered
historical one ([../PROVENANCE.md](../PROVENANCE.md)). It does not map
one-to-one: `require_approval` and `allow_with_conditions` have no obvious
equivalent, and `quarantined` currently exists as a Circuit state and a
Foundry lifecycle stage, not as an AKI verdict.

**Documentation alone must not rename the live contract.** Adoption requires
an explicit migration decision covering the mapping, stored decisions, the
migration 056 constraint, Governor and Command semantics, and every client
that reads verdicts. See [../OPEN_DECISIONS.md](../OPEN_DECISIONS.md),
decision 2.

## Future work

Whichever language is chosen, future verdicts must keep three properties:
abstention is always available, `deny` can never be overridden by the
Governor, and quarantine — if adopted — isolates visibly rather than deleting
or silently trusting.
