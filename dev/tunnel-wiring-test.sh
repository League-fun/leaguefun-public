#!/usr/bin/env bash
# Do the workflow, lf-deploy and the compose files agree on the API tunnel?
#
#   ./dev/tunnel-wiring-test.sh
#
# Four places must agree (docs/DECISIONS.md 2026-11-10): the workflow step that
# provisions the tunnel and ships its token, lf-deploy that installs the token,
# and the test and prod compose files that run cloudflared. The step runs for
# real against a fake Cloudflare API on PATH. Runs on every signoff from
# dev/ci-local.sh, in about a second.
set -euo pipefail
cd "$(dirname "$0")/.."

WF=.github/workflows/deploy-api.yml
LFD=dev/deploy/lf-deploy
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tunnel-wiring-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# The cloudflared image's user (Config.User), read from the pinned image on
# 2026-11-23. lf-deploy gives the token file to this user. A new digest fails
# below until someone reads Config.User again and updates both lines:
#   docker image inspect --format '{{.Config.User}}' <image>
IMAGE_UID=65532
IMAGE_DIGEST=sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254
TOKEN_PATH=/etc/cloudflared/token
# shellcheck source=dev/lib/api-port.sh
. dev/lib/api-port.sh
# compose_api BINDING: a minimal compose file whose api publishes BINDING.
compose_api() { printf 'services:\n  api:\n    image: x\n    ports:\n      - %s\n' "$1"; }

echo "compose files:"
images=""
api_ports=""
for e in test prod; do
  f="deploy/$e/compose.yaml"
  svc="$(awk '/^  cloudflared:$/ { on = 1; next } on && /^  [a-z]/ { exit } on' "$f")"
  if [ -z "$svc" ]; then bad "$f has no cloudflared service"; continue; fi
  image="$(sed -nE 's/^    image: (.*)$/\1/p' <<<"$svc")"
  images="$images$image"$'\n'
  if [[ "$image" =~ ^cloudflare/cloudflared:([0-9]{4})\.([0-9]+)\.([0-9]+)@sha256:[0-9a-f]{64}$ ]]; then
    ok "$f pins cloudflared to a version and a digest"
    # --token-file needs 2025.4.0 or later.
    if [ $((BASH_REMATCH[1] * 100 + BASH_REMATCH[2])) -ge 202504 ]; then ok "$f cloudflared supports --token-file"
    else bad "$f cloudflared $image is older than 2025.4.0, which added --token-file"; fi
  else
    bad "$f cloudflared image is not pinned as <version>@sha256:<digest>: $image"
  fi
  if grep -qxF '    profiles: [tunnel]' <<<"$svc"; then ok "$f cloudflared runs only in the tunnel profile"; else bad "$f cloudflared is not in the tunnel profile, so it starts without a token"; fi
  if grep -qF "\"--token-file\", \"$TOKEN_PATH\"" <<<"$svc"; then ok "$f cloudflared reads $TOKEN_PATH"; else bad "$f cloudflared does not run with --token-file $TOKEN_PATH"; fi
  if grep -qxF "      - ./config/tunnel-token:$TOKEN_PATH:ro" <<<"$svc"; then ok "$f mounts config/tunnel-token read-only"; else bad "$f does not mount ./config/tunnel-token at $TOKEN_PATH:ro"; fi
  port="$(awk '/^  api:$/ { on = 1; next } on && /^  [a-z]/ { exit } on' "$f" | sed -nE 's/^      - "?([0-9.]+:)?[0-9]+:([0-9]+)"?$/\2/p')"
  api_ports="$api_ports$port"$'\n'
done
API_PORT="$(sort -u <<<"$api_ports" | grep . || true)"
if [ "$(grep -c . <<<"$API_PORT")" = 1 ]; then ok "test and prod run the api on one container port, $API_PORT"
else bad "test and prod publish different api container ports: $(tr '\n' ' ' <<<"$api_ports")"; fi
if [ "$(sort -u <<<"$images" | grep -c .)" = 1 ]; then ok "test and prod run the same cloudflared image"
else bad "test and prod pin different cloudflared images: $(tr '\n' ' ' <<<"$images")"; fi
if [ "$(grep . <<<"$images" | sed 's/^.*@//' | sort -u)" = "$IMAGE_DIGEST" ]; then ok "the pinned digest is the one whose user is $IMAGE_UID"
else bad "the cloudflared digest changed: read its Config.User, then update IMAGE_UID and IMAGE_DIGEST in $0"; fi

echo "$LFD:"
if grep -qE '^    [a-z.|]*\|tunnel-token\) ;;$' "$LFD"; then ok "the payload whitelist accepts tunnel-token"; else bad "the payload whitelist does not accept tunnel-token"; fi
if grep -qF "install -m 0400 -o $IMAGE_UID -g $IMAGE_UID \"\$work/tunnel-token\" \"\$DEPLOY_DIR/config/tunnel-token\"" "$LFD"; then ok "it installs the token at 0400 for the image's user $IMAGE_UID"; else bad "it does not install config/tunnel-token at 0400 owned by $IMAGE_UID"; fi
# The block from the token check to the profile export runs for real, with a
# fake install, against a box with and without a token.
block="$(awk '/^if \[ -f "\$work\/tunnel-token" \]; then$/ { on = 1 } on { print } on && /^  export COMPOSE_PROFILES=tunnel$/ { seen = 1 } seen && /^fi$/ { exit }' "$LFD")"
mkdir -p "$TMP/lfd/bin" "$TMP/lfd/work" "$TMP/lfd/box/config"
# shellcheck disable=SC2016 # the fake install expands these itself
printf '#!/usr/bin/env bash\nfor a; do last="$a"; done; cp "${@: -2:1}" "$last"\n' > "$TMP/lfd/bin/install"
chmod +x "$TMP/lfd/bin/install"
# shellcheck disable=SC2016 # the inner shell expands these
lfd_profile() {
  env -i PATH="$TMP/lfd/bin:/usr/bin:/bin" work="$TMP/lfd/work" DEPLOY_DIR="$TMP/lfd/box" \
    "$INNER_BASH" -c 'log() { :; }; die() { echo "DIE: $*"; exit 1; }; '"$block"'
echo "profile=${COMPOSE_PROFILES:-}"' 2>&1 || true
}

echo "$WF:"
tar_line="$(grep -F 'if [ -f payload/tunnel-token ]; then members+=(tunnel-token); fi' "$WF" || true)"
if [ -n "$tar_line" ]; then ok "the payload carries tunnel-token when the step wrote one"; else bad "the payload tar never adds tunnel-token"; fi
envs="$(sed -nE 's/^ *options: \[(.*)\]$/\1/p' "$WF" | tr -d ' ' | tr ',' ' ')"
for e in $envs; do
  v="$(tr '[:lower:]' '[:upper:]' <<<"$e")_API_TUNNEL_HOST"
  if grep -qF "$v: \${{ vars.$v }}" "$WF"; then ok "the tunnel step reads $v"; else bad "the tunnel step does not read $v"; fi
done

step='provision the API tunnel'
script="$(awk -v step="      - name: $step" '
  $0 == step { found = 1; next }
  found && /^      - name:/ { exit }
  found && /^        run: \|/ { body = 1; next }
  found && body { sub(/^          /, ""); print }
' "$WF")"
[ -n "$script" ] || bad "$WF has no step named '$step'"

# The fake API answers from $TMP/api: `tunnels` (0, 1 or 2 found), `dns` (the
# API record as "TYPE CONTENT PROXIED"), and `deny` when the token lacks the
# permission. Each call is logged as METHOD URL, and each body in `bodies`.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
method=GET url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift ;;
    --data) printf '%s\n' "$2" >> "$API/bodies"; shift ;;
    -H|-w|-o) shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
echo "$method $url" >> "$API/calls"
id=0f0f0f0f-1111-2222-3333-444455556666
if [ -f "$API/deny" ]; then echo '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}'; exit 0; fi
case "$method $url" in
  "GET "*"/zones?name="*|"GET "*"/dns_records?name="*) if [ -f "$API/dns_html" ]; then echo '<html>502 Bad Gateway</html>'; exit 0; fi ;;&
  "GET "*"/zones?name="*) echo '{"success":true,"result":[{"id":"zone1"}]}' ;;
  "GET "*"/dns_records?name="*)
    read -r type content proxied < "$API/dns"
    printf '{"success":true,"result":[{"type":"%s","content":"%s","proxied":%s}]}\n' "$type" "$content" "$proxied" ;;
  "GET "*"/cfd_tunnel?name="*)
    n="$(cat "$API/tunnels")"
    printf '{"success":true,"result":['
    [ "$n" -ge 1 ] && printf '{"id":"%s","name":"leaguefun-api-test"},{"id":"aaaa","name":"leaguefun-api-test-old"}' "$id"
    [ "$n" -ge 2 ] && printf ',{"id":"%s","name":"leaguefun-api-test"}' "$id"
    echo ']}' ;;
  "POST "*"/cfd_tunnel") printf '{"success":true,"result":{"id":"%s"}}\n' "$id" ;;
  "PUT "*"/configurations") echo '{"success":true,"result":{}}' ;;
  "GET "*"/token") echo '{"success":true,"result":"eyJhIjoiZmFrZS10dW5uZWwtdG9rZW4tZm9yLXRlc3RzLW9ubHkifQ=="}' ;;
  "GET "*"/cfd_tunnel/"*)
    st="$(head -1 "$API/status")"; tail -n +2 "$API/status" > "$API/status.next"; mv "$API/status.next" "$API/status"
    case "$st" in html) echo '<html>502 Bad Gateway</html>' ;; *) printf '{"success":true,"result":{"status":"%s"}}\n' "$st" ;; esac ;;
  *) echo '{"success":false}' ;;
esac
EOF
chmod +x "$TMP/bin/curl"
printf '#!/bin/sh\nexit 0\n' > "$TMP/bin/sleep"
chmod +x "$TMP/bin/sleep"

# The step runs on GitHub's bash 5. macOS ships bash 3.2, which lacks ${x^^}.
INNER_BASH=""
# shellcheck disable=SC2016 # the inner shell expands it
for b in "$BASH" /opt/homebrew/bin/bash /usr/local/bin/bash /usr/bin/bash; do
  if [ -x "$b" ] && [ "$("$b" -c 'echo "${BASH_VERSINFO[0]}"')" -ge 4 ]; then INNER_BASH="$b"; break; fi
done
[ -n "$INNER_BASH" ] || { bad "no bash 4 or later to run the workflow step"; exit 1; }

# provision TUNNELS [HOST] [FLAG...]: run the step in a fresh workdir. Prints
# its exit code. Flags: deny; closed (deploy/test/compose.yaml binds the api to
# loopback); dns=tunnel, dns=ip or dns=html (the API record points at the
# tunnel or an IP, or every DNS read answers an HTML 502; the default is an IP);
# up (the tunnel reports healthy; the default is down).
provision() {
  rm -rf "$TMP/work" "$TMP/api" && mkdir -p "$TMP/work/deploy/test" "$TMP/work/dev/lib" "$TMP/api"
  cp dev/lib/api-port.sh "$TMP/work/dev/lib/"
  compose_api 80:8080 > "$TMP/work/deploy/test/compose.yaml"
  echo "$1" > "$TMP/api/tunnels"
  echo "A 192.0.2.1 true" > "$TMP/api/dns"
  echo down > "$TMP/api/status"
  local flag
  for flag in "${@:3}"; do
    case "$flag" in
      deny) touch "$TMP/api/deny" ;;
      closed) compose_api 127.0.0.1:80:8080 > "$TMP/work/deploy/test/compose.yaml" ;;
      dns=tunnel) echo "CNAME 0f0f0f0f-1111-2222-3333-444455556666.cfargotunnel.com true" > "$TMP/api/dns" ;;
      dns=html) touch "$TMP/api/dns_html" ;;
      up) echo healthy > "$TMP/api/status" ;;
      dns=ip) ;;
    esac
  done
  : > "$TMP/api/calls"
  : > "$TMP/work/github_env"
  (cd "$TMP/work" && env -i PATH="$TMP/bin:/usr/local/bin:/usr/bin:/bin" API="$TMP/api" ENVIRONMENT=test \
    GITHUB_ENV="$TMP/work/github_env" CF_TOKEN=t CF_ACCOUNT=acc TEST_API_TUNNEL_HOST="${2-test-api.example.com}" \
    TEST_VITE_API_URL="${API_URL:-https://test-api.example.com}" \
    TEST_ZONE_NAME=example.com "$INNER_BASH" -e -c "$script" > "$TMP/work/out" 2>&1) && echo 0 || echo 1
}

rc="$(provision 0 "")"
if [ "$rc" = 0 ] && [ ! -s "$TMP/api/calls" ] && [ ! -e "$TMP/work/payload/tunnel-token" ]; then ok "an unset host skips the step and calls nothing"
else bad "an unset host: rc=$rc calls=$(cat "$TMP/api/calls")"; fi

rc="$(provision 0)"
if [ "$rc" = 0 ] && grep -q '^POST .*/cfd_tunnel$' "$TMP/api/calls"; then ok "no tunnel yet: it creates one"
else bad "no tunnel yet: rc=$rc out=$(cat "$TMP/work/out")"; fi
if [ -s "$TMP/work/payload/tunnel-token" ] && [ "$(wc -l < "$TMP/work/payload/tunnel-token")" -eq 1 ]; then ok "it writes the token as one line"
else bad "it wrote no one-line payload/tunnel-token"; fi
perm="$(stat -c %a "$TMP/work/payload/tunnel-token" 2>/dev/null || stat -f %Lp "$TMP/work/payload/tunnel-token")"
if [ "$perm" = 600 ]; then ok "the token file is 0600 on the runner"; else bad "the token file is $perm on the runner"; fi
if grep -q '^::add-mask::eyJ' "$TMP/work/out"; then ok "it masks the token in the log"; else bad "it never masks the token"; fi
if grep -qx 'API_TUNNEL_ID=0f0f0f0f-1111-2222-3333-444455556666' "$TMP/work/github_env"; then ok "it hands the tunnel id to the check step"; else bad "it does not write API_TUNNEL_ID"; fi
if grep -q '^PUT .*/cfd_tunnel/0f0f0f0f-1111-2222-3333-444455556666/configurations$' "$TMP/api/calls"; then ok "it sets the ingress"
else bad "it never sets the ingress: $(cat "$TMP/api/calls")"; fi
ingress="$(jq -r 'select(.config) | .config.ingress[0] | "\(.hostname) \(.service)"' "$TMP/api/bodies" 2>/dev/null | head -1)"
if [ "$ingress" = "test-api.example.com http://api:${API_PORT}" ]; then ok "the ingress sends the host to the api service on its container port"
else bad "the ingress is '$ingress', want 'test-api.example.com http://api:${API_PORT}' from the compose files"; fi
if grep -q '^::warning::test-api.example.com is .A 192.0.2.1' "$TMP/work/out"; then ok "it warns while DNS still points at an IP"
else bad "no warning for a DNS record on an IP: $(cat "$TMP/work/out")"; fi

rc="$(provision 1 test-api.example.com dns=tunnel)"
if [ "$rc" = 0 ] && grep -q 'routes through the tunnel' "$TMP/work/out" && ! grep -q '::warning::' "$TMP/work/out"; then ok "a record on the tunnel gets no warning"
else bad "a record on the tunnel: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 1 test-api.example.com dns=html)"
if [ "$rc" = 0 ] && grep -q "^::warning::test-api.example.com is 'unreadable'" "$TMP/work/out" && [ -s "$TMP/work/payload/tunnel-token" ]; then ok "an unreadable DNS answer is a warning, and the tunnel still ships"
else bad "an unreadable DNS answer: rc=$rc out=$(cat "$TMP/work/out")"; fi

echo "check the API tunnel:"
check="$(awk '
  $0 == "      - name: check the API tunnel" { found = 1; next }
  found && (/^      - name:/ || /^  [a-z]/) { exit }
  found && /^        run: \|/ { body = 1; next }
  found && body { sub(/^          /, ""); print }
' "$WF")"
check_if="$(awk '$0 == "      - name: check the API tunnel" { getline; print; exit }' "$WF")"
# shellcheck disable=SC2016 # the literal workflow text to find
if [ "$check_if" = "        if: env.API_TUNNEL_ID != ''" ] && grep -qF 'echo "API_TUNNEL_ID=${id}" >> "$GITHUB_ENV"' "$WF"; then ok "the check step runs on the id the provision step writes"
else bad "the check step's condition '$check_if' does not read the API_TUNNEL_ID that the provision step writes"; fi
# check_rc STATUS...: run the step against a fake API that answers each poll
# with the next STATUS (html is an HTML 502). Prints its exit code.
check_rc() {
  rm -rf "$TMP/api" && mkdir -p "$TMP/api" && : > "$TMP/api/calls"
  printf '%s\n' "$@" > "$TMP/api/status"
  (env -i PATH="$TMP/bin:/usr/bin:/bin" API="$TMP/api" CF_TOKEN=t CF_ACCOUNT=acc API_TUNNEL_ID=0f0f0f0f-1111-2222-3333-444455556666 \
    "$INNER_BASH" -e -c "$check" > "$TMP/check.out" 2>&1) && echo 0 || echo 1
}
if [ -z "$check" ]; then bad "$WF has no step named 'check the API tunnel'"
else
  if [ "$(check_rc html down healthy)" = 0 ] && grep -q ': healthy$' "$TMP/check.out"; then ok "a failed read and a down tunnel retry until healthy"
  else bad "the check step did not retry to healthy: $(cat "$TMP/check.out")"; fi
  mapfile -t downs < <(yes down | head -30)
  if [ "$(check_rc "${downs[@]}")" = 1 ] && grep -q '^::error::tunnel .* not healthy' "$TMP/check.out"; then ok "a tunnel that never connects fails the step with an error"
  else bad "a tunnel that never connects: $(cat "$TMP/check.out")"; fi
fi

echo "lf-deploy token block:"
rm -f "$TMP/lfd/work/tunnel-token" "$TMP/lfd/box/config/tunnel-token"
out="$(lfd_profile)"
if [ "$out" = "profile=" ]; then ok "no token anywhere: the tunnel profile stays off"; else bad "no token: got '$out'"; fi
printf '%s\n' "eyJhIjoiZmFrZS10dW5uZWwtdG9rZW4tZm9yLXRlc3RzLW9ubHkifQ==" > "$TMP/lfd/work/tunnel-token"
out="$(lfd_profile)"
if [ "$out" = "profile=tunnel" ] && [ -s "$TMP/lfd/box/config/tunnel-token" ]; then ok "a shipped token is installed and turns the profile on"; else bad "a shipped token: got '$out'"; fi
rm -f "$TMP/lfd/work/tunnel-token"
out="$(lfd_profile)"
if [ "$out" = "profile=tunnel" ]; then ok "a token already on the box keeps the profile on"; else bad "a token on the box: got '$out'"; fi
printf 'two\nlines\n' > "$TMP/lfd/work/tunnel-token"
out="$(lfd_profile)"
case "$out" in DIE:*) ok "a token of two lines is refused" ;; *) bad "a token of two lines: got '$out'" ;; esac
orphan="$(awk '/^if \[ -f "\$DEPLOY_DIR\/config\/tunnel-token" \] && ! grep -qx .  cloudflared:. "\$work\/compose.yaml"; then$/ { on = 1 } on { print } on && /^fi$/ { exit }' "$LFD")"
# orphan_out TOKEN SERVICE: run lf-deploy's orphan guard; each is 1 or 0.
# shellcheck disable=SC2016 # the inner shell expands these
orphan_out() {
  rm -f "$TMP/lfd/box/config/tunnel-token"
  if [ "$1" = 1 ]; then echo token > "$TMP/lfd/box/config/tunnel-token"; fi
  if [ "$2" = 1 ]; then printf 'services:\n  api:\n  cloudflared:\n' > "$TMP/lfd/work/compose.yaml"
  else printf 'services:\n  api:\n' > "$TMP/lfd/work/compose.yaml"; fi
  env -i PATH=/usr/bin:/bin work="$TMP/lfd/work" DEPLOY_DIR="$TMP/lfd/box" \
    "$INNER_BASH" -c 'die() { echo "DIE: $*"; exit 1; }; '"$orphan"'
echo passed' 2>&1 || true
}
if [ -z "$orphan" ]; then bad "lf-deploy has no guard for a payload without cloudflared"
else
  case "$(orphan_out 1 0)" in DIE:*) ok "a box with a tunnel refuses a payload with no cloudflared service" ;; *) bad "a payload with no cloudflared service would remove the running tunnel" ;; esac
  if [ "$(orphan_out 1 1)" = passed ]; then ok "a box with a tunnel takes a payload that keeps cloudflared"; else bad "a payload with cloudflared was refused: $(orphan_out 1 1)"; fi
  if [ "$(orphan_out 0 0)" = passed ]; then ok "a box without a tunnel takes any payload"; else bad "a box without a tunnel refused a payload: $(orphan_out 0 0)"; fi
fi
# The guard protects the box only if it runs before lf-deploy changes anything.
# shellcheck disable=SC2016 # the literal lf-deploy text to find
guard_line="$(grep -n '^if \[ -f "\$DEPLOY_DIR/config/tunnel-token" \] && ! grep -qx' "$LFD" | head -1 | cut -d: -f1)"
first_install="$(grep -n '^ *install ' "$LFD" | head -1 | cut -d: -f1)"
first_load="$(grep -n 'docker load' "$LFD" | head -1 | cut -d: -f1)"
if [ -n "$guard_line" ] && [ -n "$first_install" ] && [ -n "$first_load" ] && [ "$guard_line" -lt "$first_install" ] && [ "$guard_line" -lt "$first_load" ]; then ok "the guard runs before the first install and before docker load"
else bad "the guard is at line ${guard_line:-none}, after the first install (${first_install:-none}) or docker load (${first_load:-none})"; fi
exp_line="$(grep -n '^  export COMPOSE_PROFILES=tunnel$' "$LFD" | head -1 | cut -d: -f1)"
up_line="$(grep -n '^docker compose up -d --remove-orphans$' "$LFD" | head -1 | cut -d: -f1)"
if [ -n "$exp_line" ] && [ -n "$up_line" ] && [ "$exp_line" -lt "$up_line" ]; then ok "the profile is exported before docker compose up"
else bad "COMPOSE_PROFILES is exported at line ${exp_line:-none}, after docker compose up at line ${up_line:-none}"; fi

rc="$(provision 1)"
if [ "$rc" = 0 ] && ! grep -q '^POST' "$TMP/api/calls"; then ok "one tunnel: it reuses it, and a longer name does not match"
else bad "one tunnel: rc=$rc calls=$(cat "$TMP/api/calls")"; fi

rc="$(provision 2)"
if [ "$rc" = 1 ] && grep -q 'more than one tunnel' "$TMP/work/out" && [ ! -e "$TMP/work/payload/tunnel-token" ]; then ok "two tunnels with the name: it stops"
else bad "two tunnels: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 0 "test-api.example.com;id")"
if [ "$rc" = 1 ] && [ ! -s "$TMP/api/calls" ]; then ok "a host with shell text is refused before any call"
else bad "a bad host: rc=$rc calls=$(cat "$TMP/api/calls")"; fi

rc="$(API_URL=https://api.example.com provision 0)"
if [ "$rc" = 1 ] && [ ! -s "$TMP/api/calls" ] && grep -q 'must carry the API' "$TMP/work/out"; then ok "a tunnel host that is not the API's host is refused before any call"
else bad "a tunnel host other than VITE_API_URL's: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(API_URL=https://test-api.example.com/ provision 1)"
if [ "$rc" = 0 ]; then ok "a trailing slash on the API URL still matches"; else bad "a trailing slash: rc=$rc out=$(cat "$TMP/work/out")"; fi

for e in test prod; do
  v="$(tr '[:lower:]' '[:upper:]' <<<"$e")_VITE_API_URL"
  if grep -qF "$v: \${{ vars.$v }}" "$WF"; then ok "the tunnel step reads $v"; else bad "the tunnel step does not read $v"; fi
done

rc="$(provision 0 test-api.example.com deny)"
if [ "$rc" = 1 ] && grep -q 'Cloudflare Tunnel > Edit' "$TMP/work/out"; then ok "a token without the permission fails and names it"
else bad "a denied token: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 1 test-api.example.com closed dns=ip)"
if [ "$rc" = 1 ] && grep -q 'Do not move DNS yet' "$TMP/work/out"; then ok "with no connector yet, the gate says not to move DNS"
else bad "closed port, DNS on the IP, tunnel down: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 1 test-api.example.com closed dns=ip up)"
if [ "$rc" = 1 ] && grep -q 'The tunnel is healthy: move' "$TMP/work/out"; then ok "with a healthy tunnel, the gate says to move DNS"
else bad "closed port, DNS on the IP, tunnel up: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 1 test-api.example.com closed dns=html)"
if [ "$rc" = 1 ] && grep -q 'closes port 80' "$TMP/work/out"; then ok "a closed port 80 with an unreadable DNS answer stops the deploy"
else bad "closed port, unreadable DNS: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 1 test-api.example.com closed dns=tunnel)"
if [ "$rc" = 0 ] && grep -q 'port 80 can close' "$TMP/work/out"; then ok "a closed port 80 with DNS on the tunnel deploys"
else bad "closed port, DNS on the tunnel: rc=$rc out=$(cat "$TMP/work/out")"; fi

rc="$(provision 1)"
if [ "$rc" = 0 ] && grep -q '^::warning::' "$TMP/work/out" && ! grep -q 'closes port 80' "$TMP/work/out"; then ok "an open port 80 with DNS on the IP deploys, with a warning only"
else bad "open port: rc=$rc out=$(cat "$TMP/work/out")"; fi

# Both guards in the workflow, the DNS gate and the payload guard, must read
# the binding through lf_api_port_state, which must see every spelling.
n="$(grep -c 'port_state="$(lf_api_port_state ' "$WF" || true)"
if [ "$n" = 2 ] && ! grep -qE "grep -qE '[^']*127" "$WF"; then ok "both loopback guards read the binding through lf_api_port_state"
else bad "the workflow has $n lf_api_port_state guards, expected 2 (the DNS gate and the payload guard), and no grep on a binding"; fi
mkdir -p "$TMP/ports"
while IFS='|' read -r want binding; do
  compose_api "$binding" > "$TMP/ports/compose.yaml"
  got="$(lf_api_port_state "$TMP/ports/compose.yaml" 2>&1 || true)"
  if [ "$got" = "$want" ]; then ok "a binding of '$binding' is $want"; else bad "a binding of '$binding' is '$got', want $want"; fi
done <<'EOF_PORTS'
closed|127.0.0.1:80:8080
closed|127.0.0.1:80:8080 # tunnel only
closed|"127.0.0.1:80:8080/tcp"
closed|"[::1]:80:8080"
open|80:8080
open|"0.0.0.0:80:8080"
closed|127.0.0.2:80:8080
closed|"[0:0:0:0:0:0:0:1]:80:8080"
closed|9090:9090
open|8080:8080
open|"[::]:80:8080"
EOF_PORTS
printf 'services:\n  api:\n    image: x\n    ports:\n      - target: 8080\n        published: 80\n        host_ip: 127.0.0.1\n' > "$TMP/ports/compose.yaml"
if [ "$(lf_api_port_state "$TMP/ports/compose.yaml")" = closed ]; then ok "the long syntax with host_ip 127.0.0.1 is closed"; else bad "the long syntax with host_ip 127.0.0.1 is not closed"; fi
printf 'services:\n  api:\n    image: x\n    ports:\n      - 127.0.0.1:80:8080\n      - 9090:9090\n' > "$TMP/ports/compose.yaml"
if [ "$(lf_api_port_state "$TMP/ports/compose.yaml")" = closed ]; then ok "a loopback 8080 with a second public port is closed"; else bad "a loopback 8080 with a second public port is not closed"; fi
echo 'services: [' > "$TMP/ports/compose.yaml"
if ! lf_api_port_state "$TMP/ports/compose.yaml" >/dev/null 2>&1; then ok "an unreadable compose file is an error, not a state"; else bad "an unreadable compose file gave a state"; fi
# The payload guard is the only check when no tunnel is set up, because the
# provision step then exits early. Its block runs for real on a fixture
# payload/ directory.
guard="$(awk '/^          # A loopback-only api with no tunnel has no way in\.$/ { on = 1 } on { end = ($0 ~ /^          fi$/); sub(/^          /, ""); print; if (end) exit }' "$WF")"
# guard_rc CLOSED TOKEN: run the guard; CLOSED and TOKEN are 1 or 0.
guard_rc() {
  rm -rf "$TMP/guard" && mkdir -p "$TMP/guard/payload" "$TMP/guard/dev/lib"
  cp dev/lib/api-port.sh "$TMP/guard/dev/lib/"
  if [ "$1" = 1 ]; then compose_api 127.0.0.1:80:8080 > "$TMP/guard/payload/compose.yaml"
  else compose_api 80:8080 > "$TMP/guard/payload/compose.yaml"; fi
  if [ "$2" = 1 ]; then echo token > "$TMP/guard/payload/tunnel-token"; fi
  (cd "$TMP/guard" && env -i PATH=/usr/local/bin:/usr/bin:/bin ENVIRONMENT=test "$INNER_BASH" -e -c "$guard" > "$TMP/guard/out" 2>&1) && echo 0 || echo 1
}
if [ -z "$guard" ]; then bad "the payload step has no loopback guard block"
else
  if [ "$(guard_rc 1 0)" = 1 ] && grep -q 'TEST_API_TUNNEL_HOST is unset' "$TMP/guard/out"; then ok "the payload guard refuses a closed port 80 with no tunnel"
  else bad "the payload guard let a closed port 80 ship with no tunnel: $(cat "$TMP/guard/out")"; fi
  if [ "$(guard_rc 1 1)" = 0 ]; then ok "the payload guard passes a closed port 80 with a tunnel"; else bad "the payload guard refused a closed port 80 with a tunnel: $(cat "$TMP/guard/out")"; fi
  if [ "$(guard_rc 0 0)" = 0 ]; then ok "the payload guard passes an open port 80 with no tunnel"; else bad "the payload guard refused an open port 80: $(cat "$TMP/guard/out")"; fi
fi

echo "loopback and trusted proxies:"
for e in test:closed prod:closed; do
  got="$(lf_api_port_state "deploy/${e%%:*}/compose.yaml" || true)"
  if [ "$got" = "${e#*:}" ]; then ok "deploy/${e%%:*}/compose.yaml: the api port is ${e#*:}"
  else bad "deploy/${e%%:*}/compose.yaml: the api port is '$got', want ${e#*:}"; fi
done
# Trusting a proxy makes the api read X-Forwarded-For. Over a public port 80 a
# client could forge it, and with a closed one an empty list puts every player
# in one rate-limit bucket. So the two settings move together, both ways.
for e in test prod; do
  closed=0; trusted=0
  [ "$(lf_api_port_state "deploy/$e/compose.yaml")" = closed ] && closed=1
  if ! grep -qE '^  trusted_proxies:' "deploy/$e/config.yaml"; then bad "deploy/$e/config.yaml has no rate_limit.trusted_proxies key"; continue; fi
  grep -qE '^  trusted_proxies: \[ *\]$' "deploy/$e/config.yaml" || trusted=1
  # Only the docker network may be trusted. A wider range lets a client set the
  # X-Forwarded-For entry that the API reads.
  if [ "$trusted" = 1 ] && ! grep -qxF '  trusted_proxies: ["172.16.0.0/12"]' "deploy/$e/config.yaml"; then
    bad "deploy/$e/config.yaml trusts a range other than the docker network 172.16.0.0/12"
  fi
  if [ "$closed" = "$trusted" ]; then ok "deploy/$e: port 80 closed=$closed and trusted_proxies set=$trusted agree"
  else bad "deploy/$e: port 80 closed=$closed but trusted_proxies set=$trusted; change both or neither"; fi
done

if [ "$FAIL" = 0 ]; then printf '\033[1;32mtunnel wiring: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mtunnel wiring: FAILURES above\033[0m\n' >&2
exit 1
