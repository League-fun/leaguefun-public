#!/usr/bin/env bash
# One-shot: the workspace's node_modules, installed into the per-project volumes.
#
# SKIPPED ON A GATE BOOT (LF_STACK_DEPS=0, set by dev/lib/e2e-stack.sh inside
# the tools container). That container mounts the SAME nm-* volumes as every
# stack service, and by the time it boots a stack it has already installed the
# workspace (the pre-push hook and `compose run tools` do). Running
# `pnpm install` here again would rewrite node_modules/.pnpm, the workspace
# links and .modules.yaml under the core lane's running vitest — the failure
# dev/lib/container.sh names as the reason for one stack per worktree,
# reintroduced inside one. The skip is refused when
# there is nothing installed, so a bare `dev/e2e-all.sh` on an empty volume
# still boots rather than failing in vite.
set -euo pipefail
log() { printf '\033[1;32m[deps]\033[0m %s\n' "$*"; }
cd /workspace
if [ "${LF_STACK_DEPS:-1}" = 0 ] && [ -d node_modules/.pnpm ] && [ -d apps/web/node_modules ]; then
  log "LF_STACK_DEPS=0 — the tools container installed the workspace; leaving node_modules alone"
  exit 0
fi
[ "${LF_STACK_DEPS:-1}" = 0 ] && log "LF_STACK_DEPS=0 but node_modules is empty — installing anyway"
pnpm install --frozen-lockfile
cargo fetch --manifest-path packages/solana/Cargo.toml --locked
