#!/usr/bin/env bash
# Does the backup sidecar retry soon after a failed dump, and only then?
#
#   ./dev/backup-loop-test.sh
#
# A fake pg_dump fails a set number of times, then succeeds. A fake sleep
# records each wait and stops the loop after the last one, so the test needs no
# database and runs in about a second. Runs on every signoff from
# dev/ci-local.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

F="${BACKUP_SH:-$PWD/apps/api/db/ops/backup.sh}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/backup-loop-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

mkdir -p "$TMP/bin"
# pg_dump fails while the count file is under $TMP/fails, like a db that is
# still starting after a host reboot.
cat > "$TMP/bin/pg_dump" <<EOF
#!/usr/bin/env bash
n=\$(( \$(cat "$TMP/dumps" 2>/dev/null || echo 0) + 1 ))
echo "\$n" > "$TMP/dumps"
[ "\$n" -gt "\$(cat "$TMP/fails")" ] || { echo "the database system is starting up" >&2; exit 1; }
echo "SELECT 1;"
EOF
# sleep records its argument and stops the loop after $TMP/waits waits.
cat > "$TMP/bin/sleep" <<EOF
#!/usr/bin/env bash
echo "\$1" >> "$TMP/slept"
[ "\$(wc -l < "$TMP/slept")" -lt "\$(cat "$TMP/waits")" ] || kill -TERM "\$PPID"
EOF
chmod +x "$TMP/bin/pg_dump" "$TMP/bin/sleep"

# run FAILS WAITS [ENV...]: run the loop and print the waits it chose.
run() {
  local fails="$1" waits="$2"
  shift 2
  echo "$fails" > "$TMP/fails"
  echo "$waits" > "$TMP/waits"
  rm -f "$TMP/dumps" "$TMP/slept"
  rm -rf "$TMP/backups"
  env -i PATH="$TMP/bin:/usr/bin:/bin" HOME="$TMP" BACKUP_DIR="$TMP/backups" BACKUP_VERIFY=0 "$@" \
    timeout 20 bash "$F" >"$TMP/out" 2>&1 || true
  tr '\n' ' ' < "$TMP/slept" | sed 's/ $//'
}

expect() {
  local name="$1" want="$2" got="$3"
  if [ "$got" = "$want" ]; then ok "$name"; else bad "$name: waits were '$got', want '$want'; log: $(cat "$TMP/out")"; fi
}

echo "$F:"
expect "a healthy loop waits the full interval" "21600 21600" "$(run 0 2)"
expect "a failed dump at boot retries in a minute, then backs off" "60 120 240 21600" "$(run 3 4)"
if [ "$(find "$TMP/backups" -name 'auto-*.sql.gz' 2>/dev/null | wc -l | tr -d ' ')" = 1 ]; then ok "the retry writes the backup"; else bad "the retry wrote no backup"; fi
expect "the backoff stops at the interval" "60 120 200 200 200" "$(run 9 5 BACKUP_INTERVAL_SECONDS=200)"
expect "one failed dump, then the normal interval" "60 21600" "$(run 1 2)"
expect "a retry above the interval uses the interval" "100 100" "$(run 9 2 BACKUP_INTERVAL_SECONDS=100 BACKUP_RETRY_SECONDS=500)"

out="$(env -i PATH="$TMP/bin:/usr/bin:/bin" BACKUP_RETRY_SECONDS=1m timeout 20 bash "$F" 2>&1 || true)"
if printf '%s' "$out" | grep -q 'BACKUP_RETRY_SECONDS must be a positive integer'; then ok "a non-numeric retry is refused"; else bad "a non-numeric retry was accepted: $out"; fi

if [ "$FAIL" = 0 ]; then printf '\033[1;32mbackup loop: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mbackup loop: FAILURES above\033[0m\n' >&2
exit 1
