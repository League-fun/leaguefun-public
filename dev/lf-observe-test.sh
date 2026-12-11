#!/usr/bin/env bash
# Can the observer key do only what dev/deploy/lf-observe allows?
#
#   ./dev/lf-observe-test.sh
#
# Fake docker, journalctl, curl and the host tools record their arguments, so the test runs on
# any host in well under a second. Runs on every signoff from dev/ci-local.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

F="$PWD/dev/deploy/lf-observe"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-observe-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

mkdir -p "$TMP/bin"
for tool in docker journalctl curl uptime df free dnf uname ss cat; do
  cat > "$TMP/bin/$tool" <<EOF
#!/usr/bin/env bash
printf '%s' "$tool" >> "$TMP/calls"
printf ' [%s]' "\$@" >> "$TMP/calls"
printf '\n' >> "$TMP/calls"
if [ "$tool" = docker ] && [ "\${1:-}" = exec ]; then /bin/cat > "$TMP/stdin"; fi
if [ "$tool" = docker ] && [ "\${1:-}" = ps ] && [ "\${2:-}" = -aq ]; then echo cid123; [ -f "$TMP/two" ] && echo cid456; true; fi
if [ "$tool" = docker ] && [ "\${1:-}" = logs ]; then
  if [ -f "$TMP/logbytes" ]; then
    # Oldest line, filler lines of linewidth bytes, newest line: logbytes
    # bytes in all. The oldest line takes the remainder, so the filler stays
    # whole. The cap is a multiple of 8, so 8-byte lines put the cut on a
    # line boundary and 7-byte lines put it inside a line.
    n="\$(/bin/cat "$TMP/logbytes")"; w="\$(/bin/cat "$TMP/linewidth" 2>/dev/null || echo 8)"
    f="\$(( (n - 32) / w * w ))"
    printf 'oldest log line'; printf '%*s' "\$((n - 32 - f))" '' | tr ' ' o; printf '\n'
    yes "\$(printf '%*s' "\$((w - 1))" '' | tr ' ' x)" | head -c "\$f"; printf 'newest log line\n'
  else echo 'a log line'; fi
  [ ! -f "$TMP/logfail" ] || exit 1
fi
EOF
  chmod +x "$TMP/bin/$tool"
done
run() {
  : > "$TMP/calls"
  rm -f "$TMP/stdin"
  printf '%b' "$1" | env -i PATH="$TMP/bin:/usr/bin:/bin" HOME="$TMP" \
    SSH_ORIGINAL_COMMAND="${2:-}" bash "$F" >"$TMP/out" 2>&1
}

accepts() {
  local name="$1" request="$2" want="$3"
  if run "$request" && grep -qF -- "$want" "$TMP/calls"; then ok "$name"; else bad "$name: calls=$(cat "$TMP/calls") out=$(cat "$TMP/out")"; fi
}
refuses() {
  local name="$1" request="$2"
  if run "$request" "${3:-}"; then bad "$name: exit 0, calls=$(cat "$TMP/calls")"
  elif [ -s "$TMP/calls" ]; then bad "$name: refused but still ran $(cat "$TMP/calls")"
  else ok "$name"; fi
}

echo "$F:"
accepts "ps lists the stack" 'ps\n' 'docker [ps] [-a] [--filter] [label=com.docker.compose.project=leaguefun]'
accepts "logs finds the service by label" 'logs api 2h\n' '[--filter] [label=com.docker.compose.service=api]'
accepts "logs reads that container" 'logs api 2h\n' 'docker [logs] [--timestamps] [--since] [2h] [cid123]'
if grep -qF -- '[--tail]' "$TMP/calls"; then bad "logs caps lines with --tail, which hides the start of the window"; else ok "logs reads the whole window, with no --tail"; fi
if [ "$(cat "$TMP/out")" = 'a log line' ]; then ok "logs under the byte cap prints the log and no notice"; else bad "logs under the cap printed: $(cat "$TMP/out")"; fi
accepts "logs reads the reporter" 'logs reporter 24h\n' '[label=com.docker.compose.service=reporter]'
accepts "logs reads cloudflared" 'logs cloudflared 1h\n' '[label=com.docker.compose.service=cloudflared]'
OUTPUT_MAX_BYTES="$(sed -n 's/^OUTPUT_MAX_BYTES=//p' "$F")"
printf '%s' "$((OUTPUT_MAX_BYTES + 4096))" > "$TMP/logbytes"
echo 7 > "$TMP/linewidth"
if run 'logs scheduler 2d\n' && head -n 1 "$TMP/out" | grep -qF 'output cut at' \
  && tail -n 1 "$TMP/out" | grep -qxF 'newest log line' && ! grep -qF 'oldest log line' "$TMP/out"; then
  ok "logs over the byte cap keeps the newest lines and says so on the first line"
else bad "logs over the cap: first line: $(head -n 1 "$TMP/out" | head -c 200), last line: $(tail -n 1 "$TMP/out" | head -c 200)"; fi
if [ "$(sed -n 2p "$TMP/out")" = xxxxxx ] && [ "$(tail -n +2 "$TMP/out" | wc -c)" -le "$OUTPUT_MAX_BYTES" ]; then
  ok "logs over the byte cap starts the kept output on a whole line, within the cap"
else bad "logs over the cap: second line is '$(sed -n 2p "$TMP/out" | head -c 200)'"; fi
rm -f "$TMP/linewidth"
# Here the byte before the kept bytes is the newline of the oldest line.
printf '%s' "$((OUTPUT_MAX_BYTES + 16))" > "$TMP/logbytes"
if run 'logs scheduler 2d\n' && [ "$(tail -n +2 "$TMP/out" | wc -c)" -eq "$OUTPUT_MAX_BYTES" ] \
  && ! grep -qF 'oldest log line' "$TMP/out"; then
  ok "logs cut on a line boundary keeps every whole line in the cap"
else bad "logs cut on a line boundary kept $(tail -n +2 "$TMP/out" | wc -c) bytes"; fi
printf '%s' "$OUTPUT_MAX_BYTES" > "$TMP/logbytes"
if run 'logs scheduler 2d\n' && ! grep -qF 'output cut at' "$TMP/out" \
  && [ "$(wc -c < "$TMP/out")" -eq "$OUTPUT_MAX_BYTES" ] && head -n 1 "$TMP/out" | grep -qxF 'oldest log line'; then
  ok "logs at exactly the byte cap is not cut"
else bad "logs at the cap was cut or changed"; fi
rm -f "$TMP/logbytes"
touch "$TMP/logfail"
if run 'logs api 1h\n'; then bad "a failed docker logs exits 0"; else ok "a failed docker logs is an error"; fi
rm -f "$TMP/logfail"
accepts "logs turns days into hours for docker" 'logs scheduler 2d\n' '[--since] [48h]'
accepts "journal reads sshd" 'journal ssh 6h\n' '[--since] [-6h] [-u] [ssh] [-u] [sshd]'
accepts "os lists security updates" 'os\n' 'dnf [-q] [updateinfo] [list] [--security]'
accepts "ports lists listening sockets" 'ports\n' 'ss [-tulpn]'
refuses "extra words on os" 'os --assumeyes\n'
accepts "health calls the local API" 'health\n' 'http://127.0.0.1:80/healthz'
accepts "sql runs in the db container" 'sql\nSELECT 1;\n' '[label=com.docker.compose.service=db]'
accepts "sql runs as lf_observer" 'sql\nSELECT 1;\n' '[cid123] [timeout] [-s] [INT] [-k] [5] [60] [psql] [-X] [-q] [--csv] [-v] [ON_ERROR_STOP=1] [-U] [lf_observer] [-d] [root]'
if grep -qF 'default_transaction_read_only=on' "$TMP/calls"; then ok "sql forces a read-only session"; else bad "sql does not set PGOPTIONS read-only"; fi
if [ "$(cat "$TMP/stdin" 2>/dev/null)" = "SELECT 1;" ]; then ok "sql sends the body, not the request line"; else bad "sql stdin was: $(cat "$TMP/stdin" 2>/dev/null)"; fi
if grep -qF '[root] [-d]' "$TMP/calls" || grep -qE '\[-U\] \[root\]' "$TMP/calls"; then bad "sql connects as root"; else ok "sql never names the root role"; fi

refuses "an empty request" ''
refuses "an unknown request" 'bash\n'
refuses "SSH_ORIGINAL_COMMAND is never read" '' 'ps'
refuses "an unknown service" 'logs secrets 1h\n'
refuses "the reporter-secrets one-shot" 'logs reporter-secrets 1h\n'
refuses "a since with shell text" 'logs api 1h;id\n'
refuses "a since with no unit" 'logs api 10\n'
refuses "an unknown journal source" 'journal auth 1h\n'
refuses "extra words on ps" 'ps --all extra\n'
refuses "a psql meta-command" 'sql\n\\\\c - root\n'
refuses "a shell escape" 'sql\n\\\\! id\n'
refuses "sql with no body" 'sql\n'
refuses "sql over the size cap" "sql\n$(head -c 70000 /dev/zero | tr '\0' 'a')\n"
touch "$TMP/two"
refuses_after_lookup() {
  if run "$1"; then bad "$2: exit 0"
  elif grep -q '^docker \[exec\]' "$TMP/calls"; then bad "$2: still ran psql"
  else ok "$2"; fi
}
refuses_after_lookup 'sql\nSELECT 1;\n' "two db containers stop sql, not pick one"
rm -f "$TMP/two"
if LF_DEPLOY_DIR=/etc bash "$F" < /dev/null >/dev/null 2>&1; then bad "LF_DEPLOY_DIR outside /root/leaguefun"; else ok "LF_DEPLOY_DIR outside /root/leaguefun"; fi

# Each service of a deploy stack is readable, so an incident on a new service
# needs no root login. reporter-secrets stays out: it is a one-shot that writes
# the reporter's credentials (docs/DEPLOY-RUNBOOK.md §2).
listed="$(sed -nE 's/^ *case "\$\{words\[1\]\}" in ([a-z|-]+)\) ;;.*/\1/p' "$F" | tr '|' '\n' | sort)"
for stack in deploy/test/compose.yaml deploy/prod/compose.yaml; do
  services="$(LF_API_IMAGE=check docker compose -f "$stack" --profile tunnel config --services | grep -vx reporter-secrets | sort)" \
    || { bad "$stack: docker compose config failed"; continue; }
  missing="$(comm -23 <(printf '%s\n' "$services") <(printf '%s\n' "$listed"))"
  if [ -z "$missing" ]; then ok "logs reads every service of $stack"; else bad "logs cannot read these $stack services: $(echo $missing)"; fi
done

if [ "$FAIL" = 0 ]; then printf '\033[1;32mlf-observe: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mlf-observe: FAILURES above\033[0m\n' >&2
exit 1
