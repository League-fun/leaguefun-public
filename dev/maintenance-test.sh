#!/usr/bin/env bash
# Tests dev/maintenance.sh against a fake Cloudflare API, and the coupling
# between the script, maintenance.yml, deploy-pages.yml and the web app.
#
#   ./dev/maintenance-test.sh
#
# The fake is a `curl` on PATH that answers from a rules file and logs each
# write. It proves the script's requests, not that Cloudflare accepts them: the
# first run on test is that proof (docs/DEPLOY-RUNBOOK.md §18).
# Runs on every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-maintenance-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

mkdir -p "$TMP/bin"
cat > "$TMP/bin/curl" <<'FAKE'
#!/usr/bin/env bash
# Fake curl: GET/POST/PATCH/PUT against $FAKE/rules.json, health from $FAKE/health.
method=GET data="" write_out="" url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    --data) data="$2"; shift 2 ;;
    -w) write_out="$2"; shift 2 ;;
    -H|-o|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "$method $url $data" >> "$FAKE/log"
rules="$FAKE/rules.json"
case "$url" in
  https://maint-project.pages.dev/)
    [ -n "$write_out" ] && printf '%s' "$(cat "$FAKE/health")"; exit 0 ;;
  */zones\?name=*)
    echo '{"success":true,"result":[{"id":"Z1","account":{"id":"A1"}}]}' ;;
  */accounts/A1/pages/projects/maint-project/domains/maint.example)
    echo "{\"success\":true,\"result\":{\"status\":\"$(cat "$FAKE/domain")\"}}" ;;
  */rulesets/phases/http_request_dynamic_redirect/entrypoint)
    if [ "$method" = PUT ]; then
      jq -c '{id:"RS1", rules:[.rules[] | . + {id:"NEW"}]}' <<<"$data" > "$rules"
      echo '{"success":true}'
    elif [ -f "$rules" ]; then jq -c '{success:true, result:.}' "$rules"
    else echo '{"success":false,"errors":[{"code":10003,"message":"not found"}]}'; fi ;;
  */rulesets/RS1/rules)
    jq -c --argjson r "$data" '.rules += [$r + {id:"NEW"}]' "$rules" > "$rules.tmp" && mv "$rules.tmp" "$rules"
    echo '{"success":true}' ;;
  */rulesets/RS1/rules/*)
    id="${url##*/}"
    if [ -f "$FAKE/refuse" ]; then echo '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}'; exit 0; fi
    jq -c --arg id "$id" --argjson r "$data" '.rules |= map(if .id == $id then $r + {id:$id} else . end)' "$rules" > "$rules.tmp" && mv "$rules.tmp" "$rules"
    echo '{"success":true}' ;;
  *) echo "{\"success\":false,\"errors\":[{\"message\":\"fake curl: unknown $url\"}]}" ;;
esac
FAKE
chmod +x "$TMP/bin/curl"

WWW='{"id":"W1","ref":"W1","description":"www to league","enabled":true,"expression":"(http.host eq \"www.example\")","action":"redirect"}'
reset() {
  rm -rf "$TMP/fake"; mkdir -p "$TMP/fake"
  echo 200 > "$TMP/fake/health"
  echo active > "$TMP/fake/domain"
  if [ "$1" = none ]; then return; fi
  jq -nc --argjson w "$WWW" --argjson extra "${2:-[]}" '{id:"RS1", rules:([$w] + $extra)}' > "$TMP/fake/rules.json"
}
run() {
  env -i PATH="$TMP/bin:/usr/bin:/bin:/usr/local/bin" FAKE="$TMP/fake" CF_API=https://cf.example \
    CLOUDFLARE_API_TOKEN=t TEST_ZONE_NAME=example.com TEST_WEB_HOST=web.example \
    TEST_MAINTENANCE_HOST=maint.example TEST_PAGES_MAINTENANCE_PROJECT=maint-project \
    bash dev/maintenance.sh "$1" test > "$TMP/out" 2>&1
}
writes() { grep -cE '^(POST|PATCH|PUT) ' "$TMP/fake/log" 2>/dev/null || true; }
mine() { jq -c '.rules[] | select(.ref == "lf_maintenance_test")' "$TMP/fake/rules.json"; }
www_kept() { [ "$(jq -c --argjson w "$WWW" '.rules[] | select(.id == "W1") == $w' "$TMP/fake/rules.json")" = true ]; }

echo "dev/maintenance.sh:"
reset some
if run status && [ "$(writes)" = 0 ] && grep -q 'off (no rule yet)' "$TMP/out"; then ok "status writes nothing"; else bad "status: $(cat "$TMP/out")"; fi

reset some
if run on && [ "$(writes)" = 1 ] && grep -q '^POST https://cf.example/zones/Z1/rulesets/RS1/rules ' "$TMP/fake/log" \
   && [ "$(mine | jq -r .enabled)" = true ] && www_kept; then ok "on with no rule adds one rule, enabled, and leaves the www rule alone"
else bad "on with no rule: $(cat "$TMP/out")"; fi
rule="$(mine)"
if [ "$(jq -r .expression <<<"$rule")" = '(http.host eq "web.example")' ] \
   && [ "$(jq -r .action_parameters.from_value.target_url.value <<<"$rule")" = https://maint.example/ ] \
   && [ "$(jq -r .action_parameters.from_value.status_code <<<"$rule")" = 302 ]; then ok "the rule sends the web host to the maintenance host with a 302"
else bad "the rule is $rule"; fi

: > "$TMP/fake/log"
if run off && [ "$(writes)" = 1 ] && grep -q '^PATCH https://cf.example/zones/Z1/rulesets/RS1/rules/NEW ' "$TMP/fake/log" \
   && [ "$(mine | jq -r .enabled)" = false ] && www_kept; then ok "off disables the same rule in place"
else bad "off: $(cat "$TMP/out")"; fi

: > "$TMP/fake/log"
if run on && [ "$(writes)" = 1 ] && [ "$(mine | jq -r .enabled)" = true ] \
   && [ "$(jq '[.rules[] | select(.ref == "lf_maintenance_test")] | length' "$TMP/fake/rules.json")" = 1 ]; then ok "on again enables it, with no second rule"
else bad "on again: $(cat "$TMP/out")"; fi

reset some
if run off && [ "$(writes)" = 0 ] && grep -q 'no rule to disable' "$TMP/out"; then ok "off with no rule writes nothing"; else bad "off with no rule: $(cat "$TMP/out")"; fi

reset some; echo 404 > "$TMP/fake/health"
if ! run on && [ "$(writes)" = 0 ] && grep -q 'answers 404, not 200' "$TMP/out"; then ok "on refuses while the maintenance page does not answer"
else bad "on with a dead page: $(cat "$TMP/out")"; fi

reset some; echo pending > "$TMP/fake/domain"
if ! run on && [ "$(writes)" = 0 ] && grep -q "is 'pending' on Pages project maint-project" "$TMP/out"; then ok "on refuses while the custom domain is not active on the project"
else bad "on with a pending domain: $(cat "$TMP/out")"; fi

reset some '[{"id":"A","ref":"lf_maintenance_test","enabled":false},{"id":"B","description":"Maintenance: test (dev/maintenance.sh)","enabled":false}]'
if ! run on && [ "$(writes)" = 0 ] && grep -q '2 redirect rules match' "$TMP/out"; then ok "two matching rules: refuses and writes nothing"
else bad "two matching rules: $(cat "$TMP/out")"; fi

reset none
if ! run on && [ "$(writes)" = 0 ] && grep -q 'has no redirect ruleset' "$TMP/out"; then ok "a zone with no redirect ruleset: refuses rather than write the whole phase"
else bad "no ruleset: $(cat "$TMP/out")"; fi
if ! grep -qE -- '-X PUT' dev/maintenance.sh; then ok "the script never PUTs a whole ruleset"; else bad "dev/maintenance.sh sends a PUT"; fi

reset some '[{"id":"A","ref":"lf_maintenance_test","enabled":false}]'; touch "$TMP/fake/refuse"
if ! run on && grep -q 'Dynamic URL Redirects > Edit' "$TMP/out"; then ok "a refused write fails and names the token permission"
else bad "refused write: $(cat "$TMP/out")"; fi

reset some
if ! env -i PATH="$TMP/bin:/usr/bin:/bin" FAKE="$TMP/fake" CLOUDFLARE_API_TOKEN=t TEST_ZONE_NAME=example.com \
     TEST_WEB_HOST=web.example TEST_MAINTENANCE_HOST=web.example TEST_PAGES_MAINTENANCE_PROJECT=maint-project \
     bash dev/maintenance.sh on test > "$TMP/out" 2>&1 \
   && grep -q 'would loop' "$TMP/out"; then ok "the same host for both refuses"
else bad "same host: $(cat "$TMP/out")"; fi

echo "the page:"
if bash dev/maintenance-assets.sh apps/maintenance > "$TMP/out" 2>&1; then ok "$(cat "$TMP/out")"; else bad "$(cat "$TMP/out")"; fi
# mutate NAME SED-EXPR [rm FILE]: a copy of the page with one change must fail.
mutate() {
  rm -rf "$TMP/page"; mkdir -p "$TMP/page"; cp -R apps/maintenance/. "$TMP/page/"
  [ -n "$2" ] && sed -i.bak -e "$2" "$TMP/page/index.html" && rm -f "$TMP/page/index.html.bak"
  [ -n "${3:-}" ] && rm "$TMP/page/$3"
  if bash dev/maintenance-assets.sh "$TMP/page" > "$TMP/out" 2>&1; then bad "the guard passed a page with $1"
  else ok "the guard fails a page with $1"; fi
}
mutate "a missing asset" "" assets/logo.svg
mutate "a remote font on a multi-line <link>" 's#href="./assets/fonts/unbounded-latin.woff2"#href="https://fonts.example/u.woff2"#'
mutate "a single-quoted remote url()" "s#url(\"./assets/background.webp\")#url('https://cdn.example/bg.webp')#"
mutate "a single-quoted missing url()" "s#url(\"./assets/background.webp\")#url('./assets/missing.webp')#"
mutate "a root-relative src" 's#src="./assets/logo.svg"#src="/assets/logo.svg"#'
mutate "a bare relative src to a missing file" 's#src="./assets/logo.svg"#src="assets/logo.svg"#' assets/logo.svg
mutate "no Content-Security-Policy in _headers" "" _headers
# mutate_headers NAME SED-EXPR: a copy whose _headers has one change must fail.
mutate_headers() {
  rm -rf "$TMP/page"; mkdir -p "$TMP/page"; cp -R apps/maintenance/. "$TMP/page/"
  sed -i.bak -e "$2" "$TMP/page/_headers" && rm -f "$TMP/page/_headers.bak"
  if bash dev/maintenance-assets.sh "$TMP/page" > "$TMP/out" 2>&1; then bad "the guard passed _headers with $1"
  else ok "the guard fails _headers with $1"; fi
}
mutate_headers "the policy commented out" 's/^  Content-Security-Policy/#  Content-Security-Policy/'
mutate_headers "a weakened policy" "s/default-src 'self'/default-src 'self' https:/"
mutate_headers "the policy moved under /assets/*" '/^  Content-Security-Policy/d; $a\
  Content-Security-Policy: default-src '"'"'self'"'"'; style-src '"'"'self'"'"' '"'"'unsafe-inline'"'"'; base-uri '"'"'none'"'"'; form-action '"'"'none'"'"''
mutate "spaces around = on a remote src" 's#src="./assets/logo.svg"#src = "https://cdn.example/logo.svg"#'
mutate "a srcset with a remote second candidate" 's#src="./assets/logo.svg"#src="./assets/logo.svg" srcset="./assets/logo.svg?v=1 1x, https://cdn.example/logo.svg 2x"#'

if bash dev/maintenance-stage.sh https://web.example apps/maintenance "$TMP/staged" > "$TMP/out" 2>&1 \
   && ! grep -q '__WEB_ORIGIN__' "$TMP/staged/index.html" \
   && grep -q 'content="90;url=https://web.example/maintenance"' "$TMP/staged/index.html" \
   && grep -q 'href="https://web.example/maintenance"' "$TMP/staged/index.html" \
   && grep -q '__WEB_ORIGIN__' apps/maintenance/index.html; then ok "staging writes the web origin into the copy's link and refresh, not the source"
else bad "staging: $(cat "$TMP/out")"; fi
if grep -qF 'dev/maintenance-stage.sh "https://${WEB_HOST}" apps/maintenance' .github/workflows/deploy-pages.yml \
   && grep -qF 'pages deploy "$RUNNER_TEMP/maintenance"' .github/workflows/deploy-pages.yml; then ok "deploy-pages.yml publishes the staged copy"
else bad "deploy-pages.yml does not publish the staged copy"; fi
if awk '/name: wait for the API deploy/{f=1} f&&/if:/{print; exit}' .github/workflows/deploy-pages.yml | grep -qF "env.APP != 'maintenance'"; then
  ok "the maintenance page publishes without waiting on the API deploy"
else bad "the API-deploy wait also blocks the maintenance page"; fi

echo "the coupling:"
WF=.github/workflows/maintenance.yml
for e in TEST PROD; do
  for v in ZONE_NAME WEB_HOST MAINTENANCE_HOST PAGES_MAINTENANCE_PROJECT; do
    if grep -qF "${e}_${v}: \${{ vars.${e}_${v} }}" "$WF"; then ok "$WF passes ${e}_${v}"; else bad "$WF does not pass ${e}_${v}"; fi
  done
  for v in PAGES_MAINTENANCE_PROJECT MAINTENANCE_HOST; do
    if grep -qF "${e}_${v}: \${{ vars.${e}_${v} }}" .github/workflows/deploy-pages.yml; then ok "deploy-pages.yml reads ${e}_${v}"
    else bad "deploy-pages.yml does not read ${e}_${v}"; fi
  done
done
# YAML reads a bare on/off as a boolean, and GitHub then refuses state=on.
if grep -qF 'options: ["status", "on", "off"]' "$WF"; then ok "$WF quotes the on and off states"
else bad "$WF must quote its state options; a bare on/off parses as a boolean"; fi
# The token reaches only code on main or prod, compared by full ref.
if grep -qF '"$GITHUB_REF" != "refs/heads/main"' "$WF" && grep -qF '"$GITHUB_REF" != "refs/heads/prod"' "$WF" \
   && ! grep -qE '"\$GITHUB_REF_NAME" *!?=' "$WF"; then ok "$WF runs only from main or prod, by full ref"
else bad "$WF lacks its full-ref guard for main and prod"; fi
if grep -qF 'dev/maintenance.sh "$STATE" "$ENVIRONMENT"' "$WF"; then ok "$WF runs dev/maintenance.sh"; else bad "$WF does not run dev/maintenance.sh"; fi

# The app's probe and the service worker must agree on one path: a navigation
# to it must reach the network, or the worker answers it with the cached app.
probe="$(sed -nE 's/^export const MAINTENANCE_PROBE_PATH = "([^"]+)";$/\1/p' packages/core/src/maintenance.ts)"
if [ -n "$probe" ] && grep -qF "/^\\${probe}\$/" apps/web/vite.config.ts; then ok "the service worker sends $probe to the network"
else bad "apps/web/vite.config.ts navigateFallbackDenylist lacks the probe path '${probe:-unread}'"; fi

[ "$FAIL" = 0 ] && printf '\033[1;32mmaintenance: all good\033[0m\n'
exit "$FAIL"
