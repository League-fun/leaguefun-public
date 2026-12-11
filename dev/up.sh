#!/usr/bin/env bash
# League.fun local stack: anvil + contracts + postgres + api + scheduler + web +
# admin + docs.
# Zero required env vars. Optional: LF_COINGECKO_KEY (real prices), and
# LF_PRIVY_APP_ID + LF_PRIVY_VERIFICATION_KEY together (real browser login).
# Stays in foreground after boot; Ctrl-C tears everything down. See dev/down.sh.
#
#   ./dev/up.sh              purge everything and boot
#   ./dev/up.sh --keep-db    keep the database and the build caches
#
# THE STACK IS CONTAINERIZED. Docker is the only TOOLCHAIN — no Node, no Go, no
# foundry, no Python on the host. (You still need a bash to run THIS file: Git
# Bash or WSL on Windows. See LOCAL.md.) The boot steps are services in
# dev/compose.yaml, where the ordering is declared with healthchecks
# instead of polled with sleep loops.
#
# THIS SCRIPT IS STILL THE ENTRY POINT, and not merely for muscle memory: the
# purge below is a boot invariant that `docker compose up` cannot express on its
# own. Every boot begins from nothing, so the stack has exactly one starting
# state — a surviving database is incoherent rather than merely stale, because
# the Gateway is redeployed fresh on every boot and stale
# leagues.contract_league_id rows then shadow the new chain's ids.
set -euo pipefail
cd "$(dirname "$0")/.."

# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh
# Records where the daemon can find this repo's git directory, so the tools
# container has a usable git even from a worktree. Concern 4 in that file.
lf_export_git_common_dir || true
# shellcheck source=dev/lib/host-gate.sh
. dev/lib/host-gate.sh
lf_seed_stack_caches

DC=(docker compose -f dev/compose.yaml)
# Published ports are an override file, on for a human and off for a gate
# (dev/compose.ports.yaml says why). Added to every compose call this script
# makes — `down`, `run`, `up` — so they all describe one project.
if [ "${LF_STACK_PUBLISH:-1}" != 0 ]; then
  DC+=(-f dev/compose.ports.yaml)
fi
# The docs site is behind a compose profile (dev/compose.yaml) so the e2e boot
# can skip it. A human's boot includes it: `-` not `:-`, so an EXPORTED empty
# list — what dev/lib/e2e-stack.sh sets — stays empty and means "no docs".
export COMPOSE_PROFILES="${COMPOSE_PROFILES-docs}"
STATE="dev/.state"
KEEP_DB=0
ARGS=()
for a in "$@"; do
  case "$a" in
    --keep-db) KEEP_DB=1 ;;
    *) ARGS+=("$a") ;;
  esac
done

# The host user's ids, handed to the boot so it can give the files it generates
# back. Every container runs as root — they have to, for the pinned toolchain's
# cache volumes — and on Docker Desktop (Windows/macOS) the bind mount remaps
# that to the host user so nobody notices. NATIVE LINUX DOES NOT REMAP: without
# this, dev/.state, apps/web/.env.local and deployments/local.json land
# root-owned in your working tree, `rm -rf dev/.state` on the next boot fails
# with EPERM, and your editor cannot write them either.
export LF_HOST_UID="$(id -u)"
export LF_HOST_GID="$(id -g)"

log() { printf '\033[1;32m[up]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[up] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker is not installed — it is the only toolchain you need. See LOCAL.md."
docker info >/dev/null 2>&1 || die "the docker daemon is not running"

log "stack project: $LF_STACK_PROJECT$([ "${LF_STACK_PUBLISH:-1}" != 0 ] || printf ' (no published ports)')"

# ---------- 0. start from nothing ----------
if [ "$KEEP_DB" = 1 ]; then
  log "--keep-db: keeping the existing database (it refers to a chain that is about to be replaced)"
else
  log "purging the previous stack and database"
fi
"${DC[@]}" down --remove-orphans >/dev/null 2>&1 || true

# BEFORE the volume drop below, not after. `docker volume rm -f` suppresses "no
# such volume"; it does NOT force out a volume that a container still holds, so
# a single stopped leftover makes the drop fail, `|| true` swallows it, and the
# stack boots on the previous database — the incoherent state this file's header
# exists to prevent.
#
# The leftovers are real: the pre-containerization dev/up.sh created its database
# with a bare `docker run`, so it carries no compose labels and the `down` above
# cannot see it, while compose pins that same container_name.
PINNED="$(lf_pinned_container_names)" \
  || die "could not read the pinned container names (above) — the purge would silently skip them and the boot would then fail on a name conflict"
for cn in $PINNED; do
  lf_docker_rm "$cn"
done

if [ "$KEEP_DB" != 1 ]; then
  # The DATABASE only. Dropping the node_modules and toolchain caches too
  # would turn every boot into a full reinstall, and would fail while an e2e
  # runner container holds them open.
  docker volume rm -f "${LF_STACK_PROJECT}-db-data" >/dev/null 2>&1 || true
  # The Solana ledger and its inventory go with the database, as anvil's state
  # does. The ledger shares a volume with the program build, which stays.
  # Paths are relative to the service's /workspace: Git Bash rewrites an
  # absolute -w path into a Windows one.
  "${DC[@]}" run --rm --no-deps -T solana \
    rm -rf packages/solana/target/local-validator-ledger \
    packages/solana/deployments/local.json \
    packages/solana/deployments/local-stack.json \
    packages/solana/deployments/local-idl.json >/dev/null 2>&1 \
    || die "could not remove the local Solana ledger and inventory"
fi

# The state wipe is UNCONDITIONAL, --keep-db included. Every file in here is
# regenerated by the boot below — config.yaml, secrets.yaml, dev-login.json, the
# admin bearer token and TOTP secret — so keeping them can only mean keeping a
# description of a stack that no longer exists. --keep-db also has to mean what
# it says: the database, not the database AND a directory of stale secrets (a
# stale admin-totp-secret.txt is a 2FA failure that reads as a rejected code).
# Root-owned leftovers from a previous boot (native Linux, see LF_HOST_UID above)
# cannot be removed by an unprivileged host user, and `set -e` would end the boot
# here. Delete them the only way that always works — as root, in a container —
# then let the host rm handle the ordinary case.
if [ -d "$STATE" ] && ! rm -rf "$STATE" 2>/dev/null; then
  log "previous dev/.state is not writable by this user — removing it as root in a container"
  "${DC[@]}" run --rm --no-deps --user root -w /workspace tools rm -rf dev/.state >/dev/null 2>&1 \
    || die "could not remove dev/.state (try: sudo rm -rf dev/.state)"
fi
rm -rf "$STATE"
mkdir -p "$STATE"

# NOTE: the purge above removes the DATABASE volume and nothing else.
# node_modules, the pnpm store and the Go build caches survive every boot on
# purpose — dropping them would turn each `up` into a full reinstall, and would
# fail outright while an e2e runner container holds them open.
# --build for a human, who may have just edited dev/Dockerfile. NOT for the
# gate: dev/ci-local.sh's preflight has already proved the image was built from
# this tree (lf_preflight_image_fresh), so a build here can only be a no-op or
# a surprise — and the surprise is real: a gate boot spent 360s rebuilding the
# Playwright layer and 67s exporting it, because an in-container build does not
# share the host build's cache entry, and the whole e2e lane sat behind it.
# dev/lib/e2e-stack.sh sets LF_STACK_BUILD=0.
UP=(up)
[ "${LF_STACK_BUILD:-1}" != 0 ] && UP+=(--build)
exec "${DC[@]}" "${UP[@]}" ${ARGS[@]+"${ARGS[@]}"}
