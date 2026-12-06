#!/usr/bin/env bash
set -Eeuo pipefail

CHECKOUT="${MODULA_PRODUCTION_CHECKOUT:-/root/modula-latest}"
LOCK_FILE="${MODULA_DEPLOY_LOCK_FILE:-/run/lock/modula-greenfield-deploy.lock}"
RECOVERY_ENV_FILE="${MODULA_RECOVERY_ENV_FILE:-/etc/modula/greenfield-platform-recovery.env}"
BACKUP_MARKER="${MODULA_BACKUP_SUCCESS_MARKER:-}"
BASE_URL="${MODULA_HEALTH_BASE_URL:-https://api.modula.digital}"
COMPOSE_FILE="${CHECKOUT}/ops/docker/compose.production.yml"
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
EXPECTED_SHA=""
EXPECTED_MIGRATION=""
CHECK_LOCK_ONLY=false
CHECK_CI_ONLY=false
# M22: required CI checks for the expected SHA. Defaults to the
# branch-protection required contexts on main; override with
# MODULA_DEPLOY_REQUIRED_CHECKS (space-separated) only with a recorded reason.
REQUIRED_CI_CHECKS="${MODULA_DEPLOY_REQUIRED_CHECKS:-atlas migration-validation repository-validation}"
# M22 exception (recorded 2026-12-06, P2 deploy #367, approved by Andrei;
# generalised 2026-12-06 in the durable main PR so it stays valid as gaps
# fill when P10/P4/P5 land):
# repository-validation may be non-green ONLY when it is the sole non-green
# check AND the migration state at the expected SHA matches the known gap
# state: tip 149_post_scheduling_drafts_edits present, no duplicates, and every gap
# is one of migrations 142, 143, 144 (gaps must be a SUBSET of that set, so
# the exception stays valid as individual gaps fill). Enable only by setting
# MODULA_DEPLOY_ALLOW_REPO_VALIDATION_GAP_FAILURE=1 with a recorded reason
# for the deploy. Any other non-green check, a missing required check, a
# gap outside 142/143/144, a duplicate, or a tip other than 149 still
# refuses the deploy. The exception is scoped to this pre-existing gap
# state; it does not weaken the gate for any other failure.
DEPLOY_PHASE="argument-validation"
PREVIOUS_SHA="unknown"

usage() {
  echo "usage: greenfield-production.sh --expected-sha <40-hex> --expected-migration <migration-id>" >&2
  echo "       greenfield-production.sh --check-lock-only" >&2
  echo "       greenfield-production.sh --check-ci-only --expected-sha <40-hex>" >&2
}

wait_for_endpoint() {
  local url=$1
  local timeout_seconds=$2
  local deadline=$((SECONDS + timeout_seconds))
  while (( SECONDS < deadline )); do
    if curl --fail --silent --show-error --max-time 5 -H "x-request-id: deploy-${EXPECTED_SHA:0:12}" "${url}" >/dev/null; then
      return 0
    fi
    sleep 2
  done
  echo "endpoint did not become healthy within ${timeout_seconds}s: ${url}" >&2
  return 1
}

# M22 exception helper: verify the migration state at the expected SHA is
# the known gap state (tip 149_post_scheduling_drafts_edits present, no duplicates,
# every gap one of migrations 142, 143, 144). Fails closed on any API
# error, truncated tree, or any deviation from the pattern.
verify_repo_validation_gap_exception() {
  local sha=$1 repo=$2 tree_json
  tree_json="$(gh api "repos/${repo}/git/trees/${sha}?recursive=1")" || { echo "deployment refused: could not read git tree for ${sha} to verify repository-validation gap exception" >&2; return 1; }
  printf '%s' "${tree_json}" | node -e '
    let value = "";
    process.stdin.on("data", chunk => { value += chunk; });
    process.stdin.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(value);
      } catch {
        console.error("deployment refused: git tree response is not valid JSON");
        process.exit(1);
      }
      if (payload.truncated) {
        console.error("deployment refused: git tree is truncated; cannot establish migration state");
        process.exit(1);
      }
      const entries = Array.isArray(payload.tree) ? payload.tree : [];
      const nums = [];
      for (const entry of entries) {
        const path = entry.path || "";
        if (path.endsWith(".down.sql")) continue;
        const m = /^services\/greenfield-api\/migrations\/([0-9]+)_[^/]+\.sql$/.exec(path);
        if (m) nums.push(Number(m[1]));
      }
      if (nums.length === 0) {
        console.error("deployment refused: no migrations found at the expected SHA");
        process.exit(1);
      }
      const set = new Set(nums);
      if (set.size !== nums.length) {
        console.error("deployment refused: duplicate migration numbers at the expected SHA");
        process.exit(1);
      }
      const max = Math.max(...nums);
      const gaps = [];
      for (let i = 1; i <= max; i++) { if (!set.has(i)) gaps.push(i); }
      const allowedGaps = new Set([142, 143, 144]);
      const gapsMatch = gaps.every(g => allowedGaps.has(g));
      if (max !== 149 || !set.has(149) || !gapsMatch) {
        console.error("deployment refused: migration state does not match the recorded repository-validation gap exception (expected tip 149 with gaps a subset of 142,143,144; got tip " + max + " gaps " + JSON.stringify(gaps) + ")");
        process.exit(1);
      }
      console.log("repo_validation_gap_exception_verified tip=149 gaps=" + JSON.stringify(gaps));
    });
  ' || return 1
}

# M22: the expected SHA must have passed CI before it may be deployed.
# Uses the GitHub check-runs API for the commit (the combined status API
# returns pending with zero statuses in this repo, so it cannot establish
# anything). Fails closed: a missing tool, an unparseable origin remote, an
# API error, an absent or truncated check list, a missing required check, or
# any check that is not completed+success refuses the deploy. The repository
# is derived from the checkout's origin remote, so the check always targets
# the remote the deploy itself verifies against.
verify_expected_sha_passed_ci() {
  local sha=$1
  local origin_url repo checks_json ci_result
  command -v gh >/dev/null 2>&1 || { echo "deployment refused: gh is required to verify CI status for ${sha}" >&2; return 1; }
  command -v node >/dev/null 2>&1 || { echo "deployment refused: node is required to verify CI status for ${sha}" >&2; return 1; }
  origin_url="$(git -C "${CHECKOUT}" config --get remote.origin.url)" || { echo "deployment refused: cannot read origin remote for ${CHECKOUT}" >&2; return 1; }
  repo="$(printf '%s' "${origin_url}" | sed -E -e 's#^https?://[^/]+/##' -e 's#^git@[^:]+:##' -e 's#\.git$##')"
  [[ "${repo}" =~ ^[^/]+/[^/]+$ ]] || { echo "deployment refused: cannot derive GitHub repository from origin remote: ${origin_url}" >&2; return 1; }
  checks_json="$(gh api "repos/${repo}/commits/${sha}/check-runs?per_page=100")" || { echo "deployment refused: could not read CI check runs for ${sha} (unknown SHA, no CI, or GitHub API error)" >&2; return 1; }
  ci_result="$(printf '%s' "${checks_json}" | REQUIRED_CI_CHECKS="${REQUIRED_CI_CHECKS}" MODULA_DEPLOY_ALLOW_REPO_VALIDATION_GAP_FAILURE="${MODULA_DEPLOY_ALLOW_REPO_VALIDATION_GAP_FAILURE:-}" node -e '
    let value = "";
    process.stdin.on("data", chunk => { value += chunk; });
    process.stdin.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(value);
      } catch {
        console.error("deployment refused: CI check-runs response is not valid JSON");
        process.exit(1);
      }
      const required = (process.env.REQUIRED_CI_CHECKS || "").split(/\s+/).filter(Boolean);
      const allowGapException = process.env.MODULA_DEPLOY_ALLOW_REPO_VALIDATION_GAP_FAILURE === "1";
      const runs = Array.isArray(payload.check_runs) ? payload.check_runs : [];
      if (typeof payload.total_count !== "number" || runs.length === 0) {
        console.error("deployment refused: no CI check runs reported for the expected SHA");
        process.exit(1);
      }
      if (runs.length !== payload.total_count) {
        console.error("deployment refused: CI check runs are truncated; cannot establish full status");
        process.exit(1);
      }
      const byName = new Map(runs.map(run => [run.name, run]));
      let repoValidationFailed = false;
      for (const name of required) {
        const run = byName.get(name);
        if (!run) {
          console.error(`deployment refused: required CI check missing for the expected SHA: ${name}`);
          process.exit(1);
        }
        if (run.status !== "completed" || run.conclusion !== "success") {
          if (name === "repository-validation" && run.status === "completed" && run.conclusion === "failure" && allowGapException) {
            repoValidationFailed = true;
            continue;
          }
          console.error(`deployment refused: required CI check not green: ${name} (${run.status}/${run.conclusion})`);
          process.exit(1);
        }
      }
      const nonGreen = runs.filter(run => run.status !== "completed" || run.conclusion !== "success");
      if (nonGreen.length === 0) {
        return;
      }
      if (nonGreen.length === 1 && nonGreen[0].name === "repository-validation" && nonGreen[0].conclusion === "failure" && allowGapException && repoValidationFailed) {
        console.log("REPO_VALIDATION_GAP_EXCEPTION_CANDIDATE");
        return;
      }
      for (const run of nonGreen) {
        console.error(`deployment refused: CI check not green: ${run.name} (${run.status}/${run.conclusion})`);
      }
      process.exit(1);
    });
  ')" || { echo "deployment refused: expected SHA did not pass CI" >&2; return 1; }
  if [[ "${ci_result}" == *"REPO_VALIDATION_GAP_EXCEPTION_CANDIDATE"* ]]; then
    verify_repo_validation_gap_exception "${sha}" "${repo}" || return 1
    echo "ci_status_ok sha=${sha} repo=${repo} required_checks=${REQUIRED_CI_CHECKS} m22_exception=repo-validation-gap-subset-142-143-144"
    return 0
  fi
  echo "ci_status_ok sha=${sha} repo=${repo} required_checks=${REQUIRED_CI_CHECKS}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --expected-sha)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      EXPECTED_SHA="$2"
      shift 2
      ;;
    --expected-migration)
      [[ $# -ge 2 ]] || { usage; exit 2; }
      EXPECTED_MIGRATION="$2"
      shift 2
      ;;
    --check-lock-only)
      CHECK_LOCK_ONLY=true
      shift
      ;;
    --check-ci-only)
      CHECK_CI_ONLY=true
      shift
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

# Dry-run probe for the M22 gate only: verifies the expected SHA passed CI
# and exits without taking the deploy lock or touching anything else.
if [[ "${CHECK_CI_ONLY}" == true ]]; then
  [[ "${EXPECTED_SHA}" =~ ^[0-9a-f]{40}$ ]] || { usage; exit 2; }
  DEPLOY_PHASE="ci-verification"
  verify_expected_sha_passed_ci "${EXPECTED_SHA}"
  exit 0
fi

mkdir -p "$(dirname "${LOCK_FILE}")"
exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "deployment refused: another GreenField deployment holds ${LOCK_FILE}" >&2
  exit 75
fi

if [[ "${CHECK_LOCK_ONLY}" == true ]]; then
  if [[ -n "${MODULA_DEPLOY_LOCK_HOLD_SECONDS:-}" ]]; then
    sleep "${MODULA_DEPLOY_LOCK_HOLD_SECONDS}"
  fi
  echo "greenfield_deployment_lock_ok lock=${LOCK_FILE}"
  exit 0
fi

if [[ ! "${EXPECTED_SHA}" =~ ^[0-9a-f]{40}$ ]] || [[ ! "${EXPECTED_MIGRATION}" =~ ^[0-9]{3}_[a-z0-9_]+$ ]]; then
  usage
  exit 2
fi
if [[ "$(id -u)" -ne 0 ]]; then
  echo "production deployment requires root" >&2
  exit 1
fi
if [[ ! -f "${COMPOSE_FILE}" ]]; then
  echo "production compose file missing: ${COMPOSE_FILE}" >&2
  exit 1
fi
if [[ ! -f "${RECOVERY_ENV_FILE}" ]]; then
  echo "production recovery environment is missing: ${RECOVERY_ENV_FILE}" >&2
  exit 1
fi
if [[ -z "${BACKUP_MARKER}" ]]; then
  RECOVERY_OUTPUT_ROOT="$(awk -F= '$1 == "MODULA_RECOVERY_OUTPUT_ROOT" {sub(/^[^=]*=/, ""); gsub(/^[[:space:]"'\'' ]+|[[:space:]"'\'' ]+$/, ""); print; exit}' "${RECOVERY_ENV_FILE}")"
  BACKUP_MARKER="${RECOVERY_OUTPUT_ROOT:-/var/backups/modula/greenfield-v1}/last-success.json"
fi

on_exit() {
  local status=$?
  if [[ ${status} -ne 0 ]]; then
    echo "deployment failed phase=${DEPLOY_PHASE} previous_sha=${PREVIOUS_SHA} target_sha=${EXPECTED_SHA}" >&2
    echo "do not run a down migration; use the documented forward-DB or backup/restore recovery path" >&2
  fi
}
trap on_exit EXIT

DEPLOY_PHASE="source-preflight"
[[ "$(git -C "${CHECKOUT}" branch --show-current)" == "main" ]] || { echo "production checkout must be on main" >&2; exit 1; }
[[ -z "$(git -C "${CHECKOUT}" status --short)" ]] || { echo "production checkout must be clean" >&2; exit 1; }
PREVIOUS_SHA="$(git -C "${CHECKOUT}" rev-parse HEAD)"
git -C "${CHECKOUT}" fetch origin --prune --tags
ORIGIN_MAIN="$(git -C "${CHECKOUT}" rev-parse origin/main)"
[[ "${ORIGIN_MAIN}" == "${EXPECTED_SHA}" ]] || { echo "expected SHA does not equal origin/main" >&2; exit 1; }
git -C "${CHECKOUT}" merge-base --is-ancestor "${PREVIOUS_SHA}" "${EXPECTED_SHA}" || { echo "target is not a fast-forward descendant of production" >&2; exit 1; }

DEPLOY_PHASE="ci-verification"
verify_expected_sha_passed_ci "${EXPECTED_SHA}"

for service in api worker; do
  image="modula-greenfield-${service}:${PREVIOUS_SHA}"
  docker image inspect "${image}" >/dev/null
  revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "${image}")"
  [[ "${revision}" == "${PREVIOUS_SHA}" ]] || { echo "prior ${service} image has incorrect revision label" >&2; exit 1; }
done

DEPLOY_PHASE="pre-deploy-backup"
BACKUP_RUNNER="${MODULA_DEPLOY_BACKUP_RUNNER:-${SCRIPT_ROOT}/ops/backup/greenfield-v1-backup.mjs}"
[[ -f "${BACKUP_RUNNER}" ]] || { echo "backup runner missing: ${BACKUP_RUNNER}" >&2; exit 1; }
(
  set -a
  # shellcheck disable=SC1090
  source "${RECOVERY_ENV_FILE}"
  set +a
  MODULA_BACKUP_EXPECTED_SOURCE_SHA="${PREVIOUS_SHA}" \
    exec flock -n /run/lock/modula-greenfield-backup.lock node "${BACKUP_RUNNER}"
)
node -e '
  const fs = require("node:fs");
  const [path, expected] = process.argv.slice(1);
  const marker = JSON.parse(fs.readFileSync(path, "utf8"));
  const age = Date.now() - Date.parse(marker.completedAt);
  if (marker.sourceRevision !== expected || !(age >= 0 && age <= 10 * 60 * 1000)) process.exit(1);
' "${BACKUP_MARKER}" "${PREVIOUS_SHA}" || { echo "fresh verified pre-deploy backup marker is missing or stale" >&2; exit 1; }

DEPLOY_PHASE="checkout-fast-forward"
git -C "${CHECKOUT}" merge --ff-only "${EXPECTED_SHA}"
[[ "$(git -C "${CHECKOUT}" rev-parse HEAD)" == "${EXPECTED_SHA}" ]] || { echo "checkout did not reach expected SHA" >&2; exit 1; }
[[ -z "$(git -C "${CHECKOUT}" status --short)" ]] || { echo "checkout became dirty" >&2; exit 1; }

export SOURCE_RELEASE_SHA="${EXPECTED_SHA}"
export SOURCE_BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export SOURCE_RELEASE_ID="greenfield-v1-${EXPECTED_SHA:0:12}"
export SOURCE_EXPECTED_MIGRATION="${EXPECTED_MIGRATION}"

DEPLOY_PHASE="image-build"
docker compose -f "${COMPOSE_FILE}" build --pull=false greenfield-api greenfield-worker
for service in api worker; do
  image="modula-greenfield-${service}:${EXPECTED_SHA}"
  revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "${image}")"
  migration="$(docker image inspect --format '{{ index .Config.Labels "org.modula.migration.expected" }}' "${image}")"
  [[ "${revision}" == "${EXPECTED_SHA}" && "${migration}" == "${EXPECTED_MIGRATION}" ]] || {
    echo "candidate ${service} image identity mismatch" >&2
    exit 1
  }
done

DEPLOY_PHASE="migration"
docker compose -f "${COMPOSE_FILE}" run --rm --no-deps greenfield-api \
  node dist/scripts/db-migrate.js
MIGRATION_STATUS="$(docker compose -f "${COMPOSE_FILE}" run --rm --no-deps greenfield-api node dist/scripts/db-status.js)"
node -e '
  let value = "";
  process.stdin.on("data", chunk => { value += chunk; });
  process.stdin.on("end", () => {
    const status = JSON.parse(value);
    if (status.pending?.length || status.unknown?.length || status.applied?.at(-1) !== process.argv[1]) process.exit(1);
  });
' "${EXPECTED_MIGRATION}" <<<"${MIGRATION_STATUS}" || { echo "migration ledger does not match target" >&2; exit 1; }

DEPLOY_PHASE="api-cutover"
docker compose -f "${COMPOSE_FILE}" up -d --no-deps greenfield-api
wait_for_endpoint "http://127.0.0.1:4020/v1/health/ready" 90

DEPLOY_PHASE="worker-cutover"
docker compose -f "${COMPOSE_FILE}" up -d --no-deps greenfield-worker
wait_for_endpoint "http://127.0.0.1:4020/v1/status" 90

DEPLOY_PHASE="publisher-cutover"
# The four restricted publisher processes used to be provisioned by hand
# (docker run) and no deploy ever recreated them, so they kept running the
# old image until someone ran the manual script. They are now compose
# services in the same file, recreated here after api/worker in the same
# order as the manual script. Jobs are DB-leased, so recreating the
# processes re-drives in-flight work: the preparer reaps expired 10-minute
# leases on its next poll, and the signing runner, trust verifier and
# publication authority claim inside a single transaction, so a killed
# process rolls its claim back to queued. Remove the legacy
# hand-provisioned containers first so the old image never runs alongside
# the new one; the manual script itself stays in the workspace until the
# first compose-managed deploy proves out.
for legacy in modula-release-preparer modula-trust-verifier modula-publication-authority modula-signing-runner; do
  docker rm -f "${legacy}" >/dev/null 2>&1 || true
done
docker compose -f "${COMPOSE_FILE}" up -d --no-deps \
  greenfield-release-preparer greenfield-trust-verifier \
  greenfield-publication-authority greenfield-signing-runner

DEPLOY_PHASE="post-deploy-verification"
install -m 0644 "${CHECKOUT}/ops/systemd/modula-greenfield-backup.service" /etc/systemd/system/modula-greenfield-backup.service
install -m 0644 "${CHECKOUT}/ops/systemd/modula-greenfield-backup.timer" /etc/systemd/system/modula-greenfield-backup.timer
systemctl daemon-reload
systemctl enable --now modula-greenfield-backup.timer
nginx -t
MODULA_HEALTH_BASE_URL="${BASE_URL}" \
MODULA_EXPECTED_RELEASE_SHA="${EXPECTED_SHA}" \
MODULA_BACKUP_SUCCESS_MARKER="${BACKUP_MARKER}" \
  node "${CHECKOUT}/scripts/greenfield-v1-health.mjs" --local
MODULA_HEALTH_BASE_URL="${BASE_URL}" MODULA_BACKUP_SUCCESS_MARKER="${BACKUP_MARKER}" \
  "${CHECKOUT}/scripts/greenfield-v1-smoke.sh" --full

for service in api worker release-preparer trust-verifier publication-authority signing-runner; do
  container="modula-production-greenfield-${service}-1"
  revision="$(docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "${container}")"
  [[ "${revision}" == "${EXPECTED_SHA}" ]] || { echo "running ${service} revision mismatch" >&2; exit 1; }
done

DEPLOY_PHASE="complete"
echo "greenfield_production_deploy_ok previous_sha=${PREVIOUS_SHA} deployed_sha=${EXPECTED_SHA} migration=${EXPECTED_MIGRATION}"
