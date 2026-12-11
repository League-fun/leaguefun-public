#!/usr/bin/env bash
# Print a valid 2FA code for the local admin (admin@league.fun / "password").
#
# The admin panel enforces mandatory TOTP and has no dev bypass — that is
# deliberate (docs/ADMIN_AUTH.md). The adminseed service enrols the local admin
# against the real endpoints and stores the secret in dev/.state, so signing in
# locally costs one command instead of an authenticator app.
#
#   dev/totp.sh          the code that is valid now
#   dev/totp.sh --next   also the next window's code, and when it starts
#
# THIS RUNS FROM ANYWHERE. Containerizing the stack took python3 off the host,
# and this script — the one thing a person types every single time they open the
# admin panel — died with "Python was not found". Its own error message then
# said to boot the stack, which was already up: the most confusing possible
# failure for the most routine possible task. So when there is no python3 here,
# it borrows one from the running stack rather than failing.
#
# On a machine with no bash at all (Windows), skip the middleman:
#   docker exec -w /workspace leaguefun-api-1 dev/totp.sh
set -euo pipefail
# shellcheck source=dev/lib/container.sh
. "$(dirname "$0")/lib/container.sh"   # LF_STACK_PROJECT: this checkout's stack

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECRET_FILE="$ROOT/dev/.state/admin-totp-secret.txt"

# ---- borrow a python3 if this machine has none -------------------------------
# Any running stack container will do: they all mount the repo at /workspace and
# all carry the image's python3. LF_TOTP_NESTED stops a container that somehow
# lacks python3 from bouncing the call back and forth forever.
# Note this RUNS python3 rather than asking `command -v` whether it exists.
# On Windows `python3` resolves to a Microsoft Store App Execution Alias, so the
# lookup succeeds and the call then prints "Python was not found" — the check has
# to execute something to tell a real interpreter from a stub.
if ! python3 -c 'pass' >/dev/null 2>&1; then
  if [ "${LF_TOTP_NESTED:-0}" = "1" ]; then
    echo "dev/totp.sh: no python3 inside the container either — the image is broken, rebuild it:" >&2
    echo "  docker compose -f dev/compose.yaml build" >&2
    exit 1
  fi
  command -v docker >/dev/null 2>&1 || {
    echo "dev/totp.sh: this machine has no usable python3 and no docker." >&2
    exit 1
  }
  # This checkout's stack (dev/lib/container.sh derives LF_STACK_PROJECT).
  for c in "${LF_STACK_PROJECT:-leaguefun}-api-1" "${LF_STACK_PROJECT:-leaguefun}-scheduler-1" "${LF_STACK_PROJECT:-leaguefun}-web-1" "${LF_STACK_PROJECT:-leaguefun}-admin-1"; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = "true" ]; then
      # MSYS_NO_PATHCONV / MSYS2_ARG_CONV_EXCL: Git Bash rewrites arguments that
      # look like absolute POSIX paths, so -w /workspace arrives as a Windows path
      # and docker rejects it with "Cwd must be an absolute path". Both variables
      # are inert on macOS and Linux.
      MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' \
        exec docker exec -e LF_TOTP_NESTED=1 -w /workspace "$c" dev/totp.sh "$@"
    fi
  done
  echo "dev/totp.sh: no python3 here and no running stack to borrow one from." >&2
  echo "Start it with ./dev/up.sh, or run this in the toolbox:" >&2
  echo "  docker compose -f dev/compose.yaml run --rm tools dev/totp.sh" >&2
  exit 1
fi

if [ ! -f "$SECRET_FILE" ]; then
  echo "No local admin TOTP secret found at dev/.state/admin-totp-secret.txt." >&2
  echo "The stack writes it on every boot (the adminseed service enrols 2FA)." >&2
  echo "Boot it with ./dev/up.sh." >&2
  exit 1
fi

exec python3 "$ROOT/dev/totp.py" "$(cat "$SECRET_FILE")" "$@"
