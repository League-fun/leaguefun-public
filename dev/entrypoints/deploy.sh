#!/usr/bin/env bash
# One-shot: deploy Gateway + mock USDC onto the local chain.
# Lifted from dev/up.sh section 2; the bytecode check is the point of it.
set -euo pipefail
ROOT=/workspace
STATE="$ROOT/dev/.state"
RPC="${RPC_URL:-http://chain:8545}"
# anvil dev account #0 — public, deterministic, never a secret.
ANVIL0_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80

log() { printf '\033[1;32m[deploy]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[deploy] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

mkdir -p "$STATE"
log "deploying Gateway + mock USDC"
rm -f "$ROOT/packages/contracts/deployments/local.json"   # never trust a stale/simulated file

cd "$ROOT/packages/contracts"
# ITS OWN out/ AND cache/. Both are docker volumes shared by every container on
# this daemon, and the signoff boots this stack WHILE
# `forge build` and `forge test` run in the tools container (dev/ci-local.sh's
# e2e lane). Two forges writing one solidity-files-cache.json at once is a
# corrupted cache, so the deploy compiles into a corner of the same volumes
# that nothing else touches. --force compiles on every boot (seconds), because
# that cache can miss a source change on the bind mount and deploy old bytecode.
export FOUNDRY_OUT=out/.deploy FOUNDRY_CACHE_PATH=cache/.deploy
# --slow sends each transaction after the previous receipt. Without it, forge
# sends them all at once, and under CPU load anvil can leave the next-nonce
# transaction queued forever, so forge waits for receipts with no end.
# forge's own --timeout does not end that wait; `timeout` does.
# The bound covers the --force compile too. dev/deploy-local-test.sh holds both.
# --offline disables compiler downloads. The explicit RPC URL still broadcasts
# the deployment to the local chain.
rc=0
timeout -k 30 300 forge script script/DeployLocal.s.sol \
  --force --offline --slow --rpc-url "$RPC" --broadcast \
  --private-key "$ANVIL0_KEY" >"$STATE/deploy.log" 2>&1 || rc=$?
if [ "$rc" = 124 ]; then
  die "contract deploy did not finish in 300s; anvil txpool $(cast rpc txpool_status --rpc-url "$RPC" 2>&1) — see dev/.state/deploy.log"
fi
[ "$rc" = 0 ] || die "contract deploy failed — see dev/.state/deploy.log"

[ -f deployments/local.json ] || die "deploy wrote no local.json"
GATEWAY=$(jq -r .gateway deployments/local.json)
USDC=$(jq -r .usdc deployments/local.json)

# The script writes local.json during simulation too, so confirm real on-chain bytecode.
code=$(cast code "$GATEWAY" --rpc-url "$RPC" 2>/dev/null || true)
[ "${#code}" -gt 2 ] || die "gateway $GATEWAY has no on-chain bytecode — deploy did not broadcast"
log "gateway=$GATEWAY usdc=$USDC (bytecode verified)"

# The backend calls the functions apps/api/pkg/gateway/gateway.abi names, so the
# deployed implementation must dispatch every one of them. A missing selector
# means old bytecode or a drifted ABI, and each call to it reverts with no reason.
IMPL_SLOT=0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc
impl="0x$(cast storage "$GATEWAY" "$IMPL_SLOT" --rpc-url "$RPC" | tail -c 41)"
impl_code=$(cast code "$impl" --rpc-url "$RPC")
missing=""
while IFS= read -r signature; do
  # The dispatcher pushes each selector with PUSHn; leading zero bytes shorten n.
  selector=$(cast sig "$signature"); selector=${selector#0x}
  while [ "${selector:0:2}" = "00" ]; do selector=${selector:2}; done
  push=$(printf '%x' $((0x5f + ${#selector} / 2)))
  case "$impl_code" in
    *"$push$selector"*) ;;
    *) missing="$missing $signature" ;;
  esac
done < <(jq -r '
  def t: if (.type | startswith("tuple"))
    then "(" + ([.components[] | t] | join(",")) + ")" + (.type | ltrimstr("tuple"))
    else .type end;
  .[] | select(.type == "function") | "\(.name)(\([.inputs[] | t] | join(",")))"
' "$ROOT/apps/api/pkg/gateway/gateway.abi")
[ -z "$missing" ] || die "the deployed Gateway $impl lacks functions gateway.abi names:$missing"
log "the deployed Gateway dispatches every function gateway.abi names"

# ---- fund the sponsored-league treasury ----
# The scheduler's seeded "Free Local" league (sponsor_amount: 50) draws its
# prizepool seed from the Gateway's ALLOCABLE EXCESS balance
# (allocablePrizepool() == balance minus tracked liabilities), which is exactly
# zero right after DeployLocal: it mints USDC to the ten anvil accounts, never
# to the contract itself. Without this transfer createOneTier's per-tick budget
# check finds nothing to allocate and silently degrades the "sponsored" league
# to unseeded (a WARN log, sponsor_amount_usdt: 0 in the DB) — so the stack
# would boot fine and just quietly fail to demonstrate the sponsorship path.
# 10,000 USDC comfortably covers every wave a long dev session or the e2e
# suite can mint.
log "funding the Gateway treasury for sponsored leagues"
cast send "$USDC" "transfer(address,uint256)" "$GATEWAY" 10000000000 \
  --rpc-url "$RPC" --private-key "$ANVIL0_KEY" >/dev/null \
  || die "failed to fund the Gateway treasury (USDC transfer) for sponsored leagues"
