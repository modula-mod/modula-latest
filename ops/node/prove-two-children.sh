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
#   PROOF_PROJECT_B override the disposable names. Existing directories
#   or projects are refused, never reused or deleted. Without --keep the
#   two projects this script created are removed with their volumes and
#   the proof root is deleted.
set -euo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ROOT="${PROOF_ROOT:-$(mktemp -d /tmp/gf-two-children.XXXXXX)}"
PORT_A="${PROOF_PORT_A:-44121}"
PORT_B="${PROOF_PORT_B:-44123}"
PROJECT_A="${PROOF_PROJECT_A:-gf-two-child-proof-a}"
PROJECT_B="${PROOF_PROJECT_B:-gf-two-child-proof-b}"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

fail() { echo "FAIL: $*" >&2; exit 1; }
[ "$PORT_A" != "$PORT_B" ] || fail "the two Children need different loopback ports"
[ "$PROJECT_A" != "$PROJECT_B" ] || fail "the two Children need different compose projects"
for project in "$PROJECT_A" "$PROJECT_B"; do
  node "$HERE/node-state.mjs" check-project "$project"
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project")" ] \
    || fail "compose project $project already exists; refusing to touch it"
done
if [ -e "$ROOT/child-a" ] || [ -e "$ROOT/child-b" ]; then
  fail "$ROOT already holds a proof; refusing to overwrite keys"
fi
mkdir -p "$ROOT"
chmod 700 "$ROOT"
touch "$ROOT/.gf-two-child-proof"

cleanup() {
  [ "$KEEP" = 1 ] && { echo "Kept: $ROOT ($PROJECT_A on $PORT_A, $PROJECT_B on $PORT_B)"; return; }
  for project in "$PROJECT_A" "$PROJECT_B"; do
    docker compose -p "$project" down -v --remove-orphans >/dev/null 2>&1 || true
  done
  # Only ever delete a root this script marked as its own proof.
  [ -f "$ROOT/.gf-two-child-proof" ] && rm -rf "$ROOT"
}
trap cleanup EXIT

boot() {
  local label="$1" port="$2" project="$3"
  NODE_DIR="$ROOT/child-$label" NODE_PROJECT="$project" NODE_API_PORT="$port" \
    "$HERE/node.sh" init --name "child-$label-proof" >/dev/null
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
