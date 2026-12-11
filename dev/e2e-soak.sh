#!/usr/bin/env bash
# Run the e2e suite N times and keep the evidence from the first failure.
#
#   ./dev/e2e-soak.sh          10 runs
#   ./dev/e2e-soak.sh 25       25 runs
#
# Why this exists: the suite is a merge gate (dev/signoff.sh), and a gate that
# fails intermittently is worse than no gate — people learn to re-run it until
# it goes green, which is the same as not having one. Diagnosing that needs the
# stack logs from the failing run, and dev/e2e.sh tears the stack down on its
# way out, so by the time you look they are gone. This keeps them.
#
# On failure it stops and preserves, under dev/.soak/fail-<n>/:
#   suite.log       the full deno output
#   api.log         apps/api's log at the moment of failure
#   scheduler.log   the indexer's log — usually the one that answers the question
#   *.log           everything else dev/.state held
#
# Read scheduler.log first for anything involving chain events. It says which
# user an accrual was mirrored to, so it distinguishes "the event never arrived"
# (timing) from "it arrived and was credited elsewhere" (identity) — two
# failures that look identical from the test's side.
#
# Known non-determinism to rule out before blaming the code under test:
#   * CoinGecko. Auto-mode league creation turns any fetch error into a 503;
#     the top-coins cache is in-memory with a 10-minute TTL and each run
#     reboots the stack, so against the real API every run starts cold and
#     consecutive runs exhaust the keyless demo tier ("Failed to fetch top
#     coins from CoinGecko", "rate-limited (429)" in api.log).
#
#     dev/up.sh serves a canned /coins/markets from the scheduler dev API,
#     so a default soak makes no CoinGecko requests at all. Leave
#     LF_COINGECKO_KEY UNSET — setting it opts back OUT of the fixture and into
#     the real API, which reintroduces exactly this flake. A soak is only
#     hermetic without it.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

N="${1:-10}"
case "$N" in ''|*[!0-9]*) echo "usage: dev/e2e-soak.sh [runs]" >&2; exit 2 ;; esac

OUT="$ROOT/dev/.soak"
rm -rf "$OUT"; mkdir -p "$OUT"

say() { printf '\033[1;36m[soak]\033[0m %s\n' "$*"; }

# Inverted since the fixture landed: an unset key is the hermetic, correct state.
if [ -n "${LF_COINGECKO_KEY:-}" ]; then
  say "LF_COINGECKO_KEY is SET — dev/up.sh will use the real CoinGecko instead of the local fixture."
  say "  Consecutive runs can then fail on its rate limit. Unset it for a hermetic soak."
fi

for i in $(seq 1 "$N"); do
  say "run $i/$N"
  if ./dev/e2e.sh >"$OUT/run-$i.log" 2>&1; then
    say "run $i PASS"
  else
    say "run $i FAILED — preserving evidence in dev/.soak/fail-$i/"
    mkdir -p "$OUT/fail-$i"
    cp "$OUT/run-$i.log" "$OUT/fail-$i/suite.log" 2>/dev/null || true
    cp "$ROOT"/dev/.state/*.log "$OUT/fail-$i/" 2>/dev/null || true
    printf '\033[1;31m[soak] FAILED ON RUN %s of %s\033[0m\n' "$i" "$N"
    # Guarded and non-fatal: under `set -euo pipefail` a bare
    # grep pipeline here kills the script BEFORE the `exit 1` below whenever
    # api.log is absent or has no matches, so the soak reported the wrong exit
    # code and swallowed its own diagnosis. grep -c prints 0 and exits 1 on no
    # match, hence the `|| true`.
    rate_limited=0
    if [ -f "$OUT/fail-$i/api.log" ]; then
      rate_limited="$(grep -cE "rate-limited|429" "$OUT/fail-$i/api.log" 2>/dev/null || true)"
    fi
    if [ "${rate_limited:-0}" -gt 0 ]; then
      say "note: api.log has $rate_limited rate-limit lines — is LF_COINGECKO_KEY set? See the header."
    fi
    exit 1
  fi
done

printf '\033[32m[soak] %s/%s runs passed.\033[0m\n' "$N" "$N"
