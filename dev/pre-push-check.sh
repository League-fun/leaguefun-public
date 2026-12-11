#!/usr/bin/env bash
# The pre-push hook's work, in one tools container (.githooks/pre-push).
# Its last command is exactly CI's: `pnpm check`.
set -euo pipefail
cd "$(dirname "$0")/.."

# node_modules lives in named volumes that a fresh clone has not filled yet.
# pnpm exits at once when they are in step with the lockfile.
echo "[signoff] installing the workspace (no-op once warm)..."
pnpm install --frozen-lockfile

# The bindings are generated and gitignored, and `pnpm check` compiles them.
# shellcheck source=dev/lib/bindings.sh
. dev/lib/bindings.sh
lf_bindings_ensure apps/api/pkg/gateway
# On native Linux, files the container writes as uid 0 stay root-owned in the
# tree, and a later `git clean` fails. Best effort: Docker Desktop may refuse.
if [ -n "${LF_HOST_UID:-}" ] && [ "$LF_HOST_UID" != 0 ]; then
  chown "$LF_HOST_UID:${LF_HOST_GID:-$LF_HOST_UID}" \
    apps/api/pkg/gateway/gateway.go apps/api/pkg/gateway/erc20.go \
    apps/api/pkg/gateway/.bindings.stamp 2>/dev/null || true
fi

echo "[signoff] pnpm check (same command as CI)..."
pnpm check
