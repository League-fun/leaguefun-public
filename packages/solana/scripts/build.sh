#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p target/deploy target/idl target/types
cp tests/fixtures/local-program-keypair.json target/deploy/leaguefun_solana-keypair.json
cp tests/fixtures/voucher-cpi-attacker-keypair.json target/deploy/voucher_cpi_attacker-keypair.json
anchor build --no-idl --tools-version v1.54 -- --skip-tools-install -- --locked
anchor idl build \
  --program-name leaguefun-solana \
  --out target/idl/leaguefun_solana.json \
  --out-ts target/types/leaguefun_solana.ts \
  -- \
  --locked
anchor idl build \
  --program-name voucher-cpi-attacker \
  --out target/idl/voucher_cpi_attacker.json \
  --out-ts target/types/voucher_cpi_attacker.ts \
  -- \
  --locked
