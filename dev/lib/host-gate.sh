# shellcheck shell=bash
# Host-side steps that run before a gate starts its container: wait for a
# quiet machine, and seed a new worktree's build caches.
#
# Both need the host. The docker VM's /proc/loadavg counts only the VM's own
# tasks. On 2026-11-09 it read 0.4 while the Mac read 28, and the browser suite
# fails on its 20s limit at a host load of 16 to 30 (docs/DECISIONS.md,
# 2026-11-09). The seed must also run before the first `compose run` creates
# the volumes empty.
#
# Source dev/lib/container.sh first: this file reads LF_STACK_PROJECT,
# LF_STACK_IMAGE_TAG and LF_IN_CONTAINER.

# ---- the load guard -----------------------------------------------------------

lf_host_cpus() {
  sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 1
}

# The 1-minute load average as an integer, rounded down.
lf_host_load1() {
  local raw
  raw="$(sysctl -n vm.loadavg 2>/dev/null)" || raw="$(cat /proc/loadavg 2>/dev/null)" || return 1
  printf '%s\n' "$raw" | tr -d '{}' | awk '{ printf "%d", $1 }'
}

# The default ceiling is 6 tenths of the CPUs: 6 on the owner's 10-core host.
# The browser suite failed at 16 to 30 and passed at 3 to 5 there.
lf_host_load_max() {
  if [ -n "${LF_SIGNOFF_MAX_LOAD:-}" ]; then
    printf '%s' "$LF_SIGNOFF_MAX_LOAD"
  else
    awk -v c="$(lf_host_cpus)" 'BEGIN { m = int(c * 6 / 10); if (m < 1) m = 1; printf "%d", m }'
  fi
}

lf_host_top_cpu() {
  ps -Ao pcpu=,comm= 2>/dev/null | sort -rn | head -3 \
    | awk '{ cmd = $2; sub(/.*\//, "", cmd); printf "    %5s%%  %s\n", $1, cmd }'
}

# Wait until the host load is at or under the ceiling. Fails after
# LF_SIGNOFF_WAIT_MAX seconds (default 2700, 45 minutes): a gate started on a
# busy machine fails on timeouts, and a failed gate is a full re-run.
lf_wait_for_quiet_host() {
  local max wait_max interval waited=0 load
  max="$(lf_host_load_max)"
  wait_max="${LF_SIGNOFF_WAIT_MAX:-2700}"
  interval="${LF_SIGNOFF_WAIT_INTERVAL:-30}"
  while :; do
    load="$(lf_host_load1)" || { echo "load guard: cannot read the host load, not waiting"; return 0; }
    if [ "$load" -le "$max" ]; then
      echo "load guard: host load $load (ceiling $max), starting"
      return 0
    fi
    if [ "$waited" -ge "$wait_max" ]; then
      echo "load guard: host load $load is still over $max after ${waited}s. Not starting." >&2
      echo "  Stop the work below, or set LF_SIGNOFF_MAX_LOAD to accept a slower, flakier run:" >&2
      lf_host_top_cpu >&2
      return 1
    fi
    echo "load guard: host load $load is over $max, waiting (${waited}s of ${wait_max}s). Busiest:"
    lf_host_top_cpu
    sleep "$interval"
    waited=$((waited + interval))
  done
}

# ---- the cache seed -----------------------------------------------------------
#
# A new worktree's first gate compiles the Solana workspace and the contracts
# from cold: three cargo profiles and solc, the heaviest CPU steps of a
# signoff. The main clone's volumes hold the same build for nearly the same
# sources. A copy reuses every dependency, and cargo and forge rebuild what
# differs. The copy keeps each volume separate, so stack isolation holds
# (dev/stack-isolation-test.sh).
#
# Not seeded: node_modules. pnpm copies from the shared store, which costs
# about the same as a volume copy.

LF_SEED_VOLUMES="solana-target solana-stack-target forge-out forge-cache"

# What the copy leaves out, per volume. `validator-test.*` are left-over
# validator ledgers. `deploy` holds the program keypairs and .so files, which
# scripts/build.sh writes again from the fixtures on each build.
lf_seed_excludes() { # volume key
  case "$1" in
    solana-target | solana-stack-target) printf '%s' "--exclude=./validator-test.* --exclude=./deploy" ;;
    *) printf '' ;;
  esac
}

lf_seed_volume() { # volume key, source project, destination project
  local key="$1" src="$2-$1" dst="$3-$1" img
  if docker volume inspect "$dst" >/dev/null 2>&1; then
    return 0
  fi
  if ! docker volume inspect "$src" >/dev/null 2>&1; then
    echo "cache seed: no $src to copy, $dst starts empty"
    return 0
  fi
  # A running build in the source volume gives a torn copy.
  if [ -n "$(docker ps -q --filter "volume=$src")" ]; then
    echo "cache seed: $src is in use by a running container, $dst starts empty"
    return 0
  fi
  img="leaguefun-dev:${LF_STACK_IMAGE_TAG:-local}"
  if ! docker image inspect "$img" >/dev/null 2>&1; then
    echo "cache seed: no image $img yet, $dst starts empty"
    return 0
  fi
  # The compose labels stop compose from warning that it did not create the volume.
  docker volume create \
    --label "com.docker.compose.project=$3" \
    --label "com.docker.compose.volume=$key" \
    "$dst" >/dev/null || return 1
  echo "cache seed: copying $src into $dst"
  # shellcheck disable=SC2046  # the excludes are a word list on purpose
  if ! docker run --rm --network none --entrypoint sh \
      -v "$src:/from:ro" -v "$dst:/to" "$img" \
      -c "cd /from && tar -cf - $(lf_seed_excludes "$key") . | tar -xpf - -C /to"; then
    # A half copy is worse than none: forge reads a torn cache file as an error.
    docker volume rm "$dst" >/dev/null 2>&1 || true
    echo "cache seed: the copy into $dst failed, it starts empty"
  fi
  return 0
}

# Seeds each volume that this worktree's stack does not have yet. The main
# clone (project `leaguefun`) is the source and is never seeded. Never fatal:
# an unseeded volume is a cold build, which is what happens without this.
lf_seed_stack_caches() {
  local key src="${LF_SEED_SOURCE_PROJECT:-leaguefun}" dst="${LF_STACK_PROJECT:-leaguefun}"
  [ "$LF_IN_CONTAINER" = 1 ] && [ -z "${LF_SEED_IN_CONTAINER:-}" ] && return 0
  [ "$dst" = "$src" ] && return 0
  for key in $LF_SEED_VOLUMES; do
    lf_seed_volume "$key" "$src" "$dst" || true
  done
  return 0
}
