#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

pnpm test:security
cargo test --workspace --locked
sh scripts/build.sh
pnpm exec vitest run tests/validator-runner.test.ts --no-file-parallelism
