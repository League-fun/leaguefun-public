import { readFileSync } from "node:fs";
import { join } from "node:path";

import { chromium } from "@playwright/test";

import { API_URL, LAUNCH_OPTIONS, WEB_URL } from "./stack";

/**
 * Fail up front, naming the cause, when the stack this suite needs is not
 * there.
 *
 * The deno suite does the same thing (`reset_chain_state.ts` refuses to start
 * without the CoinGecko fixture) and for the same reason: a suite that starts
 * anyway reports its missing prerequisite as a dozen unrelated-looking timeouts
 * halfway through, and somebody spends an afternoon on it.
 *
 * There is deliberately no Playwright `webServer` here. It could start Vite,
 * and Vite alone is not the app: the leagues grid is real data from a Go API
 * indexing a real chain. Booting that is `dev/up.sh`'s job and `dev/e2e-web.sh`
 * is what calls it for a signoff.
 *
 * It then WAITS FOR THE APP TO BE USABLE, which is not the same as reachable
 * and is the difference between a gate that means something and a coin flip.
 * See `warmLazyChunks` below.
 */
async function reachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * The lazy page modules, discovered from `AppRoutes.tsx` rather than listed.
 *
 * A hand-written list degrades silently: a spec that starts driving a new lazy
 * route would get no warm-up, nothing would fail, and the flake would simply
 * come back. That matters more here than usual, because the failure mode is
 * "the gate quietly goes back to being a coin flip". This reads the same source
 * `AppRoutes.lazy.test.ts` reads, and the same `import("./pages/X")` form it
 * matches, so a new lazy page is warmed the day it is added.
 *
 * Playwright runs from the package root, like vitest does.
 */
function lazyPageModules(): string[] {
  const routes = join(process.cwd(), "src", "AppRoutes.tsx");
  const source = readFileSync(routes, "utf8");
  const modules = [
    ...source.matchAll(/import\(\s*["']\.\/(pages\/[A-Za-z]+)["']\s*\)/g),
  ].map((match) => `/src/${match[1]}.tsx`);

  if (modules.length === 0) {
    throw new Error(
      `No lazy page imports found in ${routes}. Either the route split was ` +
        "reverted, or this regex stopped matching the form AppRoutes uses — " +
        "either way the warm-up below would silently do nothing.",
    );
  }
  return modules;
}

/**
 * Pull every lazy page chunk once, in one throwaway browser, before any test
 * runs.
 *
 * Reachability is not readiness. Vite dev compiles on demand, so a 200 on `/`
 * means index.html was served — not that a single module has been transformed.
 * The suite would then start with `fullyParallel: true`, every worker cold, and
 * `expect: { timeout: 7_000 }` racing the compiler. Whichever tests are
 * scheduled first lose: a cold run fails a quarter of the suite that an
 * immediately following warm run passes.
 *
 * It warms by IMPORTING the modules rather than by navigating to routes, and
 * that is the load-bearing detail. Navigating warms almost nothing that costs
 * anything: `/leagues` and `/login` are static imports (they are in the entry
 * chunk — see AppRoutes.tsx), and `/profile` is behind `<RequireAuth>`, which
 * redirects an anonymous browser to /login before `lazy()` can fire its
 * `import()` on render. The three heaviest pages — LeagueDetailPage, DraftPage
 * and ProfilePage, ~90KB raw between them — would all have been missed, which
 * includes the entire join journey this suite exists for. Importing sidesteps
 * both the auth guard and the need for a real league id.
 *
 * Raising the timeouts would only move the machine speed at which it flips, and
 * `playwright.config.ts` sets `retries: 0` on purpose — "a signoff gate that
 * hides a flake behind a retry teaches people to disbelieve it". So the wait is
 * made explicit and paid once, here.
 *
 * `vite.config.ts`'s `server.warmup` starts the same work at boot, so on a warm
 * stack this is nearly free. It stays because warmup is best-effort and
 * unordered: this is the part that actually BLOCKS.
 *
 * `networkidle` is correct — no route polls on an interval, and the only
 * long-polls are the two `acceptStatuses: [408]` confirm endpoints, which no
 * warmed module starts on import. The day a warmed route grows a poll this
 * stops being a flaky suite and becomes a hard 60s failure here, so change it
 * to `domcontentloaded` plus an explicit wait if that happens.
 */
async function warmLazyChunks(): Promise<void> {
  const modules = lazyPageModules();
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    const page = await browser.newPage();
    await page.goto(WEB_URL, { waitUntil: "networkidle", timeout: 60_000 });
    await page.evaluate(
      (specifiers) =>
        Promise.all(
          specifiers.map((specifier) => import(/* @vite-ignore */ specifier)),
        ),
      modules,
    );
  } finally {
    await browser.close();
  }
}

export default async function globalSetup(): Promise<void> {
  const [api, web] = await Promise.all([
    reachable(`${API_URL}/healthz`),
    reachable(WEB_URL),
  ]);
  if (api && web) {
    try {
      await warmLazyChunks();
    } catch (cause) {
      throw new Error(
        `The stack answered, but ${WEB_URL} never finished serving its page ` +
          "modules within 60s, so the suite would have raced the dev server's compiler " +
          "and reported the loss as unrelated-looking timeouts. Check the web " +
          "container's logs (dev/.state/logs/web.log).",
        { cause },
      );
    }
    return;
  }

  const missing = [
    api ? null : `api  ${API_URL}/healthz`,
    web ? null : `web  ${WEB_URL}`,
  ].filter((entry) => entry !== null);

  throw new Error(
    [
      "The local stack is not reachable, so there is nothing to test:",
      ...missing.map((entry) => `  - ${entry}`),
      "",
      "Boot it with ./dev/up.sh, or run the whole gate with ./dev/e2e-web.sh,",
      "which boots a clean stack, runs this suite and tears it down again.",
    ].join("\n"),
  );
}
