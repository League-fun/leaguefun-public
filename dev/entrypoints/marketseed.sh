#!/usr/bin/env bash
# One-shot: 24 hours of hourly coin prices, so the draft screen has something to
# show on a stack that booted a minute ago.
#
# WHY IT EXISTS. The draft screen reads prices from our own API
# (`GET /coins/simple/price`), which reads coin_snapshots. The scheduler's tick
# only ever writes "now", so a fresh stack holds one row per coin: a price, no
# 24h change and no trend line. On that stack every coin row shows a dash, both
# auto-pick buttons stay disabled, and `dev/e2e-web.sh` has no coin to assert is
# the best 24h performer.
#
# The shape lives in Go, in apps/api/scheduler/dev-coingecko.go, next to the
# fixture catalog and the per-rank percentage it ramps from. This script is the
# call, not the data — a second copy of the formula in bash is exactly the drift
# the browser suite's assertions could not survive.
#
# DEV ONLY by construction. The endpoint is on the scheduler's dev API, which
# pkg/config refuses to enable under a production APP_ENV.
#
# Called from adminseed.sh, before "ALL UP": anything that finishes after that
# line is something dev/e2e-web.sh can race.
set -euo pipefail

SCHED_URL="${SCHED_URL:-http://scheduler:8081}"

log() { printf '\033[1;32m[marketseed]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[marketseed] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

body="$(curl -sf -m 120 -X POST "$SCHED_URL/snapshots/fixture-history")" \
  || die "the scheduler dev API did not seed the price history — see: docker compose -f dev/compose.yaml logs scheduler"

# The seed is worthless if it wrote nothing, and a 200 with zero rows is exactly
# what a fixture that has lost its catalog looks like.
rows="$(printf '%s' "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("rows", 0))')"
[ "${rows:-0}" -gt 0 ] || die "the price history seed stored 0 rows (response: $body)"

log "seeded ${rows} hourly price rows across the fixture catalog"
