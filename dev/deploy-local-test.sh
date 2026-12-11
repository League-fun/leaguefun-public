#!/usr/bin/env bash
# Does dev/entrypoints/deploy.sh broadcast in a way that cannot hang?
#
#   ./dev/deploy-local-test.sh
#
# Without --slow, forge sends every transaction at once, and anvil under load
# can leave one queued forever. `timeout` ends the deploy if anything else
# stalls it. Runs on every signoff from dev/ci-local.sh, in well under a second.
set -euo pipefail
cd "$(dirname "$0")/.."

F=dev/entrypoints/deploy.sh
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# The command spans continuation lines; join them into one.
cmd="$(sed -e ':a' -e '/\\$/N; s/\\\n//; ta' "$F" | grep -E '^[^#]*forge script ' || true)"

echo "$F:"
if [ "$(grep -c . <<< "$cmd")" = 1 ]; then ok "one forge script command"; else bad "want one forge script command, found: $cmd"; fi
case "$cmd" in *" --slow "*) ok "it sends with --slow" ;; *) bad "it sends without --slow" ;; esac
case "$cmd" in *" --broadcast "*) ok "it broadcasts" ;; *) bad "it does not --broadcast" ;; esac
if [[ "$cmd" =~ ^[[:space:]]*(rc=0;?[[:space:]]*)?timeout\ (-k\ [0-9]+\ )?[0-9]+\ forge\ script ]]; then
  ok "timeout bounds it"
else
  bad "no 'timeout <seconds>' in front of forge script"
fi
# shellcheck disable=SC2016 # the literal shell text to find
if grep -qF '"$rc" = 124' "$F"; then ok "a timeout has its own message"; else bad "exit 124 does not get its own message"; fi

if [ "$FAIL" = 0 ]; then printf '\033[1;32mdeploy-local: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mdeploy-local: FAILURES above\033[0m\n' >&2
exit 1
