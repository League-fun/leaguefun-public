import { expect, test } from "@playwright/test";
import { API_URL, WEB_URL } from "./stack";

/**
 * Link previews, over HTTP, against the real dev server and real seeded data.
 *
 * This belongs in the browser suite for the same structural reason the join
 * modal's geometry does: nothing else in the repo can see it. `pnpm check`
 * runs the route table (`edge/pageMeta.test.ts`), the Pages Function's logic
 * (`edge/ogHandler.test.ts`) and the plugin's hooks (`vite/pageMeta.test.ts`)
 * — every one of them with the HTML handed in as a string. jsdom never
 * SERVES `index.html`; the vite plugin is never actually mounted on a server;
 * and the one thing a scraper does — an HTTP GET that returns a document —
 * happens nowhere. A plugin registered under the wrong hook, an `order` that
 * lets another plugin overwrite the tags, a middleware that never matches:
 * all of those pass the unit tests and produce the generic card for every
 * URL on a real request.
 *
 * So this drives the same server a person's browser does, with the same
 * seeded leagues, and reads the bytes off the wire. It is the dev/preview
 * twin of the production check in `docs/DEPLOY-RUNBOOK.md`
 * (`curl -sI https://test.league.fun/leagues/<id> | grep x-leaguefun-page-meta`),
 * which is the only place the deployed Cloudflare Function itself can be
 * exercised.
 *
 * Mostly the `request` fixture rather than a page: a scraper is not a browser,
 * and driving one through Chromium would test the JavaScript that a scraper by
 * definition never runs. The last test is the exception, and it is the other
 * half of the feature — the client-side `document.title` on a navigation no
 * server sees.
 */

/** `<title>…</title>`'s text, or "" — the tag the shell also carries one of. */
function titleOf(html: string): string {
  return /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
}

/** One `<meta property="og:x" content="…">` value. */
function ogContent(html: string, property: string): string {
  const tag = new RegExp(
    `<meta\\b[^>]*\\bproperty=["']${property}["'][^>]*>`,
    "i",
  ).exec(html);
  if (tag === null) throw new Error(`no <meta property="${property}"> in html`);
  return /\bcontent=["']([^"']*)["']/i.exec(tag[0])?.[1] ?? "";
}

/** `<link rel="canonical" href="…">`'s href. */
function canonicalOf(html: string): string {
  const tag = /<link\b[^>]*\brel=["']canonical["'][^>]*>/i.exec(html);
  if (tag === null) throw new Error("no <link rel=canonical> in html");
  return /\bhref=["']([^"']*)["']/i.exec(tag[0])?.[1] ?? "";
}

/**
 * Undo the escaping `edge/pageMeta.ts` applies to a league name (player-
 * controlled free text in a `<head>`), so the assertion can compare against
 * the API's own string. Decoding rather than re-escaping on purpose: this
 * asserts the tag carries the name AND that it arrived escaped, without
 * keeping a second copy of `escapeHtml` in a test.
 */
function decodeAttribute(value: string): string {
  return value
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

test.describe("link previews", () => {
  // A scraper has no viewport, and the tab title does not depend on width.
  test.skip(({ isMobile }) => isMobile, "the desktop project covers it");

  test("a static route carries its own card, exactly once", async ({
    request,
  }) => {
    const html = await (await request.get("/leagues")).text();

    expect(titleOf(html)).toBe("Leagues — League.fun");
    expect(ogContent(html, "og:title")).toBe("Leagues — League.fun");
    // The shell ships with its own <title> and description; the rewrite
    // REPLACES them. Two of either is the failure this pins.
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/property="og:title"/g)).toHaveLength(1);
  });

  test("a seeded league's page names the league", async ({ request }) => {
    const leagues = (await (
      await request.get(`${API_URL}/leagues`)
    ).json()) as Array<{ id: string; name: string }> | null;
    const league = leagues?.[0];
    expect(
      league,
      "the stack served no leagues — dev/e2e-web.sh seeds two, so this is a stack problem rather than a metadata one",
    ).toBeDefined();
    if (league === undefined) return;

    const html = await (await request.get(`/leagues/${league.id}`)).text();

    expect(decodeAttribute(ogContent(html, "og:title"))).toBe(
      `${league.name} — League.fun`,
    );
    // The RENDERED card, drawn by the same edge module in dev and in
    // production — not the deterministic cover the grid draws.
    expect(ogContent(html, "og:image")).toBe(
      `${WEB_URL}/og/league/${league.id}/card.png`,
    );
    expect(canonicalOf(html)).toBe(`${WEB_URL}/leagues/${league.id}`);
  });

  test("the Farcaster embed launches at the league, not the homepage", async ({
    request,
  }) => {
    // One build-time payload on every page would make `action.url` always
    // the app root, so tapping a shared league link in a Farcaster client
    // would open the mini app on the dashboard. Nothing in the app can
    // notice — only a client can, days later, for real users.
    const leagues = (await (
      await request.get(`${API_URL}/leagues`)
    ).json()) as Array<{ id: string }> | null;
    const league = leagues?.[0];
    expect(league, "the stack served no leagues").toBeDefined();
    if (league === undefined) return;

    const html = await (await request.get(`/leagues/${league.id}`)).text();
    const tag = /<meta name="fc:miniapp" content="([^"]*)">/.exec(html);
    expect(tag, "no fc:miniapp tag on the league page").not.toBeNull();

    // The payload is JSON in an HTML attribute, so it arrives escaped. That
    // it survives a real parse is half of what this asserts.
    const embed = JSON.parse(decodeAttribute(tag?.[1] ?? "")) as {
      imageUrl: string;
      button: { action: { url: string } };
    };

    expect(embed.button.action.url).toBe(`${WEB_URL}/leagues/${league.id}`);
    // Farcaster's strict 3:2, a different render from the 1.91:1 og:image.
    expect(embed.imageUrl).toBe(`${WEB_URL}/og/league/${league.id}/embed.png`);
  });

  test("the league image endpoint serves real PNGs at both ratios", async ({
    request,
  }) => {
    // jsdom has no WebAssembly renderer mounted on a server, and no unit test
    // here makes an HTTP request — so a middleware registered on the wrong
    // hook, or a font missing from `public/`, passes `pnpm check` and serves a
    // broken image to every scraper.
    const leagues = (await (
      await request.get(`${API_URL}/leagues`)
    ).json()) as Array<{ id: string }> | null;
    const league = leagues?.[0];
    expect(league, "the stack served no leagues").toBeDefined();
    if (league === undefined) return;

    for (const [variant, width, height] of [
      ["card", 1200, 630],
      ["embed", 1200, 800],
    ] as const) {
      const response = await request.get(
        `/og/league/${league.id}/${variant}.png`,
      );

      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toContain("image/png");

      const png = await response.body();
      expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      // Width and height out of the IHDR chunk, which is always the first.
      expect(png.readUInt32BE(16)).toBe(width);
      expect(png.readUInt32BE(20)).toBe(height);
    }
  });

  test("an unknown league id degrades to the fallback card", async ({
    request,
  }) => {
    // A private league 404s to an anonymous caller (fetchVisibleLeague, D-13),
    // and so does one that never existed. Either way the page must still be
    // served, with the id-only card.
    const html = await (
      await request.get("/leagues/00000000-0000-4000-8000-000000000000")
    ).text();

    expect(titleOf(html)).toBe("League — League.fun");
    expect(ogContent(html, "og:image")).toMatch(/\/cover\/\d+\.webp$/);
    // A soft 404 must not be indexed with a canonical link to itself.
    expect(html).toContain('<meta name="robots" content="noindex">');
  });

  test("a malformed league id is never fetched, and gets the home card", async ({
    request,
  }) => {
    // `matchPageRoute` returns null for a non-UUID id: the SPA redirects it,
    // and handing the API a string it was always going to reject buys nothing.
    const html = await (await request.get("/leagues/not-a-uuid")).text();

    expect(titleOf(html)).toBe("League.fun — fantasy sports for crypto");
  });

  test("the tab title follows a client-side navigation", async ({ page }) => {
    // The half no scraper sees and no HTTP request can prove: `PageTitle`
    // writing `document.title` from the same table, on a route change the
    // server is never told about.
    await page.goto("/leaderboard", { waitUntil: "domcontentloaded" });

    await expect(page).toHaveTitle("Leaderboard — League.fun");
  });
});
