#!/usr/bin/env bash
# Stage the maintenance page for one environment.
#
#   dev/maintenance-stage.sh <web-origin> <source-dir> <out-dir>
#
# Copies the page and writes the environment's web origin in place of
# __WEB_ORIGIN__, so its link and its refresh return the player to the right
# host. Then it runs dev/maintenance-assets.sh on the copy. deploy-pages.yml
# publishes the copy, never the source.
set -euo pipefail
[ "$#" = 3 ] || { echo "usage: dev/maintenance-stage.sh <web-origin> <source-dir> <out-dir>" >&2; exit 2; }
origin="$1" src="$2" out="$3"
[[ "$origin" =~ ^https://[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "maintenance-stage: '$origin' is not an https origin with no path" >&2; exit 1; }
[ -f "$src/index.html" ] || { echo "maintenance-stage: $src/index.html is absent" >&2; exit 1; }
grep -q '__WEB_ORIGIN__' "$src/index.html" || { echo "maintenance-stage: $src/index.html has no __WEB_ORIGIN__ to fill" >&2; exit 1; }

rm -rf "$out"; mkdir -p "$out"
cp -R "$src/." "$out/"
sed "s#__WEB_ORIGIN__#${origin}#g" "$src/index.html" > "$out/index.html"
if grep -q '__WEB_ORIGIN__' "$out/index.html"; then
  echo "maintenance-stage: __WEB_ORIGIN__ is still in the staged page" >&2; exit 1
fi
"$(dirname "$0")/maintenance-assets.sh" "$out"
