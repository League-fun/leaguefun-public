#!/usr/bin/env bash
# Enrol the local admin's TOTP against the RUNNING api, and prove it works.
#
#   dev/admin-totp-reset.sh     repair a running stack, then print a code
#
# WHY THIS EXISTS. dev/up.sh mints a fresh `admin_totp_enc_key` on every boot
# (`openssl rand -base64 32`), while the postgres container it talks to is
# MACHINE-WIDE: one container on one port, shared by every checkout and every
# worktree on this machine, surviving every boot. So the admin row routinely
# holds a TOTP secret sealed under a key nobody has any more.
#
# The only symptom is a 500 on POST /admin/auth/totp/verify:
#
#     adminauth: decrypt: cipher: message authentication failed
#
# which reads like a rejected code rather than a stale key — and the panel just
# says the login failed.
#
# HOW IT HAPPENS. An e2e run in a worktree re-seeds the shared database and
# enrols TOTP under that boot's key. A `dev/up.sh` from main mints a new key,
# reuses the container, sees `"totp_enrolled":true`, and skips re-enrolment.
# Every code typed into the admin panel 500s, while `dev/totp.sh` prints codes
# for a THIRD secret — main's copy of dev/.state/admin-totp-secret.txt is
# stale, because that file is per-checkout and the database is not.
#
# THE FIX IS TO STOP TRYING TO KEEP THEM IN SYNC. Enrolment is thrown away and
# redone under whatever key the API is holding right now, on every boot. The
# local admin's TOTP is a fixture, not an account anybody owns, so re-enrolling
# costs nothing — and it is the only approach that survives a database shared by
# checkouts whose `.state` directories never see each other.
#
# Deliberately NOT the alternative fix — persisting the key in dev/.state — for
# that same reason: a per-checkout key file and a machine-wide database drift
# apart the first time a second worktree boots the stack, which is exactly the
# failure above.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/dev/.state"
# shellcheck source=dev/lib/container.sh
. "$ROOT/dev/lib/container.sh"
# This checkout's stack — `leaguefun-dev-db` in the main clone, per worktree
# otherwise (dev/compose.yaml).
DB_CONTAINER="${DB_CONTAINER:-${LF_STACK_PROJECT}-dev-db}"
API_PORT="${API_PORT:-8080}"
API="http://127.0.0.1:$API_PORT"
EMAIL="${ADMIN_EMAIL:-admin@league.fun}"
PASS="${ADMIN_PASSWORD:-password}"

say()  { printf '\033[1;36m[admin-totp]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[admin-totp] %s\033[0m\n' "$*" >&2; exit 1; }

mkdir -p "$STATE"
curl -sf --max-time 5 "$API/healthz" >/dev/null 2>&1 \
  || fail "the api is not answering on $API — start the stack first (dev/up.sh)"

# Every call goes through here, so no step can succeed on a 4xx.
#
# NOT a command substitution: `fail` runs `exit`, and `x=$(api_post ...)` would
# put that exit inside a SUBSHELL, where it kills the subshell and lets the
# script march on with an empty body. (The same brace-group-versus-subshell trap
# cost this repo a run of dev/ci-local.sh that exited 0 after skipping half its
# steps.) So the body comes back in a global instead.
RESP=""
api_post() { # path [json-body] -> sets RESP; fails on any non-2xx
  local path="$1" data="${2-}" out status
  local args=(-s -w '\n%{http_code}' --max-time 10 -b "$JAR" -c "$JAR")
  if [ -n "$data" ]; then
    args+=(-H 'Content-Type: application/json' -d "$data")
  else
    args+=(-X POST)
  fi
  out=$(curl "${args[@]}" "$API$path") || fail "POST $path — no response from $API"
  status="${out##*$'\n'}"
  RESP="${out%$'\n'*}"
  case "$status" in
    2*) ;;
    *) fail "POST $path returned HTTP $status — $RESP" ;;
  esac
}

# 1. Throw the old enrolment away. Whatever key sealed it is gone; keeping it
#    is what produces the 500.
#
#    The email goes in as a psql VARIABLE rather than interpolated into the SQL.
#    ADMIN_EMAIL is overridable, and a value containing a quote would otherwise
#    break the statement or splice into it — psql's `:'name'` emits a correctly
#    quoted literal.
#
#    THE SQL ARRIVES ON STDIN, NOT VIA -c. psql only substitutes variables in
#    input it lexes itself; a -c string is handed to the server untouched, so
#    `:'email'` reaches Postgres verbatim and dies with `syntax error at or near
#    ":"`. Verified with a value containing a quote: o'brien@x.com round-trips.
docker exec -i "$DB_CONTAINER" psql -U root -d root -q -v ON_ERROR_STOP=1 \
  -v email="$EMAIL" <<'SQL' >/dev/null || fail "could not clear the enrolment — is $DB_CONTAINER running?"
UPDATE admin_users SET totp_secret_enc=NULL, totp_enrolled_at=NULL WHERE email = :'email';
SQL

# 2. Log in. With the enrolment cleared this reports totp_enrolled:false, which
#    is what unlocks the enrol endpoint.
JAR="$STATE/admin-cookies.txt"; rm -f "$JAR"
login_body="$(printf '{"email":"%s","password":"%s"}' "$EMAIL" "$PASS")"
api_post /admin/auth/login "$login_body"

# 3. Enrol and activate over the REAL endpoints. There is no dev bypass for 2FA
#    and there should not be one (docs/ADMIN_AUTH.md); this drives the same flow
#    a human would.
api_post /admin/auth/totp/enroll
uri=$(printf '%s' "$RESP" | python3 -c "import json,sys;print(json.load(sys.stdin).get('otpauth_url',''))" 2>/dev/null || true)
secret=$(printf '%s' "$uri" | sed -n 's/.*[?&]secret=\([A-Za-z2-7=]*\).*/\1/p')
[ -n "$secret" ] || fail "no TOTP secret in the enrol response — $RESP"

api_post /admin/auth/totp/activate "$(printf '{"code":"%s"}' "$(python3 "$ROOT/dev/totp.py" "$secret")")"

printf '%s\n' "$secret" >"$STATE/admin-totp-secret.txt"
printf '%s\n' "$uri" >"$STATE/admin-totp-uri.txt"

# 4. PROVE IT. This is the check that would have caught the original bug: it
#    calls the very endpoint that was returning 500, with a code minted from the
#    secret just stored, and refuses to report success on anything else. A seed
#    step that enrols without verifying is how a broken login survives a boot
#    that printed "admin seeded and TOTP-enrolled".
#
#    Verify is checked by hand rather than through api_post so the failure can
#    say what each status actually means. The whole reason this script exists is
#    that a 500 here READ like a rejected code, so a message that guessed one
#    cause would repeat the original mistake in a new place.
#    A 429 IS RETRIED, and only the verify is — never the login with it.
#    /admin/auth/login and the TOTP endpoints share one bucket (5 burst, one
#    token per 12s, keyed by IP+email), so retrying the pair costs two tokens
#    per 13-second wait that refills one: the loop falls further behind on every
#    pass. Observed exactly that way — three attempts, three 200/429 pairs.
#    Retrying the verify alone is net neutral and recovers.
#
#    This matters more than it looks: dev/up.sh now DIES when this script fails,
#    so a spurious 429 here would take a whole boot down.
#
#    The code is the NEXT window's (--ahead). Activate spent this window's, and
#    the server accepts each code once (docs/ADMIN_AUTH.md).
rm -f "$JAR"
api_post /admin/auth/login "$login_body"
status=""
for attempt in 1 2 3 4; do
  [ "$attempt" -gt 1 ] && { say "rate limited; waiting for a token (attempt $attempt/4)"; sleep 13; }
  status=$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' -b "$JAR" -c "$JAR" \
    -H 'Content-Type: application/json' \
    -d "$(printf '{"code":"%s"}' "$(python3 "$ROOT/dev/totp.py" "$secret" --ahead)")" \
    "$API/admin/auth/totp/verify")
  [ "$status" = "429" ] || break
done
if [ "$status" != "200" ]; then
  fail "verify returned HTTP $status, expected 200. What each means:
    500 — the stored secret cannot be decrypted with the API's current
          admin_totp_enc_key, which is the drift this script exists to repair;
          if it survives a re-run, the API and the database disagree about more
          than TOTP.
    401/403 — the login above left no usable session cookie (wrong credentials,
          or a disabled account).
    429 — still rate limited after four attempts; something else is hammering
          /admin/auth for this account.
    anything else — dev/.state/api.log has the request, by request_id."
fi

say "enrolled and verified against $API (secret in dev/.state/admin-totp-secret.txt)"
say "codes for this window and the next are spent; dev/totp.sh gives a fresh one within 60s"
