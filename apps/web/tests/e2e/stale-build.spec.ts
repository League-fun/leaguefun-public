import { expect, test } from "@playwright/test";

/**
 * A tab that was open during a deploy must not lose the whole app.
 *
 * After a deploy, a tab holding the old shell shows the crash screen —
 * "Something went wrong. Your funds and leagues are safe on-chain." — with
 *
 *     TypeError: Failed to fetch dynamically imported module:
 *     https://<host>/assets/LeagueDetailPage-<old hash>.js
 *
 * in the console, while the deployment being served carries a different
 * hash. Every page but four is behind `lazy()`, so
 * that chunk is fetched on the navigation that needs it — long after
 * index.html loaded. A deploy in between renames it, and `public/_redirects`
 * answers a file that no longer exists with index.html and an HTTP 200, so
 * the module loader refuses it on MIME type. React turns the rejected
 * `import()` into a render-time throw, and the only boundary above it is
 * `AppErrorBoundary`: one dead chunk, whole app gone.
 *
 * ## Why this is a browser test and not another vitest file
 *
 * `lazyPage.test.ts` and `staleBuild.test.ts` pin the pieces, but the failure
 * is a real module fetch answered by a real server with the wrong content
 * type, and the recovery is a real navigation. jsdom has no module loader and
 * no navigation. So the fallback is
 * served here exactly as Cloudflare serves it, and the assertions are about
 * what the player ends up looking at.
 *
 * The route matches ONE module specifier. A broader predicate would answer
 * the SPA document itself and the page would never boot.
 *
 * ## The escalation, and why the second half is measured here too
 *
 * Reloading after releasing the waiting service worker is not enough on its
 * own; only a browser FORCE reload reliably gets the app back. So recovery
 * escalates — reload, then force-reload, which unregisters every worker on
 * the origin and deletes every cache. Cache
 * Storage is exactly the thing jsdom does not have and a real browser does,
 * so the seeded cache below is what proves the force reload actually ran
 * rather than the escalation merely being reachable in a unit test.
 */

/** What Cloudflare Pages returns for an asset the current deploy does not have. */
const SPA_FALLBACK =
  "<!doctype html><html><body><div id=root></div></body></html>";

/** Public route; nothing about this failure needs an account or a real league. */
const LEAGUE_URL = "/leagues/e2e00000-0000-4000-8000-000000000087";

/** Survives a reload, and only a force reload clears it. */
const PROBE_CACHE = "leaguefun-e2e-stale-build-probe";

/**
 * Document loads, counted by the documents themselves.
 *
 * `framenavigated` also fires for the app's own client-side routing, so it
 * can say "reloaded" when nothing reloaded — it is fine for "did anything
 * happen at all", and useless for the bound that says recovery stops. An init
 * script runs once per real document, which is exactly the thing being
 * counted.
 */
const LOAD_COUNT_KEY = "e2e.stale-build.loads";

/**
 * A same-origin page with no script, so seeding the cache costs no app boot.
 * Caches and sessionStorage are origin-scoped, so the seed and the counter
 * reset outlive the navigation away from it.
 */
const SEED_URL = "/offline.html";

test("a chunk the deploy no longer has reloads onto the new build, then forces it", async ({
  page,
}) => {
  // The test boots the app three times in sequence: the landing and two
  // recovery reloads. Each boot fetches about 240 modules from the one Vite
  // dev server the four workers share. In a full suite run a boot takes 5.7 s
  // to 6 s, so three boots do not fit the 20 s default.
  test.setTimeout(30_000);

  let moduleRequests = 0;

  // Only the league-detail page module. In dev the lazy import resolves to the
  // source specifier; in a build it is the hashed chunk. Either way this is
  // the one request the deploy is pretending to have renamed.
  await page.route(
    /\/src\/pages\/LeagueDetailPage\.tsx(\?|$)/,
    async (route) => {
      moduleRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: SPA_FALLBACK,
      });
    },
  );

  await page.addInitScript((key) => {
    const seen = Number(sessionStorage.getItem(key) ?? "0");
    sessionStorage.setItem(key, String(seen + 1));
  }, LOAD_COUNT_KEY);

  // The probe is in place before the failing navigation.
  await page.goto(SEED_URL, { waitUntil: "domcontentloaded" });
  const seeded = await page.evaluate(async (name) => {
    if (!globalThis.caches) return false;
    await caches.open(name);
    return (await caches.keys()).includes(name);
  }, PROBE_CACHE);
  expect(
    seeded,
    "could not seed a cache — this browser has no Cache Storage here, and the force-reload assertion below would pass vacuously",
  ).toBe(true);

  // From here on, one load is the landing and the rest are recovery.
  await page.evaluate(
    (key) => sessionStorage.setItem(key, "0"),
    LOAD_COUNT_KEY,
  );
  await page.goto(LEAGUE_URL, { waitUntil: "domcontentloaded" });

  // The app heals itself first: `lazyPage` retries once, then reloads onto
  // what the server actually has. The player is not asked to do anything.
  // Each reload is a full boot, so the test waits for each one as `goto`
  // waits for the landing: under the test budget. The 7 s expect budget is
  // sized for one render, not for two boots.
  await test.step("the app reloads after the chunk fails", async () => {
    await page.waitForEvent("domcontentloaded");
  });
  await test.step("the app force-reloads after the reload fails", async () => {
    await page.waitForEvent("domcontentloaded");
  });

  // Every reload lands on the same stubbed failure, which is the case the
  // guard exists for: once the escalation is spent the tab settles on an
  // honest explanation instead of refreshing forever.
  await expect(
    page.getByText(/A new version of League\.fun was released/i),
  ).toBeVisible();

  // And it got there through the FORCE reload, not two of the same reload:
  // the seeded cache is gone, which is the one thing only that path does.
  const probeSurvived = await page.evaluate(
    async (name) => (await caches.keys()).includes(name),
    PROBE_CACHE,
  );
  expect(
    probeSurvived,
    "the force reload never ran — a soft reload cannot leave a worker serving a shell whose chunks the server no longer has, which is exactly what the owner hit",
  ).toBe(false);

  // And it is the DEPLOY message, not the crash message — the difference
  // between "your app is broken" and "press reload".
  await expect(page.getByText(/^Something went wrong\./)).toHaveCount(0);

  expect(
    moduleRequests,
    "the page module was never requested — the route predicate no longer matches how the page is loaded, and this test is passing vacuously",
  ).toBeGreaterThan(0);

  // Bounded, and exactly: the landing, then the two escalating attempts, and
  // then it stops. Recovery that loops is the failure this guard exists for.
  const loads = await page.evaluate(
    (key) => Number(sessionStorage.getItem(key) ?? "0"),
    LOAD_COUNT_KEY,
  );
  expect(loads).toBe(3);
});
