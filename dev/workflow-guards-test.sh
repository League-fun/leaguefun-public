#!/usr/bin/env bash
# Static checks on the deploy workflows and on published docker ports.
#
#   ./dev/workflow-guards-test.sh
#
# The wrong-ref guards compare the full ref (`refs/heads/<branch>`), because
# GITHUB_REF_NAME is also a tag's name: a tag called `prod` would pass a
# branch-name check. SSH host keys are always pinned, never trusted on first use.
# A `docker run -p` must bind 127.0.0.1: these containers have no auth. Every
# remote action is pinned by commit SHA.
# Runs on every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."

FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

for wf in .github/workflows/deploy-api.yml .github/workflows/deploy-pages.yml; do
  if grep -nE '"\$GITHUB_REF_NAME" *!?=' "$wf"; then
    bad "$wf compares GITHUB_REF_NAME in a guard"
  else
    ok "$wf guards do not compare GITHUB_REF_NAME"
  fi
  n="$(grep -cE '"\$GITHUB_REF" *!?= *"refs/heads/' "$wf" || true)"
  if [ "$n" -ge 1 ]; then ok "$wf guards compare refs/heads/ ($n)"
  else bad "$wf has $n full-ref guards, expected 1"; fi
done

# A tag or branch can move to new code, and that code runs with the deploy
# secrets. Every remote action is pinned by commit SHA (docs/DECISIONS.md,
# 2026-11-16). A local `./` action and a `docker://` image with a digest are
# immutable.
unpinned_uses() {
  grep -nHE '^[[:space:]]*(-[[:space:]]+)?uses:' "$@" \
    | sed -E 's/[[:space:]]+#.*$//' \
    | grep -vE "uses:[[:space:]]+[\"']?(\./|docker://[^@[:space:]]+@sha256:[0-9a-f]{64}[\"']?$|[^@[:space:]]+@[0-9a-f]{40}[\"']?$)" || true
}
pin_tmp="$(mktemp -d)"
printf '      - uses: actions/checkout@v7\n        uses: ./.github/actions/x\n      - uses: actions/cache@0123456789abcdef0123456789abcdef01234567 # v6.1.0\n      - uses: docker://alpine:3\n      - uses: docker://alpine@sha256:%064d\n' 0 > "$pin_tmp/wf.yml"
probe="$(unpinned_uses "$pin_tmp/wf.yml")"
rm -rf "$pin_tmp"
if [ "$(wc -l <<<"$probe" | tr -d ' ')" = 2 ] && grep -qF 'checkout@v7' <<<"$probe" && grep -qF 'docker://alpine:3' <<<"$probe"; then
  ok "the SHA-pin guard flags a tag and a docker image without a digest"
else
  bad "the SHA-pin guard did not flag exactly the two unpinned probe lines: $probe"
fi
unpinned="$(unpinned_uses .github/workflows/*.yml .github/workflows/*.yaml .github/actions/*/action.yml .github/actions/*/action.yaml 2>/dev/null)"
if [ -z "$unpinned" ]; then ok "every workflow and composite action uses a 40-hex commit SHA"
else bad "an action is not pinned by commit SHA:
$unpinned"; fi

if grep -rn 'accept-new' .github/workflows/; then
  bad "a workflow trusts SSH host keys on first use (accept-new)"
else
  ok "no workflow uses StrictHostKeyChecking=accept-new"
fi

# A multi-line `docker run` and a PUBLISH=(-p ...) array both match.
bare="$(grep -rnE --include='*.sh' -- '(^|[[:space:]=(])-p[[:space:]]+"?[^ "]*:[0-9]+' dev apps/api/db \
  | grep -vE -- '-p "?127\.0\.0\.1:|psql|workflow-guards-test' || true)"
if [ -z "$bare" ]; then ok "no script publishes a docker port without 127.0.0.1"
else bad "docker port published on all interfaces:
$bare"; fi

# The edge cache report is report-only, so it must reach its own output. Run it
# under `bash -e`, as Actions does, against a shell with no chunk link.
step='report whether the edge caches a chunk'
script="$(awk -v step="      - name: $step" '
  $0 == step { found = 1; next }
  found && /^      - name:/ { exit }
  found && /^        run: \|/ { body = 1; next }
  found && body { sub(/^          /, ""); print }
' .github/workflows/deploy-pages.yml)"
fake="$(mktemp -d)"
printf '#!/bin/sh\necho "<html>a challenge page</html>"\n' > "$fake/curl"
chmod +x "$fake/curl"
if [ -z "$script" ]; then
  bad "deploy-pages.yml has no step named '$step'"
elif out="$(WEB_HOST=example.test PATH="$fake:$PATH" bash -e -c "$script" 2>&1)" \
  && grep -q 'NOTE: no chunk found' <<<"$out"; then
  ok "the edge cache report reaches its note when the shell names no chunk"
else
  bad "the edge cache report stopped before its note under bash -e: $out"
fi
rm -rf "$fake"

# The secrets step reads <ENV>_SOLANA_DEPLOYMENT_JSON to require solana_rpc_url,
# and the payload step templates it into config.yaml. A deploy environment
# missing from either step deploys with settlement.solana empty.
envs="$(sed -nE 's/^ *options: \[(.*)\]$/\1/p' .github/workflows/deploy-api.yml | tr -d ' ' | tr ',' ' ')"
[ -n "$envs" ] || bad "deploy-api.yml lists no deploy environments"
for e in $envs; do
  v="${e^^}_SOLANA_DEPLOYMENT_JSON"
  n="$(grep -cF "$v: \${{ vars.$v }}" .github/workflows/deploy-api.yml || true)"
  if [ "$n" = 2 ]; then ok "deploy-api.yml passes $v to both steps"
  else bad "deploy-api.yml passes $v $n times, expected 2 (secrets and payload steps)"; fi
done

if grep -qF 'Cloudflare Analytics token, site tag, and host must all be set or all be empty' .github/workflows/deploy-api.yml \
  && grep -qF 'analytics_parts" != 0' .github/workflows/deploy-api.yml \
  && grep -qF 'analytics_parts" != 3' .github/workflows/deploy-api.yml; then
  ok "deploy-api.yml rejects partial Cloudflare Web Analytics configuration"
else
  bad "deploy-api.yml does not reject partial Cloudflare Web Analytics configuration"
fi

if grep -qF -- '- name: check Cloudflare Web Analytics access' .github/workflows/deploy-api.yml \
  && grep -qF 'rumPageloadEventsAdaptiveGroups(limit: 1' .github/workflows/deploy-api.yml \
  && grep -qF 'requestHost: $host' .github/workflows/deploy-api.yml \
  && grep -qF 'date -u -d yesterday' .github/workflows/deploy-api.yml \
  && grep -qF '::error::Cloudflare Web Analytics GraphQL query failed' .github/workflows/deploy-api.yml \
  && grep -qF '::warning::Cloudflare Web Analytics returned no rows' .github/workflows/deploy-api.yml; then
  ok "deploy-api.yml checks configured Web Analytics access over yesterday"
else
  bad "deploy-api.yml does not contain the read-only Web Analytics deploy check"
fi

analytics_step='check Cloudflare Web Analytics access'
analytics_script="$(awk -v step="      - name: $analytics_step" '
  $0 == step { found = 1; next }
  found && /^      - name:/ { exit }
  found && /^        run: \|/ { body = 1; next }
  found && body { sub(/^          /, ""); print }
' .github/workflows/deploy-api.yml)"
analytics_tmp="$(mktemp -d)"
cat > "$analytics_tmp/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then
    shift
    output="$1"
  fi
  shift
done
cp "$ANALYTICS_RESPONSE" "$output"
printf '%s' "$ANALYTICS_STATUS"
EOF
chmod +x "$analytics_tmp/curl"
printf '{"data":{"viewer":{"accounts":[{"rumPageloadEventsAdaptiveGroups":[]}]}}}\n' > "$analytics_tmp/zero.json"
printf '{"data":null,"errors":[{"message":"forbidden"}]}\n' > "$analytics_tmp/error.json"
analytics_env=(
  ENVIRONMENT=test
  CLOUDFLARE_ACCOUNT_ID=account
  TEST_CLOUDFLARE_ANALYTICS_TOKEN=secret-token
  TEST_CLOUDFLARE_SITE_TAG=site-tag
  TEST_CLOUDFLARE_HOST=example.test
  PATH="$analytics_tmp:$PATH"
)
if [ -z "$analytics_script" ]; then
  bad "deploy-api.yml has no executable Web Analytics check"
elif output="$(env "${analytics_env[@]}" ANALYTICS_RESPONSE="$analytics_tmp/zero.json" ANALYTICS_STATUS=200 \
  bash -c "$analytics_script" 2>&1)" \
  && grep -qF '::warning::Cloudflare Web Analytics returned no rows' <<<"$output" \
  && ! grep -qF 'secret-token' <<<"$output"; then
  ok "the Web Analytics check warns on zero rows without printing its token"
else
  bad "the Web Analytics zero-row check failed: $output"
fi
if output="$(env "${analytics_env[@]}" ANALYTICS_RESPONSE="$analytics_tmp/error.json" ANALYTICS_STATUS=200 \
  bash -c "$analytics_script" 2>&1)"; then
  bad "the Web Analytics check accepted a GraphQL error"
elif grep -qF '::error::Cloudflare Web Analytics GraphQL query failed' <<<"$output"; then
  ok "the Web Analytics check rejects GraphQL errors"
else
  bad "the Web Analytics GraphQL error was not named: $output"
fi
if output="$(env "${analytics_env[@]}" ANALYTICS_RESPONSE="$analytics_tmp/error.json" ANALYTICS_STATUS=403 \
  bash -c "$analytics_script" 2>&1)"; then
  bad "the Web Analytics check accepted an authentication error"
elif grep -qF '::error::Cloudflare Web Analytics authentication or request failed with HTTP 403' <<<"$output"; then
  ok "the Web Analytics check rejects authentication errors"
else
  bad "the Web Analytics authentication error was not named: $output"
fi
rm -rf "$analytics_tmp"

# A runner cannot read api.league.fun: the zone challenges it. A docs publish
# that depends on a live read never runs (docs/DECISIONS.md, 2026-11-06).
docs_if="$(grep -A1 -F -- '- name: publish docs' .github/workflows/deploy-pages.yml | sed -nE 's/^ *if: //p')"
if [ "$docs_if" = "env.APP == 'both' || env.APP == 'docs'" ]; then
  ok "deploy-pages.yml publishes the docs on the app choice alone"
else bad "the docs publish has another condition: $docs_if"; fi

# The Docker daemon on the boxes sets no log limit, so each deploy service sets
# its own (docs/DECISIONS.md 2026-11-16). A new service without it would grow
# its log until the disk fills. db and db-backup wait for a change that restarts
# them anyway, because a log option changes their config hash. `--profile tunnel`
# includes cloudflared, which a plain `config` leaves out.
for f in deploy/prod/compose.yaml deploy/test/compose.yaml; do
  unlimited="$(LF_API_IMAGE=check docker compose -f "$f" --profile tunnel config --format json \
    | jq -r '.services | to_entries[] | select(.key != "db" and .key != "db-backup") | select(.value.logging.driver != "json-file" or (.value.logging.options["max-size"] // "") == "" or (.value.logging.options["max-file"] // "") == "") | .key')" \
    || { bad "$f: docker compose config failed"; continue; }
  if [ -z "$unlimited" ]; then ok "$f: every service but db and db-backup rotates its log"
  else bad "$f: no log limit on: $(echo $unlimited)"; fi
done

# The TLS check needs no Cloudflare token: the deploy token has no zone
# settings scope. The runbook step that its error names must exist.
wf=.github/workflows/deploy-api.yml
tls_step="$(awk '/- name: check the API host refuses TLS 1.1/{f=1;print;next} f&&/- name:/{exit} f' "$wf")"
if [ -n "$tls_step" ] && ! grep -q CLOUDFLARE_API_TOKEN <<<"$tls_step" && grep -q 'shake tls1_1' <<<"$tls_step" \
  && grep -qF 'Minimum TLS Version' docs/DEPLOY-RUNBOOK.md; then ok "$wf checks TLS 1.1 from outside, with no token"
else bad "$wf must check TLS 1.1 with a handshake and no Cloudflare token, and the runbook must name the setting"; fi

# The Go cache steps, dev/lib/go-cache.sh and the image build must agree. Each
# mismatch only makes the build slow, so no other step fails on it.
step_of() { awk -v n="- name: $1" 'index($0,n){f=1;print;next} f&&/- name:/{exit} f' "$wf"; }
restore_step="$(step_of 'restore the Go caches')"
inject_step="$(step_of 'inject the Go caches into BuildKit')"
extract_step="$(step_of 'extract the Go caches from BuildKit')"
save_step="$(step_of 'save the Go caches')"
cache_id="$(sed -nE 's/^ *id: ([^ ]+)$/\1/p' <<<"$restore_step")"
extract_id="$(sed -nE 's/^ *id: ([^ ]+)$/\1/p' <<<"$extract_step")"
cache_path="$(sed -nE 's/^ *path: ([^ ]+)$/\1/p' <<<"$restore_step")"
save_path="$(sed -nE 's/^ *path: ([^ ]+)$/\1/p' <<<"$save_step")"

# The cache mounts live in one builder, so the copies and the build must name it.
build_builder="$(sed -nE 's/^ *docker buildx build --builder ([^ ]+) .*/\1/p' "$wf")"
script_args="$(grep -hoE 'dev/lib/go-cache\.sh (inject|extract) [^ ]+ [^ ]+$' <<<"$inject_step$extract_step" | sort)"
want_args="$(printf 'dev/lib/go-cache.sh extract %s %s\ndev/lib/go-cache.sh inject %s %s\n' \
  "$build_builder" "$cache_path" "$build_builder" "$cache_path")"
if [ -n "$build_builder" ] && [ -n "$cache_path" ] && [ "$script_args" = "$want_args" ] \
  && [ "$save_path" = "$cache_path" ] \
  && grep -qE "^ *find $cache_path -exec touch -c -h \{\} \+$" <<<"$inject_step"; then
  ok "$wf restores, refreshes, injects, extracts and saves one directory ($cache_path) on the build's builder ($build_builder)"
else bad "$wf: the Go cache steps must use one directory and the builder of the image build"; fi

# Each Go cache step's condition is compared whole, not by pattern. Prod must
# skip every step: a main-branch job can write the cache that these steps
# restore (docs/DECISIONS.md, 2026-11-17). A cache-hit read from the wrong
# step id is empty, so every run extracts and saves. A save of a failed
# extraction would store a partial cache. A change to any condition must
# change this list too.
noprod="if: env.ENVIRONMENT != 'prod'"
hit="steps.$cache_id.outputs.cache-hit"
conds_ok=1
for pair in \
  "restore_step|$noprod" \
  "inject_step|$noprod && $hit == 'true'" \
  "extract_step|$noprod && $hit != 'true'" \
  "save_step|$noprod && $hit != 'true' && steps.$extract_id.outcome == 'success'"; do
  var="${pair%%|*}" want="${pair#*|}"
  got="$(sed -nE 's/^ *(if: .*)$/\1/p' <<<"${!var}")"
  [ "$got" = "$want" ] || { conds_ok=0; echo "    ${var%_step}: '$got', want '$want'"; }
done
if [ -n "$cache_id" ] && [ -n "$extract_id" ] && [ "$conds_ok" = 1 ] \
  && [ "$(grep -cE "^ *- name: (restore|inject|extract|save) the Go caches" "$wf")" = 4 ] \
  && ! grep -qE '^ *restore-keys:' <<<"$restore_step" \
  && grep -qE "^ *key: \\$\{\{ steps\.$cache_id\.outputs\.cache-primary-key \}\}$" <<<"$save_step"; then
  ok "$wf skips every Go cache step on prod, injects only a hit, and saves only a miss that extracted"
else bad "$wf: the 4 Go cache steps must have the conditions above, no restore-keys, and the restore step's key"; fi

if grep -qF "hashFiles('apps/api/go.sum', 'apps/api/Dockerfile')" <<<"$restore_step" \
  && grep -qE '^ *-t "\$IMAGE_REPO:.* apps/api$' "$wf"; then
  ok "$wf keys the Go cache on go.sum and the Dockerfile it builds"
else bad "$wf must build apps/api and key the Go cache on apps/api/go.sum and apps/api/Dockerfile"; fi

# BuildKit finds a cache mount by its target. A mount the script does not copy
# starts empty, and an option such as id= makes another mount.
df_mounts="$(grep -oE -- '--mount=type=cache,[^ ]+' apps/api/Dockerfile | sort -u)"
df_targets="$(sed -nE 's/^--mount=type=cache,target=([^ ,]+)$/\1/p' <<<"$df_mounts")"
script_targets="$(sed -nE 's/^GO_CACHE_MOUNTS="(.*)"$/\1/p' dev/lib/go-cache.sh | tr ' ' '\n' | sort -u)"
if [ -n "$df_targets" ] && [ "$(wc -l <<<"$df_mounts")" = "$(wc -l <<<"$df_targets")" ] \
  && [ "$df_targets" = "$script_targets" ]; then
  ok "dev/lib/go-cache.sh copies every cache mount of apps/api/Dockerfile ($(echo $df_targets))"
else bad "dev/lib/go-cache.sh copies '$(echo $script_targets)', but apps/api/Dockerfile mounts '$(echo $df_mounts)'"; fi
if grep -qE '^GO_CACHE_IMAGE="[^ @"]+@sha256:[0-9a-f]{64}"$' dev/lib/go-cache.sh; then
  ok "dev/lib/go-cache.sh pins its image by digest"
else bad "dev/lib/go-cache.sh must pin GO_CACHE_IMAGE by digest"; fi

if [ "$FAIL" = 0 ]; then printf '\033[1;32mworkflow guards: all good\033[0m\n'; exit 0; fi
exit 1
