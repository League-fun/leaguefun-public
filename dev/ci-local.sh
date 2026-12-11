#!/usr/bin/env bash
# The full local signoff, runnable on this machine.
#
# Owner's rule (2026-08-18): GitHub Actions runs on pushes to main only, to
# save CI minutes. Everything else is verified HERE, plus the end-to-end suite,
# which CI does not run at all.
#
# WHICH CI JOBS THIS MIRRORS. .github/workflows/ci.yml has six, and the count
# belongs here rather than in prose that ages: this script long claimed "all
# six" while running four, so a Gateway coverage regression could take a green
# signoff and break main.
#
#   secrets                    ✓ gitleaks
#   check                      ✓ pnpm check + golangci-lint + govulncheck + cargo-audit
#   storage-layout             ✓ both layout checks + the gas diff
#   contracts-coverage         ✓ via `pnpm test:cov` (packages/contracts)
#   schema-drift               ✓ throwaway postgres, both directions
#   contracts-static-analysis  ✓ slither + solhint
#
# So: green here means the push to main will be green — with THREE caveats this
# script cannot close.
#
# First, the Solana toolchain. CI runs the release binaries on its bare runner.
# On an arm64 host this image compiles Anchor and Agave from the pinned commits:
# the versions match and the image build checks them, but the binaries and the
# architecture do not. An Agave behaviour can therefore differ here: the
# validator's io_uring assert showed in this container and in no other.
#
# Second, ambient state. It runs on a developer's machine, so a test that reads
# ambient state from that machine passes here and fails on a clean runner.
# Measured 2026-08-20: four tests in apps/web/src/host/devSession.test.ts
# asserted on fetch calls that never happened, because the function under test
# returns early without dev/.state/dev-login.json — a file every dev box has
# and no runner does. They were green here, and red on main.
#
# The fix is in the test (mock the seam, never read the developer's disk), not
# here: hiding dev/.state for the duration of `pnpm check` would catch this
# class, but a rename that outlives an interrupted run breaks the next boot.
# Unit tests must be hermetic; this comment exists so the next person reading
# "green here means green on main" knows exactly where it stops being true.
#
# Third, the workflow itself. CI runs `check` in three shards, each with its
# own `if:` guards and toolchain installs. This script runs one unsharded
# `pnpm check` with every toolchain present, and it does not read ci.yml. So a
# shard that misses a toolchain or a cache path passes here and fails on main.
# A workflow_dispatch run on the branch is the only test of that.
#
#   ./dev/ci-local.sh          the CI jobs above + the three e2e suites
#   ./dev/ci-local.sh fast     skip the docker/history jobs and the three e2e
#                              suites (schema drift, full-history gitleaks, e2e,
#                              e2e-web, e2e-chains)
#
# The pre-push hook runs `pnpm check` (the fast core). Run THIS before
# opening a PR, and before any push that touched Go models, migrations,
# contracts storage, workflows, or anything a fixture could trip.
#
# On e2e: CI cannot run it (it needs anvil + postgres + api + scheduler all
# booted), so this script is the ONLY gate that exercises the money path
# end to end against a real chain and a real database. Measured: 62s boot +
# 55s suite, serial. It runs on the same boot as the browser suite
# (dev/e2e-all.sh) and in parallel with everything above, so on a machine with
# the CPUs for it the e2e cost is hidden behind `pnpm check` rather than added
# to it. `fast` still exists for the times you genuinely only need the static
# checks.
#
# On e2e-web: the same argument, for the half of the product the API suite
# cannot see. It drives the web app in Chromium at two viewports. Measured
# inside the container: 43s of boot and 71s of tests.
# Chromium is baked into dev/Dockerfile at the version apps/web/package.json
# pins, so a verification run installs nothing.
#
# ---- LANES ------------------------------------------------------------------
#
# Run serially, a code-change signoff measures ~13.5 minutes, most of it on
# one or two of ten CPUs: solc is single-threaded, the deno suite waits on
# HTTP, and the stack boots twice. The steps fall into three chains that share
# almost nothing, so they run as three LANES at once:
#
#   core   abigen → forge build → pnpm build → pnpm check → knip → coverage →
#          layout → slither → solhint → gas diff. Everything turbo drives, plus
#          everything that reads packages/contracts/out — those stay SERIAL in
#          one lane because they share forge's cache and out/ (slither
#          rewrites it), and two forges on one cache file is a corrupted cache.
#   go     cargo-audit → golangci-lint → govulncheck → advisories → gitleaks → schema drift.
#          Its own binaries, its own throwaway postgres; only the Go build
#          cache is shared with core, and that is designed for concurrent use.
#          Capability rehearsal owns an ephemeral Anvil and separate temporary
#          Foundry output/cache; it never attaches to the application validator.
#   e2e    one boot, the browser, API and dual-chain suites (dev/e2e-all.sh),
#          each behind its own change gate. It
#          starts once core is past its build and vitest passes (`core.quiet`)
#          and overlaps with the rest of core and with go; it boots into the
#          same docker volumes core is compiling in — which is why
#          dev/entrypoints/deploy.sh compiles into its own corner of the forge
#          volumes and a gate boot skips `pnpm install`.
#
# The core lane runs in the foreground, so what you watch is what you watched
# before; the other two run behind it and print their transcripts, in full,
# when core is done. A one-line notice marks each of their step transitions in
# the meantime, so a lane that failed early is visible early.
#
# ON A SMALL MACHINE THE LANES RUN ONE AFTER ANOTHER. Parallel lanes
# oversubscribe the CPUs by design (a Go race build, four jsdom workers, four
# Chromium contexts and solc at once), and the browser suite is the one gate
# that reports a starved machine as a test failure (apps/web/playwright.config.ts
# says how it was measured). Under 6 CPUs, or under 16GiB of VM memory, the
# win is small and the flake risk real, so `auto` picks serial there. LF_CI_LOCAL_LANES=serial|parallel
# overrides either way — serial is also how you get one readable transcript
# when something in a background lane needs reading in order.
#
# Docker stays the only dependency: nothing here runs anywhere but inside the
# tools container, and the CPU count it reads is the docker VM's.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh

MODE="${1:-full}"
FAIL=0

# ---- what changed, and therefore what has to run --------------------------
#
# Steps here re-prove things a diff cannot have touched: a markdown-only PR
# was paying six minutes for the e2e suite, plus golangci-lint, govulncheck,
# both storage-layout checks and a docker schema-drift job. That is the cost
# of the gate being all-or-nothing, and it is what pushes people toward
# `fast` — which skips the jobs that matter most.
#
# Nine gates, and the list is exhaustive so this comment cannot quietly overclaim
# (it did once, naming steps that were still unconditional — Copilot review):
#
#   COVERAGE  coverage thresholds            TS_PATHS + GO_PATHS + SOL_PATHS
#   STATIC    slither + solhint              SOL_PATHS
#   GOLINT    golangci-lint                  GO_PATHS
#   VULN      govulncheck + advisories       GO_PATHS + DEPS_PATHS
#   LAYOUT    both storage-layout checks     SOL_PATHS
#   SCHEMA    schema drift + idempotency     GO_PATHS
#   E2E       the API end-to-end suite       anything that is not documentation
#   E2E_WEB   the browser end-to-end suite   WEB_PATHS
#   E2E_CHAINS the dual-chain suite          CHAIN_PATHS (anything but docs and the UI-only packages)
#
# Everything else — the preflight, abigen, forge build, the production build,
# pnpm check, knip, gitleaks, the postgres-readiness guard, the
# container-removal check, the git-wrapper table, the pin assertions, the gas
# diff — runs unconditionally, because each is either cheap or is the thing that
# catches a change nobody predicted.
#
# So each expensive step now asks whether its own inputs moved. Two rules keep
# this from becoming a way to skip the gate:
#
#   1. FAIL OPEN, NEVER CLOSED. If the base cannot be resolved — no
#      origin/<base>, a shallow clone, an unrelated history, or HEAD already
#      inside the base — every gate returns "changed" and the full suite runs.
#      A step is never skipped because we could not tell.
#   2. Every gate can be forced or skipped by name (CI_LOCAL_FORCE_<X>=1 /
#      CI_LOCAL_SKIP_<X>=1), and a skip is a SKIP, not an acceptance. Never
#      sign off on a skip when the surface actually changed.
#
# The base is main, or prod for a PR into prod: dev/signoff.sh sets
# CI_LOCAL_BASE_REF, so a release PR diffs against prod (issue #415).
# `git diff --name-only BASE...HEAD` — three dots, so it is the merge base
# rather than whatever the branch happens to be right now.
GATE_BASE_REF="${CI_LOCAL_BASE_REF:-main}"
# shellcheck source=dev/lib/gate-base.sh
. dev/lib/gate-base.sh
BASE="$(lf_gate_base "$GATE_BASE_REF")"
if [ -z "$BASE" ]; then
  printf '\033[33m[ci-local] no merge base with origin/%s that shows a change — running every step.\033[0m\n' "$GATE_BASE_REF"
fi

changed() { lf_gate_changed "$BASE" "$@"; } # patterns... -> 0 when any matching path differs from the base

# gate NAME "human reason" patterns...
# Returns 0 when the step should run. Prints why when it is skipped.
gate() {
  local name="$1"; shift
  local reason="$1"; shift
  local force="CI_LOCAL_FORCE_${name}"
  local skip="CI_LOCAL_SKIP_${name}"
  if [ -n "${!force:-}" ]; then return 0; fi
  if [ -n "${!skip:-}" ]; then
    printf '\033[33m[skip]\033[0m %s (%s=1)\n' "$reason" "$skip"; return 1
  fi
  if changed "$@"; then return 0; fi
  printf '\033[33m[skip]\033[0m %s — nothing under its inputs changed vs origin/%s (force with %s=1)\n' "$reason" "$GATE_BASE_REF" "$force"
  return 1
}

# The input sets, named once so a step and its gate cannot drift apart.
# shellcheck source=dev/lib/gate-paths.sh
. dev/lib/gate-paths.sh

# ---- the lane machinery -----------------------------------------------------
#
# Every verdict lands in one results file, whichever lane produced it, so the
# summary at the end is the union and the exit status cannot miss a lane. A
# lane's current step is written to a file the main process watches, which is
# how a background lane's progress reaches the transcript before its log does.
LANES_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lf-ci-local.XXXXXX")"
LANE_RESULTS="$LANES_DIR/results"
: > "$LANE_RESULTS"
# The foreground lane writes only to stdout, and the watchdog can see a file
# only. Fds 3 and 4 keep the originals for the cleanup to restore.
exec 3>&1 4>&2
exec > >(tee -a "$LANES_DIR/main.log") 2>&1
TEE_PID=$!
# shellcheck source=dev/lib/proc.sh
. dev/lib/proc.sh
# On ANY exit — a set -e death, a Ctrl-C — the background lanes and the watcher
# must not outlive the script: a lane in the middle of booting the stack would
# otherwise keep going under nobody's supervision, holding the e2e lock.
#
# TERM FIRST, AND THEN PATIENCE. A lane that is told to stop runs its own EXIT
# traps — dev/e2e-all.sh tears the stack down and releases the lock as its
# last act, the schema-drift step removes its throwaway postgres — and those
# take longer than lf_kill_tree's two-second grace. A SIGKILL inside that
# window leaves a half-torn stack behind a lock nobody holds. So: TERM the
# whole tree, wait up to a minute for it to finish
# unwinding, and only then reach for KILL. The throwaway postgres is also
# removed by name, in case the KILL was needed after all.
WATCH_PID=""
WATCHDOG_PID=""
lanes_cleanup() {
  # A cleanup handler finishes what it started. Under `set -e` a failing
  # command here would END the handler — and, being the last thing the script
  # runs, would turn a green gate into exit 1: the watcher is already reaped
  # by the time this runs, `kill` on it fails, and as the command after the
  # final `&&` that failure is NOT exempt from errexit. Measured: a signoff
  # that printed ALL GREEN and then refused to attest.
  set +e
  local f pid pids
  [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null
  [ -n "$WATCHDOG_PID" ] && lf_kill_tree "$WATCHDOG_PID"
  pids=""
  for f in "$LANES_DIR"/*.pid; do
    [ -f "$f" ] || continue
    pid="$(cat "$f")"
    kill -0 "$pid" 2>/dev/null || continue
    pids="$pids $(lf_proc_tree "$pid")"
  done
  if [ -n "$pids" ]; then
    printf '\033[33m[ci-local] stopping the background lanes (waiting for their teardowns)\033[0m\n'
    # shellcheck disable=SC2086 # a list of pids
    lf_stop_pids 60 $pids
  fi
  # The schema-drift throwaway, by the same name lane_go gives it.
  if [ -f /.dockerenv ]; then lf_docker_rm "pg-ci-local-$(hostname)"; else lf_docker_rm "pg-ci-local-$$"; fi
  # Let tee drain. Bounded: an orphan that inherited the pipe keeps it open.
  exec 1>&3 2>&4
  for _ in $(seq 1 50); do kill -0 "$TEE_PID" 2>/dev/null || break; sleep 0.1; done
  rm -rf "$LANES_DIR"
}
trap lanes_cleanup EXIT

# A stuck step fails within minutes instead of at its own timeout.
# shellcheck source=dev/lib/watchdog.sh
. dev/lib/watchdog.sh
lf_watchdog "$$" "$LANE_RESULTS" "$TEE_PID" &
WATCHDOG_PID=$!

# A verdict's time runs from its step or from the verdict before it, whichever
# is later, so a step with several verdicts does not count its time twice.
step() {
  printf '\n\033[1m== %s ==\033[0m\n' "$1"
  [ -n "${LF_LANE_STEP_FILE:-}" ] && printf '%s\n' "$1" > "$LF_LANE_STEP_FILE"
  LF_STEP_T0=$SECONDS
  return 0
}

verdict() { # name, exit code
  local secs=$((SECONDS - ${LF_STEP_T0:-$SECONDS}))
  LF_STEP_T0=$SECONDS
  if [ "$2" -eq 0 ]; then
    printf '\033[32m[PASS]\033[0m %s (%ss)\n' "$1" "$secs"
    printf 'PASS\t%s\t%s\n' "$1" "$secs" >> "$LANE_RESULTS"
  else
    printf '\033[31m[FAIL]\033[0m %s (%ss)\n' "$1" "$secs"
    printf 'FAIL\t%s\t%s\n' "$1" "$secs" >> "$LANE_RESULTS"
    FAIL=1
  fi
}

# ---- advisories reviewed and accepted -------------------------------------
#
# Every id here has been traced, and each carries the condition that REMOVES
# it. The gate diffs against this list in both directions: an advisory that is
# found and NOT listed fails the run, and a listed id that no longer appears is
# reported as stale so the list cannot silently outlive its reason.
#
# Adding an id here is a reviewed-PR change with the same weight as moving a
# coverage threshold. It is never the answer to a finding that could be fixed
# by a bump or an override — those are cheaper and actually remove the risk.
accepted_advisories() {
  # GHSA-mrhx-c7xc-m3w5 — zod < 4.6.6 can exhaust memory while it validates
  # an oversized array, set or map that carries a size constraint.
  #
  # THERE IS NO 3.x FIX. The only patched release is 4.6.6. The zod 4 copy
  # moved to 4.6.7. The zod 3 copies (3.25.76, 3.22.4) stay, because the
  # apps/web wallet SDKs require zod ^3: @farcaster/quick-auth (^3.25.1, still
  # so in its latest 0.0.8), @reown/appkit-wallet, abitype under viem, and,
  # through Privy and Base Account, @coinbase/cdp-sdk. An override to zod 4
  # gives each of them an incompatible major. Privy's x402 packages use zod 4.
  #
  # THE EXPOSURE IS ONE BROWSER TAB. No first-party code imports zod or any of
  # those packages, and the Go API cannot load them. quick-auth validates its
  # own JWT and SIWF responses, with no size-constrained collection.
  #
  # Accepted 2026-10-25.
  # REMOVE WHEN: `pnpm audit` resolves no zod < 4.6.6, because each zod 3
  # consumer moves to zod 4.
  echo 'GHSA-mrhx-c7xc-m3w5'

  # GHSA-wx4j-mvgx-mqwp — satori < 0.33.5 does not escape some values when it
  # writes SVG, so a crafted value can become SVG markup.
  #
  # THE FIX DOES NOT RUN ON CLOUDFLARE PAGES. Every release from 0.33 on loads
  # harfbuzzjs. Measured 2026-10-29 with `wrangler pages dev`: on 0.33.5 and
  # on 0.63.2, every `/og/league/<id>/card.png` returns 500 ("Cannot read
  # properties of undefined (reading 'href')"), with and without
  # nodejs_compat. On 0.32.0 the same probe returns a PNG. See "The images are
  # rendered at the edge" in apps/web/CLAUDE.md.
  #
  # PLAYER TEXT DOES NOT REACH THE FIXED CODE. The fix (vercel/satori#814)
  # escapes attribute values: style values, inline `<svg>` node attributes
  # and image sources. edge/leagueImage.ts passes the league name only as a
  # text child. Every style value comes from tokens or a number. satori embeds
  # text as glyph paths, so the name is never XML text. The SVG goes only to
  # resvg in the same isolate and never leaves it.
  #
  # Accepted 2026-10-29.
  # REMOVE WHEN: a satori release at or above 0.33.5 renders a PNG under
  # `wrangler pages dev`, and apps/web moves to it.
  echo 'GHSA-wx4j-mvgx-mqwp'
}

# --- preflight --------------------------------------------------------------
# First, and all of it at once: these are the questions answerable in a second
# whose answers otherwise arrive nine minutes in, as whichever command happened
# to hit ENOSPC or as a service that cannot run git. lf_preflight runs every
# check rather than stopping at the first, so one round trip reports everything
# that is wrong. See dev/lib/container.sh for what each one measures.
#
# This script runs INSIDE the tools container, which is what makes `df /` the VM
# overlay — the filesystem that actually fills — rather than the Mac.
rc=0
# shellcheck disable=SC2086  # the gate set is a word list on purpose
lf_preflight $LF_PREFLIGHT_GATE || rc=$?
verdict "preflight" $rc
[ "$rc" = 0 ] || exit 1

# --- regression guard: postgres readiness (dev/up.sh's wait loop) -----------
# There is no test harness for the dev/ shell scripts, so this is the cheapest
# thing that would have caught the bug it guards. dev/up.sh waited for its
# postgres container with `pg_isready`, which reports a server ready while the
# image's init phase is still running and POSTGRES_DB does not exist yet. The
# boot then died on its first real query with
# `FATAL: database "root" does not exist`, intermittently, depending on whether
# a probe happened to land inside a sub-second window.
#
# Reproducing that behaviorally means racing a container's init phase on
# purpose: slow, flaky, and it would catch exactly this one mistake. Asserting
# the probe is a real query costs nothing and runs on every signoff.
# Executable lines only, and never this file: both scripts NAME the probe in
# prose to explain why it is wrong, and a guard that cannot survive its own
# rationale gets deleted rather than fixed.

step "postgres readiness probes are real queries"
rc=0
OFFENDERS="$(
  for f in dev/*.sh; do
    [ "$f" = "dev/ci-local.sh" ] && continue
    awk '!/^[ \t]*#/ && /pg_isready/ { print FILENAME ":" FNR ": " $0 }' "$f"
  done
)"
if [ -n "$OFFENDERS" ]; then
  printf '%s\n' "$OFFENDERS" >&2
  echo "^ this probe reports a server ready while its init phase is still running and" >&2
  echo "  POSTGRES_DB does not exist, so the next query dies under set -e." >&2
  echo "  Wait with a real query instead:  psql -U root -d root -tAc 'SELECT 1'" >&2
  rc=1
fi
verdict "postgres readiness probe" $rc

# --- regression check: container removal goes through one function -----------
# Anonymous volumes are kept by a removal that does not ask for them, and `--rm`
# cannot clean up after a teardown that removes the container first. Rather than
# scan for the mistake, dev/lib/container.sh owns the operation; this asserts
# nothing bypasses it. See lf_docker_rm for what a scan had to get right and did
# not.
step "container removal goes through lf_docker_rm"
rc=0
lf_assert_no_direct_docker_rm || rc=$?
verdict "container removal" $rc

# --- regression: the container git wrapper resolves the right repository ----
# /usr/local/bin/git shadows git for every process in this image, and it decides
# by parsing git's global option grammar. That grammar is not frozen, two of its
# bugs were found by running the stack rather than by reading it, and a wrong
# answer breaks gh, pnpm, gitleaks and go at once. The table asserts the argv
# every shape produces, and that the installed copy is the source it just proved.
# --strict: off-container it skips the rows that need a real /workspace, and here
# the container is guaranteed, so a skip is a failure.
step "container git wrapper"
rc=0
./dev/git-wrapper-test.sh --strict || rc=$?
verdict "git wrapper" $rc

# --- regression: the e2e stack lock waits, refuses and recovers as documented -
# dev/lib/e2e-stack.sh is what keeps two suites from destroying each other's
# stack, and it is also what lets a second signoff QUEUE behind
# a first instead of failing. Both behaviours are asserted against a fake live
# owner and a fake dead one, in about a second, with no docker.
step "e2e stack lock"
rc=0
./dev/e2e-lock-test.sh || rc=$?
verdict "e2e lock" $rc

# --- regression: the change gates diff against the PR's base, fail open ------
# A release PR's head is the tip of main, so a diff against main skipped both
# e2e suites while the PR changed everything prod runs (issue #415).
step "gate base"
rc=0
./dev/gate-base-test.sh || rc=$?
verdict "gate base" $rc

# --- regression: the API tunnel's four places agree --------------------------
# The workflow ships the token, lf-deploy installs it, and two compose files run
# cloudflared with it. A drift in any one of them deploys a tunnel that never
# connects, and the API keeps answering on port 80, so nothing else fails.
step "API tunnel wiring"
rc=0
./dev/tunnel-wiring-test.sh || rc=$?
verdict "API tunnel wiring" $rc

# --- regression: a deploy fails when the zone leaves Full (strict) -----------
# The owner sets the zone SSL mode by hand. Under Flexible, the edge reaches a
# new origin over plain HTTP, and nothing else fails.
step "zone SSL mode"
rc=0
./dev/zone-ssl-test.sh || rc=$?
verdict "zone SSL mode" $rc

# --- regression: an accepted Rust advisory outlives its reason unnoticed -----
# The Rust gate ignores each accepted id, so nothing said when one went stale
# or when its fix became takeable.
step "Rust advisory report"
rc=0
./dev/rust-advisories-test.sh || rc=$?
verdict "Rust advisory report" $rc

# --- regression: a failed backup dump retries in minutes, not hours ----------
# After a host reboot the db-backup sidecar starts beside a db that is still
# starting, and the next try came a whole interval later (6h on the boxes).
step "backup retry"
rc=0
./dev/backup-loop-test.sh || rc=$?
verdict "backup retry" $rc

# --- regression: the e2e gates skip a suite only for paths it cannot see -----
step "gate paths"
rc=0
./dev/gate-paths-test.sh || rc=$?
verdict "gate paths" $rc

# --- regression: the e2e boot watcher aborts on `] ERROR:`, except one line --
# The matcher stays broad — a boot script's own error AND an unrelated
# Postgres error both abort the boot. It excludes exactly one known-benign
# Postgres line (issue #291), not the whole class of Postgres errors.
step "e2e boot watcher"
rc=0
./dev/boot-watch-test.sh || rc=$?
verdict "boot watcher" $rc

# A false verdict kills a healthy signoff; a missed one waits out a timeout.
step "signoff watchdog"
rc=0
./dev/watchdog-test.sh || rc=$?
verdict "watchdog" $rc

# A guard that never waits starts a gate on a busy host; a wrong seed shares
# deploy keypairs across stacks.
step "host load guard and cache seed"
rc=0
./dev/host-gate-test.sh || rc=$?
verdict "host gate" $rc

# The pre-push hook skips `go generate` on this stamp; a wrong skip compiles
# the API against stale bindings.
step "bindings stamp"
rc=0
./dev/bindings-test.sh || rc=$?
verdict "bindings stamp" $rc

# A wrong hit deploys a Solana program built from other sources.
step "solana prebuilt handoff"
rc=0
./dev/solana-prebuilt-test.sh || rc=$?
verdict "solana prebuilt" $rc

# A rejected APK in dist/ can bind the store listing to the wrong key.
step "android release APK"
rc=0
./dev/android-build-apk-test.sh || rc=$?
verdict "android release APK" $rc

# --- regression: one stack per worktree, and the couplings that make it so ---
# The project name, the db container, the per-worktree volumes, the ports that
# exist only in the override file, and the forwarder list that has to name the
# same ports — five things in four files that a human would otherwise have to
# remember together. Asserted through `docker compose config`, in a second.
step "stack isolation (one project per worktree)"
rc=0
./dev/stack-isolation-test.sh || rc=$?
verdict "stack isolation" $rc

# Without it, every signoff downloads all Go modules again.
step "Go under turbo uses the module cache volume"
rc=0
./dev/go-env-turbo-test.sh || rc=$?
verdict "go env under turbo" $rc

# --- the pin assertions, which until now nothing ran ------------------------
# dev/check-pins.sh existed and was referenced only by its own header and
# LOCAL.md, so every pin it checks was documentation rather than a gate. It is
# sub-second and has no --dirty cost, so it runs unconditionally here: a
# toolchain that differs from CI's makes a local signoff mean something CI
# cannot reproduce, which is the whole reason the script was written.
step "toolchain and cross-file pins"
rc=0
./dev/check-pins.sh || rc=$?
verdict "pins" $rc

# --- the Pages deploy trigger matches the files its build reads -------------
# A build input outside push.paths deploys nothing to test, so prod is the
# first environment to run it.
step "deploy-pages trigger paths"
rc=0
./dev/deploy-paths-test.sh || rc=$?
verdict "deploy paths" $rc

# --- lf-deploy keeps each box's database selection --------------------------
# A deploy that ignores the .env selector starts the writers on the old
# database volume (docs/DEPLOY-RUNBOOK.md §15).
step "deploy database guard"
rc=0
./dev/deploy-db-guard-test.sh || rc=$?
verdict "deploy db guard" $rc

# --- the Pages deploy waits for the API deploy ------------------------------
# A new web build in front of the old API is the unsafe order.
step "deploy order (Pages waits for Deploy API)"
rc=0
./dev/deploy-order-test.sh || rc=$?
verdict "deploy order" $rc

# --- deploy guards compare full refs; actions pin a SHA; ports bind 127.0.0.1 -
step "workflow guards"
rc=0
./dev/workflow-guards-test.sh || rc=$?
verdict "workflow guards" $rc

# --- the maintenance switch writes only its own rule, and the page is whole --
step "maintenance switch"
rc=0
./dev/maintenance-test.sh || rc=$?
verdict "maintenance" $rc

# --- the observer key reads and never writes ----------------------------------
step "observer forced command"
rc=0
./dev/lf-observe-test.sh || rc=$?
verdict "lf-observe" $rc

# --- the local contract deploy cannot hang -----------------------------------
# A concurrent broadcast into a loaded anvil can wait for receipts forever.
step "local contract deploy (--slow, bounded)"
rc=0
./dev/deploy-local-test.sh || rc=$?
verdict "deploy local" $rc

# --- regression: teardown must kill GRANDCHILDREN, not just direct children ---
#
# dev/down.sh used `pkill -TERM -P "$pid"`, and the pid it has is the subshell
# up.sh backgrounded, while the server is that subshell's grandchild via
# `go run`. So teardown killed the middle process and left the server bound to
# :8080, where it answered the NEXT boot's health check and served the whole
# e2e suite with the previous boot's JWT key (26 passed / 155 failed, almost
# all "Invalid token", 2026-08-21).
#
# This builds the same three-level shape out of sleeps — background subshell ->
# sh -> sleep — and asserts the leaf is gone. It is deterministic, needs no
# docker and finishes in about a second. Against the old `pkill -P` it fails,
# because the leaf survives; that is the whole point of testing the leaf rather
# than the pid we happen to have written down.
step "teardown kills the whole process tree (orphan guard)"
rc=0
(
  set -uo pipefail
  # shellcheck source=dev/lib/proc.sh
  . dev/lib/proc.sh

  # Two shell optimisations have to be defeated to get the real shape:
  #   - the trailing `:` stops bash exec'ing a lone command in place of the
  #     subshell, which would make $! the middle process, not its parent;
  #   - `sleep & wait` stops sh exec'ing the sleep for the same reason.
  # Without both, the tree is two levels deep and the test passes against the
  # very bug it exists to catch. Verified to produce bash -> sh -> sleep.
  ( sh -c 'sleep 47 & wait'; : ) &
  subshell=$!

  leaf=""
  for _ in $(seq 1 50); do
    mid="$(pgrep -P "$subshell" 2>/dev/null | head -1 || true)"
    [ -n "$mid" ] && leaf="$(pgrep -P "$mid" 2>/dev/null | head -1 || true)"
    [ -n "$leaf" ] && break
    sleep 0.1
  done
  if [ -z "$leaf" ]; then
    echo "setup failed: never saw a grandchild under $subshell" >&2
    kill -KILL "$subshell" 2>/dev/null || true
    exit 1
  fi

  lf_kill_tree "$subshell"

  if kill -0 "$leaf" 2>/dev/null; then
    echo "grandchild $leaf SURVIVED teardown — this is the orphan bug" >&2
    kill -KILL "$leaf" 2>/dev/null || true
    exit 1
  fi
) || rc=$?
verdict "teardown kills the whole process tree" $rc

# A port sweep that cannot look up port holders must say so rather than report
# "nothing to kill". The old sweep was `lsof -ti tcp:$port 2>/dev/null` with no
# lsof installed: empty output, exit 0, teardown "successful", orphan alive.
step "port lookup fails loudly when it cannot look"
rc=0
(
  set -uo pipefail
  . dev/lib/proc.sh
  # Hide every backend behind an empty PATH: the helper must return 2 (cannot
  # tell), never 0 with empty output (nothing listening).
  out="$( PATH=/nonexistent; lf_port_pids 8080 2>/dev/null )"; st=$?
  if [ "$st" != 2 ]; then
    echo "expected exit 2 (cannot tell) with no lookup tool, got $st (output: '$out')" >&2
    exit 1
  fi
) || rc=$?
verdict "port lookup fails loudly" $rc

# --- shared prerequisite: the contract bindings --------------------------------
# apps/api's bindings are GENERATED and gitignored; the Go lane and the core
# lane both compile them, so they are made once, here, before either starts.
# The stack's own `bindings` one-shot regenerates them only when absent.
step "generate contract bindings (abigen)"
rc=0; (cd apps/api && go generate ./pkg/gateway) || rc=$?; verdict "abigen" $rc
[ "$rc" = 0 ] || { echo "nothing below can compile without the bindings — stopping." >&2; exit 1; }

# =============================================================================
# THE LANES. Each is a function; see the header for what shares what.
# =============================================================================

lane_core() {
  local rc
  # EVERY STEP CARRIES A VERDICT. A lane is called as `lane_x || rc=$?`, and
  # bash switches errexit OFF inside a function invoked that way — so a bare
  # command that fails would not stop the lane, and without a verdict it would
  # not be in the summary either.
  # Offline mode proves that the image supplies foundry.toml's compiler.
  step "forge build (enables the ABI drift check)"
  rc=0; (cd packages/contracts && forge build --quiet --offline) || rc=$?; verdict "forge build" $rc

  step "locked Solana dependencies"
  rc=0; cargo fetch --manifest-path packages/solana/Cargo.toml --locked || rc=$?
  verdict "locked Solana dependencies" $rc

  # BUILD BEFORE THE SUITE. apps/web/src/host/bundle.test.ts greps dist/ to prove
  # the dev anvil keys and the dev JWT signing key are eliminated from a
  # production build — a claim about the BUILD that no unit test can make. Running
  # the suite first would grep the PREVIOUS build, or none at all, and a check that
  # examines nothing reports green.
  #
  # LF_BUNDLE_CHECK=1 is what makes a missing dist/ a hard failure rather than a
  # warn-and-pass, so this ordering cannot be quietly undone.
  step "production build (dist/ for the bundle greps)"
  rc=0; pnpm build || rc=$?; verdict "build" $rc
  # The stack's solana-deploy reuses this program instead of compiling it again.
  # shellcheck source=dev/lib/solana-prebuilt.sh
  [ "$rc" = 0 ] && . dev/lib/solana-prebuilt.sh && { lf_solana_prebuilt_save \
    || echo "[ci-local] could not save the Solana program; the stack builds its own"; }
  export LF_BUNDLE_CHECK=1

  step "pnpm check"
  rc=0; pnpm check || rc=$?; verdict "pnpm check" $rc

  # Dead weight: unused files, unused/unlisted dependencies, unresolved imports,
  # and exports no caller reaches. GREEN AT ZERO — the twelve findings from its
  # first run were fixed rather than added to an ignore list, so anything it
  # reports now is real.
  #
  # Default mode, NOT --production: a test counts as a caller. That gates the
  # thing worth gating (an export nothing of any kind reaches) and leaves
  # proved-by-test code alone; --production here would flag every test-only helper
  # in packages/core and turn the gate into an ignore list.
  #
  # Config hints are errors (knip.jsonc): a project glob that matches nothing is
  # how this stops gating what it claims to.
  step "knip (dead weight)"
  rc=0; pnpm exec knip || rc=$?; verdict "knip" $rc

  # Coverage thresholds for EVERY language in the repo — five packages now, not
  # three. `pnpm test:cov` runs vitest for the TypeScript packages, ./scripts/
  # coverage.sh for Go, and packages/contracts/scripts/check-coverage.sh for
  # Solidity; each enforces its own floors and writes the same
  # coverage/coverage-summary.json.
  #
  # That last one is also how the `contracts-coverage` CI job finally gets
  # mirrored here: it was one of the two jobs this script claimed to run and did
  # not.
  #
  # Coverage thresholds, which until now were declared and never enforced.
  #
  # packages/core, packages/ui and apps/web each carried a `thresholds` block —
  # core's even documented "Run with `pnpm test -- --coverage`" — and nothing in
  # the repo, CI or signoff ever ran coverage. Three packages also carried
  # @vitest/coverage-v8 as a dependency for it. The floors are now MEASURED
  # values minus ~2 points rather than the round numbers nobody had checked, so
  # the gate refuses a real regression instead of sitting 20 points below reality.
  #
  # Untested files are counted (apps/web reports 0% for Layout, RequireAuth and
  # friends), so these are whole-package numbers, not a subset of what tests
  # happen to import.
  #
  # The summaries this writes are also the PR body's coverage table
  # (dev/coverage-report.py). Two things keep that table honest, and both are
  # here rather than in the report:
  #
  #   1. `coverage/` IS DELETED FIRST, unconditionally — including when the gate
  #      is about to be skipped. A summary that survives is therefore this run's,
  #      and a docs-only PR reports "not measured" instead of republishing
  #      figures from whenever coverage last happened to run.
  #   2. turbo.json declares `coverage/**` as the task's OUTPUT. Without that, a
  #      cache hit replays the log and writes no summary, and the report would
  #      say "not measured" for a package the gate had just passed.
  rm -rf packages/*/coverage apps/*/coverage
  if gate COVERAGE "coverage thresholds" "${TS_PATHS[@]}" "${GO_PATHS[@]}" "${SOL_PATHS[@]}"; then
  step "coverage thresholds"
  rc=0; pnpm test:cov || rc=$?; verdict "coverage" $rc
  fi

  # Cheap, and it is what catches a NEW package the day it lands: the self-test
  # fails if a package has a `test:cov` script with no readable floors, or no
  # coverage gate and no stated reason. Either way the PR table stops being a
  # report that looks complete while a package is missing from it.
  step "coverage report (self-test)"
  rc=0; ./dev/coverage-report.py --check || rc=$?; verdict "coverage report" $rc

  # THE E2E LANE BOOTS FROM HERE. Everything above is the node_modules-heavy,
  # CPU-heavy half of this lane — the production build (which reads the
  # apps/web/.env.local the boot rewrites), then two vitest passes at four
  # workers. Booting a stack under that put four Chromium contexts and a Go
  # race build on the same CPUs as the instrumented vitest run, and a lazy-route
  # test in apps/web missed its 1s findBy window. What remains below — layout,
  # slither, solhint, the gas diff — is
  # light, so the e2e lane overlaps with that and with the go lane. It costs
  # ~30s of wall against the fully-overlapped layout and buys a browser suite
  # that runs on a quiet machine (64s, against 141s under contention).
  # Touched on failure too — a red build or a red suite is this lane's verdict,
  # not a reason to hold the other lane hostage.
  touch "$LANES_DIR/core.quiet"

  # --- job: storage layout ----------------------------------------------------
  if gate LAYOUT "storage layout checks" "${SOL_PATHS[@]}"; then
  step "storage layout: append-only vs main"
  rc=0; (cd packages/contracts && ./scripts/check-storage-layout.sh) || rc=$?
  verdict "layout vs main" $rc

  step "storage layout: vs live mainnet baseline"
  rc=0; (cd packages/contracts && ./script/ops/check-layout.sh) || rc=$?
  verdict "layout vs mainnet" $rc
  fi

  # --- job: contracts static analysis (slither + solhint) ---------------------
  #
  # The sixth CI job, and until now the only one this script did not run — which
  # meant a slither medium or a solhint warning could land on main behind a green
  # signoff, because GitHub Actions runs on pushes to main only.
  #
  # Both block, but only on real findings: slither's config sets `fail_on:
  # medium`, so the informational naming-convention and cyclomatic-complexity
  # results it reports today stay advisory; solhint runs --max-warnings 0 against
  # a src/ that lints clean.
  #
  # A MISSING TOOL IS A FAILURE, NOT A SKIP — the same rule gitleaks follows here.
  # A gate that quietly passes when its tool is absent is worse than no gate.
  #
  # WHY SLITHER IS NOT AUTO-INSTALLED, unlike golangci-lint and govulncheck.
  # Those are `go install`, which drops a binary in GOPATH/bin and touches nothing
  # else. Slither is pip, which would write into whatever Python environment
  # happens to be active — a system interpreter, a venv, or a Homebrew Python that
  # refuses the write outright under PEP 668. Installing into somebody's Python on
  # their behalf is not this script's business, so it prints the exact command
  # instead.
  #
  # THE VERSIONS ARE PINNED AND CHECKED. A slither minor can add detectors and
  # change severities, which flips this gate red with no source change. CI pins
  # 0.11.5; a local run on a different version would be answering a different
  # question, so it fails rather than reporting a verdict CI will not reproduce.
  # solhint is held the same way: npx'ing it from the registry on every run is
  # a network round trip for a binary the image already carries.
  if gate STATIC "contracts static analysis (slither + solhint)" "${SOL_PATHS[@]}"; then
  SLITHER_PIN="0.11.5"
  SOLHINT_PIN="5.0.5"
  step "slither (blocks on medium+)"
  rc=0
  if ! command -v slither >/dev/null 2>&1; then
    echo "slither not installed — pip install slither-analyzer==$SLITHER_PIN" >&2
    rc=1
  elif [ "$(slither --version 2>/dev/null)" != "$SLITHER_PIN" ]; then
    echo "slither $(slither --version 2>/dev/null) is installed, but CI pins $SLITHER_PIN." >&2
    echo "A minor can add detectors and change severities, so this run would not" >&2
    echo "answer the same question CI does: pip install slither-analyzer==$SLITHER_PIN" >&2
    rc=1
  else
    # INTO ITS OWN out/ AND cache/. slither's crytic-compile runs
    # `forge build --skip test/** script/** --force`: --force recompiles src
    # from scratch and the restricted build then owns out/ and the cache —
    # every test artifact gone from the cache, so the NEXT forge command (the
    # gas diff below, and the first `forge build` of the next signoff) paid
    # for the whole test tree again: 111s measured against 14s warm. It reads
    # `forge config --json` for its paths, which honours these two variables,
    # so the restricted build lands where nothing else looks. Cold that is a
    # src-only compile (~20s once); warm it is ~6s.
    (cd packages/contracts && \
      FOUNDRY_OUT=out/.slither FOUNDRY_CACHE_PATH=cache/.slither \
      slither . --config-file slither.config.json) || rc=$?
  fi
  verdict "slither" $rc

  step "solhint (blocks on any warning)"
  rc=0
  if ! command -v solhint >/dev/null 2>&1; then
    echo "solhint not installed — npm install -g solhint@$SOLHINT_PIN" >&2
    rc=1
  # -x: the whole line must be the version. solhint prints "A new version of
  # Solhint is available: 6.2.4" on stdout when it feels like it, and a loose
  # match would read THAT as the installed version.
  elif ! solhint --version 2>/dev/null | grep -qxF "$SOLHINT_PIN"; then
    echo "solhint $(solhint --version 2>/dev/null | head -1) is installed, but CI pins $SOLHINT_PIN (npx solhint@$SOLHINT_PIN in ci.yml)." >&2
    echo "Rebuild the image: docker compose -f dev/compose.yaml build tools" >&2
    rc=1
  else
    (cd packages/contracts && solhint --max-warnings 0 'src/**/*.sol') || rc=$?
  fi
  verdict "solhint" $rc
  fi

  # --- informational, never blocks -------------------------------------------
  step "gas diff vs committed snapshot (informational)"
  (cd packages/contracts && forge snapshot --diff .gas-snapshot --match-path test/GatewayGas.t.sol) || true
}

lane_go() {
  local rc
  step "Rust dependency advisories"
  rc=0; bash dev/check-rust-advisories.sh || rc=$?
  verdict "Rust dependency advisories" $rc

  if gate GOLINT "golangci-lint" "${GO_PATHS[@]}"; then
  step "golangci-lint"
  rc=0
  if ! command -v golangci-lint >/dev/null 2>&1; then
    go install github.com/golangci/golangci-lint/cmd/golangci-lint@v1.64.8
  fi
  (cd apps/api && golangci-lint run ./...) || rc=$?
  verdict "golangci-lint" $rc
  fi

  if gate VULN "govulncheck + advisories" "${GO_PATHS[@]}" "${DEPS_PATHS[@]}"; then
  step "govulncheck (reachable)"
  rc=0
  if ! command -v govulncheck >/dev/null 2>&1; then
    go install golang.org/x/vuln/cmd/govulncheck@v1.9.0
  fi
  # Plain mode: a non-zero exit means a vulnerability our code actually CALLS.
  # That is never acceptable and is not reviewable away, so it stays a hard fail
  # independent of the accepted list below.
  (cd apps/api && govulncheck ./...) || rc=$?
  verdict "govulncheck (reachable)" $rc

  # Advisories that are present but not called. govulncheck exits 0 for these, so
  # before this step they were accepted silently, by nobody, with no record and no
  # removal condition — the step's own label ("reachable-only") was the only trace
  # that a whole class of finding was being waved through.
  #
  # pnpm audit was not run anywhere at all: not here, not in CI. The `overrides`
  # block in pnpm-workspace.yaml exists BECAUSE of npm advisories, and nothing
  # re-checked them.
  step "advisories vs the accepted list"
  rc=0
  # A SUBSHELL, not a brace group. `exit` inside `{ }` exits the whole script —
  # which it did: the first run of this step ended ci-local.sh right here with
  # status 0, so storage layout, gitleaks, schema drift, e2e and the gas diff
  # never ran and the signoff went green anyway. `( )` keeps the exit local and
  # lets `|| rc=$?` see it.
  (
    accepted="$(accepted_advisories | sort -u)"
    found=""

    # Go: every id govulncheck knows about, called or not.
    if gv="$(cd apps/api && govulncheck -show verbose ./... 2>/dev/null)"; then
      found="$found$(printf '%s' "$gv" | grep -oE 'GO-[0-9]{4}-[0-9]+' || true)
"
    else
      echo "govulncheck -show verbose failed — cannot enumerate advisories" >&2
      rc=1
    fi

    # npm: pnpm audit's own ids. An error-shaped or unparseable payload must FAIL
    # rather than read as "clean" — an empty result set is byte-identical to a
    # clean audit, which is how an audit step ends up unable to fail at all.
    # A five-minute fetch timeout with retries, not pnpm's 60s default: the
    # registry's audit endpoint answers in ~99s from inside the tools
    # container, and the default aborts it ("The operation was aborted due to
    # timeout"), which the fail-closed parse below reports as a failed gate. A
    # third party's slow day must not decide a signoff; an unreadable payload
    # still must. pnpm 12's `audit` rejects --fetch-timeout as a flag, so the
    # two settings go through the environment.
    audit_json="$(PNPM_CONFIG_FETCH_TIMEOUT=300000 PNPM_CONFIG_FETCH_RETRIES=3 pnpm audit --json 2>/dev/null || true)"
    npm_ids="$(printf '%s' "$audit_json" | python3 -c '
import json,sys
raw = sys.stdin.read().strip()
if not raw:
    sys.stderr.write("pnpm audit produced no output\n"); sys.exit(2)
try:
    doc = json.loads(raw)
except Exception as e:
    sys.stderr.write("pnpm audit output is not JSON: %s\n" % e); sys.exit(2)
adv = doc.get("advisories")
if adv is None:
    sys.stderr.write("pnpm audit JSON has no advisories key\n"); sys.exit(2)
for a in adv.values():
    print(a.get("github_advisory_id") or a.get("url","").rsplit("/",1)[-1] or a.get("id"))
')" || { echo "pnpm audit could not be read — treating as a failure, not as clean" >&2; rc=1; }
    found="$found$npm_ids"

    found="$(printf '%s' "$found" | grep -vE '^[[:space:]]*$' | sort -u || true)"

    unaccepted="$(comm -23 <(printf '%s\n' "$found") <(printf '%s\n' "$accepted") | grep -vE '^[[:space:]]*$' || true)"
    stale="$(comm -13 <(printf '%s\n' "$found") <(printf '%s\n' "$accepted") | grep -vE '^[[:space:]]*$' || true)"

    if [ -n "$unaccepted" ]; then
      echo "NEW advisories, not on the accepted list:" >&2
      printf '  %s\n' $unaccepted >&2
      echo "Fix them, or add each to accepted_advisories() in dev/ci-local.sh with a trace and a removal condition." >&2
      rc=1
    fi
    if [ -n "$stale" ]; then
      echo "STALE accepted advisories — no longer reported, so the entry has outlived its reason:" >&2
      printf '  %s\n' $stale >&2
      echo "Remove them from accepted_advisories()." >&2
    fi
    [ -n "$found" ] && { echo "advisories present: $(printf '%s' "$found" | tr '\n' ' ')"; }
    exit $rc
  ) || rc=$?
  verdict "advisories" $rc
  fi

  if [ "$MODE" = "fast" ]; then
    step "fast mode: skipping full-history gitleaks + schema drift"
    return 0
  fi

  # --- job: secret scan (this branch's full history, same config as CI) ------
  # --log-opts=HEAD scopes the scan to commits REACHABLE FROM HEAD instead of
  # every ref in the object store. Without it, `gitleaks git .` walks all refs,
  # and this repo is worked on through git worktrees under .claude/worktrees/
  # that share one object store — so a finding on somebody else's branch fails
  # YOUR signoff, on a commit you cannot even see from here. Observed 2026-08-19:
  # three hits in webpush test fixtures on claude/push-notifications-leagues-*
  # failed this step on a branch that does not contain that code.
  #
  # This still covers the full history of the branch being signed off, which is
  # what "will my push to main be green" actually depends on.
  step "gitleaks (this branch's history)"
  rc=0
  if command -v gitleaks >/dev/null 2>&1; then
    gitleaks git --config .gitleaks.toml --redact --no-banner --log-opts="HEAD" . || rc=$?
  else
    echo "gitleaks not installed (brew install gitleaks) — cannot mirror the secret scan"; rc=1
  fi
  verdict "gitleaks" $rc

  # --- job: schema drift + idempotency (throwaway postgres:18.7) -------------
  if gate SCHEMA "schema drift + idempotency" "${GO_PATHS[@]}"; then
  step "schema drift + idempotency"
  rc=0
  (
    set -euo pipefail
    cd apps/api
    # Named by CONTAINER ID when there is one, not by pid: every tools
    # container's script is the same low pid, so two signoffs in two worktrees
    # would both ask docker for `pg-ci-local-7` and the second would fail on
    # the name. The hostname is the container id, unique per run.
    CONTAINER="pg-ci-local-$$"
    [ -f /.dockerenv ] && CONTAINER="pg-ci-local-$(hostname)"
    PORT=5440
    # WHERE THIS SCRIPT REACHES THE THROWAWAY DB FROM.
    #
    # The container below is a SIBLING — `docker run` through the socket puts it
    # next to us, not inside us. On a host, publishing it on 127.0.0.1:5440 is
    # exactly right. From inside a container 127.0.0.1 is THIS container, and
    # every connection is refused: measured as
    #   dial tcp 127.0.0.1:5440: connect: connection refused
    # with the store integration tests failing while the schema diffs above
    # them had already passed.
    #
    # So when containerized we put the throwaway on OUR OWN network and address
    # it by container name on 5432 — and publish NO host port, since nothing
    # reaches it that way and a published 5440 is one more machine-wide name
    # two concurrent signoffs would collide on. Same object, reached the way a
    # sibling actually is; no dependency on published ports or host networking,
    # which is what keeps this working identically on Linux.
    NETARG=""
    PUBLISH=(-p "127.0.0.1:$PORT:5432")
    DBHOST=127.0.0.1
    DBPORT="$PORT"
    if [ -f /.dockerenv ]; then
      SELFNET="$(docker inspect "$(hostname)" \
        --format "{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}} {{end}}" 2>/dev/null | awk "{print \$1}")"
      [ -n "$SELFNET" ] || { echo "could not determine this container's network" >&2; exit 1; }
      NETARG="--network $SELFNET"
      PUBLISH=()
      DBHOST="$CONTAINER"
      DBPORT=5432
    fi
    # The store integration packages below run in parallel, each with its own
    # pools. Measured on 2026-11-21: one package alone peaks at 79 to 86
    # client connections, and the schedule clone tests add pg_dump sessions.
    # The default limit of 100 refused them ("too many clients already").
    docker run --rm -d --name "$CONTAINER" ${PUBLISH[@]+"${PUBLISH[@]}"} $NETARG \
      -e POSTGRES_USER=root -e POSTGRES_PASSWORD=root -e POSTGRES_DB=schema_drift \
      postgres:18.7 -c max_connections=400 >/dev/null
    trap 'lf_docker_rm "$CONTAINER"' EXIT
    for _ in $(seq 1 60); do
      docker exec "$CONTAINER" psql -U root -d schema_drift -tAc 'SELECT 1' >/dev/null 2>&1 && break
      sleep 1
    done
    DSN="host=$DBHOST port=$DBPORT user=root password=root dbname=schema_drift sslmode=disable"
    # cmd/migrate is the whole schema step: the numbered files under the ledger,
    # then AutoMigrate, then the post-hook. A loop that applied db/migrations/*.sql
    # with psql first lived here until PR #256; on a FRESH database it cannot work,
    # because every numbered file ALTERs a table AutoMigrate has not created yet.
    # That is why pkg/dbmigrate baselines a fresh database and applies none.
    #
    # The second pass below is what proves the SQL and the GORM models produce the
    # same shape: it must change nothing.
    go run ./cmd/migrate --dsn "$DSN"
    PGPASSWORD=root psql -h "$DBHOST" -p "$DBPORT" -U root -d schema_drift -At -f db/schema-snapshot.sql > /tmp/ci-local-run1.txt
    diff -u db/schema.snapshot.txt /tmp/ci-local-run1.txt
    go run ./cmd/migrate --dsn "$DSN"
    PGPASSWORD=root psql -h "$DBHOST" -p "$DBPORT" -U root -d schema_drift -At -f db/schema-snapshot.sql > /tmp/ci-local-run2.txt
    diff -u /tmp/ci-local-run1.txt /tmp/ci-local-run2.txt

    # The store-layer integration tests are gated behind per-suite DSN env vars
    # and skip silently when unset — which, until now, was always. They assert
    # things only a real Postgres can answer (a CHECK constraint accepting
    # split_bps=0; which row an unordered LIMIT 1 returns; a WHERE clause
    # inside an ON CONFLICT DO UPDATE actually rejecting an out-of-order
    # write), so a permanent skip is a gate that does not exist. This DB is
    # already migrated by our own tooling, which is exactly what they ask
    # for. Run them AFTER both schema diffs so the rows they create cannot be
    # mistaken for drift.
    #
    # All the suites are self-contained. TEST_MIGRATION_DSN and
    # TEST_CHAIN_IDENTITY_DSN feed pkg/pgarray (a temp table) and the chain
    # deployment reader (its own scratch database).
    # They create rows under a per-run suffix and clean them up at the end.
    # They are safe to run repeatedly against a database with existing rows.
    # TEST_COIN_DSN EXPLAINs coin_snapshots queries with a run-scoped coin id prefix.
    #
    # pkg/schedule and scheduler join the list for the same reason: their
    # census, migration, differential and engine tests all skip silently
    # without TEST_SCHEDULE_DSN, and those are the tests that prove issue
    # #217 cannot happen again. They clone this database into their own
    # scratch copies rather than writing here, except the census, which
    # cleans up its own run-scoped rows.
    echo "--- store integration tests against the migrated DB ---"
    # pkg/dbmigrate joins the list because its tests distinguish the three
    # real database states — fresh, adopted, ledgered — and only a real
    # server can hold them. They create their own scratch databases.
    #
    # Whole packages, not a -run list of the DB-gated names: a list silently
    # drops the next DB test with a new name, and the non-DB tests these
    # packages rerun cost about 3 s. The check after the run fails on any
    # test that skipped for a DSN, so a suite whose variable is missing here
    # cannot pass as a skip again.
    # stderr apart from the JSON: a `go: downloading` line breaks jq on a pass.
    store_json="$(mktemp)"
    store_err="$(mktemp)"
    trap 'lf_docker_rm "$CONTAINER"; rm -f "$store_json" "$store_err"' EXIT
    TEST_WALLET_DSN="$DSN" TEST_MIRROR_DSN="$DSN" TEST_ADMIN_DSN="$DSN" TEST_TELEGRAM_DSN="$DSN" TEST_MIGRATE_DSN="$DSN" TEST_SCHEDULE_DSN="$DSN" TEST_LEAGUE_DSN="$DSN" TEST_COIN_DSN="$DSN" TEST_PUSH_DSN="$DSN" \
    TEST_MIGRATION_DSN="$DSN" TEST_CHAIN_IDENTITY_DSN="$DSN" \
      go test -json ./cmd/migrate/ ./pkg/store/gorm/ ./pkg/kpireport/ ./reporter/ ./pkg/dbmigrate/ ./pkg/pgarray/ ./pkg/schedule/... ./scheduler/ -count=1 \
      > "$store_json" 2> "$store_err" \
      || { jq -rj 'select(.Action == "output") | .Output' "$store_json" 2>/dev/null \
             || cat "$store_json"; cat "$store_err"; exit 1; }
    jq -r 'select(.Action == "pass" or .Action == "fail") | select(.Test == null)
           | "\(.Action) \(.Package)"' "$store_json"
    # JSON events carry the test name, so output order does not matter.
    jq -rs '[.[] | select(.Test != null)] as $e
      | ($e | map(select(.Action == "output" and (.Output | test("TEST_[A-Z_]*DSN"))) | "\(.Package) \(.Test)") | unique) as $dsn
      | $e | map(select(.Action == "skip") | "\(.Package) \(.Test)") | map(select(. as $t | $dsn | index($t)))
      | if length > 0 then (.[] | "skipped for a DSN: " + .), ("" | halt_error(1)) else empty end' \
      "$store_json"
  ) || rc=$?
  verdict "schema drift + idempotency + store integration" $rc
  fi
}

lane_e2e() {
  local rc
  if [ "$MODE" = "fast" ]; then
    step "fast mode: skipping the e2e suites"
    return 0
  fi
  # --- job: end-to-end (no CI equivalent — needs the whole stack booted) -----
  #
  # The API suite exercises the money path against a real chain and a real
  # database; the browser suite is the gate the API suite cannot be — HTTP
  # tests can prove the money path works and cannot see that the button which
  # starts it is unclickable. That is not hypothetical: `JoinConfirmModal`
  # shipped that way, correct in the DOM and covered by unit tests, with "Pay
  # and Confirm" clipped outside the league card at 1280x800 and painted under
  # the card's own layers at 390px. jsdom has no layout, so nothing in `pnpm
  # check` could have caught it and nothing did.
  #
  # ONE BOOT (dev/e2e-all.sh): the browser suite first, on the untouched
  # seeded leagues it needs joinable; then the API suite, which plays them out;
  # then the dual-chain suite. A gate that rules a suite out passes its
  # --skip-* flag, and the others keep their order.
  #
  # That script purges and boots the stack, so it takes over ports 5173/5174/
  # 8080/8081/8545 and DESTROY the local dev database — behind the machine-wide
  # lock. LF_E2E_LOCK_WAIT makes this lane QUEUE behind another run's stack
  # instead of failing: two signoffs in two worktrees then serialize on the
  # e2e lane while their other lanes run at once. (No clash with the schema-
  # drift job — that one uses a throwaway container it removes on the way out.)
  #
  # No count in the labels. It was hardcoded at 182 and went stale the moment a
  # test was added; deno already prints `ok | N passed | 0 failed` and playwright
  # its own `N passed`, immediately above the verdict, so the count was never
  # missing to begin with.
  export LF_E2E_LOCK_WAIT="${LF_E2E_LOCK_WAIT:-1800}"
  # Not before the core lane is past its build and its two vitest passes (see
  # lane_core's `core.quiet`): the boot rewrites apps/web/.env.local, which a
  # production build in flight would read, and the browser suite and vitest
  # each flake when they share the CPUs. Bounded so a core lane that died early
  # cannot hold this lane forever; in serial mode the file already exists.
  local waited=0
  while [ ! -f "$LANES_DIR/core.quiet" ] && [ "$waited" -lt 1200 ]; do
    [ "$waited" = 0 ] && printf '[lane e2e] waiting for the core lane to finish its build and vitest passes before booting\n'
    sleep 2; waited=$((waited + 2))
  done
  if [ ! -f "$LANES_DIR/core.quiet" ]; then
    # Reached the ceiling. Booting now would rewrite .env.local under a build
    # that may still be running — the race this wait exists to prevent — so
    # it is a verdict, not a fall-through.
    step "e2e boot gate"
    echo "the core lane had not finished its build and vitest passes after ${waited}s — not booting a stack under them" >&2
    verdict "e2e boot gate (core lane never went quiet)" 1
    return 0
  fi
  # The dual-chain suite has its own gate, so a change only a browser can see
  # does not pay for both chains' money paths.
  local skips=() ran=()
  if gate E2E_WEB "browser end-to-end suite" "${WEB_PATHS[@]}"; then ran+=(browser); else skips+=(--skip-web); fi
  if gate E2E "end-to-end suite" "${CODE_PATHS[@]}"; then ran+=(API); else skips+=(--skip-api); fi
  if gate E2E_CHAINS "dual-chain end-to-end suite" "${CHAIN_PATHS[@]}"; then ran+=(dual-chain); else skips+=(--skip-chains); fi
  [ "${#ran[@]}" -gt 0 ] || return 0
  step "end-to-end, one boot: ${ran[*]} (dev/e2e-all.sh${skips[*]+ ${skips[*]}})"
  rc=0; ./dev/e2e-all.sh ${skips[@]+"${skips[@]}"} || rc=$?
  verdict "e2e, one boot: ${ran[*]}" $rc
}

# =============================================================================
# RUNNING THEM
# =============================================================================

# How many CPUs the docker VM gives us decides serial vs parallel — see the
# header. `nproc` inside the container reports the VM's count on Docker
# Desktop and the host's on native Linux, which is the number that matters in
# both cases.
CPUS="$(nproc 2>/dev/null || echo 1)"
# ...and how much memory. Parallel lanes double the vitest fan-out (apps/web
# at 4 workers) on top of a Go race build and four Chromium contexts, and
# LOCAL.md records what an 8GB VM does with that: a different test failing
# each run, none naming memory. The CPU floor implied a memory floor; this is
# it. Unreadable means "do not assume", so serial.
MEM_GIB="$(awk '/^MemTotal:/ { printf "%d", $2 / 1048576 }' /proc/meminfo 2>/dev/null || echo 0)"
LANES="${LF_CI_LOCAL_LANES:-auto}"
case "$LANES" in
  auto) if [ "$CPUS" -ge 6 ] && [ "${MEM_GIB:-0}" -ge 16 ]; then LANES=parallel; else LANES=serial; fi ;;
  parallel|serial) ;;
  *) echo "LF_CI_LOCAL_LANES must be auto, parallel or serial (got '$LANES')" >&2; exit 2 ;;
esac
T_START=$SECONDS

# Run one lane in the background: its own log, its own step file, its own
# exit status file. `set -e` is inherited by the subshell, which is the same
# errexit discipline every step ran under before.
# Run one lane in the background: its own log, its own step file, its own
# exit status file. Invoked as `lane_x || …` so errexit is OFF inside it —
# the same discipline as the serial loop and the foreground core lane, where a
# bare failing command does not end the lane and every step still gets its
# verdict. A bare call instead ends the go lane on a failing `go install` in
# parallel mode and not in serial.
lane_bg() { # name
  local name="$1"
  (
    LF_LANE_STEP_FILE="$LANES_DIR/$name.step"
    t0=$SECONDS
    "lane_$name" || echo $? > "$LANES_DIR/$name.rc"
    echo $((SECONDS - t0)) > "$LANES_DIR/$name.time"
  ) > "$LANES_DIR/$name.log" 2>&1 &
  echo $! > "$LANES_DIR/$name.pid"
}

# Print a background lane's step transitions as they happen, one line each,
# so a lane that failed early shows up early rather than when core finishes.
lane_watch() { # names...
  local name cur
  declare -A seen
  while :; do
    for name in "$@"; do
      cur="$(cat "$LANES_DIR/$name.step" 2>/dev/null || true)"
      if [ -n "$cur" ] && [ "${seen[$name]:-}" != "$cur" ]; then
        printf '\033[2m[lane %s] → %s\033[0m\n' "$name" "$cur"
        seen[$name]="$cur"
      fi
    done
    sleep 2
  done
}

# Wait for a background lane and print its transcript under a banner.
lane_join() { # name
  local name="$1" pid rc=0 secs
  pid="$(cat "$LANES_DIR/$name.pid")"
  wait "$pid" || rc=$?
  [ -f "$LANES_DIR/$name.rc" ] && rc="$(cat "$LANES_DIR/$name.rc")"
  secs="$(cat "$LANES_DIR/$name.time" 2>/dev/null || echo '?')"
  printf '\n\033[1;35m==================== lane %s (%ss) ====================\033[0m\n' "$name" "$secs"
  cat "$LANES_DIR/$name.log"
  if [ "$rc" -ne 0 ]; then
    # A lane that died OUTSIDE a verdict — a `set -e` exit in a step that has
    # no `|| rc=$?` — would otherwise leave no FAIL line, and a summary that
    # reads clean is the one thing this file must never print.
    printf '\033[31m[FAIL]\033[0m lane %s exited %s before finishing\n' "$name" "$rc"
    printf 'FAIL\tlane %s exited %s\n' "$name" "$rc" >> "$LANE_RESULTS"
  fi
}

if [ "$LANES" = parallel ]; then
  printf '\n\033[1;35m[ci-local] %s CPUs, %sGiB — running the go and e2e lanes behind the core lane\033[0m\n' "$CPUS" "$MEM_GIB"
  lane_bg go
  lane_bg e2e
  lane_watch go e2e &
  WATCH_PID=$!
  T0=$SECONDS
  core_rc=0
  lane_core || core_rc=$?
  echo $((SECONDS - T0)) > "$LANES_DIR/core.time"
  if [ "$core_rc" -ne 0 ]; then
    printf '\033[31m[FAIL]\033[0m lane core exited %s before finishing\n' "$core_rc"
    printf 'FAIL\tlane core exited %s\n' "$core_rc" >> "$LANE_RESULTS"
  fi
  printf '\n\033[1;35m[ci-local] core lane done (%ss) — waiting for the go and e2e lanes\033[0m\n' "$(cat "$LANES_DIR/core.time")"
  lane_join go
  lane_join e2e
  kill "$WATCH_PID" 2>/dev/null || true
  wait "$WATCH_PID" 2>/dev/null || true
else
  printf '\n\033[1;35m[ci-local] %s CPUs, %sGiB, lanes=%s — running the lanes one after another\033[0m\n' "$CPUS" "$MEM_GIB" "$LANES"
  for name in core go e2e; do
    T0=$SECONDS
    rc=0
    "lane_$name" || rc=$?
    echo $((SECONDS - T0)) > "$LANES_DIR/$name.time"
    if [ "$rc" -ne 0 ]; then
      printf '\033[31m[FAIL]\033[0m lane %s exited %s before finishing\n' "$name" "$rc"
      printf 'FAIL\tlane %s exited %s\n' "$name" "$rc" >> "$LANE_RESULTS"
    fi
  done
fi

# ---- summary ----------------------------------------------------------------
# Every verdict, from every lane, in the order they landed; then the lane
# times, so the next person tuning this can see where the wall clock went.
printf '\n\033[1m== summary ==\033[0m\n'
while IFS=$'\t' read -r status name secs; do
  [ -n "$status" ] || continue
  if [ "$status" = PASS ]; then printf '\033[32m[PASS]\033[0m %s%s\n' "$name" "${secs:+ (${secs}s)}"
  else printf '\033[31m[FAIL]\033[0m %s%s\n' "$name" "${secs:+ (${secs}s)}"; FAIL=1; fi
done < "$LANE_RESULTS"
# The watchdog's verdicts carry no time, so they are left out here.
printf 'slowest steps:\n'
awk -F'\t' '$3 != "" { printf "%6ss  %s\n", $3, $2 }' "$LANE_RESULTS" | sort -rn | head -8 || true
printf 'lanes (%s): core %ss | go %ss | e2e %ss — wall %ss\n' "$LANES" \
  "$(cat "$LANES_DIR/core.time" 2>/dev/null || echo '?')" \
  "$(cat "$LANES_DIR/go.time" 2>/dev/null || echo '?')" \
  "$(cat "$LANES_DIR/e2e.time" 2>/dev/null || echo '?')" \
  "$((SECONDS - T_START))"

echo
if [ "$FAIL" -eq 0 ]; then
  printf '\033[32m[ci-local] ALL GREEN — a push to main will pass CI.\033[0m\n'
  printf '\033[35m[ci-local] To turn this into a signoff on GitHub: \033[1mdev/signoff.sh\033[0m\n'
else
  printf '\033[31m[ci-local] FAILURES above — do not push.\033[0m\n'
  exit 1
fi
