# shellcheck shell=bash
# Running the dual-chain suite (packages/solana/stack) against a stack that is
# already up. Sourced by dev/e2e-chains.sh and dev/e2e-all.sh.
#
# It runs LAST in dev/e2e-all.sh: it restarts the scheduler, stops the Solana
# validator, and pauses the EVM chain on purpose, and the leagues it leaves
# behind are the local seed matrix.

lf_e2e_chains_run() {
  local rc=0 t0=$SECONDS solana_host=127.0.0.1
  [ "$LF_IN_CONTAINER" = 1 ] && solana_host=solana
  export LF_E2E_SOLANA_RPC_URL="${LF_E2E_SOLANA_RPC_URL:-http://$solana_host:8899}"
  lf_e2e_say "running the dual-chain suite (Base and Solana money paths)"
  ( cd "$LF_E2E_ROOT/packages/solana" && pnpm exec vitest run stack/ --no-file-parallelism --bail=1 ) || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '\033[32m[%s] dual-chain suite PASS\033[0m (%ss)\n' "$LF_E2E_TAG" "$((SECONDS - t0))"
  else
    printf '\033[31m[%s] dual-chain suite FAIL (exit %s)\033[0m — logs in dev/.state/*.log\n' "$LF_E2E_TAG" "$rc"
  fi
  return "$rc"
}
