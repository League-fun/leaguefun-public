# shellcheck shell=bash
# The stack an end-to-end suite runs against: one lock, one boot, one teardown.
#
# Sourced, never executed. Callers: dev/e2e.sh (the API suite), dev/e2e-web.sh
# (the browser suite) and dev/e2e-all.sh (both suites on ONE boot — the signoff
# path). Three callers is the point at which a copied lock discipline becomes a
# bug, so it lives once, here, and each script is the twenty lines that differ.
#
# The contract a caller follows, in this order and no other:
#
#   . dev/lib/container.sh
#   . dev/lib/e2e-stack.sh
#   lf_e2e_lock                 # BEFORE any EXIT trap is installed — see below
#   trap lf_e2e_teardown EXIT   # the ONE trap; bash keeps only the last one
#   lf_e2e_boot | lf_e2e_dirty  # one of the two
#   ... run the suite(s) ...
#
# `lf_e2e_lock` is called before the trap for a reason that took a review to
# find: the trap's first act is `rm -rf "$LOCK"`, so if the lock refuses because
# another run holds it and the trap is already armed, a run that correctly
# REFUSED to start deletes the lock belonging to the run it just deferred to.
#
# ---- what the lock protects -------------------------------------------------
#
# Every caller's first act on the boot path is `down.sh --purge`: it takes ports
# 5173/5174/8080/8081/8545 and DROPS the dev database. Those are machine-wide,
# not per-worktree, so two suites at once destroy each other — and the damage
# surfaces as unrelated-looking test failures, not as a collision. This repo is
# worked on through several worktrees at a time, often by more than one agent,
# so that is a matter of when rather than whether.
#
# mkdir is the lock because it is atomic on POSIX and needs no flock (absent
# from macOS by default). A lock whose owner is gone is stale and gets taken
# over, so a killed run cannot wedge the next one.
#
# The path is /tmp, never $TMPDIR (PR #4 review). What this lock protects —
# ports, the docker database, the dev/.state directory — is machine-wide, so
# the lock has to be machine-wide too. macOS gives each login session its own
# $TMPDIR under /var/folders, and agent runners set their own, so a
# $TMPDIR-based lock is exactly as per-session as the thing it must not be.
#
# LF_E2E_LOCK_DIR is the ONE override, and it exists for the same reason the
# path is otherwise fixed. Inside a container /tmp is container-local — the
# opposite of machine-wide — so dev/compose.yaml points this at a fixed-name
# docker volume shared by every project and checkout on the daemon. Do not set
# it to anything per-session or per-checkout; that recreates the bug.
#
# PER PROJECT: what the lock protects is one STACK — ports, database,
# dev/.state — and a stack is one per worktree (LF_STACK_PROJECT,
# dev/lib/container.sh). Two worktrees hold two locks and run two stacks; two
# runs in ONE worktree still queue on one lock. The name stays
# `leaguefun-e2e.lock` in the main clone.
LF_E2E_LOCK="${LF_E2E_LOCK_DIR:-/tmp}/${LF_STACK_PROJECT:-leaguefun}-e2e.lock"

# The db container the API suite `docker exec`s into (apps/api/tests/src/db.ts
# via env.ts), named after the project the way dev/compose.yaml names it.
export LF_E2E_DB_CONTAINER="${LF_E2E_DB_CONTAINER:-${LF_STACK_PROJECT:-leaguefun}-dev-db}"

# The prefix on every line this library prints. A caller sets it to its own
# name before sourcing so the transcript says which suite is talking.
LF_E2E_TAG="${LF_E2E_TAG:-e2e}"
lf_e2e_say() { printf '\033[1;36m[%s]\033[0m %s\n' "$LF_E2E_TAG" "$*"; }
lf_e2e_die() { printf '\033[1;31m[%s] ERROR:\033[0m %s\n' "$LF_E2E_TAG" "$*" >&2; exit 1; }

# The repository root. Every caller cd's there before sourcing; this is the
# belt for one that does not.
LF_E2E_ROOT="${ROOT:-$(pwd)}"

# Set by lf_e2e_boot, read by lf_e2e_teardown.
LF_E2E_BOOTED=0
LF_E2E_UP_PID=""
LF_E2E_UP_LOG=""
# --keep: leave the stack running after the suite. A caller sets it from its
# own argument parsing.
LF_E2E_KEEP="${LF_E2E_KEEP:-0}"

# ---- the lock ---------------------------------------------------------------
#
# Taking over a stale lock is itself racy two ways, and both are real when two
# agents start within the same second (PR #4 review):
#
#   1. The winner of mkdir has not written its pid yet. An empty pid file means
#      "starting up", NOT "stale" — reading it as stale is how two runs end up
#      holding the lock at once. So wait out that window instead of breaking it.
#   2. Two contenders can both see the same dead owner and both try to clear it,
#      the second deleting the lock the first had already remade. The takeover
#      is therefore a RENAME, not a delete: rename(2) is atomic and the
#      destination is unique to this process, so exactly one contender can
#      claim a given corpse and the loser gets ENOENT and loops round to mkdir.
#
# Nothing here can wedge, which is the property the rename buys (PR #5 review).
# A process killed between the rename and the rm leaves a stray .dead.<pid>
# directory — inert garbage, since the lock itself is already gone and the next
# contender just takes it. An earlier revision serialized the takeover behind a
# second mkdir "breaker" lock instead; a process killed while holding THAT
# could never be cleaned up by anything, so no run could ever take over a dead
# lock again. That is a permanent wedge in exchange for closing a transient race.
#
# IS THE OWNER STILL ALIVE? `kill -0` alone cannot answer that once this can run
# in a container, and the failure is total rather than rare: every container's
# main process is PID 1, so a lock left by a DEAD run's PID 1 matches this
# container's own PID 1 and reads as alive forever. The lock then never goes
# stale and no later run can ever start. Observed exactly that way after a
# killed run. So the owner is identified by CONTAINER ID when there is one, and
# asked about through the docker socket, which is namespace-independent
# (lf_lock_owner_alive, dev/lib/container.sh). A host run still writes a bare
# pid and still uses kill -0.
#
# A LIVE OWNER: refuse, or wait. The default is to refuse — a human running one
# suite by hand should be told, not queued behind a signoff. LF_E2E_LOCK_WAIT
# is the number of seconds to wait instead, polling, and dev/ci-local.sh sets
# it so that two signoffs started in two worktrees QUEUE on the stack rather
# than the second one failing at its e2e step nine minutes in. (Queueing is
# the most two signoffs can do today; what they still share is listed in
# LOCAL.md under "Two signoffs at once".)
lf_e2e_lock() {
  local tries=0 waited=0 owner owner_cid wait="${LF_E2E_LOCK_WAIT:-0}"
  # Best-effort sweep of corpses left by a kill in the microsecond window below.
  rm -rf "$LF_E2E_LOCK".dead.* 2>/dev/null || true
  while ! mkdir "$LF_E2E_LOCK" 2>/dev/null; do
    owner="$(cat "$LF_E2E_LOCK/pid" 2>/dev/null || true)"
    owner_cid="$(cat "$LF_E2E_LOCK/cid" 2>/dev/null || true)"

    if [ -z "$owner" ]; then
      # Case 1: mid-acquisition, or a lock abandoned before its pid landed.
      # Wait the acquisition window out; after it, a pid-less directory IS a
      # corpse — a process killed between mkdir and lf_lock_claim — and it is
      # taken over below exactly like a dead owner's. Dying here instead
      # leaves the corpse for the next run to die on too, until somebody
      # removes it by hand.
      tries=$((tries + 1))
      if [ "$tries" -le 50 ]; then sleep 0.1; continue; fi
      lf_e2e_say "clearing a lock that has had no pid for 5s ($LF_E2E_LOCK)"
      if mv "$LF_E2E_LOCK" "$LF_E2E_LOCK.dead.$$" 2>/dev/null; then
        rm -rf "$LF_E2E_LOCK.dead.$$"
      elif [ -e "$LF_E2E_LOCK" ]; then
        lf_e2e_die "cannot clear stale lock $LF_E2E_LOCK (no owner pid): remove it by hand."
      fi
      tries=0
      continue
    fi
    # A pid is there, so the window above is over; a later empty read starts
    # a fresh one rather than inheriting this lock's count.
    tries=0

    if lf_lock_owner_alive "$LF_E2E_LOCK"; then
      if [ "$waited" -ge "$wait" ]; then
        lf_e2e_die "another e2e run is in progress (${owner_cid:-pid $owner}). It owns the stack and the database — wait for it rather than racing it$([ "$wait" -gt 0 ] && printf ' (waited %ss)' "$waited")."
      fi
      # Say so once at the start and then every 30s, not every poll.
      if [ "$waited" = 0 ] || [ $((waited % 30)) = 0 ]; then
        lf_e2e_say "waiting for the e2e lock held by ${owner_cid:-pid $owner} (${waited}s of up to ${wait}s)"
      fi
      sleep 5; waited=$((waited + 5)); continue
    fi

    # Case 2: claim the corpse by renaming it aside, then dispose of it.
    lf_e2e_say "clearing a stale lock from ${owner_cid:-pid $owner} (gone)"
    if mv "$LF_E2E_LOCK" "$LF_E2E_LOCK.dead.$$" 2>/dev/null; then
      rm -rf "$LF_E2E_LOCK.dead.$$"
    elif [ -e "$LF_E2E_LOCK" ]; then
      lf_e2e_die "cannot clear stale lock $LF_E2E_LOCK (owner pid $owner): remove it by hand."
    fi
  done
  lf_lock_claim "$LF_E2E_LOCK"
}

# ---- teardown ---------------------------------------------------------------
# The script's single EXIT trap. Releases the lock first, always; then tears
# the stack down if this run booted it and was not asked to keep it.
# THE LOCK GOES LAST. A waiter in lf_e2e_lock takes the directory the instant
# it is gone and its first act is `down.sh --purge` on the same project — so
# releasing before the teardown hands it a stack that is still coming down,
# and the two downs then race each other's containers — which the wait makes
# likely rather than rare. Stack down, wrapper retired,
# THEN the lock; and the lock is released on every path, including --keep and
# a run that never booted.
lf_e2e_teardown() {
  if [ "$LF_E2E_BOOTED" = 1 ]; then
    if [ "$LF_E2E_KEEP" = 1 ]; then
      lf_e2e_say "--keep: leaving the stack running (dev/down.sh to stop it)"
    else
      lf_e2e_say "tearing the stack down"
      "$LF_E2E_ROOT/dev/down.sh" --quiet >/dev/null 2>&1 || true
      # down.sh stops the services; up.sh itself is still parked in its final
      # `wait`, so retire the wrapper too or it outlives the signoff — and WAIT
      # for it, because the compose client inside it is still winding down and
      # the lock below must not be released while it is. Bounded: a client
      # that ignores TERM for 30s is killed.
      kill -TERM "$LF_E2E_UP_PID" 2>/dev/null || true
      local i
      for i in $(seq 1 300); do
        kill -0 "$LF_E2E_UP_PID" 2>/dev/null || break
        sleep 0.1
      done
      kill -KILL "$LF_E2E_UP_PID" 2>/dev/null || true
      wait "$LF_E2E_UP_PID" 2>/dev/null || true
      rm -f "$LF_E2E_UP_LOG"
    fi
  fi
  rm -rf "$LF_E2E_LOCK"
}

# ---- reaching the stack -----------------------------------------------------

# Export the addresses that test processes use outside the application services.
lf_e2e_export_urls() {
  local api_host=127.0.0.1 sched_host=127.0.0.1 rpc_host=127.0.0.1
  local db_host=127.0.0.1 discord_host=127.0.0.1
  if [ "$LF_IN_CONTAINER" = 1 ]; then
    api_host=api
    sched_host=scheduler
    rpc_host=chain
    db_host=db
    discord_host=fake-discord
  fi
  export LF_E2E_API_URL="${LF_E2E_API_URL:-http://$api_host:8080}"
  export LF_E2E_SCHED_URL="${LF_E2E_SCHED_URL:-http://$sched_host:8081}"
  export LF_E2E_RPC_URL="${LF_E2E_RPC_URL:-http://$rpc_host:8545}"
  export LF_E2E_DB_URL="${LF_E2E_DB_URL:-postgres://root@$db_host:5432/root}"
  export LF_E2E_COINGECKO_BASE_URL="${LF_E2E_COINGECKO_BASE_URL:-http://$sched_host:8081/coingecko}"
  export LF_E2E_FAKE_DISCORD_URL="${LF_E2E_FAKE_DISCORD_URL:-http://$discord_host:8090}"
}
# Inside a container 127.0.0.1 is THIS container, not the stack. Both suites
# address the stack as localhost by design (apps/web/tests/e2e/stack.ts argues,
# correctly, that a configurable address is a way to run green against
# something that is not the stack), so rather than making the addresses
# configurable we make localhost TRUE: join the stack's network and forward its
# ports onto our own loopback. Both calls are no-ops on a host and idempotent.
lf_e2e_reach() {
  lf_join_stack_network
  lf_forward_stack_ports
}

# ---- boot -------------------------------------------------------------------
# Purge, then boot a clean stack through dev/up.sh, detached, and wait for its
# "ALL UP" line. See dev/e2e.sh's header for why the purge is not optional.
lf_e2e_boot() {
  lf_e2e_say "purging any previous stack and database"
  "$LF_E2E_ROOT/dev/down.sh" --purge --quiet || true

  lf_e2e_say "booting a clean stack (dev/up.sh, project $LF_STACK_PROJECT)"
  # WITHOUT the playable seed. The API suite's first act (reset_chain_state.ts)
  # unlinks every leagues row from the chain, so five seeded participants would
  # be half-real by the time a test looked at them — and their joins would be
  # spending the same funded anvil wallets the suite claims per file. The
  # browser suite measures the seeded pair exactly as the scheduler mints it:
  # `openJoinConfirm` clicks the first "Join League" on the grid and the seed
  # takes that league out of enrollment on purpose. The empty seeded pair is
  # what both gates have always measured; keep it that way.
  export LF_DEV_SEED_PLAY=0
  # WITHOUT the docs site. Nothing in either suite opens it, and a vitepress
  # dev server competing for CPU with a Go compile and four Chromium contexts
  # is cost with no coverage. dev/up.sh boots it by default for a human; the
  # empty profile list is what turns it off (dev/compose.yaml, `docs`).
  export COMPOSE_PROFILES=""
  # WITHOUT published ports. This container reaches the stack over its compose
  # network (lf_e2e_reach), and a port on the host is the one thing two gate
  # stacks — two worktrees signing off at once — cannot both hold.
  #
  # IN A CONTAINER ONLY. On a host there is no forwarder (lf_forward_stack_ports
  # is a no-op there) and the suites still dial 127.0.0.1, so a host run needs
  # the published ports — and, with no image-freshness preflight on the host
  # path, it keeps `--build` too.
  if [ "$LF_IN_CONTAINER" = 1 ]; then
    export LF_STACK_PUBLISH=0
    # WITHOUT `pnpm install` in the boot: this container installed the same
    # node_modules volumes already, and the core lane may be running vitest in
    # them right now (dev/entrypoints/deps.sh).
    export LF_STACK_DEPS=0
    # WITHOUT `--build`. The image this boot uses is the one the gate's
    # preflight proved was built from this tree; asking compose to build again
    # is at best a no-op and at worst (measured, dev/up.sh says how) a
    # seven-minute rebuild in the middle of the e2e lane.
    export LF_STACK_BUILD=0
  fi
  # up.sh stays in the foreground by design; run it detached and wait on its
  # log. Full mktemp template with X's, no -t: BSD accepts `-t prefix`, GNU
  # coreutils rejects it, and this form is the one both accept.
  LF_E2E_UP_LOG="$(mktemp "${TMPDIR:-/tmp}/lf-e2e-up.XXXXXX")"
  "$LF_E2E_ROOT/dev/up.sh" >"$LF_E2E_UP_LOG" 2>&1 &
  LF_E2E_UP_PID=$!
  LF_E2E_BOOTED=1

  local ticks t0 ticks_used=0
  ticks="$(lf_boot_ticks)"
  t0=$SECONDS
  while [ "$ticks_used" -lt "$ticks" ]; do
    grep -q 'ALL UP' "$LF_E2E_UP_LOG" 2>/dev/null && break
    lf_e2e_boot_failed "$LF_E2E_UP_LOG" && { cat "$LF_E2E_UP_LOG"; lf_e2e_die "stack failed to boot"; }
    kill -0 "$LF_E2E_UP_PID" 2>/dev/null || { cat "$LF_E2E_UP_LOG"; lf_e2e_die "dev/up.sh exited during boot"; }
    sleep 2; ticks_used=$((ticks_used + 1))
  done
  grep -q 'ALL UP' "$LF_E2E_UP_LOG" 2>/dev/null \
    || { tail -40 "$LF_E2E_UP_LOG"; lf_e2e_die "stack did not come up within $((ticks * 2))s"; }
  # The stack (and therefore its network) only exists now.
  lf_e2e_reach
  lf_e2e_say "stack up ($((SECONDS - t0))s)"
}

# True when a boot log holds an `] ERROR:` line. Broad on purpose: it is what
# catches a boot script's own `die` (`[up] ERROR:`, `[migrate] ERROR:`, ...)
# AND an unrelated Postgres failure (`UTC [<pid>] ERROR:  relation "leagues"
# does not exist`), because a Postgres error during boot is usually a real
# failure — a half-applied migration, a bad seed.
#
# Issue #291 used to put one exact line on an exclude list here:
# ConfirmFromPending and handleLeagueCreated could race to insert the same
# league, and the loser's insert tripped leagues_contract_league_id_key even
# though confirmPendingLeague treated the violation as a correct idempotent
# replay. #291's fix makes that insert a no-op instead of a Postgres ERROR, so
# the line this used to carve out cannot occur from that race anymore. Any
# `leagues_contract_league_id_key` line reaching this log now means a
# DIFFERENT league genuinely holds the contract id — a real failure, and this
# matcher must abort on it like any other.
lf_e2e_boot_failed() { # log
  grep -q '] ERROR:' "$1" 2>/dev/null
}

# --dirty: use whatever stack is already running. Never a valid signoff — the
# leagues it finds are whatever the last thing to touch the stack left behind.
lf_e2e_dirty() {
  lf_e2e_say "--dirty: using the stack that is already running (NOT a valid signoff)"
  lf_e2e_reach
  curl -sf -o /dev/null --max-time 2 http://127.0.0.1:8080/healthz \
    || lf_e2e_die "no stack on :8080 — drop --dirty, or start one with dev/up.sh"
}
