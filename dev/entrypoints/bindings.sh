#!/usr/bin/env bash
# One-shot: abigen bindings. dev/up.sh section 0, unchanged in substance.
#
# pkg/gateway/{gateway,erc20}.go are abigen output and gitignored, so a fresh
# clone has none and `go run ./api` fails to compile with "undefined: Gateway".
# abigen is baked into the image at the version up.sh pinned, so unlike up.sh
# this never installs anything at boot.
set -euo pipefail
ROOT=/workspace
log() { printf '\033[1;32m[bindings]\033[0m %s\n' "$*"; }

# shellcheck source=dev/lib/bindings.sh
. "$ROOT/dev/lib/bindings.sh"
log "checking contract bindings"
lf_bindings_ensure "$ROOT/apps/api/pkg/gateway"
log "done"
