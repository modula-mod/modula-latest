#!/usr/bin/env bash
# Refusal guards of prove-two-children.sh, without booting anything.
#
# A docker stub on PATH reports only the pre-existing state each case asks
# for (and logs every call), so this proves the script's refusal branches
# deterministically and creates no real container, volume or network. It
# does not prove Docker CLI semantics, and it never reaches the proof
# itself: every case must be refused during preflight.
#
# Cases: unknown or extra arguments (refused before Docker or the root is
# touched), an existing PROOF_ROOT holding unrelated contents (contents, mode
# and absence of any marker all preserved, Docker never called), a
# dangling-symlink PROOF_ROOT, and container-, volume- and network-only
# project state plus an unlabelled volume under the exact name compose
# would adopt (in each case the supplied root is never created and no
# compose teardown is attempted).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d /tmp/gf-two-children-refusal.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
LOG="$WORK/docker.log"
OUT="$WORK/out.txt"

mkdir "$WORK/bin"
cat > "$WORK/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$DOCKER_STUB_LOG"
matches() { local p="$1"; shift; case "$*" in *"project=$p"*) return 0 ;; *) return 1 ;; esac; }
if [ "$1" = ps ]; then
  if [ -n "${STUB_CONTAINER_PROJECT:-}" ] && matches "$STUB_CONTAINER_PROJECT" "$@"; then
    echo stub-container
  fi
  exit 0
fi
if [ "$1 $2" = "volume ls" ]; then
  if [ -n "${STUB_VOLUME_PROJECT:-}" ] && matches "$STUB_VOLUME_PROJECT" "$@"; then
    echo stub-volume
  fi
  exit 0
fi
if [ "$1 $2" = "network ls" ]; then
  if [ -n "${STUB_NETWORK_PROJECT:-}" ] && matches "$STUB_NETWORK_PROJECT" "$@"; then
    echo stub-network
  fi
  exit 0
fi
if [ "$1 $2" = "volume inspect" ]; then
  [ "$3" = "${STUB_VOLUME_NAME:-}" ]
  exit
fi
if [ "$1 $2" = "network inspect" ] || [ "$1 $2" = "container inspect" ]; then
  exit 1
fi
echo "unexpected docker call: $*" >&2
exit 99
STUB
chmod +x "$WORK/bin/docker"

fail() { echo "FAIL: $*" >&2; echo "--- script output ---" >&2; cat "$OUT" >&2; exit 1; }

# attempt <env assignment>... -- the script must refuse, and must never
# attempt a compose teardown of state it did not create.
attempt() {
  : > "$LOG"
  if env PATH="$WORK/bin:$PATH" DOCKER_STUB_LOG="$LOG" \
      PROOF_PROJECT_A=gf-proof-refusal-a PROOF_PROJECT_B=gf-proof-refusal-b \
      PROOF_PORT_A=44131 PROOF_PORT_B=44133 \
      "$@" "$HERE/prove-two-children.sh" > "$OUT" 2>&1; then
    fail "prove-two-children.sh succeeded where it had to refuse ($*)"
  fi
  if grep -q '^compose ' "$LOG"; then
    fail "a compose teardown was attempted for state this run did not create ($*)"
  fi
}
expect() { grep -qF "$1" "$OUT" || fail "expected refusal mentioning: $1"; }

# attempt_args <root> <arg>... -- anything but no arguments or a lone
# --keep must be refused as usage, before Docker is called and without
# creating the root. The stub is told project A already has containers, so
# even a regression that accepted the arguments stops in preflight and can
# never boot anything.
attempt_args() {
  local root="$1"; shift
  : > "$LOG"
  if env PATH="$WORK/bin:$PATH" DOCKER_STUB_LOG="$LOG" \
      PROOF_PROJECT_A=gf-proof-refusal-a PROOF_PROJECT_B=gf-proof-refusal-b \
      PROOF_PORT_A=44131 PROOF_PORT_B=44133 PROOF_ROOT="$root" \
      STUB_CONTAINER_PROJECT=gf-proof-refusal-a \
      "$HERE/prove-two-children.sh" "$@" > "$OUT" 2>&1; then
    fail "prove-two-children.sh succeeded with arguments it had to refuse ($*)"
  fi
  expect "usage: prove-two-children.sh [--keep]"
  [ ! -s "$LOG" ] || fail "Docker was touched before bad arguments were refused ($*)"
  not_created "$root"
}
not_created() { if [ -e "$1" ] || [ -L "$1" ]; then fail "refused run created $1"; fi; }

# 0. Unknown or extra arguments never boot anything: --help is not a
#    request to start two Children, and a --keep typo must not silently
#    run the proof and then delete it.
attempt_args "$WORK/arg-help" --help
attempt_args "$WORK/arg-typo" --keepp
attempt_args "$WORK/arg-extra" --keep extra
attempt_args "$WORK/arg-positional" extra
# A lone --keep is still accepted: it gets past argument handling and is
# stopped only by the stubbed pre-existing containers.
: > "$LOG"
if env PATH="$WORK/bin:$PATH" DOCKER_STUB_LOG="$LOG" \
    PROOF_PROJECT_A=gf-proof-refusal-a PROOF_PROJECT_B=gf-proof-refusal-b \
    PROOF_PORT_A=44131 PROOF_PORT_B=44133 PROOF_ROOT="$WORK/arg-keep" \
    STUB_CONTAINER_PROJECT=gf-proof-refusal-a \
    "$HERE/prove-two-children.sh" --keep > "$OUT" 2>&1; then
  fail "prove-two-children.sh --keep succeeded against pre-existing containers"
fi
expect "compose project gf-proof-refusal-a already has containers; refusing to touch it"
not_created "$WORK/arg-keep"

# 1. Existing operator directory with unrelated contents.
EXISTING="$WORK/operator"
mkdir "$EXISTING"
printf 'do not touch\n' > "$EXISTING/notes.txt"
chmod 755 "$EXISTING"
attempt PROOF_ROOT="$EXISTING"
expect "PROOF_ROOT $EXISTING already exists; refusing to reuse or delete it"
[ "$(cat "$EXISTING/notes.txt")" = "do not touch" ] || fail "existing contents were changed"
[ "$(stat -c %a "$EXISTING")" = 755 ] || fail "existing directory mode was changed"
[ ! -e "$EXISTING/.gf-two-child-proof" ] || fail "existing directory was marked as a proof"
if [ -e "$EXISTING/child-a" ] || [ -e "$EXISTING/child-b" ]; then fail "children were created in an existing directory"; fi
[ ! -s "$LOG" ] || fail "Docker was touched before the existing root was refused"

# 2. A dangling symlink is an existing path too.
ln -s "$WORK/nowhere" "$WORK/link"
attempt PROOF_ROOT="$WORK/link"
expect "already exists; refusing to reuse or delete it"
[ -L "$WORK/link" ] || fail "dangling symlink was removed"

# 3. Container-only, volume-only and network-only project state, and an
#    unlabelled volume under the exact name compose would adopt (on
#    project B, so both projects are shown to be checked). The supplied
#    root must not be created in any of these.
attempt PROOF_ROOT="$WORK/new-containers" STUB_CONTAINER_PROJECT=gf-proof-refusal-a
expect "compose project gf-proof-refusal-a already has containers; refusing to touch it"
not_created "$WORK/new-containers"

attempt PROOF_ROOT="$WORK/new-volumes" STUB_VOLUME_PROJECT=gf-proof-refusal-a
expect "compose project gf-proof-refusal-a already has volumes; refusing to touch it"
not_created "$WORK/new-volumes"

attempt PROOF_ROOT="$WORK/new-networks" STUB_NETWORK_PROJECT=gf-proof-refusal-b
expect "compose project gf-proof-refusal-b already has networks; refusing to touch it"
not_created "$WORK/new-networks"

attempt PROOF_ROOT="$WORK/new-unlabelled" STUB_VOLUME_NAME=gf-proof-refusal-b_pg_data
expect "volume gf-proof-refusal-b_pg_data already exists; refusing to touch it"
not_created "$WORK/new-unlabelled"

echo "PASS prove-two-children refusal guards (bad arguments, existing root, symlink, containers, volumes, networks, unlabelled volume)"
