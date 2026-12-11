#!/usr/bin/env bash
# READ-ONLY check that each deployment record's `eventShapes` match the chain.
#
# A record claims which LeagueCreated event a live implementation emits. The
# backend reads that claim to decide whether it still needs its legacy decode
# (apps/api/scheduler/legacytopic_retirement_test.go), so a stale claim either
# keeps dead code alive or retires code that is still load-bearing. This script
# is what makes the claim checkable rather than asserted.
#
# How: solc embeds an event signature hash as a PUSH32 immediate, so the topic
# bytes appear verbatim in the runtime code. Resolve the implementation from the
# ERC-1967 slot, read its code, and scan for each known topic. The scheduler runs
# the same scan per box at boot (apps/api/scheduler/eventshape.go).
#
# Usage:
#   ./script/ops/check-event-shape.sh                            # every record
#   ./script/ops/check-event-shape.sh deployments/base-sepolia.json [rpc-url]
#   ./script/ops/check-event-shape.sh --rpc <rpc-url>            # the record for
#                                                                # that chain
#
# The --rpc form takes the chain id from the endpoint and checks the record for
# it. It SKIPS when no record describes that chain, so an upgrade gate can call
# it against any RPC, a local anvil included.
#
# Read-only: two eth calls per record, no key, no broadcast. Exits non-zero on
# any mismatch.
set -euo pipefail

cd "$(dirname "$0")/../.."

# ERC-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1.
IMPL_SLOT=0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc

# Every LeagueCreated signature apps/api can decode. A record naming anything
# else is a deployment the indexer would be blind to.
KNOWN_SIGS=(
  "LeagueCreated(uint256,address)"
  "LeagueCreated(uint256,address,uint256)"
)

json_get() {
  python3 -c "
import json, sys
node = json.load(open(sys.argv[1]))
for key in sys.argv[2].split('.'):
    node = node.get(key) if isinstance(node, dict) else None
    if node is None:
        break
print(node if node is not None else '')
" "$1" "$2"
}

rpc_for_chain() {
  case "$1" in
    8453) echo "https://mainnet.base.org" ;;
    84532) echo "https://sepolia.base.org" ;;
    *) echo "" ;;
  esac
}

# check_record <record-file> [rpc-url]
check_record() {
  local file="$1"
  local rpc="${2:-}"
  local name
  name="$(basename "$file")"

  local proxy declared chain_id
  proxy="$(json_get "$file" proxy)"
  declared="$(json_get "$file" eventShapes.LeagueCreated)"
  chain_id="$(json_get "$file" chainId)"

  if [ -z "$proxy" ] || [ -z "$declared" ]; then
    echo "[event-shape] FAIL $name — needs both 'proxy' and 'eventShapes.LeagueCreated'" >&2
    return 1
  fi

  local known=0
  for sig in "${KNOWN_SIGS[@]}"; do
    [ "$sig" = "$declared" ] && known=1
  done
  if [ "$known" -eq 0 ]; then
    echo "[event-shape] FAIL $name — declares LeagueCreated as '$declared', which apps/api cannot decode" >&2
    return 1
  fi

  if [ -z "$rpc" ]; then
    rpc="$(rpc_for_chain "$chain_id")"
  fi
  if [ -z "$rpc" ]; then
    echo "[event-shape] FAIL $name — no RPC for chainId '$chain_id'; pass one as the second argument" >&2
    return 1
  fi

  local slot impl
  slot="$(cast storage "$proxy" "$IMPL_SLOT" --rpc-url "$rpc")"
  impl="0x${slot: -40}"
  if [ "$impl" = "0x0000000000000000000000000000000000000000" ]; then
    # Not behind a proxy: the address holds the code itself.
    impl="$proxy"
  fi

  local code
  code="$(cast code "$impl" --rpc-url "$rpc")"
  if [ "$code" = "0x" ] || [ -z "$code" ]; then
    echo "[event-shape] FAIL $name — $impl has no code on $rpc" >&2
    return 1
  fi

  local rc=0
  for sig in "${KNOWN_SIGS[@]}"; do
    local topic present=0
    topic="$(cast keccak "$sig")"
    case "$code" in *"${topic#0x}"*) present=1 ;; esac

    if [ "$sig" = "$declared" ] && [ "$present" -eq 0 ]; then
      echo "[event-shape] FAIL $name — declares '$sig' (topic $topic) but impl $impl does not emit it" >&2
      rc=1
    fi
    if [ "$sig" != "$declared" ] && [ "$present" -eq 1 ]; then
      echo "[event-shape] FAIL $name — impl $impl ALSO emits '$sig' (topic $topic); the record names only '$declared'" >&2
      rc=1
    fi
  done

  if [ "$rc" -eq 0 ]; then
    echo "[event-shape] OK   $name — impl $impl emits '$declared', and no other known shape."
  fi
  return "$rc"
}

# records_for_chain prints every record file whose chainId equals $1.
records_for_chain() {
  local want="$1"
  for file in deployments/*.json; do
    local base
    base="$(basename "$file")"
    case "$base" in
      local.json | *.layout.json) continue ;;
    esac
    if [ "$(json_get "$file" chainId)" = "$want" ]; then
      echo "$file"
    fi
  done
}

if [ "${1:-}" = "--rpc" ]; then
  RPC="${2:?usage: check-event-shape.sh --rpc <rpc-url>}"
  CHAIN_ID="$(cast chain-id --rpc-url "$RPC")"
  MATCHED="$(records_for_chain "$CHAIN_ID")"
  if [ -z "$MATCHED" ]; then
    # A local anvil, or an environment that has no record yet. Not a failure:
    # the retirement guard only reasons about records that exist.
    echo "[event-shape] SKIP — no deployment record for chain $CHAIN_ID"
    exit 0
  fi
  rc=0
  for file in $MATCHED; do
    check_record "$file" "$RPC" || rc=1
  done
  exit "$rc"
fi

if [ "$#" -ge 1 ]; then
  check_record "$1" "${2:-}"
  exit $?
fi

# No argument: every committed record. local.json is regenerated from this
# repo's own source at every local boot and is gitignored; *.layout.json
# describes storage, not a deployment.
rc=0
found=0
for file in deployments/*.json; do
  base="$(basename "$file")"
  case "$base" in
    local.json | *.layout.json) continue ;;
  esac
  found=1
  check_record "$file" || rc=1
done

if [ "$found" -eq 0 ]; then
  echo "[event-shape] FAIL — no deployment records found under deployments/" >&2
  exit 1
fi
exit "$rc"
