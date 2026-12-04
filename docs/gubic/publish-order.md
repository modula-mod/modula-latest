# Publishing a Gubic game: the proven ordering

Slice 2 (PlayCanvas, Orbit Arena 3D 0.3.0) proved this ordering end to end on
a disposable database (14/14 steps, see
`tests/gubic.playcanvas-publish-order.integration.test.ts`). An earlier survey
called approval a dead end because "no HTTP route creates catalogue entries".
That was wrong: the route exists, the ordering was just undocumented.

## The ordering

1. **Signed release** — publish a signed GitHub release for the game
   (release zip: `package/modula.product.json` + `package/module.manifest.json`
   + `game/game.tgz` + frontend artifact + backend schemas + presentation
   assets). Verify with `fetchVerified`: it must pass `game.archive`,
   `productManifest.sha256`, `adapterManifest.sha256`, `frontend.sha256`,
   `optional-package.sha256`, `presentation.assets`, signed.
2. **Sync + publish** — `sync({dryRun: false, publish: true})` imports the
   release and publishes it to the registry. The release row must end
   `published`, signed with the publisher key, `registry_kind` `game`, with
   the package blob and the game blob stored.
3. **Catalogue entry (draft)** — `PUT /v1/developer/gubic/games/:gameId`
   (`upsertCatalogueEntry`): origin, genre, categories, runtimeCategory,
   ageClassification, availability. Requires the published registry release
   first, or it answers NOT_FOUND ("Registry game release not found").
4. **Submit** — `POST /v1/gubic/games/submissions` with the
   `modula.gubic.game.v1` manifest. This can happen before steps 2–3; the
   submission is created, but it cannot be approved yet.
5. **Approve** — `POST /v1/admin/gubic/games/:gameId/review` with
   `decision: approve`, or `GubicPlayService.decide(approve)`. Requires the
   catalogue entry AND the signed published release; otherwise CONFLICT
   ("Register the game in the catalogue and publish a signed registry release
   before approval"). Approval flips the entry to published + available and
   upserts the declared achievements.
6. **List + install-plan** — `listGames` shows the game;
   `packageInstallPlan` needs a host context (`hostVersion` + `platform`,
   e.g. `1.3.0` / `web`); an empty context fails with "Host version and
   platform are required for a package plan".
7. **Install** — the generic module install flow with the game's expanded
   permissions, then worker `installedDisabled` → `enable` → `enabled`.
8. **Play** — `startSession` → `heartbeat` → `unlockAchievement` → `endSession`;
   the library records playCount and achievementsUnlocked.

## Two hash fields cover the frontend — keep both current

MPS ingest (`validateMpsFrontendArtifact`, `MPS-FRONTEND-013`) compares the
shipped frontend bytes against `frontend.artifact.sha256` in
`modula.product.json`. Release sync (`fetchVerified`, `frontend.sha256`)
compares them against `release.provenance.frontendSha256`. They are two
different fields holding the same value. The 0.3.0 bump recomputed only the
provenance field and left the artifact field at its 0.2.0 value, so
`fetchVerified` passed while sync publish failed with MPS-FRONTEND-013.
Rule: any edit that changes a referenced file must recompute every hash field
that covers it — provenance AND the artifact blocks. The same applies to
`gameRuntime.artifact.sha256` / `distribution.artifact.sha256` (both must
equal the sha of `game/game.tgz`).

`release.provenance.manifestSha256` is unverified and self-referential; the
slice-2 convention is the sha256 of the canonical (sorted-keys, compact)
product bytes with the whole `release.provenance` block removed. The external
provenance asset (`productManifestChecksum`) is what sync actually verifies,
computed over the shipped bytes.

## Contract 1.0.0 vs 1.1.0

Orbit Arena 3D ships as contract 1.0.0 with the PlayCanvas engine bundled
inline. Contract 1.1.0 additionally requires a `runtimeDependency` on a
published shared runtime package (`digital.modula.runtime.playcanvas`), which
exists only as unpublished worktree sources. The design doc rules out
shared-runtime dedup for the first slices, so the engine is bundled in each
package for now. Publishing the shared runtime first is the prerequisite for
any 1.1.0 game.
