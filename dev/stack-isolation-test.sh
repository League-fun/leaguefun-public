#!/usr/bin/env bash
# One stack per worktree (issue #184), asserted through `docker compose config`
# rather than by booting anything.
#
#   ./dev/stack-isolation-test.sh
#
# What it holds together — eight facts in seven files, each of which a human
# would otherwise have to remember when touching one of the others:
#
#   1. dev/lib/container.sh derives a compose-legal project name per worktree
#      and `leaguefun` for the main clone.
#   2. dev/compose.yaml interpolates that name into the project, the pinned db
#      container and every volume the stack WRITES — and into nothing that is
#      shared on purpose (the content-addressed caches).
#   3. dev/compose.yaml publishes NO ports; dev/compose.ports.yaml publishes
#      them all, and only when asked for.
#   4. The ports the override publishes are exactly the ones
#      lf_forward_stack_ports maps into a tools container — the reason a gate
#      stack needs no published ports at all.
#   5. The tools service is handed LF_STACK_PROJECT, so the scripts inside it
#      boot and lock the same stack whose volumes it was given.
#   6. The two scripts that run the deno seed driver (dev/lib/e2e-stack.sh,
#      dev/entrypoints/playseed.sh) hand it the per-project db container,
#      because its psql is a `docker exec` by name.
#   7. Only the services that start solana-test-validator (solana, tools)
#      run with seccomp unconfined, because Agave requires io_uring.
#   8. The image tag is a hash of exactly the files dev/Dockerfile copies or
#      mounts, plus the platform, so worktrees share one image per toolchain.
#
# Runs on every signoff with Docker and jq from the tools image.
# Configuration checks do not change Docker state.
set -euo pipefail
cd "$(dirname "$0")/.."
# grep -q reads from a here-string, not a pipe: it exits on the first match,
# and under pipefail the writer's SIGPIPE turns a match into a failure.

# Pinned BEFORE sourcing: lf_export_stack_project persists a derived value to
# dev/.env, and a test must not rewrite the checkout's own record.
export LF_STACK_PROJECT=leaguefun LF_STACK_IMAGE_TAG=local
# shellcheck source=dev/lib/container.sh
. dev/lib/container.sh

FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

echo "stack isolation:"

# ---- 1. derivation -----------------------------------------------------------
want=leaguefun-feature_branch-1
got="$(lf_stack_project_for "/anywhere/Feature_Branch.1")"
[ "$got" = "$want" ] && ok "project name folds what compose refuses: Feature_Branch.1 -> $got" \
  || bad "derivation: want $want, got $got"
got="$(lf_stack_project_for "/x/.claude/worktrees/league-join-flow-f9f2b3")"
[ "$got" = leaguefun-league-join-flow-f9f2b3 ] && ok "project name keeps a plain worktree dir as is" \
  || bad "derivation: got $got"
got="$(lf_stack_project_for "/x/---")"
[ "$got" = leaguefun-worktree ] && ok "an all-punctuation dir still yields a legal name ($got)" \
  || bad "derivation: got $got"

# ---- 1b. a pinned project never rewrites the checkout's own record ----------
# The lock test pins LF_STACK_PROJECT=leaguefun; the image tag derived from
# that pin must not land in dev/.env (it did once — `local` over a worktree's
# slug, and the next compose call ran the main clone's image).
# On a host the tag is the hash of this tree's image inputs; in a container it
# is read from dev/.env whatever the pin says — that record is what compose
# already mounted, and the point of the container path is to agree with it.
envcopy="$(cat dev/.env 2>/dev/null || true)"
got="$(export LF_STACK_PROJECT=leaguefun; unset LF_STACK_IMAGE_TAG; . dev/lib/container.sh; printf '%s' "$LF_STACK_IMAGE_TAG")" || got="(derivation failed)"
if [ "$LF_IN_CONTAINER" = 1 ]; then
  want="$(printf '%s\n' "$envcopy" | sed -n 's/^LF_STACK_IMAGE_TAG=//p' | tail -1)"; want="${want:-local}"
else
  want="$(lf_image_tag_for "$PWD")"
fi
[ "$got" = "$want" ] && ok "a pinned project derives tag '$got' (expected '$want' here)" \
  || bad "a pinned project derived tag '$got', expected '$want'"
[ "$(cat dev/.env 2>/dev/null || true)" = "$envcopy" ] && ok "a pinned project does not touch dev/.env" \
  || bad "a pinned LF_STACK_PROJECT rewrote dev/.env"

# ---- 1c. the image tag names the toolchain ----------------------------------
# A file the Dockerfile reads but the hash skips would let two toolchains share
# a tag; a listed file the Dockerfile no longer reads makes needless tags.
in_dockerfile="$( {
  printf 'dev/Dockerfile\n'
  grep -E '^COPY ' dev/Dockerfile | grep -v -- '--from=' | awk '{ for (i = 2; i < NF; i++) if ($i !~ /^--/) print $i }'
  grep -E -- '--mount=type=bind' dev/Dockerfile | grep -oE 'source=[^, ]+' | cut -d= -f2
} | sort -u)"
listed="$(printf '%s\n' "$LF_IMAGE_INPUTS" | sort -u)"
[ "$in_dockerfile" = "$listed" ] && ok "LF_IMAGE_INPUTS is exactly what dev/Dockerfile copies and mounts" \
  || bad "LF_IMAGE_INPUTS and dev/Dockerfile disagree: $(diff <(printf '%s\n' "$listed") <(printf '%s\n' "$in_dockerfile") | grep '^[<>]' | tr '\n' ' ')"

tagdir="$(mktemp -d "${TMPDIR:-/tmp}/lf-imagetag.XXXXXX")"
trap 'rm -rf -- "$tagdir"' EXIT
for f in $LF_IMAGE_INPUTS; do
  mkdir -p "$tagdir/a/$(dirname "$f")" "$tagdir/b/$(dirname "$f")"
  cp "$f" "$tagdir/a/$f"; cp "$f" "$tagdir/b/$f"
done
ta="$(lf_image_tag_for "$tagdir/a")"
[ "$ta" = "$(lf_image_tag_for "$tagdir/b")" ] && [ "$ta" = "$(lf_image_tag_for "$PWD")" ] \
  && ok "two checkouts with the same inputs share tag $ta" || bad "the same inputs gave different tags"
printf 'unrelated\n' > "$tagdir/b/README.md"
[ "$(lf_image_tag_for "$tagdir/b")" = "$ta" ] && ok "a file outside the inputs leaves the tag alone" \
  || bad "a file outside LF_IMAGE_INPUTS changed the tag"
printf ' ' >> "$tagdir/b/package.json"
[ "$(lf_image_tag_for "$tagdir/b")" != "$ta" ] && ok "one byte in an input gives a new tag" \
  || bad "an edited input kept the old tag"
[ "$(DOCKER_DEFAULT_PLATFORM=linux/amd64 lf_image_tag_for "$tagdir/a")" != "$(DOCKER_DEFAULT_PLATFORM=linux/arm64 lf_image_tag_for "$tagdir/a")" ] \
  && ok "the platform is part of the tag" || bad "amd64 and arm64 share a tag"
rm "$tagdir/a/.nvmrc"
lf_image_tag_for "$tagdir/a" >/dev/null && bad "a missing input still produced a tag" \
  || ok "a missing input produces no tag"

# ---- 2. interpolation --------------------------------------------------------
P=lf-isotest
cfg="$(LF_STACK_PROJECT=$P LF_STACK_IMAGE_TAG=$P docker compose -f dev/compose.yaml --profile tools config 2>/dev/null)" \
  || { bad "docker compose config failed"; exit 1; }

n="$(printf '%s\n' "$cfg" | grep -cE "^\s*image: leaguefun-dev:$P\$")"
[ "$n" -ge 12 ] && ok "every service runs leaguefun-dev:\$LF_STACK_IMAGE_TAG ($n services on leaguefun-dev:$P)" \
  || bad "image tag: only $n services use leaguefun-dev:$P"
dcfg="$(LF_STACK_PROJECT=leaguefun LF_STACK_IMAGE_TAG= docker compose -f dev/compose.yaml config 2>/dev/null)"
grep -qE "^\s*image: leaguefun-dev:local\$" <<< "$dcfg" && ok "with no tag recorded, compose falls back to leaguefun-dev:local" \
  || bad "the fallback image tag moved"

grep -qx "name: $P" <<< "$cfg" && ok "project name is interpolated" || bad "project name is not $P"
grep -qE "^\s*container_name: $P-dev-db\$" <<< "$cfg" && ok "db container is $P-dev-db" \
  || bad "db container is not per project"

for v in db-data forge-out forge-cache solana-target solana-stack-target nm-root nm-web nm-admin nm-docs nm-api nm-core nm-ui nm-tokens nm-contracts nm-solana; do
  grep -qE "^\s*name: $P-$v\$" <<< "$cfg" || bad "volume $v is not per project"
done
ok "mutable stack volumes are isolated per project"

for v in go-mod go-build cargo-registry cargo-git deno-dir pnpm-home pnpm-project-store gh-config gh-data e2e-lock; do
  grep -qE "^\s*name: leaguefun-$v\$" <<< "$cfg" || bad "shared cache $v is no longer shared (or was renamed)"
done
ok "download caches keep their shared names"

json_cfg="$(LF_STACK_PROJECT=$P LF_STACK_IMAGE_TAG=$P docker compose -f dev/compose.yaml --profile tools config --format json 2>/dev/null)" \
  || { bad "docker compose JSON configuration failed"; exit 1; }
if jq -e '
  (.services.tools.volumes | map(select(.target == "/workspace/packages/solana/target")) | map(.source)) as $tools |
  [.services | to_entries[] | select(.key != "tools") | .value.volumes[]? |
    select(.target == "/workspace/packages/solana/target") | .source] as $stack |
  $tools == ["solana-target"] and ($stack | length > 0) and
  ($stack | all(. == "solana-stack-target"))
' <<< "$json_cfg" >/dev/null; then
  ok "Solana test and deployment lanes use separate target volumes"
else
  bad "Solana test and deployment target mounts are missing or shared"
fi

# Chain readiness is independent. A failed native deploy must not prevent the
# existing Base API/scheduler from starting, and native deploy cannot require
# those services or their database to be available. configgen alone waits for
# the deploy, to read its inventory; the deploy exits 0 on failure, so that
# wait never blocks Base.
if jq -e '
  (.services["solana-deploy"].depends_on | keys | sort) == ["deps", "solana"] and
  .services["solana-deploy"].environment.LF_SOLANA_RPC_URL == "http://solana:8899" and
  ([.services | to_entries[] | select(.key != "solana-deploy" and .key != "configgen") |
    (.value.depends_on // {} | keys[]) | select(. == "solana-deploy")] | length) == 0
' <<< "$json_cfg" >/dev/null && grep -q '^exit 0$' dev/entrypoints/solana-deploy.sh \
  && ! grep -q '^set -e' dev/entrypoints/solana-deploy.sh; then
  ok "native deployment and Base application readiness remain independent"
else
  bad "native deployment has cross-chain/application readiness coupling"
fi

# solana-test-validator panics where seccomp blocks io_uring. Exactly the
# services that start it run unconfined, and no others.
if jq -e '
  [.services | to_entries[] | select(.value.security_opt // [] | index("seccomp=unconfined")) | .key] | sort
  == ["solana", "tools"]
' <<< "$json_cfg" >/dev/null; then
  ok "the validator services, and only they, allow io_uring"
else
  bad "seccomp=unconfined must be on exactly the solana and tools services"
fi

# tools, and every backend one-shot and service (api, scheduler, migrate,
# adminseed): adminseed names the db container from it, which is how the
# first isolated boot failed — "No such container: leaguefun-dev-db".
n="$(printf '%s\n' "$cfg" | grep -cE "^\s*LF_STACK_PROJECT: $P\$")"
[ "$n" -ge 5 ] && ok "LF_STACK_PROJECT reaches the tools service and the backend services ($n services)" \
  || bad "LF_STACK_PROJECT reaches only $n services (need tools + api + scheduler + migrate + adminseed)"

# ---- 3. ports ---------------------------------------------------------------
if grep -qE "^ *published:" <<< "$cfg"; then
  bad "dev/compose.yaml publishes ports on its own — they belong in dev/compose.ports.yaml"
else
  ok "dev/compose.yaml publishes no ports"
fi

pcfg="$(LF_STACK_PROJECT=$P docker compose -f dev/compose.yaml -f dev/compose.ports.yaml --profile docs config 2>/dev/null)" \
  || { bad "docker compose config with the ports file failed"; exit 1; }

# ---- 4. the override's ports are the forwarder's ports ----------------------
# service:port pairs from the resolved config, in the ports file's terms...
# Anchored on both ends so an unrecognised shape fails rather than mis-parses:
# a service name with a digit or hyphen, or a nested key ending in
# "published:", would otherwise attribute a port to the previous service
# The pair count must equal the published-line count.
published="$(printf '%s\n' "$pcfg" | awk '
  /^  [A-Za-z0-9_-]+:$/ { svc=$1; sub(":","",svc) }
  /^ *published:/ { if (svc == "") { print "NO-SERVICE:" $2; next } gsub(/"/,"",$2); print svc ":" $2 }' | sort)"
npub="$(printf '%s\n' "$pcfg" | grep -cE "^ *published:")"
[ "$(printf '%s\n' "$published" | grep -c .)" = "$npub" ] && ! grep -q '^NO-SERVICE:' <<< "$published" \
  && ok "every published port was attributed to a service ($npub)" \
  || bad "published-port parse mismatch: $npub published lines, pairs: $(printf '%s' "$published" | tr '\n' ' ')"
# ...and the pairs lf_forward_stack_ports maps, read from its own source.
forwarded="$(sed -n '/^lf_forward_stack_ports()/,/^}/p' dev/lib/container.sh \
  | grep -oE '"[a-z]+:[0-9]+"' | tr -d '"' | sort)"
# docs is published for a human and never forwarded (no suite opens it).
published_nodocs="$(printf '%s\n' "$published" | grep -v '^docs:' || true)"
if [ "$published_nodocs" = "$forwarded" ]; then
  ok "the ports the override publishes are the ones the tools container forwards ($(printf '%s' "$forwarded" | tr '\n' ' '))"
else
  bad "published (minus docs) and forwarded ports differ:
    published: $(printf '%s' "$published_nodocs" | tr '\n' ' ')
    forwarded: $(printf '%s' "$forwarded" | tr '\n' ' ')"
fi
nloop="$(printf '%s\n' "$pcfg" | grep -cE '^ *host_ip: "?127\.0\.0\.1"?$' || true)"
[ "$nloop" = "$npub" ] && ok "every published port binds 127.0.0.1 ($nloop)" \
  || bad "$((npub - nloop)) of $npub published ports do not bind 127.0.0.1"
grep -q '^docs:5175$' <<< "$published" && ok "docs publishes 5175 for a human" || bad "docs port missing from the override"

# ---- 5. the seed driver is handed the per-project db container (fact 6) ----
# apps/api/tests reaches postgres with `docker exec <container> psql`
# (src/db.ts), and src/env.ts defaults the container to the main clone's.
# Two scripts run that driver — dev/lib/e2e-stack.sh for the gate and
# dev/entrypoints/playseed.sh for a human boot — and each must derive the
# name from LF_STACK_PROJECT. The first human boot in a worktree failed here:
# "No such container: leaguefun-dev-db", and the stack booted into an empty
# lobby. One string, matched whole, so the two cannot drift apart.
want='export LF_E2E_DB_CONTAINER="${LF_E2E_DB_CONTAINER:-${LF_STACK_PROJECT:-leaguefun}-dev-db}"'
for f in dev/lib/e2e-stack.sh dev/entrypoints/playseed.sh; do
  grep -qxF "$want" "$f" && ok "$f hands the seed driver \$LF_STACK_PROJECT-dev-db" \
    || bad "$f does not derive LF_E2E_DB_CONTAINER from LF_STACK_PROJECT"
done

if [ "$FAIL" = 0 ]; then printf '\033[1;32misolation: all good\033[0m\n'; exit 0; fi
printf '\033[1;31misolation: FAILURES above\033[0m\n' >&2
exit 1
