#!/usr/bin/env bash
# The signoff watchdog, asserted without a stack: dev/lib/watchdog.sh's
# decision on fake facts, its mtime reader, and its process stop.
#
#   ./dev/watchdog-test.sh
#
# A false verdict kills a healthy signoff. A missed one waits out a 30-minute
# timeout. Runs on every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."
. dev/lib/proc.sh
. dev/lib/watchdog.sh

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-watchdog-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# expect <name> <want verdict, first two words> <facts>
expect() {
  printf '%b\n' "$3" > "$TMP/facts"
  lf_wd_decide < "$TMP/facts"
  local got
  got="$(printf '%s' "$LF_WD_VERDICT" | cut -d' ' -f1-2)"
  if [ "$got" = "$2" ]; then ok "$1"; else bad "$1: want '$2', got '$LF_WD_VERDICT'"; fi
}

echo "watchdog decision:"
LF_WD_GAPS=0
expect "a healthy boot passes" "" \
  'oneshot deploy p-deploy-1 120\npool 0 0\nidle 30'
expect "a one-shot past 300s is killed" "kill p-configgen-1" \
  'oneshot configgen p-configgen-1 301\nidle 5'
expect "a one-shot at exactly 300s is left alone" "" \
  'oneshot configgen p-configgen-1 300'
expect "a cold migrate gets the build limit" "" \
  'oneshot migrate p-migrate-1 600'

LF_WD_GAPS=0
expect "one nonce-gap check is not enough" "" \
  'oneshot deploy p-deploy-1 60\npool 0 10'
expect "a second nonce-gap check kills deploy" "kill p-deploy-1" \
  'oneshot deploy p-deploy-1 120\npool 0 10'

LF_WD_GAPS=0
expect "a queued pool after the deploy, first check" "" 'pool 0 3'
expect "a queued pool after the deploy is not a hang" "" 'pool 0 3'

LF_WD_GAPS=0
expect "a gap, then" "" 'oneshot deploy p-deploy-1 60\npool 0 3'
expect "a pending transaction resets the count" "" 'oneshot deploy p-deploy-1 120\npool 1 3'
expect "so one more gap is not enough" "" 'oneshot deploy p-deploy-1 180\npool 0 3'
expect "but a second one is" "kill p-deploy-1" 'oneshot deploy p-deploy-1 240\npool 0 3'

LF_WD_GAPS=0
expect "an empty pool is no gap" "" 'pool 0 0'
expect "eight quiet minutes are not enough" "" 'idle 481'
expect "fifteen quiet minutes stop the run" "stop -" 'idle 901'
expect "a quiet build within its limit is not idle" "" \
  'oneshot solana-deploy p-solana-deploy-1 700\nidle 950'
expect "a one-shot outranks idleness" "kill p-deploy-1" \
  'oneshot deploy p-deploy-1 901\nidle 950'

LF_WD_GAPS=0
LF_WATCHDOG_ONESHOT_SECS=1200 expect "the one-shot limit reads the environment" "" \
  'oneshot migrate p-migrate-1 900'
expect "a cold Solana build gets the build limit" "" \
  'oneshot solana-deploy p-solana-deploy-1 600'
expect "a Solana build past the build limit is killed" "kill p-solana-deploy-1" \
  'oneshot solana-deploy p-solana-deploy-1 901'
LF_WATCHDOG_IDLE_SECS=60 expect "the idle limit reads the environment" "stop -" 'idle 61'

echo "newest log:"
touch "$TMP/a.log"
touch -t 202001010000 "$TMP/b.log"
want="$(lf_wd_newest_mtime "$TMP/a.log")"
got="$(lf_wd_newest_mtime "$TMP/b.log" "$TMP/a.log" "$TMP/missing.log")"
if [ "$got" = "$want" ] && [ "$got" -gt 1577836800 ]; then ok "picks the newest and skips a missing file"
else bad "newest mtime: want $want, got $got"; fi
if [ "$(lf_wd_newest_mtime "$TMP/missing.log")" = 0 ]; then ok "no file reads as 0"; else bad "no file did not read as 0"; fi

echo "stopping the run:"
# A fake run with two children: one the watchdog keeps, one it stops.
( sleep 41 & echo $! > "$TMP/keep"; sleep 42 & echo $! > "$TMP/stuck"; wait ) &
run=$!
for _ in $(seq 1 50); do [ -s "$TMP/stuck" ] && break; sleep 0.1; done
{ lf_wd_stop_run "$run" "$(cat "$TMP/keep")"; wait "$run" || true; } 2>/dev/null
if kill -0 "$run" 2>/dev/null; then bad "the run survived"; else ok "the run is stopped"; fi
if kill -0 "$(cat "$TMP/stuck")" 2>/dev/null; then bad "the stuck child survived"; else ok "the stuck child is stopped"; fi
if kill -0 "$(cat "$TMP/keep")" 2>/dev/null; then ok "the kept child lives"; else bad "the kept child was stopped"; fi
kill "$run" "$(cat "$TMP/keep")" "$(cat "$TMP/stuck")" 2>/dev/null || true
wait 2>/dev/null || true

if [ "$FAIL" = 0 ]; then printf '\033[1;32mwatchdog: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mwatchdog: FAILURES above\033[0m\n' >&2
exit 1
