#!/usr/bin/env bash
# Does dev/deploy-order.sh hold the Pages deploy for the right API runs?
#
#   ./dev/deploy-order-test.sh
#
# A throwaway git history stands in for the repository, with the real
# deploy-api.yml in it, so the API path list is the one GitHub uses. A fake
# `gh` on PATH answers each `gh run list` with the next fixture. Runs on every
# signoff from dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-deploy-order-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# ---- history: base, web, api, beside-api, api workflow --------------------
G="$TMP/repo"
git init -q "$G"
g() { git -C "$G" -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@"; }
commit() { # <file> <message>
  mkdir -p "$G/$(dirname "$1")"
  echo "$2" >> "$G/$1"
  g add -A
  g commit -q -m "$2"
  g rev-parse HEAD
}
mkdir -p "$G/.github/workflows"
cp .github/workflows/deploy-api.yml "$G/.github/workflows/deploy-api.yml"
mkdir -p "$G/apps/web" && echo base > "$G/apps/web/a.ts"
BASE="$(commit apps/api/main.go base)"
WEB="$(commit apps/web/a.ts web)"
API="$(commit apps/api/main.go api)"
BESIDE="$(commit apps/api-docs/readme.md beside)"
APIWF="$(commit .github/workflows/deploy-api.yml workflow)"
GONE=0000000000000000000000000000000000000001
g checkout -q -b moved "$BASE"
MOVED="$(g mv apps/api/main.go apps/web/main.go && g commit -q -m moved && g rev-parse HEAD)"
g checkout -q -
g checkout -q --orphan unrelated
g rm -rqf . && echo x > "$G/x" && g add x
ORPHAN="$(g commit -q -m orphan && g rev-parse HEAD)"
g checkout -q -

# ---- a checkout that origin moves past ------------------------------------
# The Pages run checks out APIWF. Then a newer merge lands on origin and
# deploys the API first, so its commit is not in the checkout.
CO="$TMP/checkout"
g checkout -q -b pages "$APIWF"
git clone -q "$G" "$CO"
NEWER="$(commit apps/api/main.go newer)"
g checkout -q -b side "$API"
SIDE="$(commit apps/api/main.go side)"

mkdir -p "$TMP/bin"
cat > "$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = run ] || { echo "fake gh: unexpected $*" >&2; exit 2; }
echo "$*" > "$FIXTURES/args"
n="$(cat "$FIXTURES/count" 2>/dev/null || echo 0)"
n=$((n + 1))
echo "$n" > "$FIXTURES/count"
f="$FIXTURES/runs.$n"
[ -f "$f" ] || f="$(ls "$FIXTURES"/runs.* | sort -t. -k2 -n | tail -1)"
[ "$(cat "$f")" = "[ERROR]" ] && { echo "HTTP 502" >&2; exit 1; }
cat "$f"
EOF
chmod +x "$TMP/bin/gh"

# run <id> <status> <conclusion> <sha> <minute>
# A push run on <branch> (default main), titled the way deploy-api.yml titles
# it.
run() {
  local branch="${6:-main}" env=test
  case "$branch" in
    prod) env=prod ;;
  esac
  printf '{"databaseId":%s,"status":"%s","conclusion":"%s","headSha":"%s","startedAt":"2026-10-12T10:%02d:00Z","event":"push","headBranch":"%s","displayTitle":"Deploy API to %s"}' \
    "$1" "$2" "$3" "$4" "$5" "$branch" "$env"
}

# dispatch <id> <status> <conclusion> <sha> <minute> <environment> [branch]
dispatch() {
  printf '{"databaseId":%s,"status":"%s","conclusion":"%s","headSha":"%s","startedAt":"2026-10-12T10:%02d:00Z","event":"workflow_dispatch","headBranch":"%s","displayTitle":"Deploy API to %s"}' \
    "$1" "$2" "$3" "$4" "$5" "${7:-main}" "$6"
}

# check <name> <want: 0 proceed | 1 fail> <this commit> <runs>...
# Each <runs> is one `gh run list` answer, a comma-separated list of runs.
# TIMEOUT_S=0 makes a wait fail on the first poll, so a wait reads as exit 1;
# EXPECT names the line that tells a wait from a failure.
check() {
  local name="$1" want="$2" sha="$3" dir="$TMP/case$((++CASE))" i=0 rc=0
  shift 3
  mkdir -p "$dir"
  for answer in "$@"; do
    i=$((i + 1))
    echo "[$answer]" > "$dir/runs.$i"
  done
  PATH="$TMP/bin:$PATH" FIXTURES="$dir" LF_DEPLOY_ORDER_REPO="${REPO_DIR:-$G}" \
    GITHUB_REPOSITORY=League-fun/leaguefun GITHUB_SHA="$sha" \
    ENVIRONMENT="${ENV_NAME:-test}" \
    LF_DEPLOY_ORDER_POLL_S=0 LF_DEPLOY_ORDER_TIMEOUT_S="${TIMEOUT_S:-60}" \
    LF_DEPLOY_ORDER_GRACE_S="${GRACE_S:-60}" \
    dev/deploy-order.sh > "$dir/out" 2>&1 || rc=$?
  if [ "$rc" = "$want" ] && { [ -z "${EXPECT:-}" ] || grep -q "$EXPECT" "$dir/out"; }; then
    ok "$name"
  else
    bad "$name: exit $rc, want $want"
    sed 's/^/        /' "$dir/out"
  fi
  LAST="$dir"
}
CASE=0

echo "dev/deploy-order.sh:"
TIMEOUT_S=0 EXPECT="still waiting" check "no finished API run: waits" 1 "$WEB" ""
TIMEOUT_S=0 EXPECT="still waiting" check "only a cancelled API run: waits" 1 "$API" \
  "$(run 1 completed cancelled "$API" 0)"
check "the run for this push appears on a later poll: proceeds" 0 "$WEB" \
  "" \
  "$(run 1 completed success "$WEB" 0)"
check "web change, API live at the parent" 0 "$WEB" \
  "$(run 1 completed success "$BASE" 0)"
TIMEOUT_S=0 EXPECT="still waiting" check "API change, API live at the parent: waits" 1 "$API" \
  "$(run 1 completed success "$BASE" 0)"
check "API change: waits while its run is queued, then proceeds" 0 "$API" \
  "$(run 1 completed success "$BASE" 0),$(run 2 queued "" "$API" 1)" \
  "$(run 1 completed success "$BASE" 0),$(run 2 completed success "$API" 1)"
check "API change: waits while its run is in progress, then proceeds" 0 "$API" \
  "$(run 2 in_progress "" "$API" 1)" \
  "$(run 2 completed success "$API" 1)"
EXPECT="ended failure" check "the newest finished run failed: fails" 1 "$WEB" \
  "$(run 1 completed failure "$BASE" 0)"
check "an older failure, then a newer success: proceeds" 0 "$WEB" \
  "$(run 1 completed failure "$BASE" 0),$(run 2 completed success "$WEB" 1)"
TIMEOUT_S=0 EXPECT="still waiting" check "API change whose run was cancelled: waits" 1 "$API" \
  "$(run 1 completed success "$BASE" 0),$(run 2 completed cancelled "$API" 1)"
check "API change whose run was replaced by a later success: proceeds" 0 "$API" \
  "$(run 2 completed cancelled "$API" 1),$(run 3 completed success "$BESIDE" 2)"
check "a path beside apps/api is not an API path" 0 "$BESIDE" \
  "$(run 1 completed success "$API" 0)"
TIMEOUT_S=0 EXPECT="still waiting" check "the API workflow file is an API path" 1 "$APIWF" \
  "$(run 1 completed success "$BESIDE" 0)"
check "an older commit after a newer API deploy: proceeds" 0 "$WEB" \
  "$(run 1 completed success "$APIWF" 0)"
check "a failed call to GitHub is retried" 0 "$WEB" \
  "ERROR" \
  "$(run 1 completed success "$BASE" 0)"
TIMEOUT_S=0 EXPECT="still waiting" check "a file moved out of apps/api is an API change" 1 "$MOVED" \
  "$(run 1 completed success "$BASE" 0)"
TIMEOUT_S=0 EXPECT="still waiting" check "a live commit with no merge base counts as a difference" 1 "$WEB" \
  "$(run 1 completed success "$ORPHAN" 0)"
TIMEOUT_S=0 EXPECT="still waiting" check "a live API commit git cannot find counts as a difference" 1 "$WEB" \
  "$(run 1 completed success "$GONE" 0)"

# The checkout is older than origin. Failed on 2026-11-10 (run 42819379042):
# the live API ran a newer merge that contained the Pages commit.
if git -C "$CO" cat-file -e "$NEWER^{commit}" 2>/dev/null ||
  git -C "$CO" cat-file -e "$SIDE^{commit}" 2>/dev/null; then
  bad "the checkout already has the newer commits, so the cases below prove nothing"
fi
REPO_DIR="$CO" check "checkout older than origin: the API live at this commit: proceeds" 0 "$APIWF" \
  "$(run 1 completed success "$APIWF" 0)"
REPO_DIR="$CO" check "checkout older than origin: a newer descendant is live: proceeds" 0 "$APIWF" \
  "$(run 1 completed success "$NEWER" 0)"
REPO_DIR="$CO" TIMEOUT_S=0 EXPECT="still waiting" check "checkout older than origin: a newer commit that is not a descendant: waits" 1 "$APIWF" \
  "$(run 1 completed success "$SIDE" 0)"
REPO_DIR="$CO" TIMEOUT_S=0 EXPECT="still waiting" check "checkout older than origin: an older API is live: waits" 1 "$APIWF" \
  "$(run 1 completed success "$BASE" 0)"
REPO_DIR="$CO" TIMEOUT_S=0 EXPECT="still waiting" check "checkout older than origin: a live commit origin does not have: waits" 1 "$APIWF" \
  "$(run 1 completed success "$GONE" 0)"

# A rerun keeps the run's place in the list but starts later, and puts that
# run's older code live.
TIMEOUT_S=0 EXPECT="still waiting" check "a rerun of an older run is the live API" 1 "$BESIDE" \
  "$(run 1 completed success "$BASE" 5),$(run 2 completed success "$API" 1)"
check "a run waiting for approval: waits, then proceeds" 0 "$API" \
  "$(run 2 waiting "" "$API" 1)" \
  "$(run 2 completed success "$API" 1)"
check "an unreadable answer from GitHub is retried" 0 "$WEB" \
  "{" \
  "$(run 1 completed success "$BASE" 0)"
GRACE_S=0 EXPECT="no Deploy API run is queued or running" check "the live API predates this commit and no run is coming: fails after the grace period" 1 "$API" \
  "$(run 1 completed success "$BASE" 0)"

# Dispatched runs: the recovery in docs/DEPLOY-RUNBOOK.md deploys the API with
# a dispatch, and the gate has to see that deploy.
check "a successful dispatch for this environment is the live API" 0 "$BESIDE" \
  "$(run 1 completed success "$BASE" 0),$(dispatch 2 completed success "$API" 1 test)"
TIMEOUT_S=0 EXPECT="still waiting" check "a dispatch for the other environment does not count" 1 "$BESIDE" \
  "$(run 1 completed success "$BASE" 0),$(dispatch 2 completed success "$API" 1 prod)"
check "a refused dispatch does not block" 0 "$WEB" \
  "$(run 1 completed success "$BASE" 0),$(dispatch 2 completed failure "$WEB" 1 prod)"
check "a failed dispatch for this environment does not block" 0 "$WEB" \
  "$(run 1 completed success "$BASE" 0),$(dispatch 2 completed failure "$WEB" 1 test)"
check "a dispatch in progress for this environment: waits, then proceeds" 0 "$BESIDE" \
  "$(run 1 completed success "$BASE" 0),$(dispatch 2 in_progress "" "$API" 1 test)" \
  "$(run 1 completed success "$BASE" 0),$(dispatch 2 completed success "$API" 1 test)"
ENV_NAME=prod check "prod ignores push runs on main" 0 "$WEB" \
  "$(run 1 completed success "$BASE" 0 prod),$(run 2 completed failure "$WEB" 1)"
ENV_NAME=prod EXPECT="ended failure" check "prod blocks on a failed push run on prod" 1 "$WEB" \
  "$(run 1 completed failure "$BASE" 0 prod)"

TIMEOUT_S=0 EXPECT="still waiting" check "a run from before run-name (no environment in its title) does not count" 1 "$WEB" \
  "$(run 1 completed success "$WEB" 0 | sed 's/Deploy API to test/fix: something/')"
GRACE_S=0 EXPECT="none is queued or running" check "no finished run and none coming: fails after the grace period" 1 "$WEB" ""

case "$(cat "$LAST/args")" in
  *"--workflow deploy-api.yml --limit 200"*) ok "the query reads 200 Deploy API runs" ;;
  *) bad "queried: $(cat "$LAST/args")" ;;
esac

# The gate matches dispatched runs by the title deploy-api.yml gives them, so
# the title must resolve the environment with the deploy's own expression.
run_expr=$(sed -n 's/^run-name: Deploy API to //p' .github/workflows/deploy-api.yml)
env_expr=$(sed -n 's/^  ENVIRONMENT: //p' .github/workflows/deploy-api.yml)
if [ -n "$run_expr" ] && [ "$run_expr" = "$env_expr" ] &&
  grep -qF 'RUN_TITLE="Deploy API to $ENVIRONMENT"' dev/deploy-order.sh; then
  ok "deploy-api.yml's run-name matches the title the gate reads"
else
  bad "deploy-api.yml's run-name and RUN_TITLE in dev/deploy-order.sh disagree"
fi

if [ "$FAIL" = 0 ]; then printf '\033[1;32mdeploy order: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mdeploy order: FAILURES above.\033[0m\n' >&2
exit 1
