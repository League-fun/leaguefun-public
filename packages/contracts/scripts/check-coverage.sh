#!/usr/bin/env bash
# Coverage gate for src/Gateway.sol (Foundry port of leaguefun-web3's
# `coverage:check`, which blocked merges below 95% line coverage on Gateway.sol).
#
# Runs `forge coverage`, parses the summary row for src/Gateway.sol, and FAILS
# (exit 1) if any axis drops below its threshold:
#     lines    >= 95   (the ~4% gap is documented --ir-minimum instrumentation
#                        artifacts, itemized in docs/INVARIANTS.md — every unhit
#                        "line" sits inside a function the same report proves ran)
#     branches == 100
#     funcs    == 100
#
# WHY --ir-minimum AND --no-match-coverage:
#   * Plain `forge coverage` fails to COMPILE this codebase: the 9-field voucher
#     struct triggers stack-too-deep in test/invariant/Handler.sol without
#     via-ir. `--ir-minimum` is the documented workaround (see docs/INVARIANTS.md)
#     and the reason line coverage cannot reach 100% (instrumentation runs with
#     the optimizer off, which drops hits on unconditional lines).
#   * `--no-match-coverage "(script|test)"` scopes the report to production
#     sources — ops scripts and the test harness are not the thing under gate.
#
# WHY this is a SEPARATE gate, not part of `pnpm check`:
#   The repo rule is "CI runs the same `pnpm check` you run locally", and `check`
#   must stay fast enough to run on every save. `--ir-minimum` recompiles the
#   whole project with the optimizer disabled — too slow for the save loop. So,
#   exactly like the storage-layout / golangci / govulncheck gates, this lives
#   as its own CI job and its own one-command package script
#   (`pnpm --filter @leaguefun/contracts test:cov`), NOT inside `check`.
#
# Usage:  ./scripts/check-coverage.sh
# Read-only. Thresholds overridable via env for local experiments:
#   MIN_LINES=95 MIN_STATEMENTS=95 MIN_BRANCHES=100 MIN_FUNCS=100 ./scripts/check-coverage.sh
set -euo pipefail

cd "$(dirname "$0")/.."

# Floors. `dev/coverage-report.py` parses these lines to render the PR table's
# "≥N", so keep the `MIN_<AXIS>="${MIN_<AXIS>:-N}"` shape.
MIN_LINES="${MIN_LINES:-95}"
MIN_STATEMENTS="${MIN_STATEMENTS:-95}"
MIN_BRANCHES="${MIN_BRANCHES:-100}"
MIN_FUNCS="${MIN_FUNCS:-100}"
TARGET="src/Gateway.sol"

# StorageLayout.t.sol reads out/Gateway.sol/Gateway.json via vm.readFile, and
# `forge coverage` does not write normal build artifacts — on a fresh checkout
# the file does not exist and all three storage tests fail INSIDE the coverage
# run. Build first so the artifact is always there, whoever calls this script.
# (This, not forge-version drift, was the gate's first CI failure: local runs
# had a warm out/ from earlier builds and never saw it.)
echo "[coverage] forge build (storage tests read the build artifact)…"
forge build --quiet

echo "[coverage] running forge coverage (--ir-minimum; this recompiles, ~slow)…"
# INTO ITS OWN out/ AND cache/. `--ir-minimum` compiles with the optimizer off,
# so its artifacts are a different build from the default profile's. Written
# over the SAME out/ and cache/ they invalidate every entry the default build
# just made, and the next `forge build` pays for the whole test tree again:
# 111s cold against 14s warm, on every signoff. forge honours FOUNDRY_OUT
# and FOUNDRY_CACHE_PATH for exactly this; the subdirectories sit inside the
# same two paths CI's foundry-cache action already saves, and inside the same
# two docker volumes locally, so nothing else needed to learn a new location.
# A per-command prefix, not an export: the `forge build` above must stay on
# the default profile (test/StorageLayout.t.sol reads out/Gateway.sol/
# Gateway.json), and so must any forge command someone adds below.
# Capture BOTH streams, and on failure print everything: with plain $(…) under
# set -e, a forge failure died here with its error invisible inside the unset
# variable — which is exactly how the first CI run of this gate failed with a
# blank log. Never let a gate fail silently.
if ! REPORT="$(FOUNDRY_OUT=out/.irmin FOUNDRY_CACHE_PATH=cache/.irmin forge coverage --ir-minimum --no-match-coverage "(script|test)" --report summary 2>&1)"; then
  echo "[coverage] ERROR: forge coverage exited non-zero; full output follows" >&2
  printf '%s\n' "$REPORT" >&2
  exit 1
fi

# The summary row looks like:
#   | src/Gateway.sol | 95.83% (253/264) | 96.18% (277/288) | 100.00% (60/60) | 100.00% (42/42) |
# Columns after the file: % Lines | % Statements | % Branches | % Funcs.
ROW="$(printf '%s\n' "$REPORT" | grep -F "| $TARGET " || true)"
if [ -z "$ROW" ]; then
  echo "[coverage] ERROR: no coverage row for $TARGET — did the run compile?" >&2
  printf '%s\n' "$REPORT" | tail -20 >&2
  exit 1
fi

# Pull the leading percentage out of each cell. Field split on '|' gives:
#   $2=file  $3=lines  $4=statements  $5=branches  $6=funcs
# `match(cell, /[0-9.]+/)` grabs the first number in the cell (e.g. "95.83"),
# robust to the surrounding spaces and the "(253/264)" fraction that follows.
read -r LINES STATEMENTS BRANCHES FUNCS <<EOF
$(printf '%s\n' "$ROW" | awk -F'|' '
  function num(c){ match(c, /[0-9]+\.?[0-9]*/); return substr(c, RSTART, RLENGTH) }
  { print num($3), num($4), num($5), num($6) }
')
EOF

echo "[coverage] $TARGET — lines ${LINES}% | statements ${STATEMENTS}% | branches ${BRANCHES}% | funcs ${FUNCS}%"

# The same coverage-summary.json vitest writes, so dev/coverage-report.py reads
# ONE format for every language in the repo and this row reaches the pull
# request body like any other package's. Written from the row above, counts and
# all — the "(253/264)" fractions are what tell a reader how large the surface
# is.
mkdir -p coverage
printf '%s\n' "$ROW" | python3 -c '
import json, re, sys

row = sys.stdin.read()
cells = [c.strip() for c in row.split("|")]
# | file | % Lines | % Statements | % Branches | % Funcs |
axes = ("lines", "statements", "branches", "functions")
total = {}
for axis, cell in zip(axes, cells[2:6]):
    match = re.match(r"([0-9.]+)%\s*\((\d+)/(\d+)\)", cell)
    if not match:
        sys.exit(f"[coverage] could not parse the {axis} cell: {cell!r}")
    pct, covered, count = match.groups()
    total[axis] = {
        "total": int(count),
        "covered": int(covered),
        "skipped": 0,
        "pct": float(pct),
    }
json.dump({"total": total}, open("coverage/coverage-summary.json", "w"), indent=1)
'

# Float comparisons via awk (bash has no float math).
fail=0
if awk "BEGIN{exit !($LINES < $MIN_LINES)}"; then
  echo "[coverage] FAIL: lines ${LINES}% < ${MIN_LINES}% floor" >&2
  fail=1
fi
if awk "BEGIN{exit !($STATEMENTS < $MIN_STATEMENTS)}"; then
  echo "[coverage] FAIL: statements ${STATEMENTS}% < ${MIN_STATEMENTS}% floor" >&2
  fail=1
fi
if awk "BEGIN{exit !($BRANCHES < $MIN_BRANCHES)}"; then
  echo "[coverage] FAIL: branches ${BRANCHES}% < required ${MIN_BRANCHES}%" >&2
  fail=1
fi
if awk "BEGIN{exit !($FUNCS < $MIN_FUNCS)}"; then
  echo "[coverage] FAIL: funcs ${FUNCS}% < required ${MIN_FUNCS}%" >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo "" >&2
  echo "[coverage] Coverage regressed below the gate. Add or restore tests." >&2
  echo "           Line floor is 95 (not 100) by design: the residual gap is" >&2
  echo "           --ir-minimum instrumentation artifacts, itemized in" >&2
  echo "           docs/INVARIANTS.md. Branches and funcs must stay at 100." >&2
  exit 1
fi

echo "[coverage] OK — thresholds met (lines>=${MIN_LINES}, statements>=${MIN_STATEMENTS}, branches>=${MIN_BRANCHES}, funcs>=${MIN_FUNCS})."
