import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The runtime cache for `/assets/*.js` must never store the SPA fallback.
 *
 * `public/_redirects` ends in `/* /index.html 200`, and a non-forced rule only
 * loses to a file that EXISTS. So a chunk a superseded deploy no longer has is
 * not answered with a 404 — it is answered with index.html, `content-type:
 * text/html`, HTTP 200. (Live proof on test.league.fun: `/registerSW.js` is
 * emitted by nothing and returns exactly that.)
 *
 * `cacheableResponse: { statuses: [200] }` therefore waves it straight through
 * into a CacheFirst cache with a thirty-day expiry, under the name of a
 * JavaScript chunk. CacheFirst never revalidates, so from then on that URL
 * serves HTML as JavaScript to that device until the entry expires — and a
 * reload cannot clear it, because refusing to re-fetch is the whole of what
 * CacheFirst does. The content-type check is what makes the status check
 * sufficient.
 *
 * Read as text rather than imported, the way `artCaching.test.ts` and
 * `host/authRuntime.test.ts` do: the assertion is about what the config SAYS,
 * and evaluating it would need a full Vite environment to answer a textual
 * question.
 */
const CONFIG = readFileSync(join(process.cwd(), "vite.config.ts"), "utf8");

/** The `runtimeCaching` entry that claims `/assets/*.js`. */
function chunkRule(): string {
  const start = CONFIG.indexOf('cacheName: "leaguefun-wallet-sdk"');
  expect(
    start,
    "the /assets/*.js runtime rule has been renamed",
  ).toBeGreaterThan(0);
  return CONFIG.slice(
    start,
    CONFIG.indexOf("},", CONFIG.indexOf("plugins:", start)),
  );
}

describe("the /assets/*.js runtime cache", () => {
  it("is still CacheFirst over content-hashed names", () => {
    // Guards the guard: if this stopped being CacheFirst the reasoning below
    // would no longer apply, and the test should be re-argued, not deleted.
    expect(CONFIG).toContain('handler: "CacheFirst"');
    expect(CONFIG).toContain('url.pathname.startsWith("/assets/")');
  });

  it("drops a response that is not JavaScript instead of caching it", () => {
    const rule = chunkRule();
    expect(rule).toContain("cacheWillUpdate");
    expect(rule).toContain('headers.get("content-type")');
    expect(rule).toContain('type.includes("javascript") ? response : null');
  });

  it("keeps the status filter too — the two answer different questions", () => {
    expect(chunkRule()).toContain("cacheableResponse: { statuses: [200] }");
  });
});
