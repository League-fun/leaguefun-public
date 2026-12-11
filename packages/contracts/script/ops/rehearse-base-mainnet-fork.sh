#!/usr/bin/env bash
# Rehearse the upgrade against block-pinned Base state. This script is read-only.
set -euo pipefail
cd "$(dirname "$0")/../.."

RPC="${BASE_MAINNET_RPC_URL:-${1:-}}"
DEFAULT_BLOCK=50949315
DEFAULT_BLOCK_HASH="0x23acb118bdb68f6865cc5ae6437bf252fc0fa6b330aa5d4faf779d251fadcf03"
PINNED_BLOCK="${BASE_FORK_BLOCK:-$DEFAULT_BLOCK}"
PINNED_BLOCK_HASH="${BASE_FORK_BLOCK_HASH:-$DEFAULT_BLOCK_HASH}"
PROXY="0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB"
IMPLEMENTATION="0x3830b30c3930fbFDFE6f211Fbb2ECc194a0021e6"
IMPL_SLOT="0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
EXPECTED_GATEWAY_BLOB="d227eb092345d3604fea9c336d574814c3518956"
EXPECTED_INTERFACE_BLOB="3b9d44a448fcc7a8d0e361678ba4819882ca89b9"
SNAPSHOT_OUTPUT="${BASE_SNAPSHOT_OUTPUT:-deployments/evidence/base-mainnet-${PINNED_BLOCK}-${PINNED_BLOCK_HASH#0x}.json}"

fail() { printf '[base-fork] FAIL: %s\n' "$*" >&2; exit 1; }
[ -n "$RPC" ] || fail "set BASE_MAINNET_RPC_URL or pass the RPC URL as argument 1"
gateway_blob="$(git hash-object test/fixtures/base-mainnet/contracts/LegacyGateway.sol)"
interface_blob="$(git hash-object test/fixtures/base-mainnet/contracts/interfaces/IGateway.sol)"
[ "$gateway_blob" = "$EXPECTED_GATEWAY_BLOB" ] || fail "legacy Gateway fixture changed"
[ "$interface_blob" = "$EXPECTED_INTERFACE_BLOB" ] || fail "legacy interface fixture changed"
if { [ -n "${BASE_FORK_BLOCK:-}" ] && [ -z "${BASE_FORK_BLOCK_HASH:-}" ]; } || \
   { [ -z "${BASE_FORK_BLOCK:-}" ] && [ -n "${BASE_FORK_BLOCK_HASH:-}" ]; }; then
  fail "set BASE_FORK_BLOCK and BASE_FORK_BLOCK_HASH together"
fi

chain_id="$(cast chain-id --rpc-url "$RPC" 2>/dev/null)" || fail "RPC is unavailable"
[ "$chain_id" = "8453" ] || fail "RPC chain id is $chain_id, expected 8453"

code="$(cast code "$IMPLEMENTATION" --block "$PINNED_BLOCK" --rpc-url "$RPC" 2>/dev/null)" \
  || fail "RPC cannot serve pinned block $PINNED_BLOCK"
[ "$code" != "0x" ] || fail "implementation has no code at pinned block $PINNED_BLOCK"

block_hash="$(cast block "$PINNED_BLOCK" --field hash --rpc-url "$RPC" 2>/dev/null)" \
  || fail "RPC cannot read pinned block $PINNED_BLOCK"
[ "${block_hash,,}" = "${PINNED_BLOCK_HASH,,}" ] || fail "pinned block hash does not match"

slot="$(cast storage "$PROXY" "$IMPL_SLOT" --block "$PINNED_BLOCK" --rpc-url "$RPC" 2>/dev/null)" \
  || fail "RPC cannot read the proxy at pinned block $PINNED_BLOCK"
implementation_lower="${IMPLEMENTATION,,}"
case "${slot,,}" in
  *"${implementation_lower:2}"*) ;;
  *) fail "pinned proxy implementation does not match the manifest" ;;
esac

printf '[base-fork] Base %s is available and matches the selected block hash\n' "$PINNED_BLOCK"
forge build --build-info >/dev/null
BASE_MAINNET_RPC_URL="$RPC" BASE_FORK_BLOCK="$PINNED_BLOCK" \
  BASE_FORK_BLOCK_HASH="$PINNED_BLOCK_HASH" python3 script/ops/verify-legacy-runtime.py
BASE_MAINNET_RPC_URL="$RPC" BASE_FORK_BLOCK="$PINNED_BLOCK" \
  BASE_FORK_BLOCK_HASH="$PINNED_BLOCK_HASH" \
  python3 script/ops/snapshot-base-mainnet.py --output "$SNAPSHOT_OUTPUT"
REQUIRE_BASE_MAINNET_FORK=true BASE_MAINNET_RPC_URL="$RPC" \
  BASE_FORK_BLOCK="$PINNED_BLOCK" BASE_FORK_BLOCK_HASH="$PINNED_BLOCK_HASH" \
  BASE_SNAPSHOT_OUTPUT="$SNAPSHOT_OUTPUT" \
  forge test --match-contract BaseMainnetForkBaselineTest -vv 2>&1 \
  | BASE_RPC_REDACT="$RPC" python3 script/ops/redact-output.py
