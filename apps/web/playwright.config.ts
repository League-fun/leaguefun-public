import { defineConfig, devices } from "@playwright/test";
import { API_URL, LAUNCH_OPTIONS, WEB_URL } from "./tests/e2e/stack";

/**
 * The browser end-to-end suite: is the app USABLE, at a desk and on a phone.
 *
 * This is the twin of `apps/api/tests` (deno) and it is deliberately shaped the
 * same way: it lives inside the app it tests, it has one entry point
 * (`pnpm test:e2e-web`), it drives the real local stack that `dev/up.sh` boots
 * rather than mocking anything, and `dev/e2e-web.sh` is the script that owns
 * booting and tearing that stack down for a signoff.
 *
 * Two specs serve their league reads themselves. `league-sidebar.spec.ts`'s
 * subject is a league that has PAID OUT, a state no seeded league reaches
 * inside this suite's lifetime; `team-edit.spec.ts`'s is a JOINED team, which
 * needs an on-chain join no browser in this suite can make. Each header says
 * what is stubbed (JSON bodies, typed against `@leaguefun/core`) and what is
 * not (the app, its CSS, the browser's layout — the only things it measures).
 * Anything else that wants to do the same argues for it in its own header.
 *
 * It exists because the 181-test deno suite drives the Go API over HTTP and
 * therefore cannot see a single one of the things that make an app unusable.
 * The bug this suite was written alongside is the proof: `JoinConfirmModal` was
 * rendered, correct, accessible, and covered by unit tests, while being
 * physically unclickable in a browser because a glass ancestor had captured its
 * `position: fixed` layer. No API test and no jsdom test can fail on that;
 * jsdom has no layout at all.
 *
 * ## Two projects, because the two presentations are genuinely different code
 *
 * `apps/web` branches on width in several places — the nav becomes a bottom tab
 * bar under 640px, `Sheet` stops being a bottom sheet at 768px, and a league
 * opened from the grid is drawn in an overlay at ≥768px. A single viewport
 * tests half of that.
 *
 *   desktop  1280x800   above every breakpoint; the overlay presentation
 *   mobile   390x844    a phone, with touch — iPhone-class width, which is
 *                       where the tab bar, the bottom sheet and the safe-area
 *                       padding are all live at once
 *
 * Both are Chromium: one engine keeps the suite fast and the browser download
 * to a single binary, and the failures being caught here are layout and
 * interaction failures rather than engine differences. `mobile` sets
 * `isMobile`/`hasTouch` so the app sees a touch device, not just a narrow
 * window.
 *
 * ## Deliberately small
 *
 * A foundation, not a wall: the join journey, the three ways to dismiss a
 * dialog, and a mobile pass over touch targets, scroll locking and horizontal
 * overflow. Every one of them is a rule the whole app has to keep, so they earn
 * their runtime on every future change; the place to add depth is a spec file
 * per surface, not more assertions in these.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  // Journeys against a shared stack, so parallelism is safe — no test writes
  // anything the next one could observe. `chains.spec.ts` creates and joins
  // leagues, each private to an anvil account no other spec signs in as.
  fullyParallel: true,
  // No retries. A signoff gate that hides a flake behind a retry teaches people
  // to disbelieve it, and `dev/e2e.sh`'s own suite does not retry either.
  retries: 0,
  // Bounded on purpose, like vitest's `maxWorkers` in vite.config.ts.
  //
  // Playwright's default is half the host's cores, which on this machine meant
  // "Running 44 tests using 16 workers" — sixteen Chromium contexts, each
  // signing in and loading pages, against ONE single-threaded Vite dev server
  // and ONE Go API. The default sizes concurrency to the runner; what actually
  // constrains this suite is the single stack every worker shares.
  //
  // Measured: idle, 16 workers finished in ~30s and passed. Inside a full
  // `dev/signoff.sh` — Docker still reclaiming the deno suite's stack — the same
  // commit took 59.1s and lost 13 desktop tests, including trivial ones. That
  // is the gate reporting how busy the machine was. This suite runs BEFORE
  // the deno suite, on the same boot, and in parallel with `pnpm check`.
  // dev/ci-local.sh runs its lanes serially on a VM under 6 CPUs for exactly
  // this reason.
  //
  // This is not a widened timeout: no test is given longer, they are just not
  // made to fight each other for one dev server.
  workers: 4,
  timeout: 20_000,
  expect: { timeout: 7_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  // Every artifact lands here and here only — both paths are gitignored.
  outputDir: "./test-results",
  globalSetup: "./tests/e2e/globalSetup.ts",
  use: {
    baseURL: WEB_URL,
    launchOptions: LAUNCH_OPTIONS,
    // On failure only: a trace is ~1MB and the point of this gate is speed.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: "mobile",
      use: {
        ...devices["Pixel 5"],
        viewport: { width: 390, height: 844 },
      },
    },
  ],
  metadata: { stack: { web: WEB_URL, api: API_URL } },
});
