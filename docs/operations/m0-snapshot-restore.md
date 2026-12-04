# M0 — Snapshot/restore + exact migration ledger baseline

Status: **proven 2026-12-03** (drill exit 0, report
`docs/audits/GF-OPS-02/m0-restore-drill-report.json`). First mission to run a
restore drill against a real production backup set — previous drills used
synthetic data only (GF-OPS-02, 2026-11-13).

## 1. What M0 proves

A snapshot taken from production can be restored and the result is an exact
copy of the migration ledger baseline — verified, not assumed.

### Acceptance criteria

- **M0-1 Snapshot integrity.** The latest production set verifies (HMAC
  valid, checksums match, real-age decrypt + list cleanly) —
  `recovery.mjs verify` exit 0.
- **M0-2 Restore into isolation.** Restores into a fresh disposable Postgres
  container (own volume, no shared volumes with production) + empty isolated
  asset dirs — `recovery.mjs restore` exit 0, target checks pass.
- **M0-3 Exact ledger baseline.** Restored core DB ledger matches the
  backup's sourceRevision baseline EXACTLY — 132 applied rows, tip
  `132_greenfield_news_items`, zero unknown/missing vs the `59cea38a`
  migration files; `schema_metadata.schema_version` == "132" == manifest
  coverage; inventory counts == manifest counts; public table count == 448.
- **M0-4 Forward migration to current main.** `migrateUp` from the worktree
  (main `98774be0`) applies exactly `[133_trending_topics_score]` and nothing
  else; afterwards `migrateStatus` shows 133 applied, pending [], unknown [],
  tip `133_trending_topics_score`;
  `verify-migration-tip.ts 133_trending_topics_score` passes.
- **M0-5 Off-host status, honestly recorded.** Off-host recovery is NOT
  proven by this mission (see §2).
- **M0-6 Repeatability.** The proof is a documented, repeatable procedure
  (this file). The drill was extended minimally so it can prove a backup whose
  sourceRevision is behind main (`--local-set` + `--source-revision`),
  because otherwise the drill can only ever pass immediately after a deploy.

### What M0 is NOT

Not a production restore, not a deploy, not the import endpoint (M6), not the
account transfer (D09/M6). No production data was written, no production state
changed. `--compare-url-env` was NOT run: the drill forbids pointing it at
production, and the source here IS production.

## 2. What "off-host" means in this proof

Honestly: **a disposable Postgres container on the same VPS is NOT off-host**
(same host, shared failure domain). No off-host copy of any production set
exists — `MODULA_OFFHOST_BACKUP_ENABLED` is unset, no target is configured,
no second host exists, and the VPS has a single data disk, so no `file://`
target on this host could be off-host. This mission deliberately created NO
`file://` off-host target: it would be the same disk and would create a false
sense of off-host coverage.

What M0 proves is the **restore half** on a disposable, isolated target with
no shared volumes. The off-host half stays open until D04 (second node) or an
S3/SSH target decision. Off-host machinery was exercised only as far as
`offhost check` on the local set (HMAC/digests/age headers, no target needed).
No off-host target was configured by this mission, no money spent, no host
provisioned.

The drill's `--local-set` mode stages a local set after the same
signed-manifest verification as the off-host path (no receipt exists for a
local set). A local set proves restore, not survival of host loss.

## 3. Exact baseline record

| Item | Value |
|---|---|
| origin/main at proof time | `98774be0bbcaee123c8a69f639c58518b8258bf2` |
| main migration tip | `133_trending_topics_score` (133 files) |
| Production deployed | `3a74fa19` (migration 132) |
| Proof set | `gbv1-recovery-20261203T181240245Z`, created 2026-12-03T18:12:40.245Z |
| Proof set sourceRevision | `59cea38a2eaaf1b9582b2b9ee73044637f1d0095` |
| Manifest coverage | schemaVersion 132; accounts 117, registry 17, installations 31, events 3228, jobs 5687, entitlements 0, builds 0, accountDataRequests 1 |
| Payloads | core DB 10,922,987 bytes; media 81,025,543 bytes; config 14,369 bytes; requiredRoles `modula_api`, `modula_backup`, `modula_migrator`, `modula_readonly`, `modula_worker` |
| Drill run | 2026-12-03T22:48:08Z–22:48:17Z, exit 0, 14/14 checks |

## 4. Procedure (repeatable)

Disposable target: container `m0-snapshot-restore-pg`,
`postgres:16-alpine`, loopback `127.0.0.1:55563`, database
`greenfield_m0_restore_test` (empty, owned by `modula_migrator`), roles from
`ops/docker/postgres/init-roles.sh`. Drill root `/var/lib/modula/restore-drill`
(staging `m0/stage`, media `m0/media`, config `m0/config`).

Config (`m0/recovery.json`, sourceRevision = proof-set sourceRevision) lists
all three payloads: `greenfield-core` (GREENFIELD_CORE),
`greenfield-media` + `production-configuration` (both MANAGED_ASSETS — the
config payload is added by the backup wrapper at backup time and must have a
target, or restore fails `payload omitted from restore order`). Targets
(`m0/targets.json`) carry the restore checks: schema-version expect `132`,
account-count expect `117`. Env (0600, never printed): signing key + age
identity from `/etc/modula/greenfield-platform-recovery.env`; restore URLs
point at the disposable DB only.

```text
# 1. Off-host machinery check (HMAC/digests/age headers, no target needed)
node ops/backup/greenfield-v1-offhost.mjs check \
  --backup-dir /var/backups/modula/greenfield-v1/gbv1-recovery-20261203T181240245Z
# -> {"ok":true,"operation":"check","fileCount":6,"manifestSignature":"valid"}

# 2. Drill: stage, verify, restore, ledger checks vs the source revision
node ops/backup/greenfield-v1-restore-drill.mjs \
  --local-set /var/backups/modula/greenfield-v1/gbv1-recovery-20261203T181240245Z \
  --staging /var/lib/modula/restore-drill/m0/stage \
  --config /var/lib/modula/restore-drill/m0/recovery.json \
  --targets /var/lib/modula/restore-drill/m0/targets.json \
  --source-revision 59cea38a2eaaf1b9582b2b9ee73044637f1d0095 \
  --report /var/lib/modula/restore-drill/m0/drill-report.json
# -> exit 0; report gains sourceRevisionBasis + forwardDeltaVsCheckout

# 3. Forward migration to current main (from the worktree, MODULA_TEST_DATABASE_URL
#    pointing at the disposable restore DB)
CI=true pnpm --filter @modula/greenfield-api exec tsx -e \
  "import {migrateUp} from './src/database/migrate.ts'; void migrateUp(process.env.MODULA_TEST_DATABASE_URL).then(applied => console.log(JSON.stringify({applied})))"
CI=true pnpm --filter @modula/greenfield-api exec tsx -e \
  "import {migrateStatus} from './src/database/migrate.ts'; void migrateStatus(process.env.MODULA_TEST_DATABASE_URL).then(s => console.log(JSON.stringify({appliedCount: s.applied.length, pending: s.pending, unknown: s.unknown})))"
CI=true pnpm --filter @modula/greenfield-api exec tsx scripts/verify-migration-tip.ts 133_trending_topics_score
```

## 5. Results (2026-12-03)

- `offhost check`: ok, 6 files, manifest signature **valid**.
- Drill: **exit 0, 14/14 checks ok** —
  local set staged, signature valid; recovery verify ok; restore ok
  (`greenfield-core`, `greenfield-media`, `production-configuration`);
  schema_version `132 vs 132`; all 8 inventory counts equal the manifest
  (117 / 17 / 31 / 3228 / 5687 / 0 / 0 / 1); restored ledger zero pending and
  unknown vs source revision `59cea38a` (applied=132, source=132); tip
  `132_greenfield_news_items`.
- Forward delta (informational, not a failure):
  `forwardDeltaVsCheckout: {checkoutTip: "133_trending_topics_score",
  pending: ["133_trending_topics_score"]}`.
- `migrateUp`: applied exactly `["133_trending_topics_score"]`.
- `migrateStatus`: appliedCount 133, first `001_init_schema`, last
  `133_trending_topics_score`, pending [], unknown [].
- `verify-migration-tip 133_trending_topics_score`: tip
  `133_trending_topics_score`, schemaVersion `133`, pending [], unknown [].
- Public table count on the restored DB: **448** (matches the
  Decentralisation Atlas; migration 133 only ALTERs `trending_topics`, adding
  `score` + `rank_basis`, so the count is the same at 132 and 133).

## 6. Open items

- **Off-host recovery still unproven.** Needs a second host (D04) or an
  S3/SSH off-host target decision. Do not claim off-host coverage until a
  drill runs from a genuinely separate host.
- **`last_restore_test_at` not updated in production.** The recovery doc says
  to record the report and date as `last_restore_test_at` when the drill
  exits 0; the field lives on `greenfield_data_backup_policies` in the
  production DB, so updating it is a production write — outside this mission.
  The repo record (this file + the report JSON) is the durable proof; the
  production field update needs its own go.
- **Re-run after each deploy.** Production backups lag main between deploys;
  the drill's `--source-revision` mode exists precisely so the proof stays
  runnable at any point, not only right after a deploy.
- **Drill change in this mission.** `ops/backup/greenfield-v1-restore-drill.mjs`
  gained `--local-set` + `--source-revision`; CLI validation tests were added
  to `scripts/greenfield-v1-offhost.test.mjs` (suite 21/21 green, incl. the 2
  new tests). The off-host path is unchanged when neither flag is given.

## 7. Cleanup

After the proof run the disposable resources were removed: container
`m0-snapshot-restore-pg` stopped/removed, staging + restored asset dirs
removed (they contained DECRYPTED production config + media), env files
shredded. The durable records are this file and
`docs/audits/GF-OPS-02/m0-restore-drill-report.json`. The production backup
set itself was never modified.
