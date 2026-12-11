#!/usr/bin/env bash
# dev/lib/gate-base.sh against throwaway repositories, with no network.
#
#   ./dev/gate-base-test.sh
#
# The release PR for #405 was signed off with both e2e suites skipped: its head
# was the tip of main, so every gate diffed main against itself (issue #415).
# Runs on every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=dev/lib/gate-base.sh
. dev/lib/gate-base.sh

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-gate-base-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

g() { git -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@"; }
commit() { echo "$1" > "$1"; g add "$1"; g commit -q -m "$1"; }

cd "$TMP"
g init -q -b main repo
cd repo
commit prod-base
g update-ref refs/remotes/origin/prod HEAD
commit main-work
g update-ref refs/remotes/origin/main HEAD
prod_tip="$(git rev-parse origin/prod)"
main_tip="$(git rev-parse origin/main)"

[ -z "$(lf_gate_base main)" ] \
  && ok "HEAD at the tip of main against main: nothing, so every gate runs" \
  || bad "HEAD at the tip of main against main answered a base"

[ "$(lf_gate_base prod)" = "$prod_tip" ] \
  && ok "the same HEAD against prod: prod's tip, so main's work counts as changed" \
  || bad "the same HEAD against prod did not answer prod's tip"
[ -n "$(git diff --name-only "$(lf_gate_base prod)...HEAD")" ] \
  && ok "that base leaves a non-empty diff" \
  || bad "that base leaves an empty diff"

g checkout -q -b feature
commit feature-work
[ "$(lf_gate_base main)" = "$main_tip" ] \
  && ok "a branch ahead of main: main's tip" \
  || bad "a branch ahead of main did not answer main's tip"

[ -z "$(lf_gate_base nope)" ] \
  && ok "a missing ref: nothing" \
  || bad "a missing ref answered a base"

g checkout -q --orphan unrelated
g rm -rqf . >/dev/null
commit unrelated-root
[ -z "$(lf_gate_base main)" ] \
  && ok "unrelated history: nothing" \
  || bad "unrelated history answered a base"

g checkout -q main
g checkout -q "$prod_tip"
[ -z "$(lf_gate_base main)" ] \
  && ok "HEAD behind main: nothing" \
  || bad "HEAD behind main answered a base"

exit "$FAIL"
