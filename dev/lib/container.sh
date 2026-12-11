# Helpers for a script that ORCHESTRATES the stack from inside a container.
#
# dev/e2e.sh and dev/e2e-web.sh both boot the stack, tear it down and then talk
# to it. On Windows there is no host bash, deno or Chromium at all, so both have
# to be able to run from a container — and three things are different there,
# each of which fails in a way that does not name its cause:
#
#   1. 127.0.0.1 IS THIS CONTAINER, not the stack. compose publishes services to
#      the HOST's ports, and the suites address them as localhost by design
#      (apps/web/tests/e2e/stack.ts argues, correctly, that a configurable
#      address is a way to run green against something that is not the stack).
#      So rather than making the addresses configurable, we make localhost TRUE:
#      join the stack's network and forward the ports onto our own loopback.
#
#   2. COMPOSE NEEDS A HOST PATH for its bind mount. A relative source is
#      resolved by the CLI but interpreted by the DAEMON, so `..` here would mean
#      /workspace on the host, which does not exist — every service would come up
#      with an empty repo. We read our own container's mount table through the
#      socket rather than making the caller pass it and get it wrong.
#
#   3. EVERY CONTAINER'S MAIN PROCESS IS PID 1, so a lock left by a dead run's
#      PID 1 matches this container's own PID 1 and reads as alive forever. The
#      lock never goes stale and no later run can start. Owner identity has to be
#      the container id, asked of the daemon.
#
# It also owns container REMOVAL, for a reason that has nothing to do with
# containers orchestrating the stack and everything to do with there being one
# place to get it right — see lf_docker_rm.
#
# Sourced, never executed. Callers: dev/up.sh, dev/ci-local.sh, dev/e2e.sh,
# dev/e2e-web.sh, dev/restore-rehearsal.sh, apps/api/db/regen-schema-snapshot.sh.

# Remove containers AND the anonymous volumes they own.
#
# postgres declares VOLUME /var/lib/postgresql, so a container started
# without an explicit mount is handed an ANONYMOUS volume — ~52MB of initdb
# output, named by nothing. `docker run --rm` does remove it, but only when the
# DAEMON reaps the container, and every throwaway in this repo is torn down by a
# trap that removes it first. A removal without -v keeps the volume: the
# autoremove never fires and the volume is orphaned with nothing left to name it.
#
# Invisible per run, fatal in aggregate. A developer machine reached 372 orphans
# and ~20GB, which filled Docker's VM disk until `apt-get update` inside
# dev/Dockerfile began failing EVERY repository's signature check — Debian's own
# included, because apt cannot write a complete InRelease file with no space.
#
# OWNING THE OPERATION IS WHAT KEEPS IT RIGHT. The alternative is grepping every
# script for a bare removal and demanding the flag, which needs a pattern that
# tells `rm` from `rmi`, a file list that survives having no trailing newline,
# and an empty scan told apart from a clean one. All three of those failed in
# review. One function cannot have those bugs because there is no list.
#
# Best-effort by design: every caller is a teardown path where "it was already
# gone" and "it could not be removed" are both fine, and where failing would
# mask the error the teardown is unwinding from.
lf_docker_rm() {
  [ "$#" -gt 0 ] || return 0
  docker rm -fv "$@" >/dev/null 2>&1 || true
}

# The container names dev/compose.yaml PINS, read from the file that pins them.
#
# compose sets container_name for the database because apps/api/tests/src/db.ts
# execs it by literal name. A fixed name is a MACHINE-WIDE singleton, so any
# container holding it blocks the boot — including one `compose down` cannot
# see, because the pre-containerization dev/up.sh created it with a bare
# `docker run` and it carries no compose labels.
#
# Derived rather than repeated: a second pinned name must not need a second edit
# elsewhere to be purged. Quoted values are handled. If this reads nothing the
# boot fails on the daemon's own name conflict, which is loud — the failure mode
# a guard that silently passes does not have.
#
# FAILS RATHER THAN GUESSING. A fallback to `.` when git cannot answer quietly
# restores the cwd-coupling the anchoring removed and, in a `for cn in $(...)`
# list, reads as "no names to purge". Git failing on the host means something
# is wrong enough to say so. Callers assign first
# and check, because a command substitution's status is discarded in a for-list.
lf_pinned_container_names() {
  # Anchored on the repository root rather than the caller's cwd. Both current
  # callers cd there first, which is the kind of coincidence that breaks later.
  local root
  if ! root="$(git rev-parse --show-toplevel 2>&1)" || [ -z "$root" ]; then
    printf 'lf_pinned_container_names: git could not name the repository root: %s\n' \
      "$(printf '%s' "$root" | head -1)" >&2
    return 1
  fi
  if [ ! -f "$root/dev/compose.yaml" ]; then
    printf 'lf_pinned_container_names: no %s\n' "$root/dev/compose.yaml" >&2
    return 1
  fi
  # THROUGH COMPOSE, not a grep of the file: the name is interpolated from
  # LF_STACK_PROJECT (`${LF_STACK_PROJECT:-leaguefun}-dev-db`),
  # and a grep would hand back the template. `config` resolves it exactly as
  # `up` will, reading the same environment and the same dev/.env.
  # compose's own stderr is KEPT and shown on failure: an unparsable dev/.env
  # or a bad interpolation is what a failure here means, and a caller's
  # "could not read the pinned container names" would otherwise be the only
  # diagnostic.
  local resolved errs
  errs="$(mktemp "${TMPDIR:-/tmp}/lf-compose-config.XXXXXX")"
  if ! resolved="$(cd "$root" && docker compose -f dev/compose.yaml config 2>"$errs")"; then
    printf 'lf_pinned_container_names: docker compose config failed:\n' >&2
    grep -v "level=warning" "$errs" >&2 || true
    rm -f "$errs"
    return 1
  fi
  rm -f "$errs"
  printf '%s\n' "$resolved" \
    | sed -nE 's/^[[:space:]]*container_name:[[:space:]]*"?'"'"'?([A-Za-z0-9_.-]+)'"'"'?"?[[:space:]]*$/\1/p'
}

# Nothing outside this file removes a container by hand.
#
# One `git grep`, and all three of its exit codes are distinguished: 0 found
# something, 1 found nothing, anything else means git could not answer — which
# FAILS rather than reading as clean. Every TRACKED file is in scope, not just
# *.sh, because .githooks/pre-push is a shell script with no extension and it
# invokes docker. The `rm` is boundary-matched so `docker rmi` is not a hit.
#
# Markdown is excluded: documentation that MENTIONS the command is prose, not a
# call, and a troubleshooting line in LOCAL.md should not turn the gate red.
#
# This file is excluded too, and that is the one real gap — the file that owns
# the operation is the file nothing verifies. It holds exactly one call, in
# lf_docker_rm, which is the point.
lf_assert_no_direct_docker_rm() {
  local out rc
  out="$(git grep -nE \
    -e 'docker[[:space:]]+rm[^a-zA-Z0-9]' \
    -e 'docker[[:space:]]+rm$' \
    -- . ':(exclude)packages/contracts/lib/**' ':(exclude)dev/lib/container.sh' \
       ':(exclude)*.md' 2>&1)"
  rc=$?
  if [ "$rc" -gt 1 ]; then
    printf '%s\n' "$out" >&2
    echo "^ could not scan the tree, so this check did not run. It fails rather" >&2
    echo "  than passing on a tree it never read." >&2
    return 1
  fi
  [ "$rc" -eq 1 ] && return 0
  printf '%s\n' "$out" >&2
  echo "^ removes a container directly. Anonymous volumes are kept unless the" >&2
  echo "  removal asks for them, and --rm cannot clean up after a teardown that" >&2
  echo "  removes the container first. Call lf_docker_rm (dev/lib/container.sh)." >&2
  return 1
}

# Where the DAEMON can find this repo's real git directory, and what GIT_DIR the
# container must use to reach it. Both are host facts; see concern 4.
#
# HOST ONLY, and that is the whole point. Asked inside a container, `git
# rev-parse --git-common-dir` in a plain clone answers `.git` -> /workspace/.git,
# a CONTAINER path. dev/e2e.sh hands its value to a NESTED compose, i.e. to the
# host daemon, where a bind source that does not exist is not an error — docker
# creates an empty directory and mounts it over the real one. So a container
# never derives this; it is passed in, or the caller is told it cannot be had.
lf_export_git_common_dir() {
  # Only the common dir gates "already computed": LF_CONTAINER_GIT_DIR is
  # legitimately EMPTY for a plain clone, and testing it here would re-derive
  # on every call.
  [ -n "${LF_GIT_COMMON_DIR:-}" ] && return 0
  [ "$LF_IN_CONTAINER" = 1 ] && return 1
  local common gitdir rel
  common="$(git rev-parse --git-common-dir 2>/dev/null)" || return 1
  gitdir="$(git rev-parse --git-dir 2>/dev/null)" || return 1
  common="$(cd "$common" 2>/dev/null && pwd)" || return 1
  gitdir="$(cd "$gitdir" 2>/dev/null && pwd)" || return 1
  export LF_GIT_COMMON_DIR="$common"
  if [ "$gitdir" = "$common" ]; then
    # A plain clone: .git is a directory already inside the bind mount and git
    # resolves it unaided. EMPTY on purpose — a value here would arm the image's
    # git wrapper for every call in a clone that does not need it, which is both
    # pointless and a behaviour the verification never exercised.
    export LF_CONTAINER_GIT_DIR=""
  else
    # A worktree: .git is a FILE naming an absolute HOST path under the common
    # dir. A Linux container cannot resolve that path on any platform — on
    # Windows it is not even a Linux path — so rather than reproduce it, the
    # common dir is mounted at a FIXED container path and GIT_DIR points inside
    # it. worktrees/<name>/commondir is `../..`, which lands on /gitcommon.
    rel="${gitdir#"$common"/}"
    export LF_CONTAINER_GIT_DIR="/gitcommon/$rel"
  fi
  lf_persist_git_env
}

# Persist to dev/.env, which compose reads by itself, so the BARE invocation
# CLAUDE.md and LOCAL.md document works from a worktree with nothing exported.
# Gitignored by the top-level `.env` rule, and per-worktree because it lives
# inside the bind-mounted tree. Host only: a root-owned dev/.env written from a
# container is unwritable by the host user afterwards on native Linux.
lf_persist_git_env() {
  [ "$LF_IN_CONTAINER" = 1 ] && return 0
  local root env tmp
  root="$(git rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ -n "$root" ] && [ -d "$root/dev" ] || return 0
  env="$root/dev/.env"
  if [ -f "$env" ] \
     && grep -qxF "LF_GIT_COMMON_DIR=$LF_GIT_COMMON_DIR" "$env" \
     && grep -qxF "LF_CONTAINER_GIT_DIR=$LF_CONTAINER_GIT_DIR" "$env"; then
    return 0
  fi
  # Every write is guarded and the temp file is cleaned up on any failure. A
  # read-only tree, or a dev/ nobody can write, must leave the caller running:
  # persisting this is a convenience, not a precondition. (`set -e` does not
  # reach in here — callers use `lf_export_git_common_dir || true`, which exempts
  # the whole body — but that is the caller's shape, not this function's
  # guarantee, and the next caller may not use it.)
  tmp="$env.tmp.$$"
  { [ -f "$env" ] && grep -vE '^(LF_GIT_COMMON_DIR|LF_CONTAINER_GIT_DIR)=' "$env" || true; } > "$tmp" 2>/dev/null \
    || { rm -f "$tmp" 2>/dev/null; return 0; }
  {
    printf 'LF_GIT_COMMON_DIR=%s\n' "$LF_GIT_COMMON_DIR"
    printf 'LF_CONTAINER_GIT_DIR=%s\n' "$LF_CONTAINER_GIT_DIR"
  } >> "$tmp" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  mv -f "$tmp" "$env" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  return 0
}

# Is there room to run? Disk exhaustion never names itself.
#
# Measured twice on one machine, and both times it surfaced as something else:
#
#   apt-get update ... At least one invalid signature was encountered
#     — every repository failed its GPG check, Debian's own included, because
#       apt cannot write a complete InRelease file with no space. Read as a
#       keyring problem for an hour.
#   "packages/contracts/cache/solidity-files-cache.json": No space left on
#     device (os error 28)  — nine minutes into a signoff.
#
# WHAT ACTUALLY PREDICTS IT IS NOT FREE SPACE ALONE. Three observed runs:
#
#     8.4 GiB free, image built          FAILED
#    19.0 GiB free, build cache pruned   FAILED   <- rebuilt ~7GB mid-run
#     9.8 GiB free, image + cache warm   PASSED
#
# The 19 GiB run failed and the 9.8 GiB run passed, because `compose up --build`
# inside dev/e2e.sh re-executes the build when the cache is gone — an existing
# image tag does not make it a no-op. So a cold build is the thing to detect,
# and free space is the secondary floor.
#
# The floors are three data points, not a measurement. They are deliberately
# generous, and the message says what to do rather than only what is wrong.
lf_check_disk_headroom() {
  local avail need cold=0 img cache
  # The VM overlay is what fills. Not the host, and not /workspace — on Docker
  # Desktop that is a bind mount on a different filesystem entirely.
  # -k, not bare -P: POSIX leaves -P's block size to the implementation, and
  # the arithmetic below assumes 1K.
  avail="$(df -Pk / 2>/dev/null | awk 'NR==2 {print int($4/1048576)}')"
  [ -n "$avail" ] || return 0

  # NOTE: called from ci-local.sh this is effectively always 1 — that script runs
  # INSIDE a container started from this very image, so the tag cannot be
  # missing. It is kept for a host-side caller, and it means THE CACHE BELOW IS
  # THE ONLY REAL COLD SIGNAL on the path that matters.
  img=0; docker image inspect "leaguefun-dev:${LF_STACK_IMAGE_TAG:-local}" >/dev/null 2>&1 && img=1
  # Total build cache in whole GB. The daemon reports a UNIT ("12.01GB",
  # "512.3MB", "0B"), so a bare numeric coercion would read 512.3MB as 512 and
  # call a nearly-empty cache warm.
  cache="$(docker system df --format '{{.Type}}\t{{.Size}}' 2>/dev/null \
    | awk -F'\t' '$1=="Build Cache" {
        v = $2; u = $2;
        sub(/[A-Za-z]+$/, "", v); sub(/^[0-9.]+/, "", u);
        if (u == "TB")                    v *= 1000;
        else if (u == "MB")               v /= 1000;
        else if (u == "kB" || u == "KB")  v /= 1000000;
        else if (u == "B")                v = 0;
        printf "%d", v
      }')"
  [ -n "$cache" ] || cache=0
  [ "$img" = 0 ] && cold=1
  [ "$cache" -lt 1 ] 2>/dev/null && cold=1

  need=10
  [ "$cold" = 1 ] && need=20

  if [ "$avail" -ge "$need" ]; then
    printf 'disk: %sGiB free on the docker vm (need ~%sGiB%s)\n' \
      "$avail" "$need" "$([ "$cold" = 1 ] && printf ', cold build')"
    return 0
  fi

  printf '%s\n' "disk: only ${avail}GiB free on the docker vm, need ~${need}GiB." >&2
  if [ "$cold" = 1 ]; then
    echo "  The image or its build cache is missing, so dev/e2e.sh will rebuild" >&2
    echo "  mid-run — which is what turns a slow run into a failed one. Build it" >&2
    echo "  first:  docker compose -f dev/compose.yaml build tools" >&2
  fi
  echo "  Reclaim, in the order that costs least:" >&2
  echo "    docker image prune -f                 # dangling only, no data" >&2
  echo "    docker builder prune -af              # frees most, but makes the NEXT build cold" >&2
  echo "  Docker Desktop -> Settings -> Resources also raises the disk limit." >&2
  return 1
}

# 1 when this script is running inside a container.
LF_IN_CONTAINER=0
[ -f /.dockerenv ] && LF_IN_CONTAINER=1

# ---- the stack project: ONE PER WORKTREE (issue #184) ---------------------
#
# Every name the local stack owns — the compose project, its network, the
# pinned db container, the database volume and the node_modules / forge
# volumes — is derived from LF_STACK_PROJECT, and LF_STACK_PROJECT is derived
# from the checkout: `leaguefun` for the main clone, `leaguefun-<worktree dir>`
# for a git worktree. Two worktrees therefore boot two stacks that share
# nothing but the content-addressed caches (go-mod, go-build, pnpm-project-store,
# deno-dir) which are built for concurrent use — so two signoffs can run at
# once, which is what the lanes in dev/ci-local.sh were the first half of.
#
# Before this every worktree booted THE stack: one project, one database, one
# node_modules set. The e2e lock serialized the boots, and nothing serialized
# the rest — a second worktree's `deps` service rewrote node_modules under the
# first worktree's running `pnpm check`, whenever their lockfiles differed.
#
# HOW THE VALUE TRAVELS. On the host it is derived here and written to
# dev/.env, which compose reads on its own (the same file that carries
# LF_GIT_COMMON_DIR), so every `docker compose -f dev/compose.yaml ...` from
# that worktree — up, down, run tools — interpolates the same names. Inside the
# tools container the working tree is /workspace, whose basename says nothing,
# so the value arrives as an environment variable (dev/compose.yaml passes it
# through) and, failing that, is read back out of dev/.env. A worktree with
# neither has never run a host entry point, which lf_preflight_worktree_env
# reports the way it reports a missing LF_GIT_COMMON_DIR.
#
# The slug is the worktree DIRECTORY name, lower-cased, with anything compose
# would refuse in a project name folded to `-`. It is the same slug on every
# machine that checks the worktree out under the same name, and it is readable
# in `docker ps` — which a content hash would not be.
lf_stack_project_for() { # <checkout path> -> project name
  local slug
  slug="$(basename "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9_-]+/-/g; s/^[-_]+//; s/-+$//')"
  printf 'leaguefun-%s' "${slug:-worktree}"
}

# LF_STACK_DERIVED=1 marks a value this process derived from the checkout. A
# script that PINS LF_STACK_PROJECT (the lock test pins `leaguefun` so its lock
# paths are known) must not have the image tag derived from that pin and
# written into the worktree's dev/.env. Measured: a pinned run left
# `LF_STACK_IMAGE_TAG=local` in a worktree's dev/.env, and the next compose
# call built and ran the main clone's image tag.
LF_STACK_DERIVED=0
lf_export_stack_project() {
  [ -n "${LF_STACK_PROJECT:-}" ] && { export LF_STACK_PROJECT; return 0; }
  local root v
  if [ "$LF_IN_CONTAINER" = 1 ]; then
    # compose already interpolated the volumes from dev/.env; read the same
    # record so the scripts in here agree with the mounts they were given.
    v="$(sed -n 's/^LF_STACK_PROJECT=//p' /workspace/dev/.env 2>/dev/null | tail -1)"
    export LF_STACK_PROJECT="${v:-leaguefun}"
    return 0
  fi
  root="$(git rev-parse --show-toplevel 2>/dev/null)" || root="$(pwd)"
  if [ -f "$root/.git" ]; then
    export LF_STACK_PROJECT="$(lf_stack_project_for "$root")"
  else
    export LF_STACK_PROJECT=leaguefun
  fi
  LF_STACK_DERIVED=1
  lf_persist_env_var LF_STACK_PROJECT "$LF_STACK_PROJECT"
}

# THE IMAGE TAG NAMES THE TOOLCHAIN, NOT THE CHECKOUT. Every worktree with the
# same image inputs runs the same image. A changed input gives a new tag, and
# compose builds a tag it does not find. If two toolchains shared one tag, a
# second signoff would rebuild it, and the first one's preflight would refuse
# the image as stale.
#
# LF_IMAGE_INPUTS is every repository file dev/Dockerfile copies or mounts.
# dev/stack-isolation-test.sh asserts that it matches the Dockerfile.
LF_IMAGE_INPUTS="dev/Dockerfile
dev/solana-toolchain.json
dev/install-solana-toolchain.sh
dev/git-wrapper.sh
.nvmrc
package.json
dev/pnpm/package.json
dev/pnpm/package-lock.json
apps/api/go.mod
apps/web/package.json
packages/contracts/foundry.toml"

# macOS has shasum and no sha256sum; the image has sha256sum.
lf_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1
}

# The platform compose builds for: DOCKER_DEFAULT_PLATFORM when set, else this
# machine. Inside a container, uname -m reports the image's platform, so the
# host and the container agree.
lf_image_arch() {
  local a="${DOCKER_DEFAULT_PLATFORM:-}"
  a="${a#*/}"
  a="${a%%/*}"
  [ -n "$a" ] || a="$(uname -m)"
  case "$a" in
    x86_64 | amd64) a=amd64 ;;
    aarch64 | arm64) a=arm64 ;;
  esac
  printf '%s' "$a"
}

# The one tag formula, for every host entry point and the gate preflight:
# <arch>-<first 12 hex of SHA-256 over each input's SHA-256 and path, then the arch>.
lf_image_tag_for() { # <checkout path> -> image tag
  local root="$1" arch f s sums=""
  arch="$(lf_image_arch)"
  for f in $LF_IMAGE_INPUTS; do
    [ -f "$root/$f" ] || return 1
    s="$(lf_sha256 < "$root/$f")" || return 1
    sums="$sums$s  $f
"
  done
  s="$(printf '%sarch %s\n' "$sums" "$arch" | lf_sha256)" || return 1
  printf '%s-%s' "$arch" "$(printf '%s' "$s" | cut -c1-12)"
}

# On the host the tag is computed. In a container it is read from dev/.env,
# the record compose used to pick this container's image.
lf_export_stack_image_tag() {
  [ -n "${LF_STACK_IMAGE_TAG:-}" ] && { export LF_STACK_IMAGE_TAG; return 0; }
  local v root
  if [ "$LF_IN_CONTAINER" = 1 ]; then
    v="$(sed -n 's/^LF_STACK_IMAGE_TAG=//p' /workspace/dev/.env 2>/dev/null | tail -1)"
    export LF_STACK_IMAGE_TAG="${v:-local}"
    return 0
  fi
  root="$(git rev-parse --show-toplevel 2>/dev/null)" || root="$(pwd)"
  v="$(lf_image_tag_for "$root")" || v=local
  export LF_STACK_IMAGE_TAG="$v"
  # Persisted only when the project itself came from the checkout, never from
  # a caller's pin (see LF_STACK_DERIVED).
  [ "$LF_STACK_DERIVED" = 1 ] && lf_persist_env_var LF_STACK_IMAGE_TAG "$LF_STACK_IMAGE_TAG"
  return 0
}

# Write one KEY=VALUE into dev/.env, replacing an existing line for KEY. Same
# guarantees as lf_persist_git_env: best-effort, never fails the caller.
lf_persist_env_var() { # key value
  [ "$LF_IN_CONTAINER" = 1 ] && return 0
  local key="$1" value="$2" root env tmp
  root="$(git rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ -n "$root" ] && [ -d "$root/dev" ] || return 0
  env="$root/dev/.env"
  if [ -f "$env" ] && grep -qxF "$key=$value" "$env" 2>/dev/null; then return 0; fi
  tmp="$env.tmp.$$"
  { [ -f "$env" ] && grep -vE "^$key=" "$env" || true; } > "$tmp" 2>/dev/null \
    || { rm -f "$tmp" 2>/dev/null; return 0; }
  printf '%s=%s\n' "$key" "$value" >> "$tmp" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  mv -f "$tmp" "$env" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  return 0
}

# Derived on every source, so any script that sources this file — up.sh,
# down.sh, the e2e scripts, the hook, the gate — agrees on the project without
# each of them remembering to ask.
lf_export_stack_project || true
lf_export_stack_image_tag || true

# The compose network the STACK runs on, derived from the project. The runner
# deliberately runs under a different project (-p leaguefun-e2e) so `docker
# compose down` cannot remove it; it JOINS this network to reach the stack.
LF_STACK_NET="${LF_STACK_NET:-${LF_STACK_PROJECT}_default}"

# Export LF_REPO_ROOT as the path the DAEMON knows this repo by.
lf_export_repo_root() {
  [ "$LF_IN_CONTAINER" = 1 ] || return 0
  [ -n "${LF_REPO_ROOT:-}" ] && return 0
  LF_REPO_ROOT="$(docker inspect "$(hostname)" \
    --format '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)"
  [ -n "$LF_REPO_ROOT" ] || return 1
  export LF_REPO_ROOT
  return 0
}

# Attach to the stack's network so service names resolve. Idempotent, and a
# no-op until the stack (and therefore the network) exists.
lf_join_stack_network() {
  [ "$LF_IN_CONTAINER" = 1 ] || return 0
  docker network inspect "$LF_STACK_NET" >/dev/null 2>&1 || return 0
  docker network connect "$LF_STACK_NET" "$(hostname)" >/dev/null 2>&1 || true
}

# Make 127.0.0.1:<port> in THIS container reach <service>:<port> in the stack, so
# every hardcoded localhost address in the suites is true without changing one of
# them. Safe to call repeatedly: a listener that is already up makes socat exit
# and we ignore it.
#
# Requires lf_join_stack_network first — the service names come from that network.
lf_forward_stack_ports() {
  [ "$LF_IN_CONTAINER" = 1 ] || return 0
  local spec service port
  for spec in "web:5173" "admin:5174" "api:8080" "scheduler:8081" "chain:8545" "solana:8899" "solana:8900" "db:5432"; do
    service="${spec%%:*}"
    port="${spec##*:}"
    socat "TCP-LISTEN:$port,fork,reuseaddr,bind=127.0.0.1" "TCP:$service:$port" \
      >/dev/null 2>&1 &
  done
  # socat binds immediately; the dial happens per connection, so a forwarder
  # started before the stack is up simply refuses until it is — which is exactly
  # what the callers' readiness loops already handle.
}

# Record ownership of a lock directory in a way that survives PID namespaces.
lf_lock_claim() {
  echo $$ >"$1/pid"
  [ "$LF_IN_CONTAINER" = 1 ] && hostname >"$1/cid"
  return 0
}

# Is the recorded owner still alive? Reads $1/cid when there is one and asks the
# daemon, because a pid means nothing across namespaces.
lf_lock_owner_alive() {
  local dir="$1" cid pid
  cid="$(cat "$dir/cid" 2>/dev/null || true)"
  if [ -n "$cid" ]; then
    [ "$(docker inspect -f '{{.State.Running}}' "$cid" 2>/dev/null)" = "true" ]
    return $?
  fi
  pid="$(cat "$dir/pid" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

# How many 2-second ticks to wait for `dev/up.sh` before calling the boot failed.
#
# 240 (8 minutes) was sized for the old host-process boot, which started
# already-installed binaries. A containerized boot can additionally build the
# image, run `pnpm install` into an empty volume and download the Go module
# cache — measured dying here mid `go: downloading` after a large merge. Warm
# runs are unaffected; this only raises the ceiling before we call it a failure.
lf_boot_ticks() {
  if [ -n "${LF_E2E_BOOT_TICKS:-}" ]; then
    printf '%s' "$LF_E2E_BOOT_TICKS"
  elif [ "$LF_IN_CONTAINER" = 1 ]; then
    printf '900'
  else
    printf '240'
  fi
}

# ---- preflight: everything knowable in a second, before nine minutes -------
#
# Two of these arrived a week apart, each as its own branch, review round and
# rebase: disk headroom (the gate dying at minute nine on ENOSPC) and a dirty
# tree (gh signoff refusing the attestation AFTER the whole gate had run). They
# are the same idea, so they are one block and the next one costs three lines.
#
# THE BLOCK RUNS EVERY CHECK. A chain of guards makes you pay a round trip per
# problem — fix the dirty tree, rerun, discover the branch is unpushed, rerun.
# Each check prints its own diagnosis and the runner reports all of them.
#
# NOT HERE, deliberately: docker VM memory. #88 bounded the test fan-out, so the
# 16GB figure in LOCAL.md is headroom for the rest of the stack rather than a
# requirement of the suites — a floor to fail on would be inventing a number.
lf_pf_ok()   { printf '\033[32m[ok]\033[0m   %s\n' "$*"; }
lf_pf_skip() { printf '\033[33m[skip]\033[0m %s\n' "$*"; }
lf_pf_bad()  { printf '\033[31m[STOP]\033[0m %s\n' "$*" >&2; }

# The set the gate owns. signoff.sh runs it too, at its own start, so every
# answer arrives before ci-local.sh rather than somewhere inside it.
LF_PREFLIGHT_GATE="disk worktree_env image_tag image_fresh"

lf_preflight() { # check names, without the lf_preflight_ prefix
  local name failed=0
  printf '\n\033[1m== preflight ==\033[0m\n'
  for name in "$@"; do
    "lf_preflight_$name" || failed=$((failed + 1))
  done
  [ "$failed" = 0 ] && return 0
  printf '\033[31m[preflight] %s check(s) failed — nothing was run.\033[0m\n' "$failed" >&2
  return 1
}

lf_preflight_disk() { lf_check_disk_headroom; }

# A worktree's .git is a FILE naming a host path. dev/compose.yaml needs
# LF_GIT_COMMON_DIR to mount the real git directory at /gitcommon; unset, its
# `../.git` default mounts that FILE as a directory and every git call in every
# service fails — including the nested stacks dev/e2e.sh and dev/e2e-web.sh boot
# from inside this container, which is where it would otherwise be discovered.
#
# Callers cd to the repo root first, which is what makes a bare `.git` right.
lf_preflight_worktree_env() {
  [ -f .git ] || { lf_pf_ok "git: plain clone, no worktree mount needed"; return 0; }
  # A worktree whose stack is still called `leaguefun` is one where no host
  # entry point has run: compose mounted the DEFAULT volume set into this
  # container, so a signoff here would share node_modules and the forge cache
  # with the main checkout and every other such worktree — the collision
  # issue #184 closed. Same remedy as the git dir below.
  if [ "$LF_IN_CONTAINER" = 1 ] && [ "${LF_STACK_PROJECT:-leaguefun}" = leaguefun ]; then
    lf_pf_bad "this is a git WORKTREE and LF_STACK_PROJECT is unset, so this container was given the SHARED stack volumes."
    echo "  Run \`dev/up.sh\` (or any dev/ script) once on the HOST in this worktree —" >&2
    echo "  it derives the per-worktree project name and writes dev/.env, which" >&2
    echo "  compose reads from then on." >&2
    return 1
  fi
  if [ -n "${LF_GIT_COMMON_DIR:-}" ]; then
    lf_pf_ok "git: worktree, common dir at $LF_GIT_COMMON_DIR; stack project $LF_STACK_PROJECT"
    return 0
  fi
  # On the host this is fixable in place rather than reportable: derive it and
  # write dev/.env, which is exactly what dev/up.sh does.
  if [ "$LF_IN_CONTAINER" = 0 ] && lf_export_git_common_dir; then
    lf_pf_ok "git: worktree, derived and wrote dev/.env ($LF_GIT_COMMON_DIR)"
    return 0
  fi
  lf_pf_bad "this is a git WORKTREE and LF_GIT_COMMON_DIR is unset."
  echo "  dev/compose.yaml would mount the .git FILE as a directory, and every" >&2
  echo "  service would come up unable to run git at all." >&2
  echo "  Run \`dev/up.sh\` once on the HOST — it derives the value and writes" >&2
  echo "  dev/.env, which compose reads from then on." >&2
  return 1
}

# EVERY REPO FILE THIS IMAGE BAKES IN, as "<copy inside the image>|<source>".
#
# `docker compose run` does not rebuild an image that already exists, so an
# edited source otherwise runs the whole gate against the PREVIOUS one and
# reports green for it. Both entries are load-bearing and neither implies the
# other — this list started as dev/Dockerfile alone, and a signoff then failed
# four steps in on a stale dev/git-wrapper.sh, because editing a COPYed file
# does not change the Dockerfile that copies it.
#
# The comparison is by CONTENT, not mtime: mtimes move on every checkout and
# would cry stale after a branch switch.
LF_IMAGE_BAKED="/pins/Dockerfile|dev/Dockerfile
/pins/foundry.toml|packages/contracts/foundry.toml
/pins/solana-toolchain.json|dev/solana-toolchain.json
/usr/local/bin/install-solana-toolchain|dev/install-solana-toolchain.sh
/usr/local/bin/git|dev/git-wrapper.sh"

# A `docker compose build` run by hand after an input edit writes the new
# toolchain under the old tag in dev/.env. A worktree with the old inputs then
# runs the wrong image. lf_preflight_image_fresh does not read .nvmrc, go.mod
# or the package.json pins.
lf_preflight_image_tag() {
  if [ "$LF_IN_CONTAINER" = 0 ]; then
    lf_pf_skip "image tag — asked from inside the image, and this is the host"
    return 0
  fi
  local want
  if ! want="$(lf_image_tag_for /workspace)"; then
    lf_pf_bad "image tag: a file in LF_IMAGE_INPUTS is missing."
    return 1
  fi
  if [ "${LF_STACK_IMAGE_TAG:-}" = "$want" ]; then
    lf_pf_ok "image: tag $want names this tree's toolchain"
    return 0
  fi
  lf_pf_bad "this container runs leaguefun-dev:${LF_STACK_IMAGE_TAG:-local}; this tree's toolchain is $want."
  echo "  Run dev/up.sh or the pre-push hook once on the HOST. It writes the tag" >&2
  echo "  to dev/.env, and the next compose call builds that tag." >&2
  return 1
}

lf_preflight_image_fresh() {
  if [ "$LF_IN_CONTAINER" = 0 ]; then
    lf_pf_skip "image freshness — asked from inside the image, and this is the host"
    return 0
  fi
  local pair baked src stale=0
  # shellcheck disable=SC2086  # one entry per line, none containing a space
  for pair in $LF_IMAGE_BAKED; do
    baked="${pair%%|*}"; src="${pair#*|}"
    if [ ! -f "$baked" ]; then
      lf_pf_bad "this image predates $src being baked in — rebuild it."
      stale=1; continue
    fi
    cmp -s "$baked" "$src" && continue
    lf_pf_bad "$src has changed since this image was built."
    lf_image_built_from "$baked" "$src" >&2
    diff "$baked" "$src" | head -20 >&2 || true
    stale=1
  done
  if [ "$stale" = 1 ]; then
    echo "  The gate would verify something that is not what is in the tree." >&2
    echo "  Run dev/up.sh or the pre-push hook once on the HOST, so dev/.env names" >&2
    echo "  this tree's tag. Then: docker compose -f dev/compose.yaml build tools" >&2
    return 1
  fi
  lf_pf_ok "image: baked from every checked repository input"
}

# Name the commit whose <source> matches the copy baked into this image.
#
# The comparison is symmetric, so switching between two branches with different
# sources asks for a rebuild in both directions — and "stale again?" is a worse
# message than "of course, I switched branches". The baked copy is a blob, so the
# commit carrying it can be NAMED rather than guessed at.
#
# Bounded at 50 candidates: `git rev-list -- <source>` already lists only commits
# that touched the file, and a scan that walks all of history to say "unknown" is
# worse than saying it sooner.
lf_image_built_from() { # baked source
  local blob c n=0
  blob="$(git hash-object "$1" 2>/dev/null)" || return 0
  [ -n "$blob" ] || return 0
  for c in $(git rev-list --all -- "$2" 2>/dev/null); do
    n=$((n + 1)); [ "$n" -gt 50 ] && break
    if [ "$(git rev-parse "$c:$2" 2>/dev/null)" = "$blob" ]; then
      printf '  This image has the %s from %s (%s).\n' \
        "$2" "$(git rev-parse --short "$c")" "$(git log -1 --format=%s "$c" | cut -c1-60)"
      return 0
    fi
  done
  printf '  This image\047s %s matches no commit here — it was built from an uncommitted edit.\n' "$2"
}

# ---- preflight: the signoff's own three -----------------------------------
# Not in LF_PREFLIGHT_GATE: ci-local.sh is legitimately run on a dirty tree, an
# unpushed commit and without gh while iterating. Only the ATTESTATION needs
# these, and it needs them before the gate rather than after it.
lf_preflight_gh() {
  command -v gh >/dev/null || { lf_pf_bad "gh is not installed (brew install gh)"; return 1; }
  if ! gh extension list 2>/dev/null | grep -q 'basecamp/gh-signoff'; then
    lf_pf_bad "gh-signoff is not installed — gh extension install basecamp/gh-signoff"
    return 1
  fi
  lf_pf_ok "gh: present, with the signoff extension"
}

# gh signoff requires HEAD to be contained in @{push}: an unpushed commit cannot
# be signed off no matter how green it is.
lf_preflight_pushed() {
  if ! git rev-parse '@{push}' >/dev/null 2>&1; then
    lf_pf_bad "this branch has no upstream — git push -u origin $(git branch --show-current)"
    return 1
  fi
  if ! git merge-base --is-ancestor "$(git rev-parse HEAD)" '@{push}' 2>/dev/null; then
    lf_pf_bad "HEAD ($(git rev-parse --short HEAD)) is not pushed — push first, then sign off on what reviewers can actually see"
    return 1
  fi
  lf_pf_ok "git: HEAD $(git rev-parse --short HEAD) is pushed"
}

# gh signoff refuses a dirty tree — rightly, since an attestation should describe
# the commit reviewers can see rather than that commit plus whatever is lying
# around. It asks AFTER ci-local.sh, so the entire gate is paid for first.
#
# Three times in one session, from three causes: apps/api/go.sum rewritten by
# `go mod download all`, a .githooks/pre-push left modified by a file copy, and
# one that never reproduced. Roughly an hour of tests, for a question answerable
# in a second. The paths are printed because the diagnosis is otherwise
# archaeology — two of the three were identified only afterwards, by which time
# one had already vanished.
lf_preflight_clean() {
  local dirt
  dirt="$(git status --porcelain)"
  [ -z "$dirt" ] && { lf_pf_ok "git: working tree is clean"; return 0; }
  printf '%s\n' "$dirt" >&2
  lf_pf_bad "working tree is dirty (above) — gh signoff refuses one."
  echo "  Commit, or \`git stash -u\` — -u because the list above counts" >&2
  echo "  UNTRACKED files, which a plain stash leaves behind and gh signoff" >&2
  echo "  still refuses." >&2
  return 1
}
