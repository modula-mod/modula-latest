# Threat model

**Status labels used on this page:** Current implementation · Proposal · Future work

Scope: the governed intelligence architecture in this repository. The GAI-01
security model (`docs/architecture/intelligence-security.md`) remains the
detailed source for the current control plane.

## Current implementation: threats and controls

| Threat | Control today |
| --- | --- |
| Prompt injection through objectives, records or documents | Content is data, not authority; planner never reads record contents; denied intents fail closed; capabilities and permissions are never derived from content. |
| Model output granting itself capability | No model in the governed path; proposal-only interface; advertised registered capabilities only. |
| Unregistered or invented capability | AKI abstains; MAR blocks unregistered capabilities even in verify mode; Command Layer checks exact allowed capability. |
| Permission or workspace access revoked after authorisation | Command Layer revalidation immediately before execution; runtime rechecks ownership and permission. |
| Approval replay, expiry or cross-owner use | Owner-bound, proposal-bound, 24-hour expiry, guarded transitions, row locks, immutable approval events. |
| Duplicate side effects | Idempotency keys, unique constraints, conditional transitions. |
| Financial action through intelligence | Financial risk always blocked; no signing, wallet or transaction executor in the governed path. |
| Arbitrary code or infrastructure access | No shell, eval, raw SQL, filesystem, SSH, Docker, arbitrary HTTP or unrestricted provider tool. |
| History rewriting | Append-only Ledger by PostgreSQL trigger; Kaizen and Foundry audit tables likewise. |
| Secrets leaking into records | Redaction of secrets-shaped Ledger keys; scoped encrypted provider credentials; keys never in code, docs, logs or payloads. |
| Silent local-to-remote escalation | Privacy invariant P1: `local-only` fails explicitly, never falls back. |
| Autonomous self-improvement | Kaizen proposes and the user approves; no retraining; Foundry Stage 0 trains nothing; success never activates a Circuit. |
| Foreign-mission probing | Ownership checked first; foreign subordinate resources are not revealed. |

## Proposal

T0–T4 tiers add a threat of their own: tier misclassification. Verb-based
tiers would call sensitive reading passive. Tiers must therefore be risk-based
(reversibility, privacy sensitivity, external impact, financial exposure,
permission escalation, identity/relationship impact, data scope, uncertainty),
with uncertainty escalating rather than excusing.

## Future work: threats the unbuilt systems must answer

- **Knowledge poisoning** — false or manipulated claims reaching canonical
  status. Controls: provenance, kind and scope, evidence requirements,
  quarantine, challenge and supersession. A model inference about the user is
  never authoritative by confidence.
- **Memory and identity drift** — model or provider changes quietly altering a
  Moliboo. Controls: continuity evaluations before claiming identity is
  unchanged ([../moliboo/DEFINITION.md](../moliboo/DEFINITION.md)).
- **Accountability versus erasure** — immutability making private content
  undeletable, or erasure destroying accountability. Controls: tombstones,
  retention, redaction, possibly cryptographic erasure.
- **Constitutional drift** — improvement loops widening their own restrictions.
  Controls: T4 amendment with independent review and explicit authority;
  Kaizen cannot silently modify constitutional, identity-continuity or
  sovereignty boundaries.
- **Third-party capabilities** — trustworthy in the catalogue, hostile in
  behaviour. Controls: AKI capability verification, exact-scope authorisation,
  Command revalidation, Ledger accountability, revocable delegation.
- **Oversight fatigue** — approval volume destroying approval meaning.
  Controls: honest risk scaling and plain-language evidence, never silent
  autonomy.
