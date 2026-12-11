#!/usr/bin/env bash
# The BROWSER end-to-end suite, run the way a signoff must run it: in a real
# browser, at a desk and on a phone, against a stack this script brought up.
#
#   ./dev/e2e-web.sh              purge, boot, run, tear down
#   ./dev/e2e-web.sh --keep       same, but leave the stack up afterwards
#   ./dev/e2e-web.sh --dirty      run against the stack that is already up
#
# THE SIGNOFF RUNS dev/e2e-all.sh INSTEAD: this suite first, then
# the API suite, on ONE boot. This script is for running the browser suite on
# its own. The lock, the boot and the teardown are dev/lib/e2e-stack.sh, shared
# by all three scripts, so they cannot drift from each other.
#
# WHY THIS EXISTS ALONGSIDE dev/e2e.sh
#
#   dev/e2e.sh drives the Go API over HTTP: the whole money path, create → join
#   → snapshot → matchmake → resolve → distribute → claim. It is the reason a
#   signoff means something. It also cannot see a single pixel.
#
#   The bug it could not have caught, and did not: `JoinConfirmModal` rendered
#   correctly, was accessible, was covered by unit tests — and could not be
#   clicked, because a glass ancestor had captured its `position: fixed` layer
#   and the card's `overflow: hidden` clipped "Pay and Confirm" off the screen.
#   The API was perfect throughout. jsdom has no layout, so the unit tests were
#   perfect throughout too. The owner found it by opening the app.
#
#   So this is the gate that opens the app, in Chromium at two viewports. What
#   belongs here is a RULE the whole app has to keep — not a fact about one
#   screen. `apps/web/tests/e2e` is the source of truth for what that covers
#   today; no count lives in this comment on purpose (it drifted stale here
#   before — see `dev/coverage-report.py` for the same lesson learned once
#   already).
#
# WHY IT BOOTS ITS OWN STACK, AND WHY THE SIGNOFF NO LONGER DOES
#
#   The seeded leagues are the fixture: dev/up.sh mints "Local League" (5 USDC)
#   and "Free Local" (sponsored) with a 30-minute enrollment window, and this
#   suite needs one of them joinable. The API suite deliberately drives those
#   same leagues through their whole lifecycle, so running AFTER it on its
#   stack would mean asserting usability against leagues that have been played
#   out. That is a fixture that changes under you, which is the one thing a
#   gate must not have.
#
#   Running BEFORE the API suite on the same boot has no such problem: this
#   suite browses, signs in and opens dialogs, and writes nothing the API suite
#   can observe (its playwright.config.ts says so, and is why it runs fully
#   parallel). So the signoff boots once and runs this suite first —
#   dev/e2e-all.sh. A second boot costs 43s of a 114s job.
#
# --dirty exists for iterating on a single test. Never use it to sign off: the
# leagues it finds are whatever the last thing to touch the stack left behind.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

LF_E2E_KEEP=0
DIRTY=0
for a in "$@"; do
  case "$a" in
    --keep)  LF_E2E_KEEP=1 ;;
    --dirty) DIRTY=1 ;;
    *) echo "usage: dev/e2e-web.sh [--keep] [--dirty]" >&2; exit 2 ;;
  esac
done

LF_E2E_TAG=e2e-web
# shellcheck source=dev/lib/container.sh
. "$ROOT/dev/lib/container.sh"
# shellcheck source=dev/lib/e2e-stack.sh
. "$ROOT/dev/lib/e2e-stack.sh"
# shellcheck source=dev/lib/e2e-web.sh
. "$ROOT/dev/lib/e2e-web.sh"

# The lock, BEFORE the trap. See dev/lib/e2e-stack.sh for why the order matters.
lf_e2e_lock
trap lf_e2e_teardown EXIT

# compose resolves a relative bind source on the CLIENT but hands it to the
# DAEMON as a host path, so a container must pass the real one or every service
# comes up with an empty repo.
lf_export_repo_root \
  || lf_e2e_die "could not read this container's /workspace mount source — is the docker socket mounted?"
lf_e2e_export_urls

if [ "$DIRTY" = 1 ]; then
  lf_e2e_dirty
else
  lf_e2e_boot
fi

rc=0
lf_e2e_web_run || rc=$?
exit "$rc"
