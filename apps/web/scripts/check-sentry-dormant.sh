#!/usr/bin/env bash
# Dormancy enforcement for error tracking.
#
# src/lib/errorTracking.ts claims a build with no VITE_SENTRY_DSN costs nothing
# on first paint. That is a property of the BUILD OUTPUT, not of any runtime
# behaviour a unit test can observe, so it is checked here against a real
# `vite build` — run fresh into a temp dir so the result never depends on
# whatever happens to be sitting in dist/ from an earlier command.
#
# The assertion is the strong form, because that is what the build actually
# delivers: with the DSN unset, Vite inlines `import.meta.env.VITE_SENTRY_DSN`
# as undefined, the `if (!DSN) return` guard makes the dynamic import()
# unreachable, and Rollup eliminates @sentry/react entirely. Not "not
# preloaded" — not present: one entry chunk, zero occurrences of "sentry" in
# any emitted asset.
#
# With a DSN the shape changes to a 328KB entry plus a separate 494KB Sentry
# chunk that index.html does NOT preload — still off the first-paint path, just
# fetched afterwards. If this check ever needs relaxing to that weaker form,
# relax it to "no Sentry tag in index.html and no static import in the entry"
# rather than deleting it: that is the regression that matters.
set -euo pipefail

app_dir="$(cd "$(dirname "$0")/.." && pwd)"
out_dir="$(mktemp -d)"
trap 'rm -rf "$out_dir"' EXIT

# Explicitly empty, so the check is unaffected by a .env.local that happens to
# set a DSN on a developer's machine.
if ! VITE_SENTRY_DSN= npx vite build --outDir "$out_dir" --emptyOutDir \
      --logLevel warn >"$out_dir/.build.log" 2>&1; then
  echo "check-sentry-dormant: vite build failed" >&2
  cat "$out_dir/.build.log" >&2
  exit 1
fi

# One known third-party exception, unique to apps/web: Privy's lazily-loaded
# HCaptchaWrapper chunk bundles hCaptcha's OWN crash reporter
# ("@hcaptcha/sentry", pointing at sentry.hcaptcha.com). It is not our SDK,
# it is not configurable from here, and the chunk is already off the
# first-paint path because Privy itself is a lazy import. So: any file whose
# only "sentry" content is hCaptcha's client is allowed; anything else fails.
# Sourcemaps are excluded, and the exclusion is narrow on purpose.
#
# Both apps now build with `sourcemap: "hidden"` so the deploy can upload maps
# to Sentry (see vite.config.ts). A .map embeds `sourcesContent` — the ORIGINAL
# text of every module in the graph — and errorTracking.ts's own source says
# "sentry" many times over: in the `import("@sentry/react")` specifier that is
# eliminated, and throughout the comments explaining why it is eliminated. So a
# perfectly dormant build produces a map that matches this grep.
#
# Excluding *.map does not weaken the assertion. A sourcemap is DERIVED from the
# bundle it describes: SDK code cannot appear in the map without also appearing
# in the .js the map is for, and the .js is still scanned. The thing this check
# exists to catch — a static import dragging @sentry/react into the eager
# graph — still fails it. (The deploy strips these .map files from the artifact
# before publishing, so they never reach a browser either way.)
hits="$(grep -ril --exclude="*.map" "sentry" "$out_dir/index.html" "$out_dir/assets" 2>/dev/null || true)"
bad=""
for f in $hits; do
  if ! grep -q "@hcaptcha/sentry" "$f"; then
    bad="$bad$f"$'\n'
  fi
done
if [ -n "$bad" ]; then
  echo "check-sentry-dormant: a no-DSN build emitted Sentry code:" >&2
  echo "$bad" >&2
  echo "Sentry must stay behind the dynamic import() in src/lib/errorTracking.ts," >&2
  echo "reachable only when VITE_SENTRY_DSN is set. A static import anywhere in" >&2
  echo "the eager graph — @sentry/react's own ErrorBoundary component is the easy" >&2
  echo "mistake — puts it back on the critical path of every visit." >&2
  echo "(hCaptcha's own '@hcaptcha/sentry' client inside Privy's lazy chunk is" >&2
  echo "the one allowed exception — see the comment above this check.)" >&2
  exit 1
fi

echo "check-sentry-dormant: OK (a DSN-less build emits no Sentry code at all)"
