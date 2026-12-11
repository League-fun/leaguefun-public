#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p target deployments
# Create the file in its own open first. Docker Desktop on macOS (virtiofs,
# measured on 4.97) does not enforce flock on a descriptor whose open created
# the file.
: >>deployments/local-deploy.lock
exec 9>>deployments/local-deploy.lock
if ! flock -n 9; then
  echo "another local Solana deployment owns the local deployment lock" >&2
  exit 1
fi

exec node scripts/deploy-local.ts
