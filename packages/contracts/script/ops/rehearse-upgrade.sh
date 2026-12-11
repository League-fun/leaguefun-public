#!/usr/bin/env bash
# End-to-end rehearsal of the two-step upgrade — LOCAL ANVIL ONLY.
#
#   ./script/ops/rehearse-upgrade.sh
#
# Spawns a private anvil (default port 8547, override ANVIL_PORT), then:
#   1. deploys the immutable mainnet legacy fixture behind an ERC1967 proxy
#   2. seeds synthetic claimable, referral, paid, seeded, and free state
#   3. deploys the current reviewed Gateway candidate
#   4. runs the REAL ops scripts through the two-step flow:
#      PreflightUpgrade -> ProposeUpgrade -> ApproveUpgrade
#   5. asserts leagues, liabilities, nonces, config, and roles survived
#   6. player1 claims — proving the pre-upgrade claimable actually pays out
#
# The RPC URL is hardcoded to 127.0.0.1 and every broadcasting script asserts
# chain id 31337 + its CONFIRM phrase. This can never touch a public network.
#
# Keys below are the WELL-KNOWN anvil dev keys (mnemonic "test test ... junk"),
# public by design — same ones dev/up.sh uses. Never real keys.
set -euo pipefail
cd "$(dirname "$0")/../.."

ANVIL_PORT="${ANVIL_PORT:-8547}"
RPC="http://127.0.0.1:$ANVIL_PORT"

PK0="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" # acct0: admin/maintainer/signer/feeRecipient
PK1="0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" # acct1: player1
PK2="0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" # acct2: player2
ACCT1="0x70997970C51812dc3A010C7d01b50e0d17dc79C8"

IMPL_SLOT="0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"

log()  { printf '\033[1m[rehearse]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m[rehearse] FAIL:\033[0m %s\n' "$*" >&2; exit 1; }
assert_eq() { # label actual expected
  if [ "$2" != "$3" ]; then fail "$1: got '$2', expected '$3'"; fi
  log "  OK  $1 = $2"
}

# The legacy fixture deploy writes deployments/local.json.
# Preserve whatever is there and restore it when we finish.
LOCAL_JSON="deployments/local.json"
SAVED_LOCAL=""
if [ -f "$LOCAL_JSON" ]; then SAVED_LOCAL="$(cat "$LOCAL_JSON")"; fi

ANVIL_PID=""
cleanup() {
  [ -n "$ANVIL_PID" ] && kill "$ANVIL_PID" >/dev/null 2>&1 || true
  if [ -n "$SAVED_LOCAL" ]; then printf '%s' "$SAVED_LOCAL" > "$LOCAL_JSON"; fi
}
trap cleanup EXIT

if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; then
  fail "something is already listening on :$ANVIL_PORT — pick another ANVIL_PORT"
fi

log "starting private anvil on :$ANVIL_PORT"
anvil --port "$ANVIL_PORT" --silent &
ANVIL_PID=$!
for _ in $(seq 1 50); do
  cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break
  sleep 0.1
done

CHAIN_ID="$(cast chain-id --rpc-url "$RPC")"
assert_eq "chain id" "$CHAIN_ID" "31337"

log "1/6 deploying immutable legacy Gateway fixture"
forge script script/ops/DeployLegacyBaseline.s.sol --rpc-url "$RPC" --broadcast --private-key "$PK0" >/dev/null
GATEWAY="$(python3 -c "import json;print(json.load(open('$LOCAL_JSON'))['gateway'])")"
USDC="$(python3 -c "import json;print(json.load(open('$LOCAL_JSON'))['usdc'])")"
IMPL_V1="$(cast storage "$GATEWAY" "$IMPL_SLOT" --rpc-url "$RPC" | sed 's/0x000000000000000000000000/0x/')"
log "  gateway=$GATEWAY impl=$IMPL_V1"

log "2/6 seeding state (SeedLocalState)"
CONFIRM=SEED_LOCAL_STATE SIGNER_PK="$PK0" PLAYER1_PK="$PK1" PLAYER2_PK="$PK2" \
  forge script script/ops/SeedLocalState.s.sol --rpc-url "$RPC" --broadcast >/dev/null

# ---- snapshot the state that must survive ----
PRE_CLAIMABLE="$(cast call "$GATEWAY" 'getClaimable(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
PRE_REFERRAL="$(cast call "$GATEWAY" 'referralClaimable(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
PRE_REFERRAL_POOL="$(cast call "$GATEWAY" 'referralPool()(uint256)' --rpc-url "$RPC")"
PRE_ACTIVE_POOL="$(cast call "$GATEWAY" 'activePrizepool()(uint256)' --rpc-url "$RPC")"
PRE_NONCE1="$(cast call "$GATEWAY" 'getNonce(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
PRE_POOL_B="$(cast call "$GATEWAY" 'getLeague(uint256)((uint256,uint256,address[],uint8))' 2 --rpc-url "$RPC")"
PRE_POOL_C="$(cast call "$GATEWAY" 'getLeague(uint256)((uint256,uint256,address[],uint8))' 3 --rpc-url "$RPC")"
PRE_PROPRICE="$(cast call "$GATEWAY" 'proPrice()(uint256)' --rpc-url "$RPC")"
assert_eq "pre: claimable(player1)" "${PRE_CLAIMABLE%% *}" "95000000"
assert_eq "pre: referral(player1)" "${PRE_REFERRAL%% *}" "500000"
assert_eq "pre: nonce(player1)" "$PRE_NONCE1" "4"

log "3/6 deploying the reviewed Gateway candidate"
IMPL_V2="$(forge create src/Gateway.sol:Gateway --rpc-url "$RPC" --private-key "$PK0" --broadcast --json | python3 -c "import json,sys;print(json.load(sys.stdin)['deployedTo'])")"
log "  new impl=$IMPL_V2"

log "4/6 preflight (read-only, against anvil)"
NEW_IMPL="$IMPL_V2" forge script script/ops/PreflightUpgrade.s.sol --rpc-url "$RPC" >/dev/null \
  || fail "PreflightUpgrade reported failures"

log "5/6 two-step upgrade via the real ops scripts"
# dry-run first (proves the default is print-only: impl slot must not move)
NEW_IMPL="$IMPL_V2" forge script script/ops/ProposeUpgrade.s.sol --rpc-url "$RPC" >/dev/null
STILL_V1="$(cast storage "$GATEWAY" "$IMPL_SLOT" --rpc-url "$RPC" | sed 's/0x000000000000000000000000/0x/')"
assert_eq "dry-run left impl untouched" "$(echo "$STILL_V1" | tr 'A-F' 'a-f')" "$(echo "$IMPL_V1" | tr 'A-F' 'a-f')"

CONFIRM=PROPOSE_UPGRADE_LOCAL NEW_IMPL="$IMPL_V2" \
  forge script script/ops/ProposeUpgrade.s.sol --rpc-url "$RPC" --broadcast --private-key "$PK0" >/dev/null
CONFIRM=APPROVE_UPGRADE_LOCAL EXPECTED_IMPL="$IMPL_V2" \
  forge script script/ops/ApproveUpgrade.s.sol --rpc-url "$RPC" --broadcast --private-key "$PK0" >/dev/null

log "6/6 asserting state survived the upgrade"
IMPL_NOW="$(cast storage "$GATEWAY" "$IMPL_SLOT" --rpc-url "$RPC" | sed 's/0x000000000000000000000000/0x/')"
assert_eq "impl slot" "$(echo "$IMPL_NOW" | tr 'A-F' 'a-f')" "$(echo "$IMPL_V2" | tr 'A-F' 'a-f')"
POST_CLAIMABLE="$(cast call "$GATEWAY" 'getClaimable(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
POST_REFERRAL="$(cast call "$GATEWAY" 'referralClaimable(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
POST_REFERRAL_POOL="$(cast call "$GATEWAY" 'referralPool()(uint256)' --rpc-url "$RPC")"
POST_ACTIVE_POOL="$(cast call "$GATEWAY" 'activePrizepool()(uint256)' --rpc-url "$RPC")"
POST_NONCE1="$(cast call "$GATEWAY" 'getNonce(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
POST_POOL_B="$(cast call "$GATEWAY" 'getLeague(uint256)((uint256,uint256,address[],uint8))' 2 --rpc-url "$RPC")"
POST_POOL_C="$(cast call "$GATEWAY" 'getLeague(uint256)((uint256,uint256,address[],uint8))' 3 --rpc-url "$RPC")"
POST_PROPRICE="$(cast call "$GATEWAY" 'proPrice()(uint256)' --rpc-url "$RPC")"
assert_eq "claimable(player1) survived" "$POST_CLAIMABLE" "$PRE_CLAIMABLE"
assert_eq "referral(player1) survived" "$POST_REFERRAL" "$PRE_REFERRAL"
assert_eq "referral pool survived" "$POST_REFERRAL_POOL" "$PRE_REFERRAL_POOL"
assert_eq "active pool survived" "$POST_ACTIVE_POOL" "$PRE_ACTIVE_POOL"
assert_eq "nonce(player1) survived" "$POST_NONCE1" "$PRE_NONCE1"
assert_eq "league B record survived" "$POST_POOL_B" "$PRE_POOL_B"
assert_eq "league C record survived" "$POST_POOL_C" "$PRE_POOL_C"
assert_eq "proPrice survived" "$POST_PROPRICE" "$PRE_PROPRICE"

MAINT_ROLE="$(cast keccak 'MAINTAINER_ROLE')"
SIGNER_ROLE="$(cast keccak 'SIGNER_ROLE')"
ACCT0="0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
HAS_MAINT="$(cast call "$GATEWAY" 'hasRole(bytes32,address)(bool)' "$MAINT_ROLE" "$ACCT0" --rpc-url "$RPC")"
HAS_SIGNER="$(cast call "$GATEWAY" 'hasRole(bytes32,address)(bool)' "$SIGNER_ROLE" "$ACCT0" --rpc-url "$RPC")"
HAS_ADMIN="$(cast call "$GATEWAY" 'hasRole(bytes32,address)(bool)' 0x0000000000000000000000000000000000000000000000000000000000000000 "$ACCT0" --rpc-url "$RPC")"
assert_eq "maintainer role survived" "$HAS_MAINT" "true"
assert_eq "signer role survived" "$HAS_SIGNER" "true"
assert_eq "admin role survived" "$HAS_ADMIN" "true"

log "claim() after upgrade pays out the pre-upgrade claimable"
BAL_BEFORE="$(cast call "$USDC" 'balanceOf(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
cast send "$GATEWAY" 'claim()' --rpc-url "$RPC" --private-key "$PK1" >/dev/null
BAL_AFTER="$(cast call "$USDC" 'balanceOf(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
DELTA=$(( $(echo "${BAL_AFTER%% *}") - $(echo "${BAL_BEFORE%% *}") ))
assert_eq "claimed amount" "$DELTA" "95000000"

log "claimReferral() after upgrade pays the pre-upgrade referral"
BAL_BEFORE="$(cast call "$USDC" 'balanceOf(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
cast send "$GATEWAY" 'claimReferral()' --rpc-url "$RPC" --private-key "$PK1" >/dev/null
BAL_AFTER="$(cast call "$USDC" 'balanceOf(address)(uint256)' "$ACCT1" --rpc-url "$RPC")"
DELTA=$(( $(echo "${BAL_AFTER%% *}") - $(echo "${BAL_BEFORE%% *}") ))
assert_eq "claimed referral" "$DELTA" "500000"

log ""
log "REHEARSAL PASSED — two-step upgrade carried all state on local anvil."
