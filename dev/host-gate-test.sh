#!/usr/bin/env bash
# dev/lib/host-gate.sh: the load guard on fake readings, and the cache seed on
# throwaway volumes.
#
#   ./dev/host-gate-test.sh
#
# A guard that never waits lets a gate start on a busy host and fail on
# timeouts. A seed that copies the wrong files shares deploy keypairs across
# stacks. Runs on every signoff from dev/ci-local.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh
# shellcheck source=dev/lib/host-gate.sh
. dev/lib/host-gate.sh

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-host-gate-test.XXXXXX")"
SRC="leaguefun-hgtest-$$-src"
DST="leaguefun-hgtest-$$-dst"
cleanup() {
  rm -rf "$TMP"
  docker volume ls -q | grep -E "^leaguefun-hgtest-$$-" | xargs docker volume rm >/dev/null 2>&1 || true
}
trap cleanup EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# ---- the load guard ---------------------------------------------------------
# Each call to lf_host_load1 returns the next line of $TMP/loads.
lf_host_load1() {
  local n
  n="$(cat "$TMP/calls")"
  echo $((n + 1)) > "$TMP/calls"
  sed -n "$((n + 1))p" "$TMP/loads"
}
guard() { # readings... -> exit status of the guard; $TMP/calls holds the reads
  printf '%s\n' "$@" > "$TMP/loads"
  echo 0 > "$TMP/calls"
  LF_SIGNOFF_MAX_LOAD=6 LF_SIGNOFF_WAIT_MAX=60 LF_SIGNOFF_WAIT_INTERVAL=0 \
    lf_wait_for_quiet_host > "$TMP/out" 2>&1
}

echo "load guard:"
if guard 3; then ok "a quiet host starts at once"; else bad "a quiet host did not start"; fi
if guard 6; then ok "a load at the ceiling starts"; else bad "a load at the ceiling did not start"; fi
if guard 20 12 5 && [ "$(cat "$TMP/calls")" = 3 ]; then
  ok "a busy host waits, then starts when the load falls"
else
  bad "a busy host: want a start on the third reading, got $(cat "$TMP/calls") reads"
fi
LF_SIGNOFF_WAIT_INTERVAL=0
if printf '%s\n' 20 20 20 > "$TMP/loads" && echo 0 > "$TMP/calls" \
   && LF_SIGNOFF_MAX_LOAD=6 LF_SIGNOFF_WAIT_MAX=0 lf_wait_for_quiet_host > "$TMP/out" 2>&1; then
  bad "a host that stays busy started anyway"
else
  ok "a host that stays busy fails after the time limit"
fi
got="$(unset LF_SIGNOFF_MAX_LOAD; lf_host_cpus() { echo 10; }; lf_host_load_max)"
[ "$got" = 6 ] && ok "the default ceiling is 6 on 10 CPUs" || bad "default ceiling on 10 CPUs: want 6, got $got"
got="$(unset LF_SIGNOFF_MAX_LOAD; lf_host_cpus() { echo 1; }; lf_host_load_max)"
[ "$got" = 1 ] && ok "the default ceiling is never 0" || bad "default ceiling on 1 CPU: want 1, got $got"

# ---- the seed keys match compose ---------------------------------------------
echo "seed volumes:"
for key in $LF_SEED_VOLUMES; do
  if grep -qF "name: \${LF_STACK_PROJECT:-leaguefun}-$key" dev/compose.yaml; then
    ok "$key is a per-project volume in dev/compose.yaml"
  else
    bad "$key is not a per-project volume in dev/compose.yaml"
  fi
done

# ---- the seed copy ------------------------------------------------------------
echo "seed copy:"
IMG="leaguefun-dev:${LF_STACK_IMAGE_TAG:-local}"
if ! docker image inspect "$IMG" >/dev/null 2>&1; then
  bad "no image $IMG to run the copy with"
else
  docker volume create "$SRC-solana-target" >/dev/null
  docker run --rm --network none --entrypoint sh -v "$SRC-solana-target:/t" "$IMG" -c \
    'mkdir -p /t/debug/deps /t/deploy /t/validator-test.abc && echo d > /t/debug/deps/lib.rlib \
     && echo k > /t/deploy/keypair.json && echo l > /t/validator-test.abc/ledger'
  export LF_SEED_IN_CONTAINER=1
  LF_SEED_SOURCE_PROJECT="$SRC" LF_STACK_PROJECT="$DST" lf_seed_stack_caches > "$TMP/out" 2>&1
  list="$(docker run --rm --network none --entrypoint sh -v "$DST-solana-target:/t:ro" "$IMG" -c \
    'cd /t && find . -type f | sort')"
  [ "$list" = "./debug/deps/lib.rlib" ] && ok "the copy keeps the build and leaves out deploy and validator-test.*" \
    || bad "copied files: want ./debug/deps/lib.rlib only, got: $list"
  label="$(docker volume inspect -f '{{index .Labels "com.docker.compose.project"}}' "$DST-solana-target")"
  [ "$label" = "$DST" ] && ok "the seeded volume carries the compose project label" \
    || bad "compose project label: want $DST, got '$label'"
  if docker volume inspect "$DST-forge-out" >/dev/null 2>&1; then
    bad "a volume with no source was created"
  else
    ok "a volume with no source is left for compose to create"
  fi
  # A second seed must not touch a volume that exists.
  docker run --rm --network none --entrypoint sh -v "$DST-solana-target:/t" "$IMG" -c 'echo mine > /t/own'
  LF_SEED_SOURCE_PROJECT="$SRC" LF_STACK_PROJECT="$DST" lf_seed_stack_caches > "$TMP/out" 2>&1
  own="$(docker run --rm --network none --entrypoint sh -v "$DST-solana-target:/t:ro" "$IMG" -c 'cat /t/own')"
  [ "$own" = mine ] && ok "an existing volume is never seeded again" || bad "an existing volume was rewritten"
  if LF_SEED_SOURCE_PROJECT="$SRC" LF_STACK_PROJECT="$SRC" lf_seed_stack_caches > "$TMP/out" 2>&1 \
     && [ ! -s "$TMP/out" ]; then
    ok "the source project is never seeded from itself"
  else
    bad "seeding the source project printed: $(cat "$TMP/out")"
  fi
fi

[ "$FAIL" = 0 ] && echo "host gate: all good" || { echo "host gate: FAILED"; exit 1; }
