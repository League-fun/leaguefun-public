#!/usr/bin/env bash
# One-shot: seat five synthetic players so the stack boots PLAYABLE.
#
# THE REQUIREMENT (binding): "when you run dev/up.sh there is
# always one league ACTIVE with 3 participants and one UPCOMING with 2
# participants, so I can be the third."
#
# The work itself is apps/api/tests/src/playseed.ts — see that file's header for
# why a participant has to be a real join rather than an INSERT, and why the
# merge gate deliberately does not run this. THIS file is only the plumbing: it
# is where the boot decides whether to seed, and it tells the deno driver how to
# reach the stack from INSIDE the adminseed container.
#
# That container shares the api's network namespace (dev/compose.yaml), so
# 127.0.0.1 is the api and nothing else is. The scheduler's dev API and anvil
# are reached by SERVICE NAME — the namespace is api's, which is on the compose
# network, so DNS still resolves. Without these three overrides the driver's
# defaults (127.0.0.1:8081, 127.0.0.1:8545) point at ports that are not there
# and every call fails with ECONNREFUSED.
#
# FATAL BY DESIGN, like every other step in adminseed.sh. A stack whose lobby is
# empty has not booted, per the requirement above. The escape hatch is a switch
# with a name — LF_DEV_SEED_PLAY=0 — not a silent `|| true`, and the failure
# message says so.
set -euo pipefail
ROOT=/workspace
API_PORT="${API_PORT:-8080}"

log() { printf '\033[1;32m[playseed]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[playseed] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# 0 skips the whole step. dev/e2e.sh and dev/e2e-web.sh both set it: their
# fixture IS the untouched seeded pair, and this seed moves one of those leagues
# out of enrollment on purpose. (playseed.ts's header has the full argument.)
if [ "${LF_DEV_SEED_PLAY:-1}" = "0" ]; then
  log "LF_DEV_SEED_PLAY=0 — skipping the playable seed (the leagues stay empty)"
  exit 0
fi

command -v deno >/dev/null || die "deno is not on PATH in this image — it runs the seed driver"

# The scheduler dev API answers the snapshot + matchmake calls that give the
# active league a played round; anvil is where the five joins are actually paid.
export LF_E2E_API_URL="http://127.0.0.1:${API_PORT}"
export LF_E2E_SCHED_URL="http://scheduler:8081"
export LF_E2E_RPC_URL="http://chain:8545"
# The driver's psql goes through `docker exec <container>` (src/db.ts), and
# its default is the main clone's container. The name is per stack project
# (dev/compose.yaml); dev/lib/e2e-stack.sh derives it the same way for the
# gate, and dev/stack-isolation-test.sh holds the two lines together.
export LF_E2E_DB_CONTAINER="${LF_E2E_DB_CONTAINER:-${LF_STACK_PROJECT:-leaguefun}-dev-db}"

cd "$ROOT/apps/api/tests"
deno run -A src/playseed.ts \
  || die "the playable seed failed (see above). Boot without it: LF_DEV_SEED_PLAY=0 ./dev/up.sh"
