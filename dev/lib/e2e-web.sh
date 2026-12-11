# shellcheck shell=bash
# Running the browser suite against a stack that is already up. Sourced by
# dev/e2e-web.sh and dev/e2e-all.sh — the browser check and the run are the
# same twenty lines in both, and were written once.

# ---- the browser is a prerequisite, not something to install behind your back
#
# Same rule slither follows in dev/ci-local.sh, for the same reason: `pnpm
# install` puts @playwright/test in node_modules, but the browser binary is a
# ~150MB download into a machine-wide cache (~/Library/Caches/ms-playwright on
# macOS). Fetching that silently inside a verification run is not this script's
# business, and a gate that quietly passes when its tool is absent is worse
# than no gate — so it prints the exact command and fails.
#
# `--dry-run` reports the install location of every build the PINNED Playwright
# wants, so this catches "no browser at all" and "a browser, but from a
# different Playwright" with one check — and the second is the one a version
# bump produces, where the failure would otherwise be a launch error deep
# inside the first test.
#
# Only the chromium* entries are required. The dry run also lists ffmpeg, which
# exists to record video, and `playwright.config.ts` sets `video: "off"`.
#
# CALLED WITH THE STACK UP, not at the top of a script: it runs `npx playwright`
# out of apps/web, which needs the nm-web volume that the stack's `deps` service
# fills. On a cold clone an early call died with "try `pnpm install` at the repo
# root" — advice nobody can follow, since the whole point is that there is no
# host toolchain.
lf_e2e_web_ensure_browser() {
  local report missing="" dir
  if ! report="$(cd "$LF_E2E_ROOT/apps/web" && npx --no-install playwright install --dry-run chromium 2>&1)"; then
    printf '%s\n' "$report" >&2
    lf_e2e_die "playwright could not be run from apps/web — try \`pnpm install\` at the repo root"
  fi
  while IFS= read -r dir; do
    case "$(basename "$dir")" in
      chromium*) [ -d "$dir" ] || missing="$missing  $dir"$'\n' ;;
    esac
  done < <(printf '%s\n' "$report" | sed -n 's/^ *Install location: *//p')
  if [ -n "$missing" ]; then
    lf_e2e_die "the Chromium build this Playwright pins is not on this machine:
$missing  Install it once:  cd apps/web && npx playwright install chromium"
  fi
}

# Run the suite. Returns playwright's exit status; prints PASS/FAIL with the
# elapsed time and where the evidence went.
lf_e2e_web_run() {
  local rc=0 t0=$SECONDS
  lf_e2e_web_ensure_browser
  lf_e2e_say "running the browser suite (desktop 1280x800 + mobile 390x844)"
  ( cd "$LF_E2E_ROOT/apps/web" && pnpm run test:e2e-web ) || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '\033[32m[%s] browser suite PASS\033[0m (%ss)\n' "$LF_E2E_TAG" "$((SECONDS - t0))"
  else
    printf '\033[31m[%s] browser suite FAIL (exit %s)\033[0m — traces and screenshots in apps/web/test-results,\n' "$LF_E2E_TAG" "$rc"
    printf '           report: cd apps/web && npx playwright show-report\n'
  fi
  return "$rc"
}
