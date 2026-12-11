#!/usr/bin/env bash
# Coverage gate for the Go API, and the numbers the PR body reports.
#
#   pnpm --filter @leaguefun/api test:cov
#
# WHAT THIS NUMBER IS, AND WHAT IT IS NOT. Go measures STATEMENT coverage and
# nothing else — there is no branch, function or line axis to report, and the
# summary this writes says so rather than inventing three more figures.
#
# More importantly it counts `go test` ONLY. The 179-test end-to-end suite
# drives this API over HTTP against a compiled binary, and none of that
# execution is visible to `go test -coverprofile`. So the figure UNDERSTATES
# what is actually exercised: the money path is covered by tests this number
# cannot see. (Go 1.20+ can collect coverage from a running binary via
# GOCOVERDIR, which would fold the e2e run in. That is a real project, not a
# flag, and it is not this script.)
#
# The floor is therefore set against what `go test` alone reaches, and it is a
# RATCHET, not a claim about quality. It exists so that deleting a test suite
# is a failure rather than a diff nobody notices.
set -euo pipefail
cd "$(dirname "$0")/.."

# Floors. `dev/coverage-report.py` parses these lines to show the PR table's
# "≥N", so keep the `MIN_<AXIS>="${MIN_<AXIS>:-N}"` shape.
#
# The floor sits ~2 points under the measured figure, the same rule the
# vitest packages follow.
MIN_STATEMENTS="${MIN_STATEMENTS:-32}"

OUT=coverage
mkdir -p "$OUT"

echo "[coverage] go test -coverprofile (no -race; \`pnpm check\` already runs the raced suite)…"
go test -coverprofile="$OUT/go-cover.out" -covermode=atomic ./...

# The human-readable per-function report, kept next to the profile so a
# regression can be read without re-running anything.
go tool cover -func="$OUT/go-cover.out" > "$OUT/go-cover.txt"
tail -1 "$OUT/go-cover.txt"

# Normalise into the same coverage-summary.json vitest writes, so
# dev/coverage-report.py reads ONE format for every language in the repo.
#
# Counts come from the profile itself rather than from the "total:" line:
# each record is `file:startLine.col,endLine.col numStmt count`, so summing
# numStmt gives the denominator and summing it where count>0 gives the
# numerator. That yields the same percentage `go tool cover` prints, plus the
# raw counts, which are what tell a reader whether 34% is over a large surface
# or a small one.
python3 - "$OUT/go-cover.out" "$OUT/coverage-summary.json" <<'PY'
import json, sys

profile, out = sys.argv[1], sys.argv[2]
total = covered = 0
with open(profile) as handle:
    next(handle)  # "mode: atomic"
    for line in handle:
        line = line.strip()
        if not line:
            continue
        # `path:1.2,3.4 numStmt count` — split from the RIGHT, because a
        # Windows-style path or a package name could contain spaces on some
        # checkouts and only the last two fields are ours.
        _, statements, hits = line.rsplit(" ", 2)
        statements = int(statements)
        total += statements
        if int(hits) > 0:
            covered += statements

if total == 0:
    sys.exit("[coverage] the profile has no statements — did `go test` compile anything?")

pct = round(covered * 100 / total, 2)
# ONLY `statements`. Emitting lines/branches/functions here would be inventing
# three numbers Go never measured; the report renders an absent axis as "n/a".
json.dump(
    {"total": {"statements": {"total": total, "covered": covered, "skipped": 0, "pct": pct}}},
    open(out, "w"),
    indent=1,
)
print(f"[coverage] statements {pct}% ({covered}/{total})")
PY

# Enforce. awk because bash has no float comparison — the same technique
# packages/contracts/scripts/check-coverage.sh uses.
PCT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["total"]["statements"]["pct"])' "$OUT/coverage-summary.json")"
if awk "BEGIN{exit !($PCT < $MIN_STATEMENTS)}"; then
  echo "[coverage] FAIL: statements ${PCT}% < ${MIN_STATEMENTS}% floor" >&2
  echo "           Restore the tests, or move the floor DELIBERATELY in this script" >&2
  echo "           with the new measurement recorded — the same weight as moving a" >&2
  echo "           vitest threshold." >&2
  exit 1
fi
echo "[coverage] OK — statements ${PCT}% >= ${MIN_STATEMENTS}% floor."
