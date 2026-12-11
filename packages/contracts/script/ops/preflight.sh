#!/usr/bin/env bash
# Full READ-ONLY pre-upgrade preflight. Sends zero transactions.
#
#   ./script/ops/preflight.sh <rpc-url> [new-impl-address]
#
# Runs, in order:
#   1. forge build (fresh artifacts)
#   2. script/ops/check-layout.sh   — append-only vs the LIVE layout baseline
#   3. script/ops/check-event-shape.sh — the record for this chain must match
#                                     the bytecode the proxy runs
#   4. PreflightUpgrade.s.sol       — chain id, impl slot, roles, config,
#                                     solvency, pending proposal, and (when a
#                                     new impl is given) UUPS candidate checks
set -euo pipefail
cd "$(dirname "$0")/../.."

RPC="${1:?usage: preflight.sh <rpc-url> [new-impl-address]}"
NEW_IMPL="${2:-}"
CHAIN_ID="$(cast chain-id --rpc-url "$RPC")"
case "$CHAIN_ID" in
  8453) LAYOUT="deployments/base-mainnet.layout.json" ;;
  84532) LAYOUT="deployments/base-sepolia.layout.json" ;;
  31337) LAYOUT="deployments/base-mainnet.layout.json" ;;
  *) echo "preflight has no layout baseline for chain $CHAIN_ID" >&2; exit 1 ;;
esac

echo "== preflight: building =="
forge build --quiet

echo "== preflight: storage layout vs live baseline =="
./script/ops/check-layout.sh "$LAYOUT"

# An upgrade that changes an event leaves the deployment record stale, and the
# backend's retirement guard reads that record to decide whether it still needs
# its legacy decode. Failing here is the reminder to update it (issue #156).
echo "== preflight: event shapes vs live bytecode =="
./script/ops/check-event-shape.sh --rpc "$RPC"

echo "== preflight: on-chain checks =="
if [ -n "$NEW_IMPL" ]; then
  NEW_IMPL="$NEW_IMPL" forge script script/ops/PreflightUpgrade.s.sol --rpc-url "$RPC"
else
  forge script script/ops/PreflightUpgrade.s.sol --rpc-url "$RPC"
fi

echo ""
echo "PREFLIGHT OK."
