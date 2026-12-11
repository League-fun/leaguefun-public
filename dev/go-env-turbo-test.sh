#!/usr/bin/env bash
# Does Go under turbo use the same module cache as Go in a plain shell?
#
#   ./dev/go-env-turbo-test.sh
#
# Turbo drops every variable that turbo.json does not pass through. Without
# GOPATH, Go reads ~/go/pkg/mod, which is not the leaguefun-go-mod volume, and
# each pre-push hook and signoff downloads every module again.
# The test runs the repo's turbo.json in a scratch workspace. That workspace has
# one package with each Go task of apps/api, and each task prints `go env`.
# It needs no network and no turbo cache. It runs on every signoff from
# dev/ci-local.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

VARS="GOPATH GOMODCACHE GOCACHE GOTOOLCHAIN"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-go-env-turbo-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

TURBO="$ROOT/node_modules/.bin/turbo"
[ -x "$TURBO" ] || { bad "no turbo at $TURBO (run pnpm install)"; exit 1; }

# ---- the plain shell -------------------------------------------------------
# shellcheck disable=SC2086 # VARS is a word list
want="$(go env $VARS | tr '\n' ' ')"
modcache="$(go env GOMODCACHE)"
if [ -f /.dockerenv ] || [ "${LF_IN_CONTAINER:-0}" = 1 ]; then
  if awk -v p="$modcache" '$2 == p { f = 1 } END { exit !f }' /proc/mounts; then
    ok "GOMODCACHE $modcache is a mounted volume"
  else
    bad "GOMODCACHE $modcache is not a mount; dev/compose.yaml mounts go-mod elsewhere"
  fi
fi

# ---- the scratch workspace -------------------------------------------------
tasks="$(node -e '
  const s = require(process.argv[1]).scripts;
  console.log(Object.keys(s).filter((k) => k !== "dev").join(" "));
' "$ROOT/apps/api/package.json")"
[ -n "$tasks" ] || { bad "apps/api/package.json has no Go tasks"; exit 1; }

mkdir -p "$TMP/ws/pkg"
cp "$ROOT/turbo.json" "$TMP/ws/turbo.json"
# npm, not pnpm, runs the scripts: pnpm checks the scratch install first and
# fails on an empty one. The runner only inherits what turbo passes.
node -e '
  const [ws, tasks, vars] = process.argv.slice(1);
  const fs = require("node:fs");
  const { execSync } = require("node:child_process");
  const npm = execSync("npm --version").toString().trim();
  const scripts = {};
  for (const t of tasks.split(" ")) scripts[t] = "go env " + vars + " > env-" + t.replace(":", "_");
  const w = (f, o) => fs.writeFileSync(ws + "/" + f, JSON.stringify(o));
  w("package.json", { name: "ws", private: true, packageManager: "npm@" + npm, workspaces: ["pkg"] });
  w("pkg/package.json", { name: "pkg", private: true, scripts });
  w("package-lock.json", { name: "ws", lockfileVersion: 3, requires: true, packages: {
    "": { name: "ws", workspaces: ["pkg"] },
    pkg: { name: "pkg" },
    "node_modules/pkg": { resolved: "pkg", link: true },
  } });
' "$TMP/ws" "$tasks" "$VARS"

# shellcheck disable=SC2086 # tasks is a word list
if ! (cd "$TMP/ws" && TURBO_TELEMETRY_DISABLED=1 "$TURBO" run $tasks --force --cache-dir="$TMP/cache" \
      --output-logs=errors-only > "$TMP/turbo.log" 2>&1); then
  cat "$TMP/turbo.log"
  bad "turbo could not run the scratch workspace"
  exit 1
fi

for t in $tasks; do
  got="$(tr '\n' ' ' < "$TMP/ws/pkg/env-${t/:/_}")"
  if [ "$got" = "$want" ]; then
    ok "$t under turbo: go env $VARS = $got"
  else
    bad "$t under turbo: go env $VARS = '$got', plain shell = '$want'"
  fi
done

[ "$FAIL" = 0 ] || { echo "Fix: list the variables in turbo.json globalPassThroughEnv." >&2; exit 1; }
