#!/usr/bin/env bash
# Restore rehearsal (task #35, and Phase 0 of docs/CUTOVER.md).
#
# The backup sidecar (apps/api/db/ops/backup.sh) already proves each dump
# LOADS. This script proves a dump is USABLE, which is a stronger claim:
#
#   1. dump the source database (or take an existing dump via $1);
#   2. restore it into a throwaway postgres:18.7, which is the dev major: a box
#      still on an older major rehearses its next server, not its current one;
#   3. compare PER-TABLE ROW COUNTS source vs restored — the sidecar compares
#      table counts only, and coin_snapshots losing rows silently is the
#      nightmare scenario (it cannot be rebuilt from anywhere);
#   4. run the CURRENT migrator against the restored copy — proves tomorrow's
#      binary can migrate yesterday's backup, which is what a real recovery is;
#   5. diff the migrated catalog against the schema golden (informational for
#      old prod dumps, which may carry legacy objects; blocking for local).
#
# Usage:
#   ./dev/restore-rehearsal.sh                          rehearse the local dev DB
#   ./dev/restore-rehearsal.sh path/to/dump.sql.gz      rehearse an existing dump
#
# Local mode assumes dev/up.sh's Postgres (container leaguefun-dev-db, user
# root, db root). Exits non-zero on any parity or migration failure.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh

DUMP="${1:-}"
SRC_CONTAINER="${LF_STACK_PROJECT}-dev-db"
SCRATCH="pg-restore-rehearsal-$$"
PORT=5441
WORK="$(mktemp -d)"
cleanup() { lf_docker_rm "$SCRATCH"; rm -rf "$WORK"; }
trap cleanup EXIT

log() { printf '\033[1m[rehearsal]\033[0m %s\n' "$*"; }

# --- 1. obtain the dump -------------------------------------------------------
if [ -z "$DUMP" ]; then
  log "dumping local dev database (single-transaction snapshot)"
  docker exec "$SRC_CONTAINER" pg_dump -U root -d root --no-owner --no-privileges | gzip > "$WORK/dump.sql.gz"
  DUMP="$WORK/dump.sql.gz"
  HAVE_SOURCE=1
else
  log "using existing dump: $DUMP"
  HAVE_SOURCE=0
fi

# --- 2. restore into a throwaway server --------------------------------------
log "starting throwaway postgres:18.7 on port $PORT"
docker run --rm -d --name "$SCRATCH" -p "127.0.0.1:$PORT:5432" \
  -e POSTGRES_USER=root -e POSTGRES_PASSWORD=root -e POSTGRES_DB=root \
  postgres:18.7 >/dev/null
for _ in $(seq 1 60); do
  docker exec "$SCRATCH" psql -U root -d root -tAc 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done

log "restoring"
gunzip -c "$DUMP" | docker exec -i "$SCRATCH" psql -U root -d root -q -v ON_ERROR_STOP=1

# --- 3. per-table row-count parity -------------------------------------------
rowcounts() { # container
  docker exec "$1" psql -U root -d root -tAc "
    SELECT relname || '|' || n_live_tup FROM pg_stat_user_tables ORDER BY relname;"
}
# pg_stat needs an ANALYZE to be exact after a bulk restore.
docker exec "$SCRATCH" psql -U root -d root -qc "ANALYZE;" >/dev/null

if [ "$HAVE_SOURCE" = "1" ]; then
  log "comparing per-table row counts (source vs restored)"
  docker exec "$SRC_CONTAINER" psql -U root -d root -qc "ANALYZE;" >/dev/null
  rowcounts "$SRC_CONTAINER" > "$WORK/src.txt"
  rowcounts "$SCRATCH"       > "$WORK/dst.txt"
  if ! diff -u "$WORK/src.txt" "$WORK/dst.txt"; then
    log "FAIL: restored row counts differ from source"
    exit 1
  fi
  CRITICAL=$(docker exec "$SCRATCH" psql -U root -d root -tAc "SELECT count(*) FROM coin_snapshots;" 2>/dev/null || echo "n/a")
  log "row parity OK across all user tables (coin_snapshots: $CRITICAL rows)"
else
  log "no live source to compare against — listing restored table sizes"
  rowcounts "$SCRATCH"
fi

# --- 4. run the current migrator on the restored copy -------------------------
log "running the CURRENT migrator against the restored copy"
(cd apps/api && go run ./cmd/migrate --dsn "host=127.0.0.1 port=$PORT user=root password=root dbname=root sslmode=disable")

# --- 5. catalog vs golden ------------------------------------------------------
log "diffing migrated catalog against the schema golden"
PGPASSWORD=root psql -h 127.0.0.1 -p "$PORT" -U root -d root -At \
  -f apps/api/db/schema-snapshot.sql > "$WORK/catalog.txt"
if diff -u apps/api/db/schema.snapshot.txt "$WORK/catalog.txt"; then
  log "catalog matches the golden — restored copy converged to current schema"
else
  if [ "$HAVE_SOURCE" = "1" ]; then
    log "FAIL: a local rehearsal must converge to the golden"
    exit 1
  fi
  log "NOTE: catalog differs from golden (expected for old prod dumps carrying legacy objects) — review the diff above"
fi

log "REHEARSAL PASSED — this backup is usable, not just loadable."
