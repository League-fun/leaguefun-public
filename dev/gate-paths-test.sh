#!/usr/bin/env bash
# The e2e gates' path sets (dev/lib/gate-paths.sh) against a throwaway
# repository, with no network.
#
#   ./dev/gate-paths-test.sh
#
# Each row is one changed file and the e2e suites that file must run. A row
# where the dual-chain suite runs is a path the chains can see; a row where it
# does not is the skip this gate exists for.
# Runs on every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/gate-base.sh
. dev/lib/gate-base.sh
# shellcheck source=dev/lib/gate-paths.sh
. dev/lib/gate-paths.sh

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-gate-paths-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

g() { git -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@"; }

cd "$TMP"
g init -q -b main repo
cd repo
echo base > README.md; g add README.md; g commit -q -m base
base="$(git rev-parse HEAD)"

suites() { # -> the suites that run, as "web api chains" with - for a skip
  local w=- a=- c=-
  lf_gate_changed "$base" "${WEB_PATHS[@]}" && w=web
  lf_gate_changed "$base" "${CODE_PATHS[@]}" && a=api
  lf_gate_changed "$base" "${CHAIN_PATHS[@]}" && c=chains
  echo "$w $a $c"
}

# row <changed file> <expected suites>
row() {
  g checkout -q -B "t$RANDOM" "$base"
  mkdir -p "$(dirname "$1")"; echo x > "$1"; g add "$1"; g commit -q -m "$1"
  local got; got="$(suites)"
  [ "$got" = "$2" ] && ok "$1: $2" || bad "$1: expected '$2', got '$got'"
}

row docs/PRODUCT.md                              "- - -"
row apps/web/src/pages/HomePage.tsx              "web api -"
row apps/web/CLAUDE.md                           "- - -"
row apps/web/src/pages/HomePage.md               "- - -"
row packages/ui/README.md                        "- - -"
row packages/solana/README.md                    "- - -"
row .claude/settings.json                        "- - -"
row apps/admin/src/lib/api.ts                    "- api -"
row apps/docs/src/index.md.ts                    "- api -"
row packages/ui/src/Button.tsx                   "web api -"
row packages/tokens/src/colors.css               "web api -"
row dev/lib/e2e-web.sh                           "web api -"
row packages/core/src/leagues.ts                 "web api chains"
row apps/api/scheduler/matchmaker.go             "- api chains"
row apps/api/tests/src/playseed.ts               "- api chains"
row packages/contracts/src/Gateway.sol           "- api chains"
row packages/solana/programs/leaguefun/src/lib.rs "- api chains"
row packages/solana/stack/dual-chain.test.ts     "- api chains"
row fixtures/solana-instruction-layouts.json     "- api chains"
row dev/entrypoints/solana-deploy.sh             "web api chains"
row pnpm-lock.yaml                               "web api chains"
row dev/compose.yaml                             "web api chains"

exit "$FAIL"
