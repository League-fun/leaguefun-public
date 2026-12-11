#!/usr/bin/env bash
# Rehearse the candidate upgrade against block-pinned Base Sepolia state.
set -euo pipefail
cd "$(dirname "$0")/../.."

RPC="${BASE_SEPOLIA_RPC_URL:-${1:-}}"
PINNED_BLOCK=47462351
PINNED_BLOCK_HASH="0x8dc0723482bac9b333545144a32374d16cdfa54a44f338a1e1572ff77b5702a4"
PROXY="0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7"
IMPLEMENTATION="0x34BdBCD9Fd8d865c3AFBF81d1056f3314A2888a2"
IMPL_SLOT="0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"

fail() { printf '[base-sepolia-fork] FAIL: %s\n' "$*" >&2; exit 1; }
[ -n "$RPC" ] || fail "set BASE_SEPOLIA_RPC_URL or pass the RPC URL as argument 1"
chain_id="$(cast chain-id --rpc-url "$RPC" 2>/dev/null)" || fail "RPC is unavailable"
[ "$chain_id" = "84532" ] || fail "RPC chain id is $chain_id, expected 84532"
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

printf '[base-sepolia-fork] Base Sepolia %s matches the selected block hash\n' "$PINNED_BLOCK"
REQUIRE_BASE_SEPOLIA_FORK=true BASE_SEPOLIA_RPC_URL="$RPC" \
  forge test --match-contract BaseSepoliaForkBaselineTest -vv 2>&1 \
  | BASE_RPC_REDACT="$RPC" python3 script/ops/redact-output.py
