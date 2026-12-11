#!/usr/bin/env bash
# Run a long-lived service and MIRROR its output into dev/.state/<name>.log.
#
#   run-logged.sh api go run ./api
#
# WHY THIS EXISTS. The host-process stack wrote every service's output to
# dev/.state/<name>.log, and that location is load-bearing rather than a
# convenience:
#
#   - dev/e2e-soak.sh copies dev/.state/*.log into its per-failure directory.
#     That is the entire point of the tool, and its header tells you to read
#     scheduler.log first. Containerized without this, it captured deploy.log
#     and migrate.log — neither of which can explain a failure.
#   - dev/e2e.sh's failure message, dev/admin-totp-reset.sh's diagnostics and
#     LOCAL.md all name those files.
#   - Agents working in this repo read them.
#
# `docker compose logs` is the other half and stays true — tee writes to stdout
# as well, so the container's own log is unchanged. This is not a second source
# of truth; it is the same stream, also on disk where everything already looks.
#
# The final `exec` replaces this shell with the service, so the service is PID 1
# and `docker compose down` signals it directly rather than a wrapper.
set -euo pipefail

name="$1"
shift
state=/workspace/dev/.state
mkdir -p "$state"

# Append rather than truncate: dev/up.sh wipes dev/.state on every boot, so the
# file is already fresh, and a container RESTART inside one boot should extend
# the log rather than silently discard what came before the crash.
exec > >(tee -a "$state/$name.log") 2>&1
exec "$@"
