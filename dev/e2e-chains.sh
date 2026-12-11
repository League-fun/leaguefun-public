#!/usr/bin/env bash
# The dual-chain suite: both money paths on the local EVM chain and the local
# Solana validator, publish and claim, a scheduler restart, and one chain's outage.
#
#   ./dev/e2e-chains.sh            purge, boot, run the suite, tear down
#   ./dev/e2e-chains.sh --keep     same, but leave the stack (and the seeded
#                                  leagues on both chains) running
#   ./dev/e2e-chains.sh --dirty    run against the stack that is already up
#
# dev/e2e-all.sh runs the same suite after the browser and API suites.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

LF_E2E_KEEP=0
DIRTY=0
for a in "$@"; do
  case "$a" in
    --keep)  LF_E2E_KEEP=1 ;;
    --dirty) DIRTY=1 ;;
    *) echo "usage: dev/e2e-chains.sh [--keep] [--dirty]" >&2; exit 2 ;;
  esac
done

LF_E2E_TAG=e2e-chains
# shellcheck source=dev/lib/container.sh
. "$ROOT/dev/lib/container.sh"
# shellcheck source=dev/lib/e2e-stack.sh
. "$ROOT/dev/lib/e2e-stack.sh"
# shellcheck source=dev/lib/e2e-chains.sh
. "$ROOT/dev/lib/e2e-chains.sh"

lf_e2e_lock
trap lf_e2e_teardown EXIT

API_HOST=127.0.0.1; SCHED_HOST=127.0.0.1; RPC_HOST=127.0.0.1
if [ "$LF_IN_CONTAINER" = 1 ]; then
  API_HOST=api; SCHED_HOST=scheduler; RPC_HOST=chain
  lf_export_repo_root \
    || lf_e2e_die "could not read this container's /workspace mount source — is the docker socket mounted?"
fi
export LF_E2E_API_URL="${LF_E2E_API_URL:-http://$API_HOST:8080}"
export LF_E2E_SCHED_URL="${LF_E2E_SCHED_URL:-http://$SCHED_HOST:8081}"
export LF_E2E_RPC_URL="${LF_E2E_RPC_URL:-http://$RPC_HOST:8545}"

if [ "$DIRTY" = 1 ]; then
  lf_e2e_dirty
else
  lf_e2e_boot
fi
lf_e2e_chains_run
