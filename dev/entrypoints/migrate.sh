#!/usr/bin/env bash
# One-shot: the schema. dev/up.sh section 4.
#
# `cmd/migrate` is the whole job — the numbered migrations under the
# schema_migrations ledger, then the enum pre-hook, AutoMigrate, and the
# constraint/index/seed post-hook. This script only runs it and keeps the log.
#
# It used to do two more things, and both are now the binary's: pre-fill the
# ledger on a fresh database, and apply leftover transforms with `psql` after
# AutoMigrate. pkg/dbmigrate does the first (an empty database with no
# application tables baselines itself) and the second (a non-empty ledger
# applies what is pending). The shell loop was also a second applier that
# ignored the safe/destructive header and gave each file no transaction, which
# is exactly the drift invariant 6 forbids.
set -euo pipefail
ROOT=/workspace
STATE="$ROOT/dev/.state"

log() { printf '\033[1;32m[migrate]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[migrate] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

mkdir -p "$STATE"

log "running migrations + AutoMigrate"
( cd "$ROOT/apps/api" && go run ./cmd/migrate >"$STATE/migrate.log" 2>&1 ) \
  || die "migrate failed — see dev/.state/migrate.log"
log "schema ready"
