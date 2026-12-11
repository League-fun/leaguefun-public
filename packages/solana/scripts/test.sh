#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

if env | grep -q '^LF_SOLANA_RUNNER_'; then
  echo "the public Solana test gate rejects runner overrides" >&2
  exit 1
fi

exec sh scripts/test-lifecycle.sh canonical
