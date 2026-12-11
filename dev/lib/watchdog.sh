# shellcheck shell=bash
# The signoff watchdog. A stuck step otherwise runs until its own timeout:
# 30 minutes for a boot, and once 8 hours for `anchor idl build`.
#
# Sourced by dev/ci-local.sh, which runs `lf_watchdog` in the background. Each
# check gathers facts (lf_wd_facts), decides (lf_wd_decide, pure, tested by
# dev/watchdog-test.sh) and acts on the first problem it finds:
#
#   a one-shot boot container runs too long      docker kill that container
#   anvil holds queued transactions, none pending
#     on consecutive checks (a nonce gap)        kill `deploy`, else stop
#   no log the run writes has moved              stop
#
# "stop" sends TERM to the run's child processes. The tools container lives on,
# so each script's EXIT trap still tears the stack down and releases the lock.
#
# Thresholds, in seconds unless named otherwise:
LF_WATCHDOG_INTERVAL="${LF_WATCHDOG_INTERVAL:-60}"
LF_WATCHDOG_ONESHOT_SECS="${LF_WATCHDOG_ONESHOT_SECS:-300}"
# A one-shot that compiles or installs: a cold run is slow but healthy.
LF_WATCHDOG_BUILD_ONESHOTS="${LF_WATCHDOG_BUILD_ONESHOTS:-solana-deploy deps deploy migrate}"
LF_WATCHDOG_BUILD_ONESHOT_SECS="${LF_WATCHDOG_BUILD_ONESHOT_SECS:-900}"
LF_WATCHDOG_GAP_CHECKS="${LF_WATCHDOG_GAP_CHECKS:-2}"
LF_WATCHDOG_IDLE_SECS="${LF_WATCHDOG_IDLE_SECS:-900}"

# lf_wd_decide's state and answer. It sets globals, so call it in the current
# shell, not in a pipeline or a command substitution.
LF_WD_GAPS=0
LF_WD_VERDICT=""
LF_WD_POOL=""

# Reads facts on stdin, one per line:
#   oneshot <service> <container> <running secs>
#   pool <pending> <queued>
#   idle <secs>
# Sets LF_WD_VERDICT to "kill <container> <reason>", "stop - <reason>", or "".
lf_wd_decide() {
  local kind a b c verdict="" deploy="" gap=0 limit building=0 idle=0
  while read -r kind a b c; do
    case "$kind" in
      oneshot)
        [ "$a" = deploy ] && deploy="$b"
        limit="$LF_WATCHDOG_ONESHOT_SECS"
        case " $LF_WATCHDOG_BUILD_ONESHOTS " in *" $a "*) limit="$LF_WATCHDOG_BUILD_ONESHOT_SECS" building=1 ;; esac
        if [ -z "$verdict" ] && [ "$c" -gt "$limit" ]; then
          verdict="kill $b one-shot $a has run ${c}s (limit ${limit}s)"
        fi
        ;;
      pool) [ "$a" -eq 0 ] && [ "$b" -gt 0 ] && gap=1 && LF_WD_POOL="pending $a, queued $b" ;;
      idle) idle="$a" ;;
    esac
  done
  # Only the deploy stalls on a stuck queue; later, a queued test transaction is
  # not a hang.
  if [ "$gap" = 1 ] && [ -n "$deploy" ]; then LF_WD_GAPS=$((LF_WD_GAPS + 1)); else LF_WD_GAPS=0; fi
  # A one-shot verdict outranks the gap: it names the stuck container itself.
  if [ "${verdict%% *}" != kill ] && [ "$LF_WD_GAPS" -ge "$LF_WATCHDOG_GAP_CHECKS" ]; then
    verdict="kill $deploy anvil kept $LF_WD_POOL on $LF_WD_GAPS checks: the deploy cannot finish"
  fi
  # A build within its limit may compile quietly; its own limit bounds it.
  if [ -z "$verdict" ] && [ "$building" = 0 ] && [ "${idle:-0}" -gt "$LF_WATCHDOG_IDLE_SECS" ]; then
    verdict="stop - no log has moved for ${idle}s (limit ${LF_WATCHDOG_IDLE_SECS}s)"
  fi
  LF_WD_VERDICT="$verdict"
}

# The newest modification time, in epoch seconds, among the given files.
lf_wd_newest_mtime() {
  local f m newest=0
  for f in "$@"; do
    [ -f "$f" ] || continue
    m="$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null || echo 0)"
    [ "$m" -gt "$newest" ] && newest="$m"
  done
  echo "$newest"
}

# The one-shot services: those dev/compose.yaml marks `restart: "no"`.
lf_wd_oneshots() {
  docker compose -f dev/compose.yaml config --format json 2>/dev/null \
    | jq -r '.services | to_entries[] | select(.value.restart == "no") | .key'
}

# Every log the run writes: its own transcript and lane logs, the boot log
# (dev/lib/e2e-stack.sh), and the stack's service logs.
lf_wd_logs() { # lanes_dir
  printf '%s\n' "$1"/*.log "$1"/*.step "${TMPDIR:-/tmp}"/lf-e2e-up.* dev/.state/*.log
}

lf_wd_facts() { # lanes_dir oneshots...
  local lanes="$1" now svc name state started secs pool pending queued logs
  shift
  now="$(date +%s)"
  for svc in "$@"; do
    name="${LF_STACK_PROJECT:-leaguefun}-$svc-1"
    state="$(docker inspect -f '{{.State.Running}} {{.State.StartedAt}}' "$name" 2>/dev/null)" || continue
    [ "${state%% *}" = true ] || continue
    started="$(date -d "${state#* }" +%s 2>/dev/null)" || continue
    secs=$((now - started))
    echo "oneshot $svc $name $secs"
  done
  pool="$(docker exec "${LF_STACK_PROJECT:-leaguefun}-chain-1" cast rpc txpool_status \
    --rpc-url http://127.0.0.1:8545 2>/dev/null | tr -d ' \n')"
  pending="$(printf '%s' "$pool" | sed -n 's/.*"pending":"0x\([0-9a-fA-F]*\)".*/\1/p')"
  queued="$(printf '%s' "$pool" | sed -n 's/.*"queued":"0x\([0-9a-fA-F]*\)".*/\1/p')"
  [ -n "$pending" ] && [ -n "$queued" ] && echo "pool $((16#$pending)) $((16#$queued))"
  # shellcheck disable=SC2046 # one path per line, none with spaces
  logs="$(lf_wd_newest_mtime $(lf_wd_logs "$lanes"))"
  [ "$logs" -gt 0 ] && echo "idle $((now - logs))"
  return 0
}

# TERM the run, then each child tree except the kept pids. The run's EXIT trap
# stops the background lanes with patience, so the caller keeps those, and a
# second TERM cannot cut a lane's teardown short.
lf_wd_stop_run() { # run_pid keep_pids...
  local run="$1" child keep pids=""
  shift
  for child in $(pgrep -P "$run" 2>/dev/null); do
    for keep in "$@"; do [ "$child" = "$keep" ] && continue 2; done
    pids="$pids $(lf_proc_tree "$child")"
  done
  kill -TERM "$run" 2>/dev/null
  # shellcheck disable=SC2086 # a list of pids
  lf_stop_pids 60 $pids
}

lf_watchdog() { # run_pid results_file tee_pid
  set +eu
  local run="$1" results="$2" tee="$3" lanes oneshots action target reason
  lanes="$(dirname "$results")"
  oneshots="$(lf_wd_oneshots | tr '\n' ' ')"
  [ -n "$oneshots" ] || printf '\033[33m[watchdog]\033[0m could not read the one-shot services; that check is off\n'
  while kill -0 "$run" 2>/dev/null; do
    sleep "$LF_WATCHDOG_INTERVAL"
    # shellcheck disable=SC2086 # a list of service names
    lf_wd_facts "$lanes" $oneshots > "$lanes/watchdog.facts"
    lf_wd_decide < "$lanes/watchdog.facts"
    [ -n "$LF_WD_VERDICT" ] || continue
    read -r action target reason <<< "$LF_WD_VERDICT"
    printf '\033[31m[FAIL]\033[0m watchdog: %s\n' "$reason"
    printf 'FAIL\twatchdog: %s\n' "$reason" >> "$results"
    if [ "$action" = kill ]; then
      docker kill "$target" >/dev/null 2>&1
      # The boot now fails and tears down. Count a gap again from zero.
      LF_WD_GAPS=0
    else
      # shellcheck disable=SC2046 # one pid per file
      lf_wd_stop_run "$run" "$BASHPID" "$tee" $(cat "$lanes"/*.pid 2>/dev/null)
      return 0
    fi
  done
}
