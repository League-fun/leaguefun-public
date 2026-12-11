# Process and port helpers shared by dev/up.sh, dev/down.sh and dev/ci-local.sh.
# SOURCED, never executed — it defines functions and does nothing on its own.
#
# WHY THIS FILE EXISTS. The stack's services are started as
#
#   ( cd apps/api && ... go run ./api >log 2>&1 ) &
#   echo $! >"$STATE/api.pid"
#
# so the recorded pid is the SUBSHELL. `go run` builds the package into a binary
# in the build cache and runs that binary as a child process of itself, which
# makes the thing actually holding port 8080 a GRANDCHILD of the pid we wrote
# down:
#
#   subshell (api.pid)  ->  go run ./api  ->  ~/.cache/go-build/.../api
#
# Teardown used `pkill -TERM -P "$pid"`, and -P is DIRECT children only. It
# therefore killed `go run` and left the server running, still bound to 8080.
#
# That is not a leak you notice, it is a leak that corrupts the NEXT run:
# dev/up.sh boots and waits for http://localhost:8080/healthz, the orphan
# answers 200, and the stack is declared up while every request goes to the
# previous boot's process — with the previous boot's JWT signing key. Measured
# 2026-08-21: an e2e run in that state scored 26 passed / 155 failed, nearly
# all "Invalid token", which reads as a catastrophic code regression and is
# nothing of the sort.
#
# The safety net for exactly this was `lsof -ti tcp:$port`, and on a machine
# with no lsof it is a SILENT no-op: stderr is discarded, the empty result
# means "nothing to kill", and teardown reports success. macOS ships lsof, so
# this never fires there; a minimal Arch box does not.

# Every pid in the tree rooted at $1, children before parents, so a caller can
# signal leaves first and never orphan a mid-tree process by killing its parent.
lf_proc_tree() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    lf_proc_tree "$child"
  done
  printf '%s\n' "$pid"
}

# TERM every process in the tree rooted at $1, wait briefly, then KILL whatever
# is still alive. Returns 0 even if $1 was already gone.
lf_kill_tree() {
  local pid="$1" p alive
  kill -0 "$pid" 2>/dev/null || return 0

  local pids
  pids="$(lf_proc_tree "$pid")"
  for p in $pids; do kill -TERM "$p" 2>/dev/null || true; done

  # Grace period: a Go server closing its listener is sub-second, so 2s is
  # generous. Poll rather than sleep the whole budget.
  local i
  for i in $(seq 1 20); do
    alive=0
    for p in $pids; do kill -0 "$p" 2>/dev/null && { alive=1; break; }; done
    [ "$alive" = 0 ] && return 0
    sleep 0.1
  done

  for p in $pids; do kill -KILL "$p" 2>/dev/null || true; done
  return 0
}

# TERM the given pids, wait up to $1 seconds, then KILL the survivors. A bash
# script given TERM runs its EXIT trap, and a stack teardown takes longer than
# lf_kill_tree's two seconds.
lf_stop_pids() { # grace_secs pids...
  local grace="$1" p alive
  shift
  [ "$#" -gt 0 ] || return 0
  for p in "$@"; do kill -TERM "$p" 2>/dev/null || true; done
  for _ in $(seq 1 $((grace * 10))); do
    alive=0
    for p in "$@"; do kill -0 "$p" 2>/dev/null && { alive=1; break; }; done
    [ "$alive" = 0 ] && return 0
    sleep 0.1
  done
  for p in "$@"; do kill -0 "$p" 2>/dev/null && lf_kill_tree "$p"; done
  return 0
}

# Pids LISTENING on tcp port $1, one per line.
#
# Three implementations because no single tool is everywhere: lsof is always on
# macOS and usually on Linux, fuser comes with psmisc, ss with iproute2. Exit
# status 2 means NONE of them exist, which callers must treat as "cannot tell"
# rather than "the port is free" — conflating those is the bug this file exists
# to prevent.
#
# Restricted to listeners on purpose. The old sweep used a bare `lsof -ti
# tcp:$port`, which also matches ESTABLISHED connections, so an unrelated
# process that merely had a connection open to one of these ports was a
# candidate for SIGTERM.
lf_port_pids() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti "tcp:$port" -sTCP:LISTEN 2>/dev/null || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "$port" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true
  elif command -v ss >/dev/null 2>&1; then
    ss -Hltnp "sport = :$port" 2>/dev/null \
      | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u
  else
    return 2
  fi
}

# The ports this stack owns, named once here and used everywhere: up.sh sources
# this file and takes its WEB_PORT/API_PORT/... from these, down.sh sweeps the
# list. That is what makes "one definition" true rather than aspirational — a
# port moved here moves in both, and neither can be left sweeping an address
# nothing listens on.
LF_WEB_PORT=5173
LF_ADMIN_PORT=5174
LF_API_PORT=8080
LF_SCHED_PORT=8081
LF_ANVIL_PORT=8545
LF_DEV_PORTS="$LF_WEB_PORT $LF_ADMIN_PORT $LF_API_PORT $LF_SCHED_PORT $LF_ANVIL_PORT"

# Prints "port pid cmd" for every dev port still held. Empty output means all
# clear. Exit status 2 propagates "cannot tell" from lf_port_pids.
lf_ports_held() {
  local port pids pid cmd rc=0
  for port in $LF_DEV_PORTS; do
    pids="$(lf_port_pids "$port")" || rc=2
    for pid in $pids; do
      cmd="$(ps -o comm= -p "$pid" 2>/dev/null || echo '?')"
      printf '%s %s %s\n' "$port" "$pid" "$cmd"
    done
  done
  return $rc
}
