#!/usr/bin/env bash
# The Solana prebuilt handoff, asserted on a fake tree: dev/lib/solana-prebuilt.sh
# restores the artifacts only when every source the build reads is unchanged.
#
#   ./dev/solana-prebuilt-test.sh
#
# A wrong hit deploys a program built from other sources. Runs on every
# signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."
LIB="$(pwd)/dev/lib/solana-prebuilt.sh"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-solana-prebuilt-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

cd "$TMP"
# shellcheck source=dev/lib/solana-prebuilt.sh
. "$LIB"
mkdir -p dev packages/solana/programs/p/src packages/solana/target/deploy \
  packages/solana/target/idl packages/solana/target/types packages/solana/node_modules/x \
  packages/solana/deployments
echo 1.0 > dev/solana-toolchain.json
echo v1 > dev/install-solana-toolchain.sh
echo 'fn a() {}' > packages/solana/programs/p/src/lib.rs
echo built-1 > packages/solana/target/deploy/leaguefun_solana.so
echo '{}' > packages/solana/target/idl/leaguefun_solana.json
echo '' > packages/solana/target/types/leaguefun_solana.ts

# expect <name> <hits|misses>
expect() {
  local got=misses
  lf_solana_prebuilt_restore 2>/dev/null && got=hits
  if [ "$got" = "$2" ]; then ok "$1 $2"; else bad "$1: want $2, got $got"; fi
}

echo "solana prebuilt:"
expect "no tarball" misses
lf_solana_prebuilt_save
echo stale > packages/solana/target/deploy/leaguefun_solana.so
expect "unchanged sources" hits
if [ "$(cat packages/solana/target/deploy/leaguefun_solana.so)" = built-1 ]; then ok "the saved program is back"
else bad "the restore did not put the saved program back"; fi

echo x > packages/solana/target/deploy/other
echo y > packages/solana/node_modules/x/f
echo z > packages/solana/deployments/local.json
mkdir -p packages/solana/.turbo && echo log > packages/solana/.turbo/turbo-check.log
expect "changes under target, node_modules, deployments and .turbo" hits

echo 'fn b() {}' > packages/solana/programs/p/src/lib.rs
expect "a changed program source" misses
echo 'fn a() {}' > packages/solana/programs/p/src/lib.rs
expect "the source changed back" hits
echo 1.1 > dev/solana-toolchain.json
expect "a changed toolchain pin" misses
echo 1.0 > dev/solana-toolchain.json
echo v2 > dev/install-solana-toolchain.sh
expect "a changed toolchain install script" misses
echo v1 > dev/install-solana-toolchain.sh
mv packages/solana/programs/p/src/lib.rs packages/solana/programs/p/src/main.rs
expect "a renamed source" misses

if [ "$FAIL" = 0 ]; then printf '\033[1;32msolana prebuilt: all good\033[0m\n'; exit 0; fi
printf '\033[1;31msolana prebuilt: FAILURES above\033[0m\n' >&2
exit 1
