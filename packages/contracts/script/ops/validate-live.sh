#!/usr/bin/env bash
# READ-ONLY validation of this repo against a LIVE Base Gateway.
#
#   ./script/ops/validate-live.sh [rpc-url]     (default https://mainnet.base.org)
#
# Runs:
#   1. forge build
#   2. script/ops/check-layout.sh — current source layout must extend the
#      committed live baseline (append-only)
#   3. script/ops/check-event-shape.sh — the mainnet record's declared event
#      shapes must match the bytecode the proxy runs
#   4. ValidateLive.s.sol — impl slot, roles, config, solvency vs
#      deployments/base-mainnet.json, plus a report of the v-next delta
#      between this source tree and the live implementation
set -euo pipefail
cd "$(dirname "$0")/../.."

RPC="${1:-https://mainnet.base.org}"
CHAIN_ID="$(cast chain-id --rpc-url "$RPC")"
case "$CHAIN_ID" in
  8453)
    MANIFEST="deployments/base-mainnet.json"
    LAYOUT="deployments/base-mainnet.layout.json"
    ;;
  84532)
    MANIFEST="deployments/base-sepolia.json"
    LAYOUT="deployments/base-sepolia.layout.json"
    ;;
  *)
    echo "validate-live supports Base mainnet and Base Sepolia, not chain $CHAIN_ID" >&2
    exit 1
    ;;
esac

echo "== validate-live: building =="
forge build --quiet

echo "== validate-live: storage layout vs live baseline =="
./script/ops/check-layout.sh "$LAYOUT"

echo "== validate-live: event shapes vs live bytecode =="
./script/ops/check-event-shape.sh "$MANIFEST" "$RPC"

echo "== validate-live: on-chain comparison =="
forge script script/ops/ValidateLive.s.sol --rpc-url "$RPC"

echo ""
echo "VALIDATE-LIVE OK."
