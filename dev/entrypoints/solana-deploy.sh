#!/usr/bin/env bash
# One-shot local native program build, deployment, and inventory validation,
# then the stack's run-time state (rent vault, PRO price, fee account) and
# deployments/local-stack.json, which configgen turns into config.yaml.
# No Base, API, or database dependency; no implicit upgrade or ledger reset.
#
# A failure exits 0 with no inventory: configgen then writes a Base-only
# config, so a broken Solana deploy never stops the Base stack from booting.
set -uo pipefail
cd /workspace

# shellcheck source=dev/lib/solana-prebuilt.sh
. dev/lib/solana-prebuilt.sh

build_program() {
  if lf_solana_prebuilt_restore; then
    echo "solana-deploy: the sources match the program this signoff built; reusing it"
    return 0
  fi
  # cargo-build-sbf writes target/deploy only when its build output is newer,
  # so a restored file could outlive a real build. Remove what a restore wrote.
  rm -f packages/solana/target/deploy/*.so packages/solana/target/idl/*.json \
    packages/solana/target/types/*.ts
  pnpm --dir packages/solana build
}

inventory=packages/solana/deployments/local-stack.json
if bash dev/check-solana-toolchain.sh &&
  pnpm --dir packages/solana test:security &&
  build_program &&
  pnpm --dir packages/solana deploy:local &&
  pnpm --dir packages/solana prepare:local-stack; then
  exit 0
fi
rm -f "$inventory"
echo "solana-deploy: FAILED — the stack boots with Base only, and Solana stays off" >&2
exit 0
