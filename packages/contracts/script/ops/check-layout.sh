#!/usr/bin/env bash
# Append-only storage-layout gate against the LIVE mainnet baseline.
#
# Compares the current src/Gateway.sol layout (forge inspect) against the
# committed baseline deployments/base-mainnet.layout.json — the verified
# layout of the implementation the mainnet proxy runs today. The baseline
# must be an EXACT PREFIX of the current layout: same slots, same offsets,
# same types, same names, same order. Only appended entries may follow.
#
# This complements scripts/check-storage-layout.sh (which diffs against a git
# ref): that guards PR-vs-main drift; this one guards source-vs-CHAIN drift.
#
# Usage: ./script/ops/check-layout.sh [baseline-file]
# Read-only. Exits non-zero if the baseline is not a prefix.
set -euo pipefail

cd "$(dirname "$0")/../.."
CONTRACT="src/Gateway.sol:Gateway"
BASELINE_FILE="${1:-deployments/base-mainnet.layout.json}"

if [ ! -f "$BASELINE_FILE" ]; then
  echo "[live-layout] ERROR: $BASELINE_FILE missing" >&2
  exit 1
fi

CURRENT="$(forge inspect "$CONTRACT" storage --json 2>/dev/null | python3 -c "
import json, sys
d = json.load(sys.stdin)
for s in d.get('storage', []):
    print(s['slot'], s['offset'], d['types'][s['type']]['label'], s['label'])
")"
if [ -z "$CURRENT" ]; then
  echo "[live-layout] ERROR: could not read current layout (run 'forge build'; try 'forge clean' on cache issues)" >&2
  exit 1
fi

BASELINE="$(python3 -c "
import json
d = json.load(open('$BASELINE_FILE'))
for s in d['storage']:
    print(s['slot'], s['offset'], s['type'], s['label'])
")"

BASE_N=$(printf '%s\n' "$BASELINE" | wc -l | tr -d ' ')
CURRENT_HEAD="$(printf '%s\n' "$CURRENT" | head -n "$BASE_N")"

if [ "$CURRENT_HEAD" = "$BASELINE" ]; then
  TOTAL=$(printf '%s\n' "$CURRENT" | wc -l | tr -d ' ')
  ADDED=$((TOTAL - BASE_N))
  if [ "$ADDED" -gt 0 ]; then
    echo "[live-layout] OK — append-only vs $BASELINE_FILE. $ADDED appended entry(ies):"
    printf '%s\n' "$CURRENT" | tail -n "$ADDED" | sed 's/^/            /'
  else
    echo "[live-layout] OK — layout identical to $BASELINE_FILE."
  fi
  exit 0
fi

echo "" >&2
echo "[live-layout] FAIL — current layout does NOT extend the live mainnet baseline." >&2
echo "The proxy holds real escrow. Existing slots must never move, retype, or vanish." >&2
echo "" >&2
echo "--- baseline (live impl) ---" >&2
printf '%s\n' "$BASELINE" >&2
echo "--- current (first $BASE_N) ---" >&2
printf '%s\n' "$CURRENT_HEAD" >&2
echo "--- diff ---" >&2
diff <(printf '%s\n' "$BASELINE") <(printf '%s\n' "$CURRENT_HEAD") >&2 || true
exit 1
