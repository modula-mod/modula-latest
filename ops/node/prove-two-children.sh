#!/usr/bin/env bash
# Two real Docker Children on one host, proven isolated.
#
# Initialises and boots two disposable ops/node Children (own API, worker,
# Postgres, media volume, keys and env each, loopback only, registration
# closed), verifies both signed manifests with the D04 CLI, shows a
# tampered manifest is refused, and shows an account row and a media file
# created on Child A do not exist on Child B. Signed delivery between the
# Children is proven separately by
# services/greenfield-api/tests/gf-two-child-isolation.integration.test.ts,
# because the inbox is deliberately not a mounted API route yet; this
# script does not pretend the containers federate. See
# docs/node/08-two-child-isolation.md.
#
# Usage: ./prove-two-children.sh [--keep]
#   PROOF_ROOT, PROOF_PORT_A, PROOF_PORT_B, PROOF_PROJECT_A and
#   PROOF_PROJECT_B override the disposable names. A supplied PROOF_ROOT
#   must not already exist (its parent must); it is created exclusively,
#   and any existing directory or project state -- containers, volumes or
#   networks -- is refused, never reused or deleted. Without --keep only
#   the projects this run started are removed with their volumes, and only
#   the proof root this run created is deleted.
set -euo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PORT_A="${PROOF_PORT_A:-44121}"
PORT_B="${PROOF_PORT_B:-44123}"
PROJECT_A="${PROOF_PROJECT_A:-gf-two-child-proof-a}"
PROJECT_B="${PROOF_PROJECT_B:-gf-two-child-proof-b}"
# No arguments, or a lone --keep, and nothing else. An unknown argument
# used to be ignored, so --help would boot two Children and a --keep typo
# would run the proof and then delete it; refuse before Docker or any path
# is touched.
KEEP=0
if [ "$#" -eq 1 ] && [ "$1" = "--keep" ]; then
  KEEP=1
elif [ "$#" -ne 0 ]; then
  echo "usage: prove-two-children.sh [--keep]" >&2
  exit 2
fi

fail() { echo "FAIL: $*" >&2; exit 1; }
[ "$PORT_A" != "$PORT_B" ] || fail "the two Children need different loopback ports"
[ "$PROJECT_A" != "$PROJECT_B" ] || fail "the two Children need different compose projects"

# A supplied root must not exist at all: an existing operator directory is
# never adopted, chmodded, marked or deleted, whatever it contains. This
# check runs before Docker is touched; the exclusive mkdir after the
# project preflight below is the authoritative guard if the path appears
# in between. Without PROOF_ROOT the root is a fresh mktemp directory.
ROOT=""
ROOT_CREATED=0
if [ -n "${PROOF_ROOT+x}" ]; then
  [ -n "$PROOF_ROOT" ] || fail "PROOF_ROOT is empty"
  ROOT="$PROOF_ROOT"
  if [ -e "$ROOT" ] || [ -L "$ROOT" ]; then
    fail "PROOF_ROOT $ROOT already exists; refusing to reuse or delete it"
  fi
fi

STARTED_PROJECTS=()
cleanup() {
  if [ "$KEEP" = 1 ]; then
    [ "$ROOT_CREATED" = 1 ] && echo "Kept: $ROOT ($PROJECT_A on $PORT_A, $PROJECT_B on $PORT_B)"
    return
  fi
  # Only projects this run actually started are torn down.
  if [ "${#STARTED_PROJECTS[@]}" -gt 0 ]; then
    for project in "${STARTED_PROJECTS[@]}"; do
      docker compose -p "$project" down -v --remove-orphans >/dev/null 2>&1 || true
    done
  fi
  # Only ever delete a root this run provably created (exclusive mkdir or
  # mktemp), still a real directory carrying this run's marker. The marker
  # alone is never authority: ROOT_CREATED is.
  if [ "$ROOT_CREATED" = 1 ] && [ -d "$ROOT" ] && [ ! -L "$ROOT" ] \
      && [ -f "$ROOT/.gf-two-child-proof" ]; then
    rm -rf "$ROOT"
  fi
}
trap cleanup EXIT

# Refuse any pre-existing project state, not just containers: a volume- or
# network-only project would otherwise be adopted by compose and then
# removed by the cleanup down -v. Labelled resources are checked first
# (these also prove the daemon answers, since a failed listing aborts
# under set -e), then the exact names compose.node.yml would adopt, in
# case they exist without compose labels.
for project in "$PROJECT_A" "$PROJECT_B"; do
  node "$HERE/node-state.mjs" check-project "$project"
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$project")"
  [ -z "$containers" ] || fail "compose project $project already has containers; refusing to touch it"
  volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  [ -z "$volumes" ] || fail "compose project $project already has volumes; refusing to touch it"
  networks="$(docker network ls -q --filter "label=com.docker.compose.project=$project")"
  [ -z "$networks" ] || fail "compose project $project already has networks; refusing to touch it"
  for volume in "${project}_pg_data" "${project}_media"; do
    if docker volume inspect "$volume" >/dev/null 2>&1; then
      fail "volume $volume already exists; refusing to touch it"
    fi
  done
  for network in "${project}_node_internal" "${project}_node_edge"; do
    if docker network inspect "$network" >/dev/null 2>&1; then
      fail "network $network already exists; refusing to touch it"
    fi
  done
  for container in "${project}-postgres-1" "${project}-media-init-1" \
      "${project}-migrate-1" "${project}-api-1" "${project}-worker-1"; do
    if docker container inspect "$container" >/dev/null 2>&1; then
      fail "container $container already exists; refusing to touch it"
    fi
  done
done

# Create the root only once the preflight has passed, and exclusively:
# plain mkdir fails if the path exists by now, so nothing pre-existing can
# be adopted. The parent directory must already exist.
if [ -n "$ROOT" ]; then
  mkdir "$ROOT" \
    || fail "PROOF_ROOT $ROOT could not be created exclusively (it may have appeared, or its parent is missing); refusing"
else
  ROOT="$(mktemp -d /tmp/gf-two-children.XXXXXX)"
fi
ROOT_CREATED=1
chmod 700 "$ROOT"
touch "$ROOT/.gf-two-child-proof"

boot() {
  local label="$1" port="$2" project="$3"
  NODE_DIR="$ROOT/child-$label" NODE_PROJECT="$project" NODE_API_PORT="$port" \
    "$HERE/node.sh" init --name "child-$label-proof" >/dev/null
  STARTED_PROJECTS+=("$project")
  NODE_DIR="$ROOT/child-$label" NODE_PROJECT="$project" NODE_API_PORT="$port" \
    "$HERE/node.sh" up >/dev/null
  for _ in $(seq 1 60); do
    curl -fsS "http://127.0.0.1:$port/v1/health/ready" >/dev/null 2>&1 && return 0
    sleep 2
  done
  fail "child $label did not become ready on loopback port $port"
}

boot a "$PORT_A" "$PROJECT_A"
boot b "$PORT_B" "$PROJECT_B"

id_a="$(node -e "console.log(require('$ROOT/child-a/node.json').node_id)")"
id_b="$(node -e "console.log(require('$ROOT/child-b/node.json').node_id)")"
[ "$id_a" != "$id_b" ] || fail "both Children share one node id"
cmp -s "$ROOT/child-a/keys/node-identity.pem" "$ROOT/child-b/keys/node-identity.pem" \
  && fail "both Children share one identity key"
for label in a b; do
  node "$REPO/tools/node-bootstrap/bootstrap-node.mjs" verify "$ROOT/child-$label/node-manifest.json" >/dev/null \
    || fail "child $label manifest does not verify"
done
# A manifest edited after signing is refused by the same CLI.
node -e "const fs=require('fs');const m=require('$ROOT/child-b/node-manifest.json');m.api_base_url='http://127.0.0.1:9';fs.writeFileSync('$ROOT/tampered.json',JSON.stringify(m))"
if node "$REPO/tools/node-bootstrap/bootstrap-node.mjs" verify "$ROOT/tampered.json" >/dev/null 2>&1; then
  fail "a tampered manifest verified"
fi

# Distinct volumes and networks, loopback-only API, unpublished Postgres.
for project in "$PROJECT_A" "$PROJECT_B"; do
  docker volume inspect "${project}_pg_data" "${project}_media" >/dev/null
  docker network inspect "${project}_node_internal" >/dev/null
  [ -z "$(docker port "${project}-postgres-1")" ] || fail "$project publishes Postgres"
done
docker port "${PROJECT_A}-api-1" | grep -q "127.0.0.1:$PORT_A" || fail "child a API is not loopback-only"
docker port "${PROJECT_B}-api-1" | grep -q "127.0.0.1:$PORT_B" || fail "child b API is not loopback-only"

# Data created on A is absent on B: one account row, one media file.
docker exec "${PROJECT_A}-postgres-1" psql -U modula -d modula -v ON_ERROR_STOP=1 -q -c \
  "INSERT INTO greenfield_accounts (account_id, primary_handle, status, created_at, updated_at) VALUES ('two-child-proof-a', 'child-a-only.test', 'active', NOW(), NOW())"
count_b="$(docker exec "${PROJECT_B}-postgres-1" psql -U modula -d modula -tA -c \
  "SELECT count(*) FROM greenfield_accounts WHERE account_id = 'two-child-proof-a'")"
[ "$count_b" = "0" ] || fail "child a account exists on child b"
docker exec "${PROJECT_A}-api-1" sh -c "printf 'child a media\n' > /var/lib/modula/greenfield-media/only-on-a.txt"
if docker exec "${PROJECT_B}-api-1" test -e /var/lib/modula/greenfield-media/only-on-a.txt; then
  fail "child a media exists on child b"
fi

echo "PASS two Docker Children isolated"
echo "  A $id_a loopback $PORT_A project $PROJECT_A"
echo "  B $id_b loopback $PORT_B project $PROJECT_B"
echo "  manifests verified, tamper refused, account and media on A absent on B"
echo "  signed delivery: gf-two-child-isolation.integration.test.ts (inbox not mounted; nobody can migrate yet)"
