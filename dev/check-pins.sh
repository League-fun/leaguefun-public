#!/usr/bin/env bash
# Does the image's toolchain match what the repo and CI declare?
#
#   docker compose -f dev/compose.yaml run --rm tools dev/check-pins.sh
#
# This is the containerized analogue of pkg/gateway/constants_conformance_test.go,
# and it exists for the same reason. The signoff produced on this machine is the
# merge gate, so a toolchain here that differs from the one CI uses would make a
# local green mean something CI cannot reproduce — the exact failure the slither
# version-match rule already guards against, generalized to every tool.
#
# Each pin is checked against the file that DECLARES it, never against a literal
# retyped here:
#   node   .nvmrc                        (ci.yml: node-version-file)
#   pnpm   package.json packageManager
#   go     apps/api/go.mod               (ci.yml: go-version-file)
#   forge  .github/workflows/ci.yml      (foundry-toolchain `version:`)
#   solc   packages/contracts/foundry.toml
#   slither dev/ci-local.sh              (SLITHER_PIN, the value it enforces)
#   pg_dump dev/compose.yaml             (the dev server's tag, exactly)
#
# A second section checks declaring files against EACH OTHER, for pins with no
# single home because the consumer cannot read one: a GitHub Actions `services:`
# image is a literal (no ${} interpolation), and apps/api/Dockerfile is built on
# a server that has none of this repo's tooling. Asserting is the substitute for
# interpolating — the same trick the forge check already uses on ci.yml.
set -uo pipefail
cd "$(dirname "$0")/.."

FAIL=0
ok()   { printf '\033[1;32m  ok\033[0m   %-8s %s\n' "$1" "$2"; }
bad()  { printf '\033[1;31m  FAIL\033[0m %-8s want %s, image has %s\n' "$1" "$2" "$3"; FAIL=1; }
skip() { printf '\033[1;33m  skip\033[0m %-8s %s\n' "$1" "$2"; }
# bad() says "image has", which is true for the toolchain section and false for
# the cross-file one — there is no image in that comparison, only two files.
bad2() { printf '\033[1;31m  FAIL\033[0m %-8s want %s, found %s\n' "$1" "$2" "$3"; FAIL=1; }

# Collapse a stream of matches to the ONE distinct value they must all be, or
# fail with a description of what was found instead.
#
# `sort -u | head -1` is the wrong shape for every pin in this file: it picks one
# of a disagreement at random and reports it as agreement, which is precisely the
# drift the file exists to catch. Two sites here did that while a third, reading
# the same file for the same pin, treated a split as a finding in its own right —
# one helper is what stops the same input having two answers.
#
# Reads stdin rather than using `mapfile`, which is bash 4+: macOS ships 3.2, and
# the documented invocation being containerized is not a reason for a host run to
# fail obscurely.
one_of() {
  local line count=0 first="" all=""
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    count=$((count + 1))
    [ "$count" = 1 ] && first="$line"
    all="${all:+$all }$line"
  done
  case "$count" in
    1) printf '%s' "$first"; return 0 ;;
    0) printf 'none found' ;;
    *) printf '%s different ones: %s' "$count" "$all" ;;
  esac
  return 1
}

# The toolchain section compares against WHATEVER IS ON $PATH, which in the
# documented invocation is the image. Run on a host it compares the host's tools,
# and `bad()` saying "image has" would be a lie — so say which it is, once.
if [ -f /.dockerenv ]; then
  echo "toolchain pins:"
else
  echo "toolchain pins (comparing against this HOST's tools, not the image —"
  echo "  docker compose -f dev/compose.yaml run --rm tools dev/check-pins.sh):"
fi

# ---- node ----------------------------------------------------------------
want="$(tr -d ' \t\r\n' < .nvmrc)"
got="$(node --version 2>/dev/null | sed 's/^v//')"
[ "$want" = "$got" ] && ok node "$got" || bad node "$want" "${got:-absent}"

# ---- pnpm ----------------------------------------------------------------
want="$(node -p "require('./package.json').packageManager.split('@')[1]" 2>/dev/null | tr -d '\r')"
got="$(pnpm --version 2>/dev/null)"
[ -n "$want" ] && { [ "$want" = "$got" ] && ok pnpm "$got" || bad pnpm "$want" "${got:-absent}"; }

# dev/pnpm/package-lock.json pins the pnpm that the image installs with
# `npm ci`. Its version must be packageManager's, and each package's hash
# must be the one pnpm itself recorded in the leading document of
# pnpm-lock.yaml. Two tools agreeing on the bytes is the check: a bump that
# moves one lockfile and not the other fails here.
pml="$(awk 'NR > 1 && /^---$/ { exit } { print }' pnpm-lock.yaml)"
npm_dep="$(jq -r '.dependencies.pnpm // empty' dev/pnpm/package.json 2>/dev/null)"
npm_lock="$(jq -r '.packages["node_modules/pnpm"].version // empty' dev/pnpm/package-lock.json 2>/dev/null)"
pnpm_bad=""
[ -n "$want" ] && [ "$npm_dep" = "$want" ] && [ "$npm_lock" = "$want" ] \
  || pnpm_bad="version: packageManager ${want:-none}, dev/pnpm/package.json ${npm_dep:-none}, package-lock ${npm_lock:-none}"
entries="$(jq -r '.packages | to_entries[] | select(.key != "") | "\(.key | sub("^node_modules/"; ""))@\(.value.version) \(.value.integrity // "")"' dev/pnpm/package-lock.json 2>/dev/null)"
[ -n "$entries" ] || pnpm_bad="$pnpm_bad; dev/pnpm/package-lock.json has no packages"
while read -r spec integ; do
  [ -n "$spec" ] || continue
  rec="$(printf '%s\n' "$pml" | grep -A1 -E "^  '?$(printf '%s' "$spec" | sed 's/[.]/\\./g')'?:$" | sed -nE 's/^ +resolution: \{integrity: ([^}]+)\}$/\1/p')"
  [ -n "$integ" ] && [ "$rec" = "$integ" ] || pnpm_bad="$pnpm_bad; $spec: npm ${integ:-none}, pnpm-lock ${rec:-none}"
done <<< "$entries"
if [ -z "$pnpm_bad" ]; then
  ok pnpm-npm "$want, $(printf '%s\n' "$entries" | sed '/^$/d' | wc -l | tr -d ' ') hashes match pnpm-lock.yaml"
else
  bad2 pnpm-npm "dev/pnpm/package-lock.json equal to packageManager and pnpm-lock.yaml" "${pnpm_bad#; }"
fi

# ---- go ------------------------------------------------------------------
want="$(awk '/^go /{print $2; exit}' apps/api/go.mod | tr -d '\r')"
got="$(go env GOVERSION 2>/dev/null | sed 's/^go//')"
[ "$want" = "$got" ] && ok go "$got" || bad go "$want" "${got:-absent}"

# ---- foundry -------------------------------------------------------------
# ci.yml pins foundry-toolchain three times and they must agree — a split pin is
# itself a finding, which is what one_of is for.
# -A3, not -A1: the pin sits two lines below `uses:`, under `with:`.
if want="$(grep -A3 'foundry-rs/foundry-toolchain' .github/workflows/ci.yml \
             | grep -oE 'version: v[0-9]+\.[0-9]+\.[0-9]+' | grep -oE 'v[0-9.]+' | sort -u | one_of)"; then
  got="$(forge --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
  [ "${want#v}" = "$got" ] && ok forge "$got" || bad forge "$want" "${got:-absent}"
else
  bad forge "one pin in ci.yml" "$want"
fi

# ---- solc ----------------------------------------------------------------
# Foundry's SVM cache is the runtime lookup path. Test that exact path instead
# of a second solc installation that could hide an empty cache.
versions="$(tr -d '\r' < packages/contracts/foundry.toml | sed -nE 's/^[[:space:]]*solc_version[[:space:]]*=[[:space:]]*"([^"]+)"[[:space:]]*$/\1/p')"
count="$(printf '%s\n' "$versions" | sed '/^$/d' | wc -l | tr -d ' ')"
if [ "$count" != 1 ]; then
  bad2 solc "one quoted solc_version in foundry.toml" "$count declarations"
else
  want="$versions"
  compiler="${HOME:-/root}/.svm/$want/solc-$want"
  got="$("$compiler" --version 2>/dev/null | sed -nE 's/^Version: ([0-9]+\.[0-9]+\.[0-9]+).*/\1/p')"
  [ "$want" = "$got" ] && ok solc "$got (Foundry cache)" || bad solc "$want in the Foundry cache" "${got:-absent}"

  # A runnable file at SVM's path is not sufficient. Make Forge select it for a
  # new project with empty output and cache directories while downloads are off.
  if (
    scratch="$(mktemp -d "${TMPDIR:-/tmp}/lf-solc-offline.XXXXXX")" || exit 1
    [ -n "$scratch" ] && [ -d "$scratch" ] || exit 1
    trap 'rm -rf -- "$scratch"' EXIT
    mkdir -p "$scratch/src"
    printf '[profile.default]\nsrc = "src"\nsolc_version = "%s"\n' "$want" > "$scratch/foundry.toml"
    printf '// SPDX-License-Identifier: UNLICENSED\npragma solidity %s;\ncontract CompilerProbe {}\n' "$want" > "$scratch/src/CompilerProbe.sol"
    FOUNDRY_OUT="$scratch/out" FOUNDRY_CACHE_PATH="$scratch/cache" \
      forge build --root "$scratch" --offline --quiet
  ); then
    ok solc-use "Forge compiled offline with empty build caches"
  else
    bad2 solc-use "an offline compile with the cached compiler" "Forge could not compile"
  fi
fi

# ---- slither -------------------------------------------------------------
# SLITHER_PIN is the variable ci-local.sh actually compares against, so read
# that rather than the pip string in its error message.
# Leading whitespace allowed: the pins live inside a lane function, and an
# anchored grep reads them as absent — silently, as a skip.
want="$(grep -oE '^[[:space:]]*SLITHER_PIN="[0-9.]+"' dev/ci-local.sh | head -1 | cut -d'"' -f2)"
got="$(slither --version 2>/dev/null | tr -d ' \r\n')"
if [ -z "$want" ]; then
  bad2 slither "a SLITHER_PIN in dev/ci-local.sh" "none — the gate would run any version"
else
  [ "$want" = "$got" ] && ok slither "$got" || bad slither "$want" "${got:-absent}"
fi

# ---- declarations that must agree with each other ------------------------
echo
echo "cross-file pins:"

# postgres: two scopes, each with ONE tag. The boxes run the deploy files, and
# each box changes major only through an operator-run upgrade, so a merge cannot
# move them. Everything else is dev, CI and tooling. A CI `services:` block cannot
# interpolate, so asserting is the substitute. docs/ and apps/api/.planning hold
# records of what WAS used: evidence, not pins.
# git's own failure must not read as "no tags found": that reports a drift this
# file cannot see. Exit code 1 means no match; above it means git could not answer.
PG_BOX_COMPOSE=(deploy/prod/compose.yaml deploy/test/compose.yaml apps/api/compose.yaml)
PG_BOX_FILES=("${PG_BOX_COMPOSE[@]}" apps/api/db/ops/backup.sh)
pg_tags() { # label, then git pathspecs
  local label="$1" out rc tag
  shift
  out="$(git grep -hoE 'postgres:(\$\{LF_DB_TAG:-)?1[0-9]+\.[0-9]+' -- "$@" 2>&1)"
  rc=$?
  if [ "$rc" -gt 1 ]; then
    bad2 "$label" "a readable tree" "git could not scan it: $(printf '%s' "$out" | head -1)"
    return 1
  fi
  if tag="$(printf '%s\n' "$out" | sed 's/\${LF_DB_TAG:-//' | sort -u | sed '/^$/d' | one_of)"; then
    ok "$label" "${tag#postgres:}"
    PG_TAG="${tag#postgres:}"
  else
    bad2 "$label" "one tag in this scope" "$tag"
    return 1
  fi
}
# git grep answers 1 for a missing pathspec, as it does for no match.
for f in "${PG_BOX_FILES[@]}"; do [ -f "$f" ] || bad2 pg-box "$f" "no such file"; done
pg_tags pg-box "${PG_BOX_FILES[@]}"
# The default is the major every box runs. A new major refuses an old volume, so
# it moves only with a box upgrade (docs/DECISIONS.md 2026-12-08).
[ -z "$PG_TAG" ] || [ "${PG_TAG%%.*}" = 18 ] || bad2 pg-box "major 18, the one every box runs" "$PG_TAG"
# A literal tag on one service splits db from db-backup on a selected box, and
# pg_dump refuses a newer server. PGDATA in a file restarts db on merge, because
# it changes the config hash.
for f in "${PG_BOX_COMPOSE[@]}"; do
  [ -f "$f" ] || continue
  n="$(grep -c 'image: postgres:${LF_DB_TAG:-' "$f")"
  [ "$n" = 2 ] && ok pg-select "$f" || bad2 pg-select "db and db-backup on LF_DB_TAG in $f" "$n site(s)"
  ! grep -qE '^[[:space:]]*-?[[:space:]]*PGDATA[:=]' "$f" || bad2 pg-select "no PGDATA in $f" "PGDATA"
done
pg_exclude=(':(exclude)apps/api/.planning/**' ':(exclude)docs/**')
for f in "${PG_BOX_FILES[@]}"; do pg_exclude+=(":(exclude)$f"); done
PG_TAG=""
pg_tags pg-dev . "${pg_exclude[@]}"
pg_dev="$PG_TAG"

# pg_dump refuses a server newer than itself, and the failure hides inside a
# `pg_dump | psql` pipe. The image installs the newest 18 client, because PGDG
# drops older builds from its pool, so this compare is what pins it: a new
# minor fails here until dev/compose.yaml moves with it.
if [ -n "$pg_dev" ]; then
  got="$(pg_dump --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+' | head -1)"
  [ "$got" = "$pg_dev" ] && ok pg-client "$got" || bad pg-client "$pg_dev" "${got:-absent}"
fi

# apps/api/Dockerfile's base vs go.mod. A mismatch does not fail the build —
# GOTOOLCHAIN=auto downloads the newer toolchain and re-execs — so it stays
# green and silent, which is why it needs asserting rather than trusting.
want="$(awk '/^go /{print $2; exit}' apps/api/go.mod | tr -d '\r')"
got="$(grep -oE '^FROM golang:[0-9.]+' apps/api/Dockerfile | head -1 | cut -d: -f2)"
[ "$want" = "$got" ] && ok api-go "$got" || bad2 api-go "$want" "${got:-absent}"

# dev/adminseed is a second Go module with its own `go` directive. One image
# carries one toolchain, so its minor line must track apps/api's.
want_minor="$(awk '/^go /{print $2; exit}' apps/api/go.mod | cut -d. -f1,2 | tr -d '\r')"
got_minor="$(awk '/^go /{print $2; exit}' dev/adminseed/go.mod | cut -d. -f1,2 | tr -d '\r')"
[ "$want_minor" = "$got_minor" ] && ok adminseed-go "$got_minor" || bad2 adminseed-go "$want_minor (apps/api/go.mod)" "${got_minor:-absent} (dev/adminseed/go.mod)"

# abigen lives in THREE places. ci.yml is the authority and is read here once,
# for both comparisons below — reading it twice is how the two of them ended up
# with different positions on a split pin.
CI_ABIGEN=""
if ! CI_ABIGEN="$(grep -oE 'abigen@v[0-9.]+' .github/workflows/ci.yml | sort -u | one_of)"; then
  bad2 abigen "one abigen pin in ci.yml" "$CI_ABIGEN"
  CI_ABIGEN=""
fi

# 1. apps/api/Dockerfile runs `go generate ./pkg/gateway/...` at image build, so
# it produces the Gateway bindings PRODUCTION SHIPS. They must be generated by
# the same abigen CI and the e2e suite test with, or the contract call path to a
# live mainnet contract is exercised by nothing.
if [ -n "$CI_ABIGEN" ]; then
  if got="$(grep -oE 'abigen@v[0-9.]+' apps/api/Dockerfile | sort -u | one_of)"; then
    [ "$CI_ABIGEN" = "$got" ] && ok api-abigen "${got#abigen@}" || bad2 api-abigen "${CI_ABIGEN#abigen@}" "${got#abigen@}"
  else
    bad2 api-abigen "one pin in apps/api/Dockerfile" "$got"
  fi
fi

# 2. dev/Dockerfile's ARG is what generates the bindings every local signoff
# builds against — a third copy, and if it drifts the local gate certifies
# bindings neither CI nor production uses. Asked of the image, not of the ARG,
# so this is drift rather than staleness.
if [ -n "$CI_ABIGEN" ]; then
  got="abigen@v$(abigen --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
  [ "$CI_ABIGEN" = "$got" ] && ok abigen "${got#abigen@}" || bad abigen "${CI_ABIGEN#abigen@}" "${got#abigen@}"
fi

# golangci-lint: same shape, one site in ci.yml.
if want="$(grep -oE 'golangci-lint@v[0-9.]+' .github/workflows/ci.yml | sort -u | one_of)"; then
  want="${want##*@}"
  got="v$(golangci-lint version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
  [ "$want" = "$got" ] && ok golangci "$got" || bad golangci "$want" "${got:-absent}"
else
  bad2 golangci "one pin in ci.yml" "$want"
fi

# govulncheck: the image ARG, ci-local.sh and ci.yml must name one version.
img="$(grep -oE '^ARG GOVULNCHECK_VERSION=v[0-9.]+' dev/Dockerfile | head -1 | cut -d= -f2)"
if want="$(git grep -hoE 'govulncheck@v[0-9.]+' -- dev/ci-local.sh .github/workflows/ci.yml | sort -u | one_of)"; then
  want="${want##*@}"
  [ "$want" = "$img" ] || bad2 govuln-img "$want (ci.yml, ci-local.sh)" "${img:-absent} (dev/Dockerfile ARG GOVULNCHECK_VERSION)"
  got="$(go version -m "$(command -v govulncheck 2>/dev/null)" 2>/dev/null | awk '$1 == "mod" {print $3; exit}')"
  [ "$want" = "$got" ] && ok govuln "$got" || bad govuln "$want" "${got:-absent}"
else
  bad2 govuln "one pin in ci.yml and ci-local.sh" "$want"
fi
bare="$(git grep -nE 'govulncheck@latest' -- . ':(exclude)dev/check-pins.sh' 2>/dev/null | head -1)"
[ -z "$bare" ] || bad2 govuln "an exact version on every install" "$bare"

# gitleaks has no version literal in ci.yml — it runs gitleaks/gitleaks-action v3,
# which carries its own and does not expose it here. So the authority is
# dev/Dockerfile's ARG, which at least catches the image drifting from what it
# declares. The action's copy stays uncompared; that gap is real and named here
# rather than hidden by a green tick.
want="$(grep -oE '^ARG GITLEAKS_VERSION=[0-9.]+' dev/Dockerfile | head -1 | cut -d= -f2)"
got="$(gitleaks version 2>/dev/null | tr -d ' \r\n')"
[ -n "${want:-}" ] && { [ "$want" = "$got" ] && ok gitleaks "$got" || bad gitleaks "$want" "${got:-absent}"; }

# solhint lives in THREE places: the image (dev/Dockerfile ARG), the gate
# (dev/ci-local.sh SOLHINT_PIN, which refuses a mismatch the way slither's
# does) and CI (.github/workflows/ci.yml, `npx --yes solhint@X`). The image
# is the copy the gate runs, so the three must agree or a local verdict is one
# CI would not reproduce.
want="$(grep -oE '^[[:space:]]*SOLHINT_PIN="[0-9.]+"' dev/ci-local.sh | head -1 | cut -d'"' -f2)"
img="$(grep -oE '^ARG SOLHINT_VERSION=[0-9.]+' dev/Dockerfile | head -1 | cut -d= -f2)"
if ! ci="$(grep -oE 'solhint@[0-9.]+' .github/workflows/ci.yml | sort -u | one_of)"; then
  # one_of's message says whether that is NONE or SEVERAL — the drift this
  # file exists to name.
  bad2 solhint-ci "one solhint pin in ci.yml" "$ci"
  ci=""
fi
got="$(solhint --version 2>/dev/null | grep -xE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
if [ -z "$want" ]; then
  bad2 solhint "a SOLHINT_PIN in dev/ci-local.sh" "none — the gate would run any version"
else
  [ "$want" = "$got" ] && ok solhint "$got" || bad solhint "$want" "${got:-absent}"
  [ "$want" = "$img" ] || bad2 solhint-img "$want (dev/ci-local.sh)" "${img:-absent} (dev/Dockerfile ARG SOLHINT_VERSION)"
  [ -z "$ci" ] || [ "solhint@$want" = "$ci" ] || bad2 solhint-ci "solhint@$want (dev/ci-local.sh)" "$ci (.github/workflows/ci.yml)"
fi

# wrangler runs through `pnpm dlx`, outside the lockfile, with the Cloudflare
# deploy token in its environment. A range there lets the registry choose the
# code at deploy time. Every tracked reference must name the same exact version,
# and no command may run it with no version. This file is excluded because its
# own patterns match.
wrout="$(git grep -hoE 'wrangler@[^[:space:]"`]+' -- . ':(exclude)dev/check-pins.sh' 2>&1)"
wrrc=$?
if [ "$wrrc" -gt 1 ]; then
  bad2 wrangler "a readable tree" "git could not scan it: $(printf '%s' "$wrout" | head -1)"
elif wr="$(printf '%s\n' "$wrout" | sort -u | sed '/^$/d' | one_of)"; then
  if printf '%s' "$wr" | grep -qxE 'wrangler@[0-9]+\.[0-9]+\.[0-9]+'; then
    ok wrangler "${wr#wrangler@}"
  else
    bad2 wrangler "an exact x.y.z version" "$wr"
  fi
else
  bad2 wrangler "one exact version repo-wide" "$wr"
fi
bare="$(git grep -nE '(dlx|npx|exec)( --?[a-z-]+)* wrangler( |$)' -- . ':(exclude)dev/check-pins.sh' 2>/dev/null | head -1)"
[ -z "$bare" ] || bad2 wrangler "a version on every wrangler command" "$bare"

# The deploy workflow also passes the quarantine to its wrangler calls through
# the environment, so it holds if pnpm's `dlx` stops reading
# pnpm-workspace.yaml (the 12.23 notes say dlx ignores its resolution
# settings). Outside pnpm-workspace.yaml, the setting may appear exactly once:
# that workflow-level line, with the workspace value. Any other mention, in any
# case or spelling (PNPM_CONFIG_*, pnpm_config_*, --minimum-release-age,
# --config.minimumReleaseAge, -exclude, -strict), fails. Parsing values let a
# second setting through on three review rounds (docs/DECISIONS.md,
# 2026-11-30, "one exact line guards the dlx quarantine").
age_ws="$(sed -nE 's/^minimumReleaseAge:[[:space:]]*([0-9]+)[[:space:]]*$/\1/p' pnpm-workspace.yaml)"
age_hits="$(git grep -niE 'minimum[-_]?release[-_]?age' -- . ':(exclude)dev/check-pins.sh' \
  ':(exclude)*.md' ':(exclude)pnpm-lock.yaml' ':(exclude)pnpm-workspace.yaml' 2>/dev/null || true)"
age_want="^\\.github/workflows/deploy-pages\\.yml:[0-9]+:  PNPM_CONFIG_MINIMUM_RELEASE_AGE: \"$age_ws\"\$"
if [ -z "$age_ws" ]; then
  bad2 dlx-age "a minimumReleaseAge in pnpm-workspace.yaml" "none"
elif [ "$(printf '%s\n' "$age_hits" | sed '/^$/d' | wc -l | tr -d ' ')" = 1 ] \
  && printf '%s\n' "$age_hits" | grep -qE "$age_want"; then
  ok dlx-age "$age_ws minutes"
else
  bad2 dlx-age "one line, deploy-pages.yml:  PNPM_CONFIG_MINIMUM_RELEASE_AGE: \"$age_ws\"" \
    "$(printf '%s\n' "$age_hits" | sed '/^$/d' | cut -c1-120 | tr '\n' ';')"
fi

echo
echo "present and runnable:"
if ! bash dev/check-solana-toolchain.sh; then
  bad2 solana-tools "the complete pinned Solana toolchain" "a missing component or mismatched pin"
fi
# ---- present-and-runnable ------------------------------------------------
# No version to pin against, but their absence breaks a gate, and absence is
# what a fresh image regression looks like.
for t in cast anvil deno solhint govulncheck psql jq openssl gh docker; do
  command -v "$t" >/dev/null 2>&1 || { printf '\033[1;31m  FAIL\033[0m %-8s missing from the image\n' "$t"; FAIL=1; }
done

if [ "$FAIL" = "0" ]; then
  printf '\033[1;32mpins: all good\033[0m\n'
else
  printf '\033[1;31mpins: MISMATCH — the image and CI would not agree. Rebuild: docker compose -f dev/compose.yaml build\033[0m\n' >&2
fi
exit "$FAIL"
