#!/usr/bin/env bash
# Does deploy-pages.yml's push.paths filter match the files its build reads?
#
#   ./dev/deploy-paths-test.sh
#
# A commit that changes a build input and matches no filter entry deploys
# nothing to test, and prod becomes the first environment to run it.
# An entry that matches no build input deploys for a change the build ignores.
# Both directions fail here. Each input comes from the workflow itself:
#   node-version-file: X          -> X
#   pnpm install                  -> package.json, pnpm-lock.yaml, pnpm-workspace.yaml
#   pnpm --filter <name> build    -> <name> and its workspace dependencies
#   dev/<x>-stage.sh <o> apps/<d> -> apps/<d> and the staging script itself
# Runs on every signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C  # comm needs one collation for both inputs

WF=.github/workflows/deploy-pages.yml
TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-deploy-paths-test.XXXXXX")"
DEPLOY_TEST_DIR=""
trap 'rm -rf "$TMP"; if [ -n "$DEPLOY_TEST_DIR" ]; then rm -rf "$DEPLOY_TEST_DIR"; fi' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# ---- the filter ----------------------------------------------------------
# shellcheck source=dev/lib/workflow-paths.sh
. dev/lib/workflow-paths.sh
lf_workflow_push_paths "$WF" > "$TMP/patterns"

if grep -q '^BAD-SHAPE ' "$TMP/patterns"; then
  bad "$WF push.paths has an entry this test cannot read: $(sed -n 's/^BAD-SHAPE //p' "$TMP/patterns")"
fi
if [ ! -s "$TMP/patterns" ]; then
  bad "$WF has no push.paths entries this test can read"
fi

# ---- the build inputs ----------------------------------------------------
echo "$WF" > "$TMP/inputs"

nvf="$(sed -nE 's/^[[:space:]]*node-version-file:[[:space:]]*([^[:space:]]+)[[:space:]]*$/\1/p' "$WF")"
[ -n "$nvf" ] || bad "$WF has no node-version-file"
printf '%s\n' $nvf >> "$TMP/inputs"

# pnpm's own input set for an install from the root: the manifest (which also
# carries packageManager for pnpm/action-setup), the lockfile, and the workspace
# file with its overrides and policy.
if grep -qE '^[[:space:]]*- run: pnpm install' "$WF"; then
  printf '%s\n' package.json pnpm-lock.yaml pnpm-workspace.yaml >> "$TMP/inputs"
else
  bad "$WF has no 'pnpm install' step"
fi

apps="$(sed -nE 's/^[[:space:]]*run: pnpm --filter ([^[:space:]]+) build[[:space:]]*$/\1/p' "$WF")"
[ -n "$apps" ] || bad "$WF has no 'pnpm --filter <name> build' step"
root="$(pwd -P)"
for app in $apps; do
  # `<name>...` is pnpm's filter for a package and every workspace package it
  # depends on: exactly the set the build compiles.
  dirs="$(pnpm ls -r --filter "${app}..." --depth -1 --json | jq -r '.[].path')"
  [ -n "$dirs" ] || bad "pnpm resolves no workspace package for $app"
  for d in $dirs; do printf '%s\n' "${d#"$root"/}" >> "$TMP/inputs"; done
done
# A static app is staged from its own directory, with no build. A built app
# publishes a subdirectory of its output, which the build line above covers.
sed -nE 's/^.*dev\/[a-z-]+-stage\.sh [^[:space:]]+ (apps\/[a-z0-9-]+)([[:space:]].*)?$/\1/p' "$WF" >> "$TMP/inputs"
# The staging script writes the page that is published, so it is an input too.
grep -oE 'dev/[a-z-]+-stage\.sh' "$WF" >> "$TMP/inputs" || true
sort -u -o "$TMP/inputs" "$TMP/inputs"

# ---- compare ---------------------------------------------------------------
# git's `glob` pathspec has the filter's semantics: `*` stops at `/`, `**`
# crosses it.
: > "$TMP/covered"
sed 's/^/:(top)/' "$TMP/inputs" | xargs git ls-files -- > "$TMP/input-files"
echo "$WF push.paths entries:"
while IFS= read -r p; do
  git ls-files -- ":(top,glob)$p" > "$TMP/match"
  cat "$TMP/match" >> "$TMP/covered"
  if grep -qxFf "$TMP/match" "$TMP/input-files"; then ok "$p"; else bad "$p matches no file the build reads"; fi
done < <(grep -v '^BAD-SHAPE ' "$TMP/patterns")
sort -u -o "$TMP/covered" "$TMP/covered"

echo "build inputs:"
while IFS= read -r i; do
  git ls-files -- ":(top)$i" | sort > "$TMP/files"
  if [ ! -s "$TMP/files" ]; then
    bad "$i is a build input with no tracked file"
    continue
  fi
  missed="$(comm -23 "$TMP/files" "$TMP/covered")"
  if [ -z "$missed" ]; then ok "$i"
  else bad "$i: $(printf '%s\n' "$missed" | wc -l | tr -d ' ') file(s) trigger no deploy, first $(printf '%s\n' "$missed" | head -1)"
  fi
done < "$TMP/inputs"

# ---- lf-deploy rollback --------------------------------------------------
DEPLOY_TEST_DIR="/root/leaguefun-rollback$$"
mkdir -p "$DEPLOY_TEST_DIR/config" "$TMP/payload" "$TMP/bin"
printf 'services:\n  old-service: {}\n' > "$DEPLOY_TEST_DIR/compose.yaml"
printf 'old-config\n' > "$DEPLOY_TEST_DIR/config/config.yaml"
printf 'services:\n  new-service: {}\n' > "$TMP/payload/compose.yaml"
printf 'config\n' > "$TMP/payload/config.yaml"
printf '#!/bin/sh\n' > "$TMP/payload/backup.sh"
printf 'image\n' > "$TMP/payload/image.tar.gz"
cat > "$TMP/payload/secrets.yaml" <<'EOF'
gateway_signer_private_key: "signer"
privy_app_secret: "privy"
admin_totp_enc_key: "totp"
telegram_bot_token: ""
telegram_webhook_secret: ""
EOF
tar -czf "$TMP/payload.tgz" -C "$TMP/payload" image.tar.gz compose.yaml config.yaml backup.sh secrets.yaml

cat > "$TMP/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
old="leaguefun-api:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
new="leaguefun-api:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
case "${1:-} ${2:-} ${3:-} ${4:-}" in
  "load   ")
    cat >/dev/null
    echo "Loaded image: $new"
    ;;
  "compose ps -q api") echo api-container ;;
  "inspect --format {{.Config.Image}} api-container") echo "$old" ;;
  "compose up -d --remove-orphans")
    if [ "${LF_API_IMAGE:-}" = "$new" ]; then
      grep -q 'new-service' compose.yaml
      echo forward >> "$LF_DEPLOY_TEST_LOG"
    else
      [ "${LF_API_IMAGE:-}" = "$old" ]
      grep -q 'old-service' compose.yaml
      grep -qx 'old-config' config/config.yaml
      if grep -q 'new-service' compose.yaml; then
        exit 1
      fi
      echo rollback-old-compose >> "$LF_DEPLOY_TEST_LOG"
    fi
    ;;
  "image prune -f ") ;;
  *) echo "unexpected docker command: $*" >&2; exit 2 ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 1\n' > "$TMP/bin/curl"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/sleep"
chmod +x "$TMP/bin/docker" "$TMP/bin/curl" "$TMP/bin/sleep"

deploy_rc=0
PATH="$TMP/bin:$PATH" LF_DEPLOY_DIR="$DEPLOY_TEST_DIR" LF_HEALTH_PORT=18080 \
  LF_DEPLOY_TEST_LOG="$TMP/deploy.log" bash dev/deploy/lf-deploy < "$TMP/payload.tgz" \
  > "$TMP/deploy.out" 2>&1 || deploy_rc=$?
if [ "$deploy_rc" = 1 ] \
  && grep -qx 'rollback-old-compose' "$TMP/deploy.log" \
  && grep -q 'compose restored: 1; config restored: 1' "$TMP/deploy.out" \
  && cmp -s "$DEPLOY_TEST_DIR/compose.yaml" "$DEPLOY_TEST_DIR/compose.yaml.prev" \
  && cmp -s "$DEPLOY_TEST_DIR/config/config.yaml" "$DEPLOY_TEST_DIR/config/config.yaml.prev"; then
  ok "lf-deploy restores the previous compose.yaml and config.yaml before rollback up"
else
  bad "lf-deploy did not restore compose.yaml and config.yaml before rollback up"
  sed 's/^/        /' "$TMP/deploy.out"
fi

if [ "$FAIL" = 0 ]; then printf '\033[1;32mdeploy paths: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mdeploy paths: FAILURES above. Edit push.paths in %s.\033[0m\n' "$WF" >&2
exit 1
