#!/usr/bin/env bash
# Measures the gas of USDC `receiveWithAuthorization` on a Base mainnet fork.
#
#   ./script/ops/measure-receive-gas.sh [rpc-url]   (default https://mainnet.base.org)
#
# Run it in the tools container. `--hardfork osaka` gives the fork Base's
# P-256 precompile price on the pinned anvil; other anvil versions can differ,
# and the script stops when they do.
#
# Starts a private anvil fork (port 8548, override ANVIL_PORT) and runs
# MeasureReceiveGas.s.sol against it. Nothing is sent to Base: every write
# goes to the fork. `RECEIVE_GAS` in packages/core/src/join/machine.ts comes
# from the largest figure this prints.
set -euo pipefail
cd "$(dirname "$0")/../.."

FORK_SOURCE="${1:-https://mainnet.base.org}"
ANVIL_PORT="${ANVIL_PORT:-8548}"
RPC="http://127.0.0.1:$ANVIL_PORT"

if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; then
  echo "something is already listening on :$ANVIL_PORT; set ANVIL_PORT" >&2
  exit 1
fi

anvil --fork-url "$FORK_SOURCE" --hardfork osaka --port "$ANVIL_PORT" --silent &
ANVIL_PID=$!
trap 'kill "$ANVIL_PID" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 50); do
  cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break
  sleep 0.2
done
cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 || { echo "anvil did not start" >&2; exit 1; }

SOURCE_URL="$FORK_SOURCE" FORK_URL="$RPC" forge script script/ops/MeasureReceiveGas.s.sol
