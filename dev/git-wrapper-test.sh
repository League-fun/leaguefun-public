#!/usr/bin/env bash
# The table that keeps dev/git-wrapper.sh honest.
#
# That wrapper shadows git for EVERY process in the dev image and decides, by
# parsing git's global option grammar, whether to redirect a call at this
# repository's real git directory. The grammar is not frozen, the file is one
# `sh` script away from breaking gh, pnpm, gitleaks and go at once, and two of
# its bugs were found by running the stack rather than by reading it. So the
# rule is: every invocation shape it has to get right is a row here.
#
# Hermetic and instant. LF_REAL_GIT points the wrapper at a stub that prints its
# argv, so a row asserts the exact command git WOULD have received — no
# repository, no network, no ordering with anything else.
#
#   ./dev/git-wrapper-test.sh            run it
#   ./dev/git-wrapper-test.sh --strict   a skipped row is a failure (ci-local.sh)
#
# Rows whose subject is the WORKING DIRECTORY need a real /workspace to cd into,
# which exists in the tools container and cannot be created on a macOS host.
# Those are skipped off-container and named when they are; --strict is what makes
# the gate demand them, since there the container is guaranteed.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh

STRICT=0
[ "${1:-}" = "--strict" ] && STRICT=1

WRAPPER="dev/git-wrapper.sh"
GITDIR="/gitcommon/worktrees/probe"
# What the wrapper prepends when it decides the call is about this repository.
INJ="--git-dir=$GITDIR --work-tree=/workspace"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
STUB="$TMP/stub-git"
printf '#!/bin/sh\nprintf "%%s\\n" "$*"\n' > "$STUB"
chmod 0755 "$STUB"

HAVE_WS=0
[ -d /workspace ] && HAVE_WS=1
REPO="$PWD"

PASS=0; SKIP=0; FAIL=0

# row  cwd | armed|inert | argv | expected argv the real git receives
#
# cwd `WS` means /workspace and needs the container; anything else is a literal
# path that exists everywhere.
row() {
  local cwd="$1" arm="$2" args="$3" want="$4" got rc=0
  case "$cwd" in
    WS*)
      if [ "$HAVE_WS" = 0 ]; then
        printf '\033[33m[skip]\033[0m git %-46s (needs /workspace)\n' "$args"
        SKIP=$((SKIP + 1)); return
      fi
      cwd="/workspace${cwd#WS}" ;;
  esac
  local gd="$GITDIR"
  [ "$arm" = inert ] && gd=""
  # shellcheck disable=SC2086  # argv is the subject of the test; splitting is the point
  got="$(cd "$cwd" && LF_CONTAINER_GIT_DIR="$gd" LF_REAL_GIT="$STUB" sh "$REPO/$WRAPPER" $args 2>&1)" || rc=$?
  if [ "$rc" != 0 ]; then
    printf '\033[31m[FAIL]\033[0m git %s\n       wrapper exited %s: %s\n' "$args" "$rc" "$got"
    FAIL=$((FAIL + 1)); return
  fi
  if [ "$got" = "$want" ]; then
    local verdict=redirected
    [ "$want" = "$args" ] && verdict="stood aside"
    printf '\033[32m[ok]\033[0m   git %-46s %s\n' "$args" "$verdict"
    PASS=$((PASS + 1))
  else
    printf '\033[31m[FAIL]\033[0m git %s   (cwd %s)\n       want: %s\n       got:  %s\n' \
      "$args" "$cwd" "$want" "$got"
    FAIL=$((FAIL + 1))
  fi
}

# --- the call is about this repository: redirect it -------------------------
row WS    armed 'status'                                 "$INJ status"
row WS    armed 'rev-parse --show-toplevel'              "$INJ rev-parse --show-toplevel"
row WS/apps armed 'status'                               "$INJ status"          # a subdirectory
row "$REPO" armed '-C /workspace status'                 "$INJ -C /workspace status"
row "$REPO" armed '-C /workspace/apps status'            "$INJ -C /workspace/apps status"
row WS    armed '-C . log -p -U0'                        "$INJ -C . log -p -U0" # gitleaks
row WS    armed '-C apps status'                         "$INJ -C apps status"  # -C resolves relative
# A value-taking global must not terminate the scan before its -C is seen. This
# is the one where getting it wrong OVERRIDES the caller's repository.
row "$REPO" armed '-c core.pager=cat -C /workspace status' "$INJ -c core.pager=cat -C /workspace status"
# -C after the subcommand is `commit -C <commit>`, not a directory.
row WS    armed 'commit -C HEAD'                         "$INJ commit -C HEAD"

# --- the call is about somewhere else: stand aside --------------------------
row "$REPO" armed '-C /tmp status'                       '-C /tmp status'
row "$REPO" armed '-c core.pager=cat -C /tmp status'     '-c core.pager=cat -C /tmp status'
# The bug a process-wide GIT_DIR caused: gh resolving its own extension clone.
row WS armed '-C /root/.local/share/gh/extensions/gh-signoff config remote.origin.url' \
                          '-C /root/.local/share/gh/extensions/gh-signoff config remote.origin.url'
row /tmp  armed 'status'                                 'status'

# --- the caller already said which repository -------------------------------
row WS    armed '--git-dir=/elsewhere/.git status'       '--git-dir=/elsewhere/.git status'
row WS    armed '--git-dir /elsewhere/.git status'       '--git-dir /elsewhere/.git status'
row WS    armed '--work-tree=/elsewhere status'          '--work-tree=/elsewhere status'

# --- creating a repository is never a redirect ------------------------------
row WS    armed 'clone https://example.invalid/x.git'    'clone https://example.invalid/x.git'
row WS    armed 'init /tmp/x'                            'init /tmp/x'

# --- the escape hatch: unset the variable and this file is inert ------------
row WS    inert 'status'                                 'status'
row WS    inert '-C /workspace status'                   '-C /workspace status'

# --- documented behaviour, asserted so a change to it is deliberate ---------
# --version is redirected because nothing in the argv says otherwise. Harmless
# (git prints the version regardless), recorded so it is a decision.
row WS    armed '--version'                              "$INJ --version"
# --exec-path as a BARE QUERY eats the next token, so the subcommand is never
# seen and the cwd decides. Named as a limitation in dev/git-wrapper.sh; nothing
# in this image invokes it that way.
row WS    armed '--exec-path status'                     "$INJ --exec-path status"

# --- the installed copy is the file this test just proved -------------------
# An image built before dev/git-wrapper.sh last changed would pass every row
# above and still ship the old wrapper, which is the whole failure mode a test
# of a baked-in file has to close.
#
# lf_preflight_image_fresh asserts the same thing, earlier and for every baked-in
# file at once, so inside the gate this row is the second answer. It stays because
# a STANDALONE run has no preflight in front of it.
if [ "$LF_IN_CONTAINER" = 1 ]; then
  if cmp -s /usr/local/bin/git "$WRAPPER"; then
    printf '\033[32m[ok]\033[0m   /usr/local/bin/git is dev/git-wrapper.sh\n'
    PASS=$((PASS + 1))
  else
    printf '\033[31m[FAIL]\033[0m /usr/local/bin/git differs from %s — the image is stale.\n' "$WRAPPER"
    printf '       Rebuild:  docker compose -f dev/compose.yaml build tools\n'
    diff /usr/local/bin/git "$WRAPPER" | head -20 || true
    FAIL=$((FAIL + 1))
  fi
else
  printf '\033[33m[skip]\033[0m installed-copy check (not in a container)\n'
  SKIP=$((SKIP + 1))
fi

printf '\n%s passed, %s skipped, %s failed\n' "$PASS" "$SKIP" "$FAIL"
if [ "$FAIL" != 0 ]; then exit 1; fi
if [ "$STRICT" = 1 ] && [ "$SKIP" != 0 ]; then
  printf '\033[31m--strict: %s row(s) skipped. Run this inside the tools container.\033[0m\n' "$SKIP" >&2
  exit 1
fi
