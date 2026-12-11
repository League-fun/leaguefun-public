#!/usr/bin/env bash
# Does a deploy fail when the zone leaves SSL mode Full (strict)?
#
#   ./dev/zone-ssl-test.sh
#
# The owner sets the mode by hand, and deploy-api.yml checks it on each deploy
# (docs/DECISIONS.md 2026-11-17). The step runs for real against a fake
# Cloudflare API on PATH. Runs on every signoff from dev/ci-local.sh, in about
# a second.
set -euo pipefail
cd "$(dirname "$0")/.."

WF=.github/workflows/deploy-api.yml
STEP="check the zone SSL mode is Full (strict)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/zone-ssl-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

script="$(awk -v name="      - name: $STEP" '
  $0 == name { found = 1; next }
  found && (/^      - name:/ || /^  [a-z]/) { exit }
  found && /^        run: \|/ { body = 1; next }
  found && body { sub(/^          /, ""); print }
' "$WF")"
[ -n "$script" ] || { bad "$WF has no step named '$STEP'"; exit 1; }

# The step must run before the deploy, so a wrong mode stops the release.
step_line="$(grep -nF -- "- name: $STEP" "$WF" | cut -d: -f1)"
deploy_line="$(grep -nxF -- "      - name: deploy" "$WF" | cut -d: -f1)"
if [ "$step_line" -lt "$deploy_line" ]; then ok "the check runs before the deploy step"
else bad "the check (line $step_line) runs after the deploy step (line $deploy_line)"; fi

# The fake API answers the zone lookup from $API/zone and the SSL setting from
# $API/mode. Each holds a mode word: `ok` (the zone exists) or a value such as
# `strict`; `deny` answers as a token without the permission, `html` as an HTML
# 502, `down` as a curl that cannot connect.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/curl" <<'EOF2'
#!/usr/bin/env bash
url=""
for a in "$@"; do case "$a" in https://*) url="$a" ;; esac; done
echo "GET $url" >> "$API/calls"
case "$url" in
  *"/zones?name="*) want="$(cat "$API/zone")" ;;
  *"/zones/zone1/settings/ssl") want="$(cat "$API/mode")" ;;
  *) echo '{"success":false}'; exit 0 ;;
esac
case "$want" in
  deny) echo '{"success":false,"errors":[{"code":9109,"message":"Unauthorized to access requested resource"}],"result":null}' ;;
  html) echo '<html>502 Bad Gateway</html>' ;;
  down) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
  ok) echo '{"success":true,"result":[{"id":"zone1"}]}' ;;
  *) printf '{"success":true,"result":{"id":"ssl","value":"%s"}}\n' "$want" ;;
esac
EOF2
chmod +x "$TMP/bin/curl"

# The step runs on GitHub's bash 5. macOS ships bash 3.2, which lacks ${x^^}.
INNER_BASH=""
# shellcheck disable=SC2016 # the inner shell expands it
for b in "$BASH" /opt/homebrew/bin/bash /usr/local/bin/bash /usr/bin/bash; do
  if [ -x "$b" ] && [ "$("$b" -c 'echo "${BASH_VERSINFO[0]}"')" -ge 4 ]; then INNER_BASH="$b"; break; fi
done
[ -n "$INNER_BASH" ] || { bad "no bash 4 or later to run the workflow step"; exit 1; }

# run MODE [ZONE_ANSWER] [ZONE_NAME]: run the step against the fake API. Prints
# its exit code.
run() {
  rm -rf "$TMP/api" && mkdir -p "$TMP/api" && : > "$TMP/api/calls"
  echo "$1" > "$TMP/api/mode"
  echo "${2:-ok}" > "$TMP/api/zone"
  (env -i PATH="$TMP/bin:/usr/bin:/bin" API="$TMP/api" ENVIRONMENT=prod CF_TOKEN=t \
    PROD_ZONE_NAME="${3-example.com}" "$INNER_BASH" -e -c "$script" > "$TMP/out" 2>&1) && echo 0 || echo 1
}

if [ "$(run strict)" = 0 ] && grep -q 'runs SSL mode Full (strict)$' "$TMP/out" && ! grep -q '::' "$TMP/out"; then
  ok "Full (strict) passes with no annotation"
else bad "Full (strict): $(cat "$TMP/out")"; fi

for m in flexible full off; do
  if [ "$(run "$m")" = 1 ] && grep -q "^::error::example.com runs SSL mode '$m'" "$TMP/out"; then ok "mode '$m' fails the deploy"
  else bad "mode '$m' did not fail: $(cat "$TMP/out")"; fi
done

if [ "$(run deny)" = 0 ] && grep -q '^::warning::CLOUDFLARE_API_TOKEN may not read the SSL mode of example.com' "$TMP/out"; then
  ok "zone found, setting denied: it warns and does not fail"
else bad "zone found, setting denied: $(cat "$TMP/out")"; fi

for m in html down; do
  if [ "$(run "$m")" = 1 ] && grep -q '^::error::could not read the SSL mode of example.com' "$TMP/out"; then ok "an unreadable setting ($m) fails the deploy"
  else bad "an unreadable setting ($m) did not fail: $(cat "$TMP/out")"; fi
done

for z in deny html down; do
  if [ "$(run strict "$z")" = 1 ] && grep -q '^::error::zone example.com not found' "$TMP/out"; then ok "an unreadable zone lookup ($z) fails the deploy"
  else bad "an unreadable zone lookup ($z) did not fail: $(cat "$TMP/out")"; fi
done

if [ "$(run strict ok "")" = 1 ] && grep -q '^::error::PROD_ZONE_NAME is required' "$TMP/out" && [ ! -s "$TMP/api/calls" ]; then
  ok "an unset zone name fails before any call"
else bad "an unset zone name: $(cat "$TMP/out")"; fi

exit "$FAIL"
