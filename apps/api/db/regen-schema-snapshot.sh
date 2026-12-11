#!/usr/bin/env bash
# Regenerate db/schema.snapshot.txt — the golden schema-drift reference (issue #207).
#
# When you change a GORM model, the badge_tier enum, or cmd/migrate/post_migrate.sql,
# the `schema-drift` CI job will fail until you re-run this and commit the updated
# snapshot in the SAME PR. The snapshot is the catalog rendering of a freshly-migrated
# schema, so it's the authoritative "what the migrator produces" reference.
#
# What it does: spins up a throwaway postgres:18.7 (pinned — catalog rendering shifts
# across majors), runs `go run ./cmd/migrate` into it, dumps the catalog snapshot via
# db/schema-snapshot.sql (the SAME query CI diffs against), and writes the result to
# db/schema.snapshot.txt. The container is torn down on exit.
#
# Usage:  ./db/regen-schema-snapshot.sh        (uses an ephemeral docker postgres)
#         SNAPSHOT_DSN="host=... port=... user=... dbname=... sslmode=disable" \
#           ./db/regen-schema-snapshot.sh      (use an existing EMPTY db instead of docker)
#
# Run from the backend/ repo root.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"
# REPO_ROOT above is apps/api, not the repository root — resolve that separately
# rather than writing ../.. off a variable whose name says otherwise.
#
# Two levels up, not one: apps/api -> apps -> the repo root. One level up
# would look for dev/lib/container.sh under apps/, which does not exist.
GIT_ROOT="$(cd "$REPO_ROOT/../.." && pwd)"
# shellcheck source=dev/lib/container.sh
. "$GIT_ROOT/dev/lib/container.sh"

QUERY="db/schema-snapshot.sql"
OUT="db/schema.snapshot.txt"
PG_IMAGE="postgres:18.7"

if [ -n "${SNAPSHOT_DSN:-}" ]; then
  # Caller supplied an empty DB to migrate into (e.g. CI reuses its service).
  DSN="$SNAPSHOT_DSN"
  # Best-effort psql connection params parsed from the DSN keywords.
  HOST=$(sed -n 's/.*host=\([^ ]*\).*/\1/p' <<<"$DSN"); HOST=${HOST:-127.0.0.1}
  PORT=$(sed -n 's/.*port=\([^ ]*\).*/\1/p' <<<"$DSN"); PORT=${PORT:-5432}
  USER=$(sed -n 's/.*user=\([^ ]*\).*/\1/p' <<<"$DSN"); USER=${USER:-postgres}
  DB=$(sed -n 's/.*dbname=\([^ ]*\).*/\1/p' <<<"$DSN");   DB=${DB:-postgres}
  PASS=$(sed -n 's/.*password=\([^ ]*\).*/\1/p' <<<"$DSN")
else
  # Ephemeral docker postgres on a NON-default port so it never collides with the
  # project compose stack (which uses 5432).
  CONTAINER="pg-schema-snapshot-$$"
  PORT=5439
  HOST=127.0.0.1
  USER=root
  DB=root
  PASS=root
  DSN="host=$HOST port=$PORT user=$USER password=$PASS dbname=$DB sslmode=disable"

  echo "==> starting throwaway $PG_IMAGE on port $PORT (container $CONTAINER)"
  docker run --rm -d --name "$CONTAINER" -p "127.0.0.1:$PORT:5432" \
    -e POSTGRES_USER="$USER" -e POSTGRES_PASSWORD="$PASS" -e POSTGRES_DB="$DB" \
    "$PG_IMAGE" >/dev/null
  cleanup() { lf_docker_rm "$CONTAINER"; }
  trap cleanup EXIT

  echo "==> waiting for postgres to accept connections"
  # pg_isready flips ready while the entrypoint is still doing its first-boot
  # restart, so probe with a real query (and bound the wait) instead.
  for _ in $(seq 1 60); do
    if docker exec "$CONTAINER" psql -U "$USER" -d "$DB" -tAc 'SELECT 1' >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
fi

echo "==> running migrator (go run ./cmd/migrate)"
go run ./cmd/migrate --dsn "$DSN"

echo "==> capturing catalog snapshot -> $OUT"
PGPASSWORD="$PASS" psql -h "$HOST" -p "$PORT" -U "$USER" -d "$DB" -At -f "$QUERY" > "$OUT"

echo "==> done: $(wc -l < "$OUT") lines written to $OUT"
