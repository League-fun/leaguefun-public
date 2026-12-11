#!/usr/bin/env bash
# Does the maintenance page ship every file it loads, and load nothing remote?
#
#   dev/maintenance-assets.sh [dir]     (default: apps/maintenance)
#
# The page is shown while the site is down, so it must render from its own
# Pages project alone. A missing asset shows as a broken page, and a remote
# one fails when that host is down too. dev/maintenance-stage.sh runs this on
# the copy that deploy-pages.yml publishes, and dev/maintenance-test.sh runs it
# on every signoff.
#
# The browser enforces "nothing remote": _headers sends a Content-Security-
# Policy of default-src 'self', so any other origin is refused whatever the
# HTML says. This script fails when that policy is missing. It then reads the
# common reference shapes (src, url(), <link href>, @import) and fails on any
# that is not a "./" path to a shipped file, which catches a broken or remote
# reference before the deploy rather than in a player's browser. It refuses
# srcset, which the page does not use: one value holds several candidates. An
# <a href> and a meta refresh load nothing until the player leaves.
set -euo pipefail

dir="${1:-apps/maintenance}"
page="$dir/index.html"
[ -f "$page" ] || { echo "maintenance-assets: $page is absent" >&2; exit 1; }
# The policy must be this exact line, the only policy in the file, inside the
# "/*" block that covers every path. A substring match would accept a policy
# that is commented out, weakened, or scoped to one path.
csp="  Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'"
headers="$dir/_headers"
[ -f "$headers" ] || { echo "maintenance-assets: $headers is absent" >&2; exit 1; }
[ "$(grep -ci 'Content-Security-Policy' "$headers")" = 1 ] \
  || { echo "maintenance-assets: $headers must hold exactly one Content-Security-Policy line" >&2; exit 1; }
in_all="$(awk -v want="$csp" '/^[^[:space:]]/ {block=$0} block=="/*" && $0==want {found=1} END {print found+0}' "$headers")"
[ "$in_all" = 1 ] \
  || { echo "maintenance-assets: $headers lacks, under /*, the policy that blocks remote loads:$csp" >&2; exit 1; }

# One line, so a tag whose attributes span lines reads as one tag, and no
# space around "=", which HTML allows.
html="$(tr '\n\r\t' '   ' < "$page" | sed -E 's/[[:space:]]*=[[:space:]]*/=/g')"
if grep -qiE "srcset=" <<<"$html"; then
  echo "maintenance-assets: $page uses srcset. Use one src per image" >&2; exit 1
fi

values="$(
  {
    grep -oiE "src=(\"[^\"]*\"|'[^']*'|[^\"' >]+)" <<<"$html" | sed -E "s/^[a-zA-Z]+=//" || true
    grep -oiE "<link[^>]*>" <<<"$html" | grep -oiE "href=(\"[^\"]*\"|'[^']*'|[^\"' >]+)" | sed -E "s/^href=//" || true
    grep -oiE "url\([^)]*\)" <<<"$html" | sed -E "s/^url\(//; s/\)$//" || true
    grep -oiE "@import[^;]*" <<<"$html" || true
  } | sed -E "s/^[\"']//; s/[\"']$//; s/^[[:space:]]+//; s/[[:space:]]+$//"
)"
[ -n "$values" ] || { echo "maintenance-assets: $page names nothing it loads; the reader is out of step with the page" >&2; exit 1; }

fail=0 count=0
while IFS= read -r value; do
  case "$value" in
    ./*)
      file="${value#./}"; file="${file%%[?#]*}"
      if [ -f "$dir/$file" ]; then count=$((count + 1))
      else echo "maintenance-assets: $page loads $value, which $dir does not ship" >&2; fail=1; fi
      ;;
    *)
      echo "maintenance-assets: $page loads '$value'. Only a ./ path to a shipped file is allowed" >&2
      fail=1
      ;;
  esac
done <<<"$(sort -u <<<"$values")"

[ "$fail" = 0 ] && echo "maintenance-assets: $page ships its $count local assets and loads nothing else"
exit "$fail"
