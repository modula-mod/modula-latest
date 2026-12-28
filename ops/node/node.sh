#!/usr/bin/env bash
# One command GreenField Child node. See README.md in this directory.
set -euo pipefail
# Backups hold a full database dump; nothing this script creates is
# world-readable, even before the explicit chmods below.
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export NODE_DIR="${NODE_DIR:-$HERE/.node}"
export NODE_PROJECT="${NODE_PROJECT:-modula-node}"
# Before anything else: a production-like project name is never touched.
node "$HERE/node-state.mjs" check-project "$NODE_PROJECT"
if [ -f "$NODE_DIR/node.json" ]; then
  if [ -z "${NODE_API_PORT:-}" ]; then
    # The path travels as an argument after --, never inside the program
    # text: a NODE_DIR with an apostrophe broke the inline require, a plain
    # relative NODE_DIR was resolved as a module name, not a file, and a
    # leading-dash relative NODE_DIR was parsed as a Node option.
    # Assign before exporting: export masks the substitution exit status,
    # so a malformed node.json used to leave an empty or undefined port
    # and the script ran on anyway. A bad file is refused here instead.
    NODE_API_PORT="$(node -e '
      const path = process.argv[1];
      let parsed;
      try {
        parsed = JSON.parse(require("fs").readFileSync(path, "utf8"));
      } catch {
        console.error("node.sh: " + path + " could not be read as JSON; refusing to guess the node port");
        process.exit(1);
      }
      const port = parsed && typeof parsed === "object" ? parsed.api_port : undefined;
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        console.error("node.sh: " + path + " api_port must be an integer 1024..65535");
        process.exit(1);
      }
      console.log(port);
    ' -- "$NODE_DIR/node.json")"
  fi
  export NODE_API_PORT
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
  [ -f "$NODE_DIR/node.json" ] || { echo "No node yet. Run: ./node.sh init" >&2; exit 1; }
  # Splits a pre-split shared node.env into per-service files, once.
  node "$HERE/node-state.mjs" ensure-env "$NODE_DIR"
}
migrate_and_pin() {
  compose up -d --wait postgres
  compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 < "$HERE/init-roles.sql" >/dev/null
  compose --profile tools run --rm migrate
  compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 < "$HERE/bootstrap-empty.sql" >/dev/null
  # Only after the migration run succeeded, and before the API starts:
  # the pin must name what the database now has, not the init-time tip,
  # or readiness reports a migration mismatch forever.
  node "$HERE/node-state.mjs" refresh-pin "$NODE_DIR"
}
case "${1:-help}" in
  init)
    shift; node "$HERE/init-node.mjs" --out "$NODE_DIR" --port "$NODE_API_PORT" "$@"
    ;;
  up)
    need_init
    compose build api worker
    migrate_and_pin
    compose up -d api worker
    echo "Node starting on http://127.0.0.1:$NODE_API_PORT (loopback only)"
    ;;
  health)
    need_init
    curl -fsS "http://127.0.0.1:$NODE_API_PORT/v1/health/live"; echo
    curl -fsS "http://127.0.0.1:$NODE_API_PORT/v1/health/ready"; echo
    curl -fsS "http://127.0.0.1:$NODE_API_PORT/v1/version"; echo
    manifest_status=0
    if ! verify_output="$(node "$REPO/tools/node-bootstrap/bootstrap-node.mjs" verify "$NODE_DIR/node-manifest.json" 2>&1)"; then
      echo "$verify_output" >&2
      case "$verify_output" in
        *": EXPIRED")
          # A 7-day local-proof manifest expiring is not a sick node.
          echo "The services above answered; only the local-proof manifest has expired (7-day limit, see README). Re-issue belongs to the directory runtime, which does not exist yet." >&2
          manifest_status=2
          ;;
        *) exit 1 ;;
      esac
    else
      echo "$verify_output"
    fi
    compose ps
    exit "$manifest_status"
    ;;
  down) need_init; compose down ;;
  logs) need_init; shift; compose logs --tail=100 "$@" ;;
  backup)
    need_init
    dest="${2:-$NODE_DIR/backups/$(date -u +%Y%m%dT%H%M%SZ)}"
    mkdir -p "$dest"
    chmod 700 "$dest"
    # Quiesce writers so the dump and the media tar are one state, not
    # two moments of a live node. Whatever was running is restarted,
    # including when the backup itself fails.
    running="$(compose ps --services --filter status=running)"
    restart_services=()
    for service in api worker; do
      if printf '%s\n' "$running" | grep -qx "$service"; then restart_services+=("$service"); fi
    done
    restart_writers() {
      if [ "${#restart_services[@]}" -gt 0 ]; then compose up -d "${restart_services[@]}"; fi
    }
    trap restart_writers EXIT
    compose stop api worker
    compose up -d --wait postgres
    compose exec -T postgres pg_dump -U modula -d modula --no-owner | gzip > "$dest/database.sql.gz"
    compose run --rm --no-deps -T media-init tar -C /var/lib/modula -cf - greenfield-media > "$dest/media.tar"
    cp "$NODE_DIR/node-manifest.json" "$NODE_DIR/node.json" "$dest/"
    (cd "$dest" && sha256sum database.sql.gz media.tar node-manifest.json node.json > SHA256SUMS)
    chmod 600 "$dest/database.sql.gz" "$dest/media.tar" "$dest/node-manifest.json" "$dest/node.json" "$dest/SHA256SUMS"
    trap - EXIT
    restart_writers
    echo "Backup in $dest (0700, files 0600; writers were stopped for a consistent pair)"
    echo "Keys and env files are NOT in this backup. Back them up separately, encrypted, or the node identity cannot be recovered."
    ;;
  restore)
    need_init
    src="${2:?usage: ./node.sh restore <backup-dir> --yes}"
    [ "${3:-}" = "--yes" ] || { echo "Restore replaces this node database and media. Re-run with --yes." >&2; exit 1; }
    # Identity first, before checksums and before anything is stopped:
    # a backup from another node is refused outright, no override.
    node "$HERE/node-state.mjs" check-restore "$NODE_DIR" "$src"
    (cd "$src" && sha256sum -c SHA256SUMS)
    if tar -tf "$src/media.tar" | grep -Ev '^greenfield-media(/|$)' | grep -q . \
      || tar -tf "$src/media.tar" | grep -Eq '(^|/)\.\.(/|$)'; then
      echo "media.tar contains paths outside greenfield-media. Refusing to restore." >&2
      exit 1
    fi
    compose stop api worker
    compose up -d --wait postgres
    compose exec -T postgres psql -U modula -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE modula WITH (FORCE)" -c "CREATE DATABASE modula OWNER modula"
    gzip -dc "$src/database.sql.gz" | compose exec -T postgres psql -U modula -d modula -v ON_ERROR_STOP=1 >/dev/null
    # Media replaced, not merged, and before the API starts, so the
    # restored node is the backup state and never serves a half-restore.
    compose run --rm --no-deps -T media-init sh -ceu 'find /var/lib/modula/greenfield-media -mindepth 1 -delete && tar -C /var/lib/modula -xf - && chown -R modula:modula /var/lib/modula/greenfield-media' < "$src/media.tar"
    compose up -d api worker
    echo "Restored from $src"
    ;;
  update)
    need_init
    echo "Updating code only. Keys, env, database and media volumes are kept."
    echo "Take a backup first if you have not: ./node.sh backup"
    git -C "$REPO" pull --ff-only
    compose build api worker
    compose stop api worker
    migrate_and_pin
    compose up -d api worker
    ;;
  static)
    need_init; node "$HERE/static-identity.mjs" "$NODE_DIR" "${2:-$NODE_DIR/static}"
    ;;
  *)
    echo "usage: ./node.sh init|up|health|down|logs|backup|restore <dir> --yes|update|static"
    ;;
esac
