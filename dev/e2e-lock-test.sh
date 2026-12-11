#!/usr/bin/env bash
# The e2e stack lock, asserted without a stack: dev/lib/e2e-stack.sh's
# lf_e2e_lock against a fake live owner and a fake dead one.
#
#   ./dev/e2e-lock-test.sh
#
# Why a test for twenty lines of mkdir: this lock is what stops two suites from
# purging each other's database mid-run, and it is also what
# lets a second signoff QUEUE behind a first instead of failing nine minutes
# in. Both behaviours are cheap to assert and expensive to discover — the
# first as unrelated-looking test failures, the second as a red signoff on a
# green branch. Runs on every signoff from dev/ci-local.sh, in about a second.
#
# Every case uses its OWN lock directory under a temp dir (LF_E2E_LOCK_DIR),
# so this never touches the machine-wide lock a real run may be holding.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
# The lock is named after the stack project; pin it so the paths below are
# the same in a worktree as in the main clone.
export LF_STACK_PROJECT=leaguefun LF_STACK_IMAGE_TAG=local

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-lock-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# Run lf_e2e_lock in a fresh bash with the given env. A subprocess, because
# lf_e2e_die exits and because each case wants its own LF_E2E_LOCK_DIR read at
# source time. Prints "<status> <elapsed-seconds>"; the run's output lands in $TMP/out,
# which the caller reads into OUT — a process substitution is a subshell, so a
# variable set in here would never reach the caller.
try_lock() { # lockdir wait
  local dir="$1" wait="$2" t0 rc=0
  t0=$SECONDS
  (cd "$ROOT" && LF_E2E_LOCK_DIR="$dir" LF_E2E_LOCK_WAIT="$wait" LF_IN_CONTAINER=0 bash -c '
    . dev/lib/container.sh
    . dev/lib/e2e-stack.sh
    eval "${LOCK_TEST_PRELUDE:-:}"
    lf_e2e_lock
    echo "ACQUIRED pid=$(cat "$LF_E2E_LOCK/pid")"
  ') > "$TMP/out" 2>&1 || rc=$?
  echo "$rc $((SECONDS - t0))"
}
outcome() { OUT="$(cat "$TMP/out")"; }

echo "e2e stack lock:"

# 1. Free lock: acquired at once, pid recorded.
d="$TMP/free"; mkdir -p "$d"
read -r rc _ < <(try_lock "$d" 0); outcome
if [ "$rc" = 0 ] && [ -f "$d/leaguefun-e2e.lock/pid" ]; then ok "a free lock is taken, and the pid is written"
else bad "free lock: rc=$rc; $OUT"; fi

# 2. Dead owner: a pid that cannot exist is stale, so the lock is taken over.
d="$TMP/dead"; mkdir -p "$d/leaguefun-e2e.lock"; echo 2147483000 > "$d/leaguefun-e2e.lock/pid"
read -r rc _ < <(try_lock "$d" 0); outcome
if [ "$rc" = 0 ] && grep -q "clearing a stale lock" <<<"$OUT"; then ok "a dead owner's lock is cleared and taken over"
else bad "dead owner: rc=$rc; $OUT"; fi

# 2b. A pid-less lock: a run killed between mkdir and claiming. Taken over
#     after the 5s acquisition window, whatever the wait budget.
d="$TMP/nopid"; mkdir -p "$d/leaguefun-e2e.lock"
read -r rc secs < <(try_lock "$d" 0); outcome
if [ "$rc" = 0 ] && grep -q "no pid for 5s" <<<"$OUT" && [ "$secs" -ge 4 ] && [ "$secs" -le 12 ] \
   && [ -f "$d/leaguefun-e2e.lock/pid" ]; then
  ok "a lock with no pid is taken over after the 5s window (${secs}s)"
else bad "no pid: rc=$rc after ${secs}s; $OUT"; fi

# 2b. Dead owner whose lock cannot be moved aside: fail at once, never loop.
# `mv` is stubbed, because chmod does not stop root.
d="$TMP/stuck"; mkdir -p "$d/leaguefun-e2e.lock"; echo 2147483000 > "$d/leaguefun-e2e.lock/pid"
read -r rc secs < <(LOCK_TEST_PRELUDE='mv() { return 1; }' try_lock "$d" 60); outcome
if [ "$rc" != 0 ] && [ "$secs" -lt 10 ] && grep -q "cannot clear stale lock" <<<"$OUT"; then ok "an unmovable stale lock fails fast with a clear message"
else bad "unmovable stale lock: rc=$rc secs=$secs; $OUT"; fi

# 3. Live owner, no wait: refused immediately, and the OWNER'S lock survives.
d="$TMP/live"; mkdir -p "$d/leaguefun-e2e.lock"
sleep 30 & OWNER=$!
echo "$OWNER" > "$d/leaguefun-e2e.lock/pid"
read -r rc secs < <(try_lock "$d" 0); outcome
if [ "$rc" != 0 ] && grep -q "another e2e run is in progress" <<<"$OUT" && [ "$secs" -le 2 ] \
   && [ "$(cat "$d/leaguefun-e2e.lock/pid")" = "$OWNER" ]; then
  ok "a live owner's lock is refused at once, and left alone"
else bad "live owner, no wait: rc=$rc after ${secs}s; $OUT"; fi

# 4. Live owner, bounded wait: waits, says so, then gives up within the bound.
read -r rc secs < <(try_lock "$d" 5); outcome
if [ "$rc" != 0 ] && grep -q "waiting for the e2e lock" <<<"$OUT" && grep -q "waited" <<<"$OUT" \
   && [ "$secs" -ge 4 ] && [ "$secs" -le 12 ]; then
  ok "a live owner's lock is waited on for the bound (${secs}s of 5), then refused"
else bad "live owner, wait 5: rc=$rc after ${secs}s; $OUT"; fi

# 5. Live owner that FINISHES during the wait: the waiter gets the lock. The
#    holder here releases the way lf_e2e_teardown does — as its LAST act, after
#    its "stack" is gone — which is what makes the hand-over safe to act on.
d="$TMP/handover"; mkdir -p "$d/leaguefun-e2e.lock"
( sleep 3; rm -rf "$d/leaguefun-e2e.lock" ) & HOLDER=$!
echo "$HOLDER" > "$d/leaguefun-e2e.lock/pid"
read -r rc secs < <(try_lock "$d" 60); outcome
if [ "$rc" = 0 ] && grep -q "ACQUIRED" <<<"$OUT" && [ "$secs" -ge 2 ] && [ "$secs" -le 15 ]; then
  ok "a waiter takes the lock when its owner finishes (${secs}s)"
else bad "handover: rc=$rc after ${secs}s; $OUT"; fi

kill "$OWNER" 2>/dev/null || true
wait "$OWNER" 2>/dev/null || true

if [ "$FAIL" = 0 ]; then printf '\033[1;32mlock: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mlock: FAILURES above\033[0m\n' >&2
exit 1
