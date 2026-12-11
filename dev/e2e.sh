#!/usr/bin/env bash
# The API end-to-end suite, run the way a signoff must run it: against a stack
# this script brought up itself, on a database with no history.
#
#   ./dev/e2e.sh              purge, boot, run, tear down
#   ./dev/e2e.sh --keep       same, but leave the stack up afterwards
#   ./dev/e2e.sh --dirty      run against the stack that is already up
#
# THE SIGNOFF RUNS dev/e2e-all.sh INSTEAD: the same suite, on a
# boot it shares with the browser suite. This script is for running the API
# suite on its own. The lock, the boot and the teardown are dev/lib/e2e-stack.sh,
# shared by all three scripts, so they cannot drift from each other.
#
# WHY IT PURGES (measured 2026-08-19):
#
#   The suite drives a fixed set of anvil accounts, and every run binds a NEW
#   user to those same wallet addresses, so after a single run some test wallets
#   carry ~28 users and after a night of runs, thousands. A wallet lookup that
#   picks among them arbitrarily (`LIMIT 1`, no ORDER BY) makes ProBought and
#   ReferralClaimed land on somebody else's user.
#
#   GetByWallet orders by created_at (first binder wins), pinned by
#   TestGetByWallet_DuplicateBinding_Integration. The purge stays the default
#   anyway, for two reasons: that fix has not been proven against a database
#   with a night of accumulation behind it, and a signoff wants a known
#   starting state regardless of which bug last exploited a dirty one.
#
#   To make the purge optional, run the suite against a deliberately aged
#   database (a few hundred runs' worth of users on the fixed wallets) and show
#   it green. Until someone does that, this is cheap insurance: a gate that
#   reports failures unrelated to the diff being signed off is one people learn
#   to disbelieve.
#
# WHAT THE PURGE COSTS, AND HOW THAT IS PAID:
#
#   Rebooting per run also means a cold CoinGecko cache per run — the top-coins
#   cache is in-memory with a 10-minute TTL — so against the real API every run
#   re-fetches against the keyless demo tier, and consecutive runs exhaust it
#   ("Status 503: Failed to fetch top coins from CoinGecko"). The design that
#   makes this gate deterministic about the database is what makes it
#   non-deterministic about a third party.
#
#   dev/up.sh points the stack at a canned /coins/markets served by the
#   scheduler dev API (apps/api/scheduler/dev-coingecko.go), so a run makes no
#   CoinGecko requests at all. reset_chain_state.ts fails the suite up front if
#   that fixture is missing, rather than letting it surface as six unrelated
#   503s halfway through.
#
# THE SUITE RUNS ITS FILES IN PARALLEL. `deno test --parallel`
# gives every test FILE its own process. The suite was written for that — per
# file dedicated wallets, and a cross-process per-wallet mkdir lock around the
# voucher issue→submit pair (apps/api/tests/src/utils.ts, issue #138) — and the
# legacy repo ran it that way as `api-parallel`; the v2 port simply never turned
# it on. Measured on the same commit: 54s serial, and the parallel figure is in
# docs/NIGHTLOG.md for 2026-09-06. The flag lives in apps/api/tests/deno.json so
# a bare `deno task e2e` is the same run as this script.
#
# ONE FILE RUNS AFTER THE REST: wallet_resolution_test.ts. It registers a user
# and waits for that user to show up in the admin's unresolved-wallets list,
# while referral_test.ts's `isolateWalletToUser` parks EVERY not-yet-resolved
# user on a synthetic address — on purpose, and for a reason its comment spends
# sixty lines on. Serially the two never met (the file sorts last, and says
# so); in parallel they did, on the first run: 192 passed, that one test
# waited 90s for a user that had been parked. So the task runs it alone,
# afterwards, which is the assumption the file always made, made explicit.
# swap_snapshot_missing_test.ts runs with it, for the reason src/e2e_run.ts
# gives.
#
# --dirty exists for iterating on a single test. Never use it to sign off.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

LF_E2E_KEEP=0
DIRTY=0
for a in "$@"; do
  case "$a" in
    --keep)  LF_E2E_KEEP=1 ;;
    --dirty) DIRTY=1 ;;
    *) echo "usage: dev/e2e.sh [--keep] [--dirty]" >&2; exit 2 ;;
  esac
done

LF_E2E_TAG=e2e
# shellcheck source=dev/lib/container.sh
. "$ROOT/dev/lib/container.sh"
# shellcheck source=dev/lib/e2e-stack.sh
. "$ROOT/dev/lib/e2e-stack.sh"

command -v deno >/dev/null || lf_e2e_die "deno is not installed (brew install deno)"

# The lock, BEFORE the trap. See dev/lib/e2e-stack.sh for why the order matters.
lf_e2e_lock
trap lf_e2e_teardown EXIT

# Compose needs the host path when this script starts inside the tools container.
if [ "$LF_IN_CONTAINER" = 1 ]; then
  if [ -z "${LF_REPO_ROOT:-}" ]; then
    lf_export_repo_root \
      || lf_e2e_die "could not read this container's /workspace mount source — is the docker socket mounted?"
  fi
  lf_e2e_say "containerized: repo on the host at $LF_REPO_ROOT"
fi

lf_e2e_export_urls

if [ "$DIRTY" = 1 ]; then
  lf_e2e_dirty
else
  lf_e2e_boot
fi

lf_e2e_say "running the suite (deno task e2e)"
rc=0
( cd "$ROOT/apps/api/tests" && deno task e2e ) || rc=$?

if [ "$rc" -eq 0 ]; then
  printf '\033[32m[e2e] PASS\033[0m\n'
else
  printf '\033[31m[e2e] FAIL (exit %s)\033[0m — logs in dev/.state/*.log\n' "$rc"
fi
exit "$rc"
