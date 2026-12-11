#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
ledger=${LF_SOLANA_LEDGER:-target/local-validator-ledger}
target_root=$(realpath -m target)
ledger_path=$(realpath -m "$ledger")
case "$ledger_path" in
  "$target_root"/*) ;;
  *)
    echo "LF_SOLANA_LEDGER must be below packages/solana/target" >&2
    exit 1
    ;;
esac

# The event reader and each refund list read every finalized transaction since
# the deployment; the default 10,000-shred limit purges them within minutes.
exec solana-test-validator \
  --ledger "$ledger_path" \
  --bind-address 127.0.0.1 \
  --rpc-port 8899 \
  --dynamic-port-range 8901-8927 \
  --limit-ledger-size 50000000
