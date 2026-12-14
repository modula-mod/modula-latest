#!/usr/bin/env bash
# One command GreenField Child node. See README.md in this directory.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export NODE_DIR="${NODE_DIR:-$HERE/.node}"
export NODE_PROJECT="${NODE_PROJECT:-modula-node}"
if [ -f "$NODE_DIR/node.json" ]; then
  export NODE_API_PORT="${NODE_API_PORT:-$(node -e "console.log(require('$NODE_DIR/node.json').api_port)")}"
else
  export NODE_API_PORT="${NODE_API_PORT:-44020}"
fi
if [ -z "${MODULA_MODULE_STANDARD_DIR:-}" ]; then
  for candidate in /root/modula-mod/modula-module-standard "$REPO/../modula-module-standard" "$REPO/../modula-mod/modula-module-standard"; do
    if [ -d "$candidate" ]; then MODULA_MODULE_STANDARD_DIR="$candidate"; break; fi
  done
fi
export MODULA_MODULE_STANDARD_DIR="${MODULA_MODULE_STANDARD_DIR:-}"
compose() {
  if [ -z "$MODULA_MODULE_STANDARD_DIR" ] || [ ! -d "$MODULA_MODULE_STANDARD_DIR" ]; then
    echo "modula-module-standard checkout not found. Set MODULA_MODULE_STANDARD_DIR to it." >&2
    echo "The API/worker Dockerfiles require it as a build context; a node cannot be built from this repo alone today." >&2
    exit 1
  fi
  docker compose -p "$NODE_PROJECT" -f "$HERE/compose.node.yml" "$@"
}
need_init() {
  [ -f "$NODE_DIR/node.env" ] || { echo "No node yet. Run: ./node.sh init" >&2; exit 1; }
}
case "${1:-help}" in
  init)
    shift; node "$HERE/init-node.mjs" --out "$NODE_DIR" --port "$NODE_API_PORT" "$@"
    ;;
  up)
    need_init
    compose build api worker
    compose up -d --wait postgres
    compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 < "$HERE/init-roles.sql" >/dev/null
    compose --profile tools run --rm migrate
    compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 < "$HERE/bootstrap-empty.sql" >/dev/null
    compose up -d api worker
    echo "Node starting on http://127.0.0.1:$NODE_API_PORT (loopback only)"
    ;;
  health)
    need_init
    curl -fsS "http://127.0.0.1:$NODE_API_PORT/v1/health/live"; echo
    curl -fsS "http://127.0.0.1:$NODE_API_PORT/v1/health/ready"; echo
    curl -fsS "http://127.0.0.1:$NODE_API_PORT/v1/version"; echo
    node "$REPO/tools/node-bootstrap/bootstrap-node.mjs" verify "$NODE_DIR/node-manifest.json"
    compose ps
    ;;
  down) need_init; compose down ;;
  logs) need_init; shift; compose logs --tail=100 "$@" ;;
  backup)
    need_init
    dest="${2:-$NODE_DIR/backups/$(date -u +%Y%m%dT%H%M%SZ)}"
    mkdir -p "$dest"
    compose exec -T postgres pg_dump -U modula -d modula --no-owner | gzip > "$dest/database.sql.gz"
    compose exec -T api tar -C /var/lib/modula -cf - greenfield-media > "$dest/media.tar"
    cp "$NODE_DIR/node-manifest.json" "$NODE_DIR/node.json" "$dest/"
    (cd "$dest" && sha256sum database.sql.gz media.tar node-manifest.json node.json > SHA256SUMS)
    echo "Backup in $dest"
    echo "Keys and node.env are NOT in this backup. Back them up separately, encrypted, or the node identity cannot be recovered."
    ;;
  restore)
    need_init
    src="${2:?usage: ./node.sh restore <backup-dir> --yes}"
    [ "${3:-}" = "--yes" ] || { echo "Restore replaces this node database and media. Re-run with --yes." >&2; exit 1; }
    (cd "$src" && sha256sum -c SHA256SUMS)
    compose stop api worker
    compose up -d postgres
    compose exec -T postgres psql -U modula -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE modula WITH (FORCE)" -c "CREATE DATABASE modula OWNER modula"
    gzip -dc "$src/database.sql.gz" | compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 >/dev/null
    compose up -d api
    compose exec -T api tar -C /var/lib/modula -xf - < "$src/media.tar"
    compose up -d worker
    echo "Restored from $src"
    ;;
  update)
    need_init
    echo "Updating code only. Keys, env, database and media volumes are kept."
    echo "Take a backup first if you have not: ./node.sh backup"
    git -C "$REPO" pull --ff-only
    compose build api worker
    compose up -d --wait postgres
    compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 < "$HERE/init-roles.sql" >/dev/null
    compose --profile tools run --rm migrate
    compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 < "$HERE/bootstrap-empty.sql" >/dev/null
    compose up -d api worker
    ;;
  static)
    need_init; node "$HERE/static-identity.mjs" "$NODE_DIR" "${2:-$NODE_DIR/static}"
    ;;
  *)
    echo "usage: ./node.sh init|up|health|down|logs|backup|restore <dir> --yes|update|static"
    ;;
esac
