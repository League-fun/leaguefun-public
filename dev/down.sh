#!/usr/bin/env bash
# Stop the local stack.
#
#   ./dev/down.sh            stop everything, keep the database
#   ./dev/down.sh --purge    stop everything and drop the database
#
# The flags are unchanged because callers depend on them —
# .github/workflows/e2e.yml runs `./dev/down.sh --purge`, and dev/e2e.sh's
# teardown runs the plain form. `--purge` drops the db-data volume and nothing
# else, which is exactly what it always meant. It is deliberately NOT `down -v`
# — see purge_db below.
set -euo pipefail
cd "$(dirname "$0")/.."

ARGS=()
QUIET=0
PURGE=0
for a in "$@"; do
  case "$a" in
    --purge) PURGE=1 ;;
        # Accepted and ignored rather than an error: compose prints little enough
        # that a caller passing it loses nothing.
    --quiet) QUIET=1 ;;
    *) ARGS+=("$a") ;;
  esac
done

command -v docker >/dev/null || exit 0
docker info >/dev/null 2>&1 || exit 0
# For LF_STACK_PROJECT: the project this checkout's stack runs under, so the
# `down` below and the volume it drops are THIS worktree's and nobody else's
# (dev/lib/container.sh derives it; compose reads the same value from dev/.env).
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh

# --purge drops the DATABASE volume only. It deliberately does NOT pass
# `down -v`, which would also delete node_modules, the pnpm store and the Go
# build caches: that is not what --purge has ever meant, it turns every purge
# into a full reinstall, and it fails outright while an e2e runner holds those
# volumes open.
purge_db() {
  [ "$PURGE" = "1" ] || return 0
  docker volume rm -f "${LF_STACK_PROJECT}-db-data" >/dev/null 2>&1 || true
}
if [ "$QUIET" = "1" ]; then
  docker compose -f dev/compose.yaml down --remove-orphans ${ARGS[@]+"${ARGS[@]}"} >/dev/null 2>&1 || true
else
  docker compose -f dev/compose.yaml down --remove-orphans ${ARGS[@]+"${ARGS[@]}"}
fi
purge_db
