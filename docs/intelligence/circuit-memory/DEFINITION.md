# Circuit Memory — definition

**Status labels used on this page:** Historical intent · Current implementation · Future work
**Question:** What should we retain?

## Historical intent

Circuit Memory is persistent, structured and reusable cognitive memory — in the
layer map's shorthand, learned muscle memory. A Circuit is a retained,
governed way of doing something: not a transcript, not a pile of embeddings,
and not whatever a model happens to remember. Approved knowledge and its
evidence become available for future use because a governed decision retained
them.

Private by default and user-controlled: memory a person cannot inspect,
correct or withdraw is not their memory in any sense Modula should claim.

## Current implementation

Implemented in this change, not deployed by it, and flag-gated off by
default (`MODULA_INTELLIGENCE_CIRCUITS_ENABLED`): the Circuit Memory service
over the 056 tables, migration 177, routes under `/v1/intelligence/circuits`
(`services/greenfield-api/src/intelligence/circuits/`).

The honest v1 definition of a Circuit: a revision is a **retained governed
objective template** — `{version: 1, objective, description?,
expectedFamilies?, claimIds?}`, closed shape, validated in code
(`packages/intelligence-governance/src/circuits.ts`). No inputs, no capability
grants, no record contents, no credentials — as structure, that is: the
objective, description and note are free text a person typed, as a mission
objective is, and no text scrubbing is claimed. Expected families are
informational only, from the known family vocabulary, never financial and
never destructive; the objective passes the same denied-intent scan every
planner runs. Provenance names the creating person, cited missions (owned and
in the same scope, so a workspace Circuit never exposes a personal mission
id, checked at intake and again at validation and reuse) and cited claims
(hashed only when in scope; claims stay hard-deletable). Personal Circuits belong to their
owner; workspace Circuits require ACTIVE membership to read, and every write,
reuse included, is an owner act in v1.

Reuse creates an ordinary draft mission from the objective through the normal
mission service and does not start it, in the one locked transaction that
re-checked the Circuit and its justification, so the mission, the reuse
reference and the audit event commit or roll back together. GAIA plans against
the live catalogue, AKI verifies, the Governor authorises, and approval and Command revalidation
apply exactly as for any mission. Retained never means trusted forever, and a
Circuit can never carry a permission its owner no longer has, because it
carries none. A successful mission never creates, validates or activates a
Circuit: there is no code path from mission completion into this service.

Do not confuse Circuit Memory with Nodus memory (on-device personal memory,
with consent-gated Kaizen mirrors and encrypted backup) or with the Ledger
(what happened). Circuit Memory is what the system is authorised to reuse.

## Future work

Automatic capture from missions, Kaizen-proposed Circuits (a new consent
surface), measured improvement, automatic quarantine when a cited claim is
challenged, export, and native or web interfaces. Requirements are in
[LIFECYCLE.md](LIFECYCLE.md).
