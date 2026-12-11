#!/bin/sh
# Builds the program for one cluster into target/<cluster>/, then rebuilds the
# local program so target/deploy keeps serving the local stack.
#
#   sh scripts/build-cluster.sh devnet|mainnet
set -eu

cd "$(dirname "$0")/.."

cluster="${1:-}"
case "$cluster" in
  devnet | mainnet) ;;
  *) echo "usage: build-cluster.sh devnet|mainnet" >&2; exit 2 ;;
esac

restore_local() {
  status=$?
  trap - EXIT
  sh scripts/build.sh || exit 1
  exit "$status"
}
trap restore_local EXIT

out="target/$cluster"
mkdir -p target/deploy target/idl target/types "$out/deploy" "$out/idl" "$out/types"
# --ignore-keys builds without the program keypair. The devnet keypair is
# copied for `solana program deploy`; the mainnet keypair never enters target/.
if [ "$cluster" = devnet ]; then
  program_keypair="${SOLANA_PROGRAM_KEYPAIR:-deployments/devnet-program-keypair.json}"
  cp "$program_keypair" target/deploy/leaguefun_solana-keypair.json
fi
anchor build --program-name leaguefun-solana --ignore-keys --no-idl --tools-version v1.54 -- \
  --skip-tools-install -- --locked --features "$cluster"
anchor idl build \
  --program-name leaguefun-solana \
  --out target/idl/leaguefun_solana.json \
  --out-ts target/types/leaguefun_solana.ts \
  -- \
  --locked --features "$cluster"
cp target/deploy/leaguefun_solana.so "$out/deploy/leaguefun_solana.so"
if [ "$cluster" = devnet ]; then
  cp "$program_keypair" "$out/deploy/leaguefun_solana-keypair.json"
fi
cp target/idl/leaguefun_solana.json "$out/idl/leaguefun_solana.json"
cp target/types/leaguefun_solana.ts "$out/types/leaguefun_solana.ts"
