#!/usr/bin/env bash
# Storage layout regression guard for the LIVE UUPS proxy.
#
# The Gateway proxy on Base mainnet holds real escrow. Its storage is
# interpreted by whatever implementation sits behind it, so a layout change
# does not "migrate" anything — it reinterprets existing bytes. Reordering,
# inserting, or retyping a variable silently corrupts every league, prize
# pool, claimable, and nonce already stored.
#
# The only safe change is APPENDING new variables at the end.
#
# This script compares the current Gateway layout against a baseline ref and
# fails if the baseline is not an exact prefix of the current layout.
#
# Usage:  ./scripts/check-storage-layout.sh [baseline-ref]
# Default baseline: origin/main, falling back to main.
set -euo pipefail

cd "$(dirname "$0")/.."
CONTRACT="src/Gateway.sol:Gateway"

BASE="${1:-}"
if [ -z "$BASE" ]; then
  if git rev-parse --verify --quiet origin/main >/dev/null; then BASE=origin/main
  elif git rev-parse --verify --quiet main >/dev/null; then BASE=main
  else
    echo "[layout] no baseline ref (origin/main or main) — skipping"
    exit 0
  fi
fi

layout_of() { # prints "slot offset type label" per line
  forge inspect "$CONTRACT" storage --json 2>/dev/null | python3 -c "
import json,sys
d=json.load(sys.stdin)
for s in d.get('storage', []):
    print(s['slot'], s['offset'], d['types'][s['type']]['label'], s['label'])
"
}

echo "[layout] current layout"
CURRENT="$(layout_of)"
if [ -z "$CURRENT" ]; then
  echo "[layout] ERROR: could not read current layout (does it compile?)" >&2
  exit 1
fi

# Build the baseline in a detached worktree so the working tree is untouched.
WORKTREE="$(mktemp -d)"
cleanup() { git worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"; }
trap cleanup EXIT

REPO_ROOT="$(git rev-parse --show-toplevel)"
if ! git -C "$REPO_ROOT" worktree add --detach "$WORKTREE" "$BASE" >/dev/null; then
  # Only stdout is silenced (review on #137) — git's own stderr (e.g.
  # "invalid reference: foo") stays visible, since that is the actual
  # diagnostic for why this failed, and our own message below doesn't
  # repeat it.
  #
  # When BASE was auto-resolved above (the no-argument case, i.e. every CI
  # invocation), it was already confirmed to exist, so a failure here is an
  # operational problem — a lock, a permissions issue, git corruption — not
  # "there is no baseline to compare against". When BASE came from an
  # explicit CLI argument instead, this may simply be a typo'd ref. Either
  # way, this gate cannot compare against a baseline it cannot check out,
  # so it fails rather than skips: see the BASELINE check below for why.
  cat >&2 <<EOF
[layout] ERROR: could not check out baseline ref '$BASE' into a worktree.
This gate cannot compare against a baseline it cannot check out, so it
fails rather than skipping — the layout it would have checked never got
compared at all.
EOF
  exit 1
fi

# Deliberately NOT seeded from this run's forge cache/out. This gate is fail-open on an
# unreadable baseline and protects a live proxy holding real escrow — the
# ~90s a warm cache would save here is not worth making its correctness
# depend on an unstated assumption about forge's own cache internals staying
# purely content-hash-keyed forever. Let this one baseline build recompile
# from scratch; the actions/cache step above still warms this job's OWN
# (CURRENT) build, which carries none of this risk.
if [ ! -f "$WORKTREE/packages/contracts/src/Gateway.sol" ]; then
  echo "[layout] no Gateway.sol at '$BASE' (new file) — nothing to compare"
  exit 0
fi

echo "[layout] baseline layout from $BASE"
BASELINE="$(cd "$WORKTREE/packages/contracts" && layout_of)"
if [ -z "$BASELINE" ]; then
  # Fail closed, not open. Gateway.sol exists at $BASE (checked above), so an
  # empty result here means forge produced no usable storage layout for
  # it — a malformed or incomplete build artifact, most likely, since an
  # outright compile error already kills this script earlier via set -e
  # inside layout_of's pipeline (verified: it never reaches this line).
  # Either way, this gate cannot tell whether the current change is
  # append-only without a working baseline, and a check that passes when it
  # could not evaluate itself protects nothing — it is the only thing
  # standing between a storage layout change and silently corrupting every
  # league, pool, claimable and nonce the live Gateway proxy holds.
  cat >&2 <<EOF

[layout] ERROR: could not read the baseline layout from $BASE.

Gateway.sol exists there, but forge produced no storage layout for it.
If $BASE genuinely does not compile on its own — a pre-existing break
on main, unrelated to this change — fix that first: this check cannot
run against a broken baseline, and must not be skipped when it can't.
EOF
  exit 1
fi

# Entries that $BASE appends after the live mainnet layout were never deployed,
# so no proxy holds bytes in them. When $BASE is the live layout plus such
# entries, the baseline is the live layout (docs/DECISIONS.md 2026-09-28 #5).
LIVE="$(python3 -c "
import json
d = json.load(open('deployments/base-mainnet.layout.json'))
for s in d['storage']:
    print(s['slot'], s['offset'], s['type'], s['label'])
")"
LIVE_N=$(printf '%s\n' "$LIVE" | wc -l | tr -d ' ')
BASELINE_N=$(printf '%s\n' "$BASELINE" | wc -l | tr -d ' ')
if [ -n "$LIVE" ] && [ "$BASELINE_N" -gt "$LIVE_N" ] &&
  [ "$(printf '%s\n' "$BASELINE" | head -n "$LIVE_N")" = "$LIVE" ]; then
  echo "[layout] $BASE holds $((BASELINE_N - LIVE_N)) undeployed entry(ies) past the live layout; comparing against the live layout:"
  printf '%s\n' "$BASELINE" | tail -n "$((BASELINE_N - LIVE_N))" | sed 's/^/            /'
  BASELINE="$LIVE"
fi

# The baseline must be an exact prefix of the current layout.
BASE_N=$(printf '%s\n' "$BASELINE" | wc -l | tr -d ' ')
CURRENT_HEAD="$(printf '%s\n' "$CURRENT" | head -n "$BASE_N")"

if [ "$CURRENT_HEAD" = "$BASELINE" ]; then
  ADDED=$(( $(printf '%s\n' "$CURRENT" | wc -l | tr -d ' ') - BASE_N ))
  if [ "$ADDED" -gt 0 ]; then
    echo "[layout] OK — append-only. $ADDED new variable(s):"
    printf '%s\n' "$CURRENT" | tail -n "$ADDED" | sed 's/^/          /'
  else
    echo "[layout] OK — layout unchanged."
  fi
  exit 0
fi

echo "" >&2
echo "[layout] FAIL — storage layout is NOT append-only." >&2
echo "" >&2
echo "The Gateway proxy is live and holds real funds. Existing slots must never" >&2
echo "move, change type, or disappear. Append new variables at the end instead." >&2
echo "" >&2
echo "--- baseline ($BASE) ---" >&2
printf '%s\n' "$BASELINE" >&2
echo "--- current (first $BASE_N) ---" >&2
printf '%s\n' "$CURRENT_HEAD" >&2
echo "" >&2
echo "--- diff ---" >&2
diff <(printf '%s\n' "$BASELINE") <(printf '%s\n' "$CURRENT_HEAD") >&2 || true
exit 1
