#!/usr/bin/env bash
# The end-to-end suites on ONE boot — the signoff path. The dual-chain suite
# (dev/lib/e2e-chains.sh) runs third, after the two described below.
#
#   ./dev/e2e-all.sh              purge, boot, browser, API and dual-chain suites, tear down
#   ./dev/e2e-all.sh --keep       same, but leave the stack up afterwards
#   --skip-web, --skip-api, --skip-chains   leave that suite out; the order of
#                                 the others stays the same. dev/ci-local.sh
#                                 passes these when a change gate rules a
#                                 suite out.
#
# ORDER IS THE WHOLE DESIGN. The browser suite runs FIRST. The seeded leagues
# are its fixture — `openJoinConfirm` clicks the first "Join League" on the
# grid and asserts against the paid league's confirm dialog — and the API suite
# deliberately drives those same leagues through their entire lifecycle. Run
# the other way round, the browser suite would be asserting usability against
# leagues that have been played out: a fixture that changes under you. That is
# why the two scripts each booted their own stack until now.
#
# The browser suite in the other position costs the API suite nothing. It
# browses, signs in as anvil accounts, opens dialogs and closes them; its
# playwright.config.ts states that no test joins, pays or writes anything the
# next test could observe, which is what lets it run fully parallel. The users
# its sign-ins create are bound to wallets the API suite also binds new users
# to on every run — the case GetByWallet's first-binder-wins ordering was fixed
# for (dev/e2e.sh header). The API suite's own first act, reset_chain_state.ts,
# then unlinks every league from the chain before a test looks at one.
#
# What that buys: one `dev/up.sh` instead of two. Measured on the
# 10-CPU host: the second boot was 43s of the browser job's 114s.
#
# EVERY SUITE RUNS EVEN IF AN EARLIER ONE FAILS. A signoff that stopped at the
# first red would report one failure per run, and each later one would cost a
# full re-run to discover. Every result is printed, and the exit status is
# non-zero if any suite failed.
#
# There is deliberately no --dirty: that flag exists for iterating on ONE test,
# which is dev/e2e.sh --dirty or dev/e2e-web.sh --dirty.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

LF_E2E_KEEP=0
RUN_WEB=1; RUN_API=1; RUN_CHAINS=1
for a in "$@"; do
  case "$a" in
    --keep) LF_E2E_KEEP=1 ;;
    --skip-web) RUN_WEB=0 ;;
    --skip-api) RUN_API=0 ;;
    --skip-chains) RUN_CHAINS=0 ;;
    *) echo "usage: dev/e2e-all.sh [--keep] [--skip-web] [--skip-api] [--skip-chains]" >&2; exit 2 ;;
  esac
done
[ "$RUN_WEB$RUN_API$RUN_CHAINS" = 000 ] && { echo "dev/e2e-all.sh: every suite is skipped" >&2; exit 2; }

LF_E2E_TAG=e2e-all
# shellcheck source=dev/lib/container.sh
. "$ROOT/dev/lib/container.sh"
# shellcheck source=dev/lib/e2e-stack.sh
. "$ROOT/dev/lib/e2e-stack.sh"
# shellcheck source=dev/lib/e2e-web.sh
. "$ROOT/dev/lib/e2e-web.sh"
# shellcheck source=dev/lib/e2e-chains.sh
. "$ROOT/dev/lib/e2e-chains.sh"

command -v deno >/dev/null || lf_e2e_die "deno is not installed"

# The lock, BEFORE the trap. See dev/lib/e2e-stack.sh for why the order matters.
lf_e2e_lock
trap lf_e2e_teardown EXIT

lf_export_repo_root \
  || lf_e2e_die "could not read this container's /workspace mount source — is the docker socket mounted?"
lf_e2e_export_urls

t0=$SECONDS
lf_e2e_boot
boot_s=$((SECONDS - t0))

# 1. the browser suite, on the untouched seeded pair
web_rc=0; t0=$SECONDS
[ "$RUN_WEB" = 0 ] || lf_e2e_web_run || web_rc=$?
web_s=$((SECONDS - t0))

# 2. the API suite, which plays the seeded pair out
api_rc=0
if [ "$RUN_API" = 1 ]; then
  t0=$SECONDS
  lf_e2e_say "running the API suite (deno task e2e)"
  ( cd "$ROOT/apps/api/tests" && deno task e2e ) || api_rc=$?
  api_s=$((SECONDS - t0))
  if [ "$api_rc" -eq 0 ]; then
    printf '\033[32m[e2e-all] API suite PASS\033[0m (%ss)\n' "$((SECONDS - t0))"
  else
    printf '\033[31m[e2e-all] API suite FAIL (exit %s)\033[0m — logs in dev/.state/*.log\n' "$api_rc"
  fi
fi

# 3. the dual-chain suite, last: it restarts the scheduler and takes each
#    chain down in turn (dev/lib/e2e-chains.sh)
chains_rc=0; t0=$SECONDS
[ "$RUN_CHAINS" = 0 ] || lf_e2e_chains_run || chains_rc=$?
chains_s=$((SECONDS - t0))

rc=0
[ "$web_rc" -eq 0 ] || rc=1
[ "$api_rc" -eq 0 ] || rc=1
[ "$chains_rc" -eq 0 ] || rc=1
outcome() { # ran rc
  if [ "$1" = 0 ]; then echo skipped; elif [ "$2" -eq 0 ]; then echo PASS; else echo FAIL; fi
}
summary="browser: $(outcome "$RUN_WEB" "$web_rc"), API: $(outcome "$RUN_API" "$api_rc"), dual-chain: $(outcome "$RUN_CHAINS" "$chains_rc")"
# The teardown runs in the EXIT trap, after this line, so it is not counted.
printf '[e2e-all] times: boot %ss | browser %ss | API %ss | dual-chain %ss\n' \
  "$boot_s" "$web_s" "${api_s:-0}" "$chains_s"
if [ "$rc" -eq 0 ]; then
  printf '\033[32m[e2e-all] PASS\033[0m — %s, one boot\n' "$summary"
else
  printf '\033[31m[e2e-all] FAIL\033[0m — %s\n' "$summary"
fi
exit "$rc"
