#!/usr/bin/env bash
# Does lf-deploy keep each box's database selection?
#
#   ./dev/deploy-db-guard-test.sh
#
# Each box selects its PostgreSQL server in .env with LF_DB_TAG, LF_DB_MOUNT
# and LF_DB_VOLUME (docs/DEPLOY-RUNBOOK.md §15). Without them a compose file
# names the 14 server. This script runs dev/deploy/lf-deploy against the real
# compose files. A docker shim resolves each file with the real compose CLI and
# starts nothing, so no daemon and no database server is necessary. Compose
# restarts a service when its config hash changes. With the exact `up` flags
# that the shim accepts, an equal db hash proves that a deploy restarts no
# database.
# Runs on every signoff from dev/ci-local.sh, in a few seconds.
set -euo pipefail
cd "$(dirname "$0")/.."

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-deploy-db-guard.XXXXXX")"
DIR=""
HOLD_PID=""
cleanup() {
  if [ -n "$HOLD_PID" ]; then kill "$HOLD_PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
  if [ -n "$DIR" ]; then rm -rf "$DIR"; fi
}
trap cleanup EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }
fatal() { printf '\033[1;31m  FATAL\033[0m %s\n' "$*" >&2; exit 1; }

REAL_DOCKER="$(command -v docker)" || fatal "docker is absent"
command -v jq >/dev/null || fatal "jq is absent"
command -v flock >/dev/null || fatal "flock is absent"
export REAL_DOCKER

# The selection that both boxes hold since the PostgreSQL 18 move.
SELECTOR='LF_DB_TAG=18.7
LF_DB_MOUNT=/var/lib/postgresql
LF_DB_VOLUME=lf-db-18'
# shellcheck disable=SC2016  # the compose expressions are literal on purpose
STRIP_SELECTOR=(-e 's/\${LF_DB_TAG:-\([0-9.]*\)}/\1/' -e 's/\${LF_DB_MOUNT:-\([^}]*\)}/\1/' -e 's/\${LF_DB_VOLUME:-\([^}]*\)}/\1/')

# The hash that `up` compares for the database services. A deploy that changes
# it restarts db.
db_hash() { # directory
  (cd "$1" && LF_API_IMAGE=x:y "$REAL_DOCKER" compose config --hash 'db,db-backup' 2>/dev/null)
}

# A hash directory: the compose file, empty config, and an optional .env.
hash_dir() { # compose file, .env text (empty for none)
  local d="$TMP/hash"
  rm -rf "$d"
  mkdir -p "$d/config"
  touch "$d/config/secrets.yaml" "$d/config/config.yaml"
  if [ -n "$2" ]; then printf '%s\n' "$2" > "$d/.env"; fi
  cp "$1" "$d/compose.yaml"
  printf '%s' "$d"
}

# ---- a merge restarts no database ------------------------------------------
# The file at the base of this branch is what the box runs today, with the
# selection in its .env. A change that means to restart the database changes
# this check in the same PR (docs/DECISIONS.md, 2026-12-02 row 5).
echo "a merge restarts no database:"
# shellcheck source=dev/lib/gate-base.sh
. dev/lib/gate-base.sh
BASE="$(lf_gate_base "${CI_LOCAL_BASE_REF:-main}")"
for f in deploy/prod/compose.yaml deploy/test/compose.yaml apps/api/compose.yaml; do
  d="$(hash_dir "$f" "$SELECTOR")"
  now="$(db_hash "$d")"
  if ! git show "${BASE:-HEAD}:$f" > "$d/compose.yaml" 2>/dev/null; then
    bad "$f: cannot read it at ${BASE:-HEAD}"
    continue
  fi
  was="$(db_hash "$d")"
  if [ -n "$now" ] && [ "$now" = "$was" ]; then ok "$f (selector .env)"
  else bad "$f (selector .env): the db hash changes from '${was}' to '${now}'"
  fi
done

# ---- the defaults name the box's database ----------------------------------
# Each box's .env selects these values since the PostgreSQL 18 move. A box that
# loses its .env must start the same server on the same volume, not refuse to
# start or open another volume (docs/DECISIONS.md, 2026-12-08).
echo "the defaults name the box's database:"
box_selection() { # compose file
  local vol=db-data-pg18
  [ "$1" != deploy/prod/compose.yaml ] || vol=v2-db-data-pg18
  printf 'LF_DB_TAG=18.7\nLF_DB_MOUNT=/var/lib/postgresql\nLF_DB_VOLUME=%s' "$vol"
}
# The service hash leaves out the volume's top-level `name:`, so the resolved
# volume names are compared too.
db_target() { # directory
  printf '%s %s' "$(db_hash "$1")" \
    "$(cd "$1" && LF_API_IMAGE=x:y "$REAL_DOCKER" compose config --format json 2>/dev/null | jq -r '[.volumes[].name] | sort | join(",")')"
}
for f in deploy/prod/compose.yaml deploy/test/compose.yaml apps/api/compose.yaml; do
  selected="$(db_target "$(hash_dir "$f" "$(box_selection "$f")")")"
  bare="$(db_target "$(hash_dir "$f" "")")"
  if [ -n "${bare%% *}" ] && [ "$bare" = "$selected" ]; then ok "$f"
  else bad "$f: with no .env db is '${bare}', with the box's selection '${selected}'"
  fi
done

# ---- lf-deploy against a payload -------------------------------------------
mkdir -p "$TMP/bin" "$TMP/payload"
# lf-deploy ignores the status of some docker calls, so the shim also logs
# each unexpected call. Every check requires that log to be empty.
cat > "$TMP/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
unexpected() {
  echo "$*" >> "$LF_TEST_UNEXPECTED"
  echo "unexpected docker command: $*" >&2
  exit 2
}
case "${1:-} ${2:-}" in
  "load ")
    cat >/dev/null
    echo "Loaded image: leaguefun-api:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    ;;
  "compose --project-directory")
    # Only the resolution reaches the real CLI. Another subcommand, such as
    # `restart db`, would run against the daemon.
    [ "$#" = 10 ] && [ "$4" = --env-file ] && [ "$6" = -f ] && [ "$8 $9 ${10}" = "config --format json" ] \
      || unexpected "$@"
    exec "$REAL_DOCKER" "$@"
    ;;
  "compose ps") [ "$*" = "compose ps -q api" ] || unexpected "$@" ;;
  "compose up")
    # Another flag, such as --force-recreate, restarts db with an equal hash.
    [ "$*" = "compose up -d --remove-orphans" ] || unexpected "$@"
    LF_API_IMAGE=x:y "$REAL_DOCKER" compose config --hash 'db,db-backup' > "$LF_TEST_UP_HASH"
    ;;
  "image prune") [ "$*" = "image prune -f" ] || unexpected "$@" ;;
  *) unexpected "$@" ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/curl"
chmod +x "$TMP/bin/docker" "$TMP/bin/curl"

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

OUT="$TMP/deploy.out"
# A box: the compose file it runs today, its config, and its .env.
box() { # compose file, .env text
  rm -rf "$DIR"
  mkdir -p "$DIR/config"
  touch "$DIR/config/secrets.yaml" "$DIR/config/config.yaml"
  cp "$1" "$DIR/compose.yaml"
  printf '%s\n' "$2" > "$DIR/.env"
}
# The payload carries this compose file.
payload() { # compose file
  cp "$1" "$TMP/payload/compose.yaml"
  tar -czf "$TMP/payload.tgz" -C "$TMP/payload" image.tar.gz compose.yaml config.yaml backup.sh secrets.yaml
}
lf_deploy() {
  rm -f "$TMP/up.hash" "$TMP/unexpected"
  env LF_DEPLOY_DIR="$DIR" LF_HEALTH_PORT=18080 LF_TEST_UP_HASH="$TMP/up.hash" LF_TEST_UNEXPECTED="$TMP/unexpected" \
    PATH="$TMP/bin:${BASE_PATH:-$PATH}" bash dev/deploy/lf-deploy < "$TMP/payload.tgz" > "$OUT" 2>&1
}
refused() { # label, expected text
  local rc=0 before
  before="$(cksum < "$DIR/compose.yaml")"
  lf_deploy || rc=$?
  if [ "$rc" != 0 ] && grep -qF -- "$2" "$OUT" && [ ! -e "$TMP/up.hash" ] && [ ! -s "$TMP/unexpected" ] \
    && [ "$(cksum < "$DIR/compose.yaml")" = "$before" ]; then
    ok "$1"
  else
    bad "$1: exit $rc, want a stop with '$2' that keeps compose.yaml and runs no up"
    sed 's/^/        /' "$OUT"
    if [ -s "$TMP/unexpected" ]; then sed 's/^/        unexpected docker call: /' "$TMP/unexpected"; fi
  fi
}
deployed() { # label
  local rc=0 env_before hash_before
  env_before="$(cat "$DIR/.env")"
  hash_before="$(db_hash "$DIR")"
  lf_deploy || rc=$?
  if [ "$rc" = 0 ] && [ -s "$TMP/up.hash" ] && [ "$(cat "$TMP/up.hash")" = "$hash_before" ] \
    && [ "$(cat "$DIR/.env")" = "$env_before" ] && [ ! -s "$TMP/unexpected" ]; then
    ok "$1"
  else
    bad "$1: exit $rc, want a deploy that keeps .env and the db hash"
    sed 's/^/        /' "$OUT"
    if [ -s "$TMP/unexpected" ]; then sed 's/^/        unexpected docker call: /' "$TMP/unexpected"; fi
  fi
}
# A PATH with every tool but one. Only /usr/bin holds the tools this asks about.
path_without() {
  local d="$TMP/without-$1" f
  [ "$(command -v "$1")" = "/usr/bin/$1" ] || fatal "$1 is not in /usr/bin"
  mkdir -p "$d"
  for f in /usr/bin/*; do [ "${f##*/}" = "$1" ] || ln -s "$f" "$d/"; done
  printf '%s:/usr/local/bin:/usr/sbin' "$d"
}

for f in deploy/prod/compose.yaml deploy/test/compose.yaml; do
  echo "lf-deploy with $f:"
  DIR="/root/leaguefun-dbguard$$"

  box "$f" "$SELECTOR"
  payload "$f"
  deployed "a deploy keeps the selection and restarts no database"

  box "$f" "$SELECTOR"
  sed "${STRIP_SELECTOR[@]}" "$f" > "$TMP/literal.yaml"
  payload "$TMP/literal.yaml"
  refused "a compose file with no selector is refused" "ignores this box's database selection"

  # The selected volume is present, but on another path, and a different
  # volume backs db.
  vol="$(sed -nE 's/^      - ([a-z0-9-]+):\$\{LF_DB_MOUNT.*/\1/p' "$f")"
  [ -n "$vol" ] || fatal "$f mounts no volume at LF_DB_MOUNT"
  sed -E -e "s#^      - ${vol}:\\$\\{LF_DB_MOUNT[^}]*\\}#      - old-data:\${LF_DB_MOUNT}\n      - ${vol}:/rollback-copy#" \
    -e 's#^volumes:$#volumes:\n  old-data:\n    name: db-data-14\n    external: true#' "$f" > "$TMP/wrong.yaml"
  grep -q '^      - old-data:' "$TMP/wrong.yaml" || fatal "the wrong-volume edit did not apply to $f"
  payload "$TMP/wrong.yaml"
  refused "a selected volume that does not back db is refused" "ignores this box's database selection"

  # The Solana box shape: a tag and a mount, and no LF_DB_VOLUME.
  box "$f" "$(grep -v '^LF_DB_VOLUME=' <<<"$SELECTOR")"
  payload "$f"
  deployed "a tag and a mount with no volume deploy"
done

echo "lf-deploy refusals:"
f=deploy/prod/compose.yaml
box "$f" "$SELECTOR"
payload "$f"
BASE_PATH="$(path_without jq)" refused "a selection with no jq is refused" "jq is absent"

box "$f" "$(grep -v '^LF_DB_MOUNT=' <<<"$SELECTOR")"
refused "a partial selector is refused" "partial selector"

box "$f" "$SELECTOR"
touch "$DIR/.maintenance"
refused "a deploy during a maintenance window is refused" ".maintenance exists"
rm -f "$DIR/.maintenance"

# An orphan: the shell that took the lock is gone, and its child still holds it.
( exec 9>"$DIR/.operation.lock"; flock -n 9; sleep 300 & echo $! > "$TMP/hold.pid" )
HOLD_PID="$(cat "$TMP/hold.pid")"
if flock -n "$DIR/.operation.lock" true; then fatal "the orphan does not hold the lock"; fi
refused "a deploy while an orphan holds the lock is refused" "another operation runs in $DIR"
kill "$HOLD_PID" 2>/dev/null || true
HOLD_PID=""

if [ "$FAIL" = 0 ]; then printf '\033[1;32mdeploy db guard: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mdeploy db guard: FAILURES above.\033[0m\n' >&2
exit 1
