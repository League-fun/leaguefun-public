#!/usr/bin/env bash
# One-shot: the default local admin, then the wait for the seeded scheduled
# leagues, then the players who make them worth looking at. dev/up.sh sections 9
# and 10, ported verbatim in behaviour, plus the playable seed.
#
# It is the LAST service to complete and it owns the "ALL UP" line, which is why
# the playable seed hangs off it rather than off a service of its own: a step
# that finished after "ALL UP" would be a step every caller of dev/e2e.sh could
# race.
#
# EVERY step here is fatal. An `|| true` at the end, or any escape inside,
# lets the boot print "admin healthy" over an account nobody can log into. A
# local stack whose admin panel cannot be entered has not booted, so say so
# and fail the service.
#
# 2FA is mandatory by design (docs/ADMIN_AUTH.md) and there is deliberately no
# bypass — a dev-only skip is exactly the code path that escapes to production.
# So instead of weakening auth, we drive the REAL enrolment flow over HTTP.
#
# This container shares the api's network namespace (see dev/compose.yaml) so
# the API is reachable at 127.0.0.1: lf_admin_session is set `Secure`, and curl
# only accepts a Secure cookie over plain HTTP when the host is localhost.
# Reached as `api:8080` the cookie jar stays EMPTY and every call 401s.
set -euo pipefail
ROOT=/workspace
STATE="$ROOT/dev/.state"
API_PORT="${API_PORT:-8080}"
# The db container is named after the stack project (dev/compose.yaml), which
# every backend service receives as LF_STACK_PROJECT — `leaguefun-dev-db` in
# the main clone, per worktree otherwise.
DB_CONTAINER="${DB_CONTAINER:-${LF_STACK_PROJECT:-leaguefun}-dev-db}"
EMAIL=admin@league.fun
PASS=password

log() { printf '\033[1;32m[adminseed]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[adminseed] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

export PGHOST="${POSTGRES_HOST:-db}" PGUSER="${POSTGRES_USER:-root}" PGDATABASE="${POSTGRES_DB:-root}"
# psql over the compose network rather than `docker exec`; same statements.
psql_admin() { psql -tA -v ON_ERROR_STOP=1 "$@"; }

# 1. Row exists? Create through the real CLI if not (random password; we
#    overwrite the hash below so the dev credential is predictable).
#
# psql VARIABLES, not string interpolation: `:'name'` emits a correctly quoted
# literal, so an address containing a quote cannot break or splice into the
# statement. ON STDIN, NOT VIA -c: psql substitutes variables only in input it
# lexes itself; a -c string goes to the server untouched, so `:'email'` arrives
# verbatim and dies with `syntax error at or near ":"`. That exact mistake broke
# a boot on main — the count silently read 0 and the hash UPDATE silently failed.
if [ "$(psql_admin -v email="$EMAIL" <<<"SELECT count(*) FROM admin_users WHERE email = :'email';" 2>/dev/null || echo 0)" = "0" ]; then
  ( cd "$ROOT/apps/api" && go run ./cmd/adminuser create --email "$EMAIL" >/dev/null 2>&1 ) \
    || die "could not create the local admin ($EMAIL) — see the error above"
fi

# 2. Pin the password hash. dev/adminseed mirrors pkg/adminauth's argon2id
#    params and PHC encoding, so the API's own verifier accepts it.
#
# stderr is NOT discarded: if this fails silently, a boot reaches the panel
# with the random password `adminuser create` made.
hash="$( cd "$ROOT/dev/adminseed" && GOFLAGS=-mod=mod go run . "$PASS" )" \
  || die "could not generate the local admin's password hash (dev/adminseed) — see above"
[ -n "$hash" ] || die "dev/adminseed produced an empty password hash"
psql_admin -v email="$EMAIL" -v hash="$hash" >/dev/null <<'SQL' \
  || die "could not pin the local admin's password — see the psql error above"
UPDATE admin_users SET password_hash = :'hash', disabled_at=NULL WHERE email = :'email';
SQL

# 3. Enrol TOTP — UNCONDITIONALLY, even when the row says it already is.
#
# admin_totp_enc_key is minted fresh on every boot while the database is
# machine-wide, so an enrolment left by an earlier boot is sealed under a key
# nobody has any more. The panel's only symptom was a 500 from
# /admin/auth/totp/verify ("cipher: message authentication failed"), which reads
# like a rejected code rather than a stale key. dev/admin-totp-reset.sh is the
# ONE implementation, and it verifies the result rather than assuming it.
DB_CONTAINER="$DB_CONTAINER" API_PORT="$API_PORT" ADMIN_EMAIL="$EMAIL" ADMIN_PASSWORD="$PASS" \
  "$ROOT/dev/admin-totp-reset.sh" \
  || die "admin TOTP enrolment failed (see above) — the admin panel would not accept any code"

# 4. Seed one player with a working referral code. dev/up.sh otherwise seeds
#    zero users, so no code exists for a referral link or for
#    GET /auth/referral/verify to find.
#
#    is_influencer_referrer=true rather than a pro claim: UserReferralActive
#    (apps/api/pkg/badges/badges.go) treats an influencer's code as always-active, so
#    this needs no pro-purchase flow to stay verifiable. TESTC0DE is 8
#    characters, every one in apps/api/pkg/referral's Crockford-32 alphabet (excludes
#    the confusable I, L, O, U).
#
#    The upsert keeps a --keep-db reboot idempotent AND self-healing: if the
#    row exists but drifted (code cleared, influencer flag flipped), the boot
#    restores the advertised state instead of logging a seed that isn't there.
psql_admin >/dev/null <<'SQL' \
  || die "could not seed the local referral code (TESTC0DE) — see the psql error above"
INSERT INTO users (privy_user_id, username, referral_code, is_influencer_referrer)
VALUES ('did:privy:localgatekeeper', 'gatekeeper', 'TESTC0DE', true)
ON CONFLICT (privy_user_id) DO UPDATE
  SET referral_code = EXCLUDED.referral_code,
      is_influencer_referrer = EXCLUDED.is_influencer_referrer;
SQL
log "referral code seeded (TESTC0DE)"

# ---------- the seeded scheduled leagues ----------
# The scheduler's very first tick creates "Local League" (normal) and "Free
# Local" (sponsored). It runs concurrently with everything else, and in practice
# finishes in a handful of seconds — but "usually done by now" is not the
# guarantee every other step makes, so wait explicitly rather than let a green
# boot sometimes mean "the leagues are still one tick away".
wait_leagues_seeded() {
  local i count
  # 120 ticks, not 60. This starts from a HEALTHY scheduler now (compose waits on its
  # /healthz), so the budget covers the matchmaking tick rather than a cold `go run`.
  for i in $(seq 1 120); do
    count=$(curl -sf --max-time 2 "http://127.0.0.1:$API_PORT/leagues" 2>/dev/null \
      | python3 -c "import json,sys
try:
    leagues = json.load(sys.stdin)
except Exception:
    leagues = []
print(sum(1 for l in leagues if l.get('league_type') == 'scheduled'))" 2>/dev/null)
    [ "${count:-0}" -ge 2 ] && return 0
    sleep 1
  done
  die "the configured scheduled leagues (Local League, Free Local) did not both appear on GET /leagues within 120s — see: docker compose -f dev/compose.yaml logs scheduler api"
}
wait_leagues_seeded
log "scheduled leagues seeded (Local League, Free Local)"

# ---------- the playable state ----------
# ---------- the market history ----------
# The two leagues' coins have one snapshot each at this point, so the draft
# screen would show a price and nothing else. This gives it a 24h change and a
# trend line. Runs before the playable seed and before "ALL UP", for the same
# reason playseed does — see dev/entrypoints/marketseed.sh.
#
# NOT gated on LF_DEV_SEED_PLAY: that switch turns off synthetic PLAYERS, and
# the browser suite needs the prices it leaves out.
"$ROOT/dev/entrypoints/marketseed.sh" \
  || die "the market history seed failed (see above) — the draft screen has no 24h data"

# The two leagues above are EMPTY. Seat five synthetic players in them so the
# stack boots into something a player can actually meet: one active league with
# three participants, one still open with two and a free seat.
# dev/entrypoints/playseed.sh has the argument, and
# LF_DEV_SEED_PLAY=0 is the switch that turns it off (the merge gate sets it).
#
# It runs HERE, before "ALL UP", because "ALL UP" is the contract dev/e2e.sh
# waits on: anything that happens after it is something a caller can race.
"$ROOT/dev/entrypoints/playseed.sh" \
  || die "the playable seed failed (see above) — the stack booted into an empty lobby"

# "ALL UP" is a CONTRACT, not a flourish. dev/e2e.sh boots the stack and then
# greps up.sh's output for this exact string to know the boot finished
# (it gives up after 8 minutes), and dev/ci-local.sh and dev/signoff.sh both go
# through e2e.sh. The old host-process up.sh printed it as its last line; this
# is the containerized equivalent, emitted by the last one-shot to complete.
# Removing it does not fail here — it fails the merge gate, eight minutes later.
# ---------- give the generated files back to the host user ----------
# Every container in this stack runs as root, so everything written into the bind
# mount is root-owned. Docker Desktop remaps that to the invoking user; native
# Linux does not, and the result is a working tree the developer cannot delete,
# edit or `git clean`. dev/up.sh exports its own ids; this is the one place that
# knows the boot is finished and every generated file exists.
#
# Best-effort on purpose: on Docker Desktop the chown is a no-op the daemon may
# refuse, and failing the boot over cosmetics would be worse than the cosmetics.
if [ -n "${LF_HOST_UID:-}" ] && [ "${LF_HOST_UID}" != "0" ]; then
  chown -R "${LF_HOST_UID}:${LF_HOST_GID:-$LF_HOST_UID}" \
    "$STATE" \
    "$ROOT/apps/web/.env.local" \
    "$ROOT/packages/contracts/deployments" 2>/dev/null \
    || log "note: could not chown the generated files to $LF_HOST_UID (harmless on Docker Desktop)"
fi

log "ALL UP"

cat <<BANNER

  web       http://localhost:5173
  admin     http://localhost:5174
  api       http://localhost:8080  (healthz, leagues, ...)
  sched dev http://localhost:8081  (mock snapshots, matchmake, ...)
  anvil     http://localhost:8545  (chain 31337)

  admin login   admin@league.fun / password
  2FA code      ./dev/totp.sh          (mandatory — paste the 6 digits it prints)
                no bash? docker exec -w /workspace ${LF_STACK_PROJECT:-leaguefun}-api-1 dev/totp.sh
  admin bearer  $(cat "$STATE/admin-bearer.txt" 2>/dev/null)   (machine access, skips 2FA)

  logs: docker compose -f dev/compose.yaml logs -f api

BANNER
