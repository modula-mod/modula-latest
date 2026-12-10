# Claims Graph

**Status labels used on this page:** Historical intent · Current implementation · Future work

## Historical intent

The Claims Graph is evidence-backed knowledge relationships — the layer map's
"map of what is believed". Claims, the evidence for and against them, their
provenance, and their contradictions, in a form AKI can deliberate over and a
person can inspect. It is the natural substrate for knowledge incubation,
contradiction detection and epistemic governance.

## Current implementation

There is no Claims Graph service. Verified 2026-12-10: the name appears in
architecture and phase documents (`docs/architecture/intelligence-architecture.md`,
`intelligence-phases.md`, where it is Phase D item 8), in product-preview
material (`/product/claims-graph`), and in the MCP layer catalogue
(`packages/greenfield-mcp/src/index.ts`). No claims or knowledge-graph service,
schema or route was found in the checked server packages.

Preview surfaces may explain the layer. They must not present a graph of
believed things that no system maintains, and no claim in Modula may cite the
Claims Graph as its evidence today.

Related fragments that are not a Claims Graph: AKI v0 evidence references on
action proposals, Circuit contracts, Kaizen memory mirrors, and Foundry
provenance. See [../IMPLEMENTATION_STATUS.md](../IMPLEMENTATION_STATUS.md).

## Future work

A real Claims Graph must be specified with:

1. Claims as first-class records with provenance, scope and ownership —
   personal, workspace and platform knowledge never silently merged.
2. Evidence edges that can support, contradict or supersede, each with its own
   provenance.
3. AKI deliberation over the graph, including abstention and quarantine, with
   contradictions surfaced rather than averaged away.
4. Governor-authorised promotion into trusted knowledge, and withdrawal that
   preserves history.
5. Privacy by construction: private claims stay private, `local-only`
   knowledge stays local, and deletion rights are real.

Until then, this page is a labelled absence — which is more useful than a
confident description of a system that does not exist.
