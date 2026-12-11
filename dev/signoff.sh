#!/usr/bin/env bash
# The signoff: verify on this machine, then attest on GitHub.
#
#   ./dev/signoff.sh          on the host (waits for a quiet machine first)
#
# THE RULE: nothing merges without a signoff. A pull request opens
# ready for review before it (docs/DECISIONS.md, 2026-11-03). This script is how a
# signoff is produced — it is not a formality you can perform separately from
# running the tests, because running them IS the signoff.
#
# What it does, in order:
#   1. dev/ci-local.sh — the six CI jobs PLUS the API end-to-end suite PLUS the
#                        browser suite (desktop + mobile) PLUS the dual-chain
#                        suite, on one boot (dev/e2e-all.sh), in three lanes at once.
#   2. `gh signoff`     — the overall green status on the current commit.
#   3. `gh signoff e2e` — a partial status for the end-to-end suites.
#   4. the coverage table, written into this branch's pull request body.
#
# The browser suite joined the gate in the PR that fixed the join modal, and it
# is the reason `signoff/e2e` now attests something the API suite never could:
# that the app is USABLE. That bug shipped with a green signoff, a green
# `pnpm check` and 181 passing API tests, because every one of them can pass
# while the button that starts the money path is physically unclickable.
#
# Step 4 is how the coverage rule holds without anybody remembering it (every
# PR body carries current coverage numbers). It is deliberately
# hung off THIS script rather than made a separate habit: a PR is not ready for
# review without a signoff, so a signoff that writes the table means every
# review-ready PR has one, measured on the commit being reviewed.
#
# Why e2e gets its own status: **no PR-triggered CI runs it.** A workflow that
# can exist — .github/workflows/e2e.yml boots the whole stack on a runner — but
# it is workflow_dispatch only, deliberately not wired to
# pull_request, and explicitly not a required check. So on a pull request the
# only evidence the money path was exercised end to end, and now the only
# evidence it can be REACHED, is the one produced here; `signoff/e2e` is where
# both are recorded. That is what makes a signoff mean more than "the unit
# tests passed".
#
# There is deliberately no skip flag. `dev/ci-local.sh fast` exists for iterating;
# it is not a signoff, and this script will not call it.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh

say()  { printf '\033[1;35m[signoff]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[signoff] %s\033[0m\n' "$*" >&2; exit 1; }

# ON THE HOST: seed, preflight, wait for a quiet machine, then run this script
# again in the tools container. Only the host can read the host load
# (dev/lib/host-gate.sh). The seed comes first because the first `compose run`
# creates the volumes empty. The preflight comes before the wait, so a dirty
# tree fails in seconds and not after a long wait.
if [ "$LF_IN_CONTAINER" = 0 ]; then
  # shellcheck source=dev/lib/host-gate.sh
  . dev/lib/host-gate.sh
  lf_export_git_common_dir || fail "cannot find this checkout's git directory"
  docker info >/dev/null 2>&1 || fail "the docker daemon is not running. Start Docker Desktop."
  if [ -z "${GH_TOKEN:-}" ] && command -v gh >/dev/null 2>&1; then
    GH_TOKEN="$(gh auth token 2>/dev/null || true)"
  fi
  export GH_TOKEN="${GH_TOKEN:-}"
  run_tools() {
    docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm \
      -e GH_TOKEN -e LF_STACK_IMAGE_TAG tools "$@"
  }
  lf_seed_stack_caches
  run_tools dev/signoff.sh --preflight-only || fail "preflight failed (above). NOT running the gate."
  lf_wait_for_quiet_host || fail "the host is too busy for a gate (above)."
  run_tools dev/signoff.sh
  exit $?
fi

# EVERYTHING KNOWABLE IN A SECOND, FIRST. Three of these answer questions
# `gh signoff` only asks after ci-local.sh has run, so without them the entire
# gate is paid for before the refusal arrives; the rest are the gate's own. One
# block, one round trip, every failure reported — see dev/lib/container.sh.
# shellcheck disable=SC2086  # the gate set is a word list on purpose
lf_preflight gh pushed clean $LF_PREFLIGHT_GATE \
  || fail "preflight failed (above) — NOT running the gate."
[ "${1:-}" = --preflight-only ] && exit 0

# The gates diff against main, or against prod for a PR into prod, so a release
# PR is measured against prod rather than against itself (issue #415). A stack
# branch is never the base: a lower branch with no open PR would narrow the
# diff, and the merge base with main already holds every lower change.
base_ref="$(gh pr view --json baseRefName --jq .baseRefName 2>/dev/null || true)"
case "$base_ref" in prod) ;; *) base_ref=main ;; esac
export CI_LOCAL_BASE_REF="$base_ref"
say "verifying $(git rev-parse --short HEAD) on this machine, against origin/$CI_LOCAL_BASE_REF"
./dev/ci-local.sh || fail "verification failed — NOT signing off. Fix the failures above and run this again."

# gh-signoff shells out to `git config user.name` and fails with
# "failed to get git user name" without one. A container has no global git
# identity — the host's ~/.gitconfig is not mounted, and its path differs per
# OS — so take the identity from the COMMIT BEING SIGNED OFF. That is the right
# person by construction, and it needs nothing from the host. Ephemeral: it
# writes to the container's own ~/.gitconfig, never the repo's.
if ! git config user.name >/dev/null 2>&1; then
  git config --global user.name "$(git log -1 --format=%an)"
  git config --global user.email "$(git log -1 --format=%ae)"
  say "git identity taken from HEAD: $(git config user.name) <$(git config user.email)>"
fi

say "green — attesting on GitHub"
gh signoff
gh signoff e2e

# The numbers ci-local.sh just measured, spliced between the markers in the PR
# body. Never fatal: the verification passed and the statuses are already
# posted, so a body that could not be edited is a reporting problem rather than
# a reason to call a green run failed. It also prints the block for a branch
# with no PR yet, ready for `gh pr create --body-file`.
say "writing coverage into the pull request body"
./dev/coverage-report.py --write-pr || say "coverage report failed — the signoff itself stands"

say "done:"
gh signoff status
