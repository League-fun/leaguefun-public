#!/usr/bin/env bash
# Automated + self-verifying Postgres backup sidecar (issue #252).
#
# Runs INSIDE the `db-backup` compose service (postgres:18.7, same major as the
# `db` server so pg_dump/psql match exactly). On a fixed interval it:
#   1. dumps the application database to a gzipped plain-SQL file in $BACKUP_DIR
#      — a host bind-mount (./db-backups on the server), i.e. OUTSIDE the db
#      container — then prunes to the newest $BACKUP_KEEP files;
#   2. SELF-VERIFIES the dump it just wrote (unless BACKUP_VERIFY=0): restores it
#      into a throwaway scratch database on the same server, confirms it loads
#      cleanly and its table count matches the source, then drops the scratch DB.
#      A dump that fails verification is renamed *.UNVERIFIED (so it escapes
#      rotation and stays visible) and logged as an ERROR — a backup you can't
#      restore is worse than no backup, because it's false confidence.
#
# Run one cycle and exit (manual/on-demand backup, and how the tests drive it):
#   docker compose run --rm db-backup once      # or: bash backup.sh once
#
# Design / scope (owner decision on #252):
#   * On-VPS only — no offsite/object-storage target. Protects against DB
#     corruption, a bad migration, or an accidental DROP; NOT total host loss
#     (the dumps live on the same VPS as the database).
#   * Plain SQL + gzip (not -Fc), matching the existing hand-run *.sql.gz dumps,
#     so a restore is dead-simple and greppable — no pg_restore needed.
#   * pg_dump takes a single-transaction MVCC snapshot, so dumps are consistent
#     without locking the live DB. Verification restores into an isolated scratch
#     DB (BACKUP_VERIFY_DB), which never touches the real database.
#
# Config (all optional; sane defaults so it works out of the box):
#   PGHOST                   default: db
#   PGUSER                   default: root      (POSTGRES_HOST_AUTH_METHOD=trust, no password)
#   PGDATABASE               default: root      (libpq defaults dbname->user; app DB is `root`)
#   BACKUP_DIR               default: /backups  (bind-mounted to ./db-backups on the host)
#   BACKUP_INTERVAL_SECONDS  default: 21600     (6h)
#   BACKUP_RETRY_SECONDS     default: 60        (first retry after a failed dump; doubles, capped at the interval)
#   BACKUP_KEEP             default: 28         (~1 week at 6h)
#   BACKUP_VERIFY            default: 1          (0 disables the restore self-check)
#   BACKUP_VERIFY_DB         default: backup_selfcheck  (throwaway; must differ from PGDATABASE)
#
# Restore a dump by hand (from the host that pulled the repo):
#   gunzip -c db-backups/auto-YYYYMMDD-HHMMSS.sql.gz | docker exec -i db psql -U root -d root

set -euo pipefail

PGHOST="${PGHOST:-db}"
PGUSER="${PGUSER:-root}"
PGDATABASE="${PGDATABASE:-root}"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
BACKUP_INTERVAL_SECONDS="${BACKUP_INTERVAL_SECONDS:-21600}"
BACKUP_RETRY_SECONDS="${BACKUP_RETRY_SECONDS:-60}"
for n in BACKUP_INTERVAL_SECONDS BACKUP_RETRY_SECONDS; do
  [[ "${!n}" =~ ^[1-9][0-9]*$ ]] || { echo "[db-backup] FATAL: $n must be a positive integer, not '${!n}'" >&2; exit 1; }
done
[ "$BACKUP_RETRY_SECONDS" -le "$BACKUP_INTERVAL_SECONDS" ] || BACKUP_RETRY_SECONDS="$BACKUP_INTERVAL_SECONDS"
BACKUP_KEEP="${BACKUP_KEEP:-28}"
BACKUP_VERIFY="${BACKUP_VERIFY:-1}"
BACKUP_VERIFY_DB="${BACKUP_VERIFY_DB:-backup_selfcheck}"

export PGHOST PGUSER PGDATABASE

log() { echo "[db-backup] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# Count user tables (excludes system schemas) in a given database.
table_count() {
  psql -d "$1" -tAc \
    "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema');" \
    2>/dev/null || echo "-1"
}

# verify_backup FILE — restore the dump into a fresh scratch DB and check it.
# Returns 0 if the dump restores cleanly AND its table count matches the live
# source; non-zero otherwise. Always drops the scratch DB on the way out.
verify_backup() {
  local file="$1"
  local vdb="$BACKUP_VERIFY_DB"

  # Safety rail: never, ever restore over the real database.
  if [ "$vdb" = "$PGDATABASE" ]; then
    log "ERROR: BACKUP_VERIFY_DB ($vdb) must differ from PGDATABASE ($PGDATABASE) — skipping verify"
    return 1
  fi

  local src_tables
  src_tables="$(table_count "$PGDATABASE")"

  # Fresh scratch DB. FORCE-drop clears any leftover from a crashed run and
  # terminates stray connections (Postgres 13+).
  if ! psql -d "$PGDATABASE" -v ON_ERROR_STOP=1 -q \
        -c "DROP DATABASE IF EXISTS \"$vdb\" WITH (FORCE);" \
        -c "CREATE DATABASE \"$vdb\";" >/dev/null 2>&1; then
    log "ERROR: could not (re)create scratch db $vdb — verify inconclusive"
    return 1
  fi

  # ON_ERROR_STOP=1 is the crux: any failed statement aborts the restore with a
  # non-zero exit, so a truncated/corrupt dump FAILS here instead of silently
  # "succeeding" (psql otherwise plows past errors and still exits 0).
  local restore_ok=1
  if ! gunzip -c "$file" | psql -d "$vdb" -v ON_ERROR_STOP=1 -q >/dev/null 2>&1; then
    restore_ok=0
  fi

  local rst_tables
  rst_tables="$(table_count "$vdb")"

  # Tear down the scratch DB regardless of outcome.
  psql -d "$PGDATABASE" -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS \"$vdb\" WITH (FORCE);" >/dev/null 2>&1 || true

  if [ "$restore_ok" -eq 1 ] && [ "$src_tables" -ge 0 ] && [ "$rst_tables" = "$src_tables" ]; then
    log "verified $(basename "$file"): restored clean, $rst_tables table(s) match source"
    return 0
  fi
  log "ERROR: verify FAILED for $(basename "$file") (restore_ok=$restore_ok src_tables=$src_tables restored_tables=$rst_tables)"
  return 1
}

# run_backup — one dump + rotate + (optional) verify cycle.
# Returns 2 if the dump failed, 1 if it failed verification, 0 otherwise.
run_backup() {
  mkdir -p "$BACKUP_DIR"
  local ts tmp out
  ts="$(date -u +%Y%m%d-%H%M%S)"
  tmp="$BACKUP_DIR/.auto-$ts.sql.gz.tmp"
  out="$BACKUP_DIR/auto-$ts.sql.gz"

  # pipefail (set -o above) makes a pg_dump failure fail the whole pipe, so a
  # broken dump never gets promoted to a real backup file.
  if pg_dump --no-owner --no-privileges | gzip -c > "$tmp"; then
    mv -f "$tmp" "$out"
    log "wrote $out ($(du -h "$out" | cut -f1))"
  else
    log "ERROR: pg_dump failed — no backup written this cycle"
    rm -f "$tmp"
    return 2
  fi

  local rc=0
  if [ "$BACKUP_VERIFY" != "0" ]; then
    if ! verify_backup "$out"; then
      # Keep the file but mark it so it's obvious and unrotatable — a failed
      # verify is a signal to investigate, not something to quietly discard.
      mv -f "$out" "$out.UNVERIFIED"
      log "marked $(basename "$out").UNVERIFIED — restore self-check did not pass"
      rc=1
    fi
  fi

  # Rotation: keep the newest $BACKUP_KEEP verified dumps, delete older ones.
  # *.UNVERIFIED files are intentionally excluded from the glob so they persist.
  local pruned=0 f
  while IFS= read -r f; do
    rm -f "$f" && pruned=$((pruned + 1))
  done < <(ls -1t "$BACKUP_DIR"/auto-*.sql.gz 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))")
  [ "$pruned" -gt 0 ] && log "pruned $pruned old backup(s), keeping newest $BACKUP_KEEP"

  return "$rc"
}

# One-shot mode: run a single cycle and exit with its status (manual/on-demand
# backup + the path the tests drive).
if [ "${1:-}" = "once" ]; then
  run_backup
  exit "$?"
fi

# Clean exit on SIGTERM/SIGINT so `docker stop` is fast (the sleep below is
# backgrounded + waited so the signal interrupts it instead of blocking).
running=1
trap 'log "received stop signal, exiting"; running=0' TERM INT

log "starting: dir=$BACKUP_DIR interval=${BACKUP_INTERVAL_SECONDS}s keep=$BACKUP_KEEP verify=$BACKUP_VERIFY host=$PGHOST db=$PGDATABASE"

retry="$BACKUP_RETRY_SECONDS"
while [ "$running" -eq 1 ]; do
  # A single failed cycle must not crash the loop (restart:unless-stopped would
  # thrash) — log and carry on.
  rc=0
  run_backup || rc=$?
  [ "$running" -eq 1 ] || break
  delay="$BACKUP_INTERVAL_SECONDS"
  # After a host reboot, Docker restarts this sidecar beside a db that is still
  # starting: depends_on applies only to `compose up`. A failed dump retries
  # soon, so a reboot does not cost a whole interval of backups. A failed
  # verify waits the full interval: retrying it only piles up UNVERIFIED files.
  if [ "$rc" -eq 2 ]; then
    delay="$retry"
    retry=$((retry * 2))
    [ "$retry" -le "$BACKUP_INTERVAL_SECONDS" ] || retry="$BACKUP_INTERVAL_SECONDS"
    log "retrying the dump in ${delay}s"
  else
    retry="$BACKUP_RETRY_SECONDS"
  fi
  # Backgrounded sleep + wait so a stop signal interrupts the wait immediately.
  sleep "$delay" &
  wait "$!" 2>/dev/null || true
done

log "stopped"
