#!/usr/bin/env bash
# Switch maintenance mode for one environment's web host.
#
#   dev/maintenance.sh on|off|status test|prod
#
# "on" makes a Cloudflare redirect rule send every request for the web host
# (league.fun on prod) to the maintenance page with a 302. "off" disables the
# rule. "status" changes nothing. The admin panel and the API are not affected.
# A redirect rule has no per-request cost, unlike a Worker on a route
# (docs/DECISIONS.md, 2026-11-17, maintenance mode).
#
# The rule is created when it is absent, and only this rule is ever written:
# the zone's other redirect rules are never read back into a write.
#
# Needs CLOUDFLARE_API_TOKEN with Zone > Zone > Read, Account > Cloudflare Pages
# > Read and Zone > Dynamic URL Redirects > Edit. It reads <ENV>_ZONE_NAME, <ENV>_WEB_HOST,
# <ENV>_MAINTENANCE_HOST and <ENV>_PAGES_MAINTENANCE_PROJECT from the
# environment; when one is
# unset and `gh` is installed, it reads the repository variable of that name.
# .github/workflows/maintenance.yml runs it with the repository's values.
set -euo pipefail

usage() { echo "usage: dev/maintenance.sh on|off|status test|prod" >&2; exit 2; }
die() { echo "maintenance: $*" >&2; exit 1; }

[ "$#" = 2 ] || usage
state="$1" environment="$2"
case "$state" in on|off|status) ;; *) usage ;; esac
case "$environment" in test|prod) ;; *) usage ;; esac
prefix="$(tr '[:lower:]' '[:upper:]' <<<"$environment")"

command -v jq >/dev/null || die "jq is required"
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "CLOUDFLARE_API_TOKEN is unset"

# setting NAME PATTERN: the environment's value, checked against PATTERN.
setting() {
  local name="${prefix}_$1" value
  value="${!name:-}"
  if [ -z "$value" ] && command -v gh >/dev/null; then
    value="$(gh variable get "$name" 2>/dev/null || true)"
  fi
  [ -n "$value" ] || die "$name is unset, and no repository variable of that name is readable"
  [[ "$value" =~ $2 ]] || die "$name does not have the expected shape: '$value'"
  printf '%s' "$value"
}
host_re='^[a-z0-9-]+(\.[a-z0-9-]+)+$'
zone_name="$(setting ZONE_NAME "$host_re")"
web_host="$(setting WEB_HOST "$host_re")"
maintenance_host="$(setting MAINTENANCE_HOST "$host_re")"
pages_project="$(setting PAGES_MAINTENANCE_PROJECT '^[a-z0-9-]+$')"
[ "$web_host" != "$maintenance_host" ] || die "${prefix}_WEB_HOST and ${prefix}_MAINTENANCE_HOST are the same host; the redirect would loop"

base="${CF_API:-https://api.cloudflare.com/client/v4}"
api() { curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" "$@"; }
need="the token needs Zone > Dynamic URL Redirects > Edit"

# The rule's identity. `ref` is ours to set and survives edits; the description
# is the fallback for a rule whose ref was lost.
ref="lf_maintenance_${environment}"
description="Maintenance: ${environment} (dev/maintenance.sh)"
rule() {
  jq -nc --arg ref "$ref" --arg d "$description" --arg host "$web_host" \
    --arg target "https://${maintenance_host}/" --argjson enabled "$1" '{
      ref: $ref,
      description: $d,
      expression: ("(http.host eq \"" + $host + "\")"),
      action: "redirect",
      action_parameters: {from_value: {
        status_code: 302,
        target_url: {value: $target},
        preserve_query_string: false
      }},
      enabled: $enabled
    }'
}

zone_reply="$(api "$base/zones?name=${zone_name}")"
zone="$(jq -r '.result[0].id // empty' <<<"$zone_reply")"
account="$(jq -r '.result[0].account.id // empty' <<<"$zone_reply")"
[ -n "$zone" ] || die "zone $zone_name not found, or the token lacks Zone > Zone > Read"

entry_url="$base/zones/$zone/rulesets/phases/http_request_dynamic_redirect/entrypoint"
read_entry() {
  local reply
  reply="$(api "$entry_url")"
  if jq -e '.success == true' <<<"$reply" >/dev/null; then
    printf '%s' "$reply"
  elif jq -e '[.errors[]?.code] | any(. == 10003)' <<<"$reply" >/dev/null; then
    # 10003: the zone has no redirect ruleset. Creating one replaces the whole
    # phase, so a rule another person adds at the same moment would be lost.
    # A person creates it once, in the dashboard.
    die "the zone has no redirect ruleset. Create any redirect rule in the dashboard (Rules > Redirect Rules), then run this again. Nothing changed."
  else
    die "could not read the redirect rules; $need: $(jq -c '.errors // .' <<<"$reply" 2>/dev/null || head -c 300 <<<"$reply")"
  fi
}

entry="$(read_entry)"
ruleset="$(jq -r '.result.id' <<<"$entry")"
matches="$(jq -c --arg ref "$ref" --arg d "$description" \
  '[.result.rules[]? | select(.ref == $ref or .description == $d)]' <<<"$entry")"
count="$(jq 'length' <<<"$matches")"
[ "$count" -le 1 ] || die "$count redirect rules match $ref; delete the extra ones in the Cloudflare dashboard"
rule_id="$(jq -r '.[0].id // empty' <<<"$matches")"
enabled="$(jq -r '.[0].enabled // false' <<<"$matches")"

report() {
  if [ -z "$rule_id" ]; then echo "maintenance on $environment: off (no rule yet)"
  elif [ "$enabled" = true ]; then echo "maintenance on $environment: ON, ${web_host} -> https://${maintenance_host}/"
  else echo "maintenance on $environment: off"; fi
}

if [ "$state" = status ]; then report; exit 0; fi

if [ "$state" = off ] && [ -z "$rule_id" ]; then
  echo "maintenance on $environment: off (no rule to disable)"; exit 0
fi

if [ "$state" = on ]; then
  # Never send players to a page that does not answer. The check reads the
  # project's pages.dev address: the zone's bot protection can challenge a
  # GitHub runner on the custom domain (deploy-pages.yml, "report what the web
  # link previews answer"), and a challenge is no sign of a missing page.
  check="https://${pages_project}.pages.dev/"
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$check" || true)"
  [ "$code" = 200 ] || die "$check answers ${code:-nothing}, not 200. Deploy it first: deploy-pages.yml with app=maintenance. Nothing changed."
  # The rule sends players to the custom domain, so that domain must serve this
  # project. The Pages API says so, and the bot protection does not apply to it.
  [ -n "$account" ] || die "the zone answer names no account, so the custom domain cannot be checked. Nothing changed."
  domain="$(api "$base/accounts/$account/pages/projects/$pages_project/domains/$maintenance_host" | jq -r '.result.status // empty')"
  [ "$domain" = active ] || die "${maintenance_host} is '${domain:-not attached}' on Pages project ${pages_project}, not active. Point its DNS at ${pages_project}.pages.dev and let the domain activate (docs/DEPLOY-RUNBOOK.md §18). Nothing changed."
fi

want="$([ "$state" = on ] && echo true || echo false)"
# PATCH and POST each touch one rule. Nothing here writes the whole ruleset.
if [ -n "$rule_id" ]; then
  reply="$(api -X PATCH --data "$(rule "$want")" "$base/zones/$zone/rulesets/$ruleset/rules/$rule_id")"
else
  reply="$(api -X POST --data "$(rule "$want")" "$base/zones/$zone/rulesets/$ruleset/rules")"
fi
jq -e '.success == true' <<<"$reply" >/dev/null \
  || die "Cloudflare refused the change; $need: $(jq -c '.errors // .' <<<"$reply" 2>/dev/null || head -c 300 <<<"$reply")"

# Read back what Cloudflare now holds, not what was sent.
entry="$(read_entry)"
matches="$(jq -c --arg ref "$ref" --arg d "$description" \
  '[.result.rules[]? | select(.ref == $ref or .description == $d)]' <<<"$entry")"
[ "$(jq 'length' <<<"$matches")" = 1 ] || die "after the change, $(jq 'length' <<<"$matches") rules match $ref, not 1"
rule_id="$(jq -r '.[0].id' <<<"$matches")"
enabled="$(jq -r '.[0].enabled' <<<"$matches")"
[ "$enabled" = "$want" ] || die "Cloudflare holds enabled=$enabled after setting $want"
report
