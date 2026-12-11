# shellcheck shell=bash
# lf_api_port_state COMPOSE_FILE: prints "open" when the api service publishes
# its container port 8080 on every interface, and "closed" when it does not.
#
# Both port 80 gates in deploy-api.yml and dev/tunnel-wiring-test.sh read the
# binding here (docs/DECISIONS.md 2026-11-10). Compose normalizes every
# spelling of a binding to `host_ip`, so a comment, `/tcp` or the long syntax
# cannot hide a closed port from a gate. Only a wildcard address (none, 0.0.0.0 or ::) counts as open. Any other
# address, such as 127.0.0.2 or a long IPv6 loopback, is closed, so the gates
# run. It fails when Compose cannot read the file, so a caller never reads a
# state from an error.
lf_api_port_state() {
  local json
  json="$(LF_API_IMAGE=check docker compose -f "$1" config --format json)" || {
    echo "lf_api_port_state: docker compose cannot read $1" >&2
    return 1
  }
  jq -r '[.services.api.ports // [] | .[] | select(.target == 8080) | select((.host_ip // "") as $h | $h == "" or $h == "0.0.0.0" or $h == "::")]
    | if length > 0 then "open" else "closed" end' <<<"$json"
}
