#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

mode=${1:-}
target_root=$(realpath -m target)
case "$mode" in
  canonical)
    lock_path=${2:?canonical runner requires the public gate lock}
    test "$(realpath -m "$lock_path")" = "$target_root/.validator-test.lock"
    test -d "$lock_path"
    validator_command=solana-test-validator
    probe_command="node scripts/check-test-validator.mjs"
    test_command="pnpm exec vitest run tests --exclude tests/validator-runner.test.ts --no-file-parallelism"
    readiness_seconds=120
    ;;
  regression)
    case "${LF_SOLANA_RUNNER_LOCK_NAME:-}" in
      .validator-runner-regression.*) ;;
      *) echo "runner regression requires an isolated regression lock" >&2; exit 1 ;;
    esac
    lock_path="$target_root/$LF_SOLANA_RUNNER_LOCK_NAME"
    if ! mkdir "$lock_path" 2>/dev/null; then
      echo "another runner regression owns $lock_path" >&2
      exit 1
    fi
    validator_command=${LF_SOLANA_RUNNER_VALIDATOR_COMMAND:?}
    probe_command=${LF_SOLANA_RUNNER_PROBE_COMMAND:?}
    test_command=${LF_SOLANA_RUNNER_TEST_COMMAND:?}
    readiness_seconds=${LF_SOLANA_RUNNER_READINESS_SECONDS:-2}
    ;;
  *) echo "runner mode must be canonical or regression" >&2; exit 1 ;;
esac

run_path=
validator_pid=
test_pid=
test_passed=false

group_alive() {
  test -n "$1" && kill -0 "-$1" 2>/dev/null
}

stop_owned_group() {
  group_pid=$1
  test -n "$group_pid" || return 0
  if group_alive "$group_pid"; then
    kill -TERM "-$group_pid" 2>/dev/null || true
    stop_attempt=0
    while group_alive "$group_pid" && test "$stop_attempt" -lt 20; do
      stop_attempt=$((stop_attempt + 1))
      sleep 0.1
    done
    if group_alive "$group_pid"; then
      kill -KILL "-$group_pid" 2>/dev/null || true
    fi
  fi
  wait "$group_pid" 2>/dev/null || true
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  stop_owned_group "$test_pid"
  stop_owned_group "$validator_pid"
  rmdir "$lock_path" 2>/dev/null || true
  if test -n "$run_path"; then
    if test "$test_passed" = true || test "$mode" = regression; then
      rm -rf -- "$run_path"
    else
      echo "validator failure artifacts preserved at $run_path" >&2
    fi
  fi
  exit "$status"
}
on_interrupt() { exit 130; }
on_terminate() { exit 143; }
trap cleanup EXIT
trap on_interrupt INT
trap on_terminate TERM

test "$(anchor --version)" = "anchor-cli 1.2.0"
solana --version | grep -q '^solana-cli 4\.1\.2 '
solana-test-validator --version | grep -q '^solana-test-validator 4\.1\.2 '
for required in \
  target/deploy/leaguefun_solana.so \
  target/deploy/voucher_cpi_attacker.so \
  target/idl/leaguefun_solana.json \
  target/idl/voucher_cpi_attacker.json
do
  test -s "$required"
done

run_path=$(mktemp -d "$target_root/validator-test.XXXXXX")
run_path=$(realpath -m "$run_path")
case "$run_path" in
  "$target_root"/validator-test.*) ;;
  *) echo "temporary validator path escaped packages/solana/target" >&2; exit 1 ;;
esac
ledger_path="$run_path/ledger"
validator_log="$run_path/validator.log"

node scripts/check-test-validator.mjs ports-free
authority=$(solana-keygen pubkey tests/fixtures/local-authority.json)
setsid "$validator_command" \
  --ledger "$ledger_path" \
  --mint "$authority" \
  --upgradeable-program 3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut target/deploy/leaguefun_solana.so "$authority" \
  --upgradeable-program 6NZhMNkbGuWAb94fg661oR8xsBCvhczzMosEFP5fLPZM target/deploy/voucher_cpi_attacker.so "$authority" \
  --bind-address 127.0.0.1 \
  --rpc-port 18999 \
  --faucet-port 19900 \
  --dynamic-port-range 19001-19027 \
  >"$validator_log" 2>&1 &
validator_pid=$!

ready=false
deadline=$(( $(date +%s) + readiness_seconds ))
while test "$(date +%s)" -lt "$deadline"; do
  if ! kill -0 "$validator_pid" 2>/dev/null; then
    echo "test validator exited before readiness" >&2
    tail -200 "$validator_log" >&2 || true
    exit 1
  fi
  now=$(date +%s)
  probe_budget=$((deadline - now))
  if test "$probe_budget" -gt 12; then
    probe_budget=12
  fi
  if test "$probe_budget" -le 0; then
    break
  fi
  if timeout -k 1 "${probe_budget}s" sh -c "exec $probe_command" >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 0.5
done
if test "$ready" != true; then
  echo "test validator was not healthy with verified programs after $readiness_seconds seconds" >&2
  tail -200 "$validator_log" >&2 || true
  exit 1
fi

ANCHOR_PROVIDER_URL=http://127.0.0.1:18999 \
ANCHOR_WALLET=tests/fixtures/local-authority.json \
setsid sh -c "$test_command" &
test_pid=$!
wait "$test_pid"
test_passed=true
