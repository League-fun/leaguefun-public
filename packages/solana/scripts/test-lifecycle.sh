#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

mode=${1:-}
target_root=$(realpath -m target)
mkdir -p "$target_root"
case "$mode" in
  canonical)
    lock_path="$target_root/.validator-test.lock"
    preparation_command="sh scripts/test-preparation.sh"
    ;;
  regression)
    case "${LF_SOLANA_RUNNER_LOCK_NAME:-}" in
      .preparation-runner-regression.*) ;;
      *) echo "preparation regression requires an isolated regression lock" >&2; exit 1 ;;
    esac
    lock_path="$target_root/$LF_SOLANA_RUNNER_LOCK_NAME"
    preparation_command=${LF_SOLANA_RUNNER_PREPARATION_COMMAND:?}
    ;;
  *) echo "preparation lifecycle mode must be canonical or regression" >&2; exit 1 ;;
esac

if ! mkdir "$lock_path" 2>/dev/null; then
  echo "another Solana validator test owns $lock_path" >&2
  exit 1
fi

preparation_pid=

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
  stop_owned_group "$preparation_pid"
  rmdir "$lock_path" 2>/dev/null || true
  exit "$status"
}
on_interrupt() { exit 130; }
on_terminate() { exit 143; }
trap cleanup EXIT
trap on_interrupt INT
trap on_terminate TERM

setsid sh -c "$preparation_command" &
preparation_pid=$!
if wait "$preparation_pid"; then
  preparation_status=0
else
  preparation_status=$?
fi
if test "$preparation_status" -ne 0; then
  exit "$preparation_status"
fi
if group_alive "$preparation_pid"; then
  echo "preparation leader exited with live descendants" >&2
  exit 1
fi
preparation_pid=

if test "$mode" = regression; then
  exit 0
fi

trap - EXIT INT TERM
exec sh scripts/run-validator-tests.sh canonical "$lock_path"
