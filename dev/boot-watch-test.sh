#!/usr/bin/env bash
# The e2e boot watcher, asserted without a stack: dev/lib/e2e-stack.sh's
# lf_e2e_boot_failed against sample lines from dev/up.sh's log.
#
#   ./dev/boot-watch-test.sh
#
# A false match aborts a healthy boot and fails a signoff on a green branch.
# A missed match waits out the whole boot budget. Runs on every signoff from
# dev/ci-local.sh, in well under a second.
set -euo pipefail
cd "$(dirname "$0")/.."
. dev/lib/e2e-stack.sh

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-boot-watch-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# expect <aborts|boots> <name> <log line>
expect() {
  printf '%b\n' "$3" > "$TMP/log"
  local got=boots
  lf_e2e_boot_failed "$TMP/log" && got=aborts
  if [ "$got" = "$1" ]; then ok "$2 $1"; else bad "$2: want $1, got $got"; fi
}

echo "e2e boot watcher:"

# The boot scripts' own error lines, in color as their `die` prints them.
expect aborts "dev/up.sh die" '\033[1;31m[up] ERROR:\033[0m db did not become healthy'
expect aborts "an entrypoint die under a compose prefix" \
  'leaguefun-migrate-1  | \033[1;31m[migrate] ERROR:\033[0m migration failed'

# An unrelated Postgres failure must still abort: the matcher is broad and
# excludes nothing.
expect aborts "an unrelated Postgres ERROR line" \
  'leaguefun-dev-db  | 2026-09-19 10:00:00.000 UTC [200] ERROR:  relation "leagues" does not exist'

# #291 used to carve this exact line out as a known-benign race. #291's fix
# makes the race a no-op instead of this ERROR, so the line now means a
# DIFFERENT league genuinely holds the contract id, and the matcher aborts on
# it like any other Postgres error.
expect aborts "the leagues_contract_league_id_key duplicate-key line" \
  'leaguefun-leaguefun-signoff-283-dev-db  | 2026-09-18 17:19:07.656 UTC [145] ERROR:  duplicate key value violates unique constraint "leagues_contract_league_id_key"'

# A scheduler INFO record whose message begins "ERROR:" carries no `] ERROR:`
# substring (no bracket precedes it), so it never matched either pattern. Kept
# as a regression guard against a bare `ERROR:` match, which the boot watcher
# deliberately does not use (see the comment above lf_e2e_boot_failed).
expect boots "a scheduler INFO line with an ERROR: message" \
  'leaguefun-scheduler-1  | {"time":"2026-09-18T17:19:07Z","level":"INFO","msg":"ERROR: handleLeagueCreated: voucherLeagueId x (contract id 2, tx=0x1) matches no pending_leagues row — event SKIPPED, manual reconciliation required"}'

# No error at all.
expect boots "a clean boot log" '\033[1;36m[up]\033[0m ALL UP'

if [ "$FAIL" = 0 ]; then printf '\033[1;32mboot watcher: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mboot watcher: FAILURES above\033[0m\n' >&2
exit 1
