import { readFileSync } from "node:fs";
import type { League } from "@leaguefun/core";
import { leagueCoverUrl } from "@leaguefun/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageRenderer } from "./leagueImage";
import {
  API_ORIGIN_META,
  fetchLeagueForMeta,
  handleEdgeRequest,
  handleLeagueImageRequest,
  handlePageRequest,
  isLikelyBrowser,
} from "./ogHandler";

/**
 * The PIXELS are `edge/leagueImage.test.ts`'s job — it renders with the real
 * fonts and the real wasm and reads the PNG header back. What this file tests
 * about the image endpoint is everything around the render: which requests
 * reach it, what the league fetch does when it fails, the headers a scraper
 * and a runbook read, the cache, and the one condition that is allowed to
 * produce a 500. Stubbing the renderer is what keeps those assertions about
 * routing rather than about a 150ms wasm call, and the stub's ARGUMENTS are
 * asserted so the seam between the two files cannot drift.
 */
const renderLeagueImageMock = vi.hoisted(() =>
  vi.fn(
    async (
      _league: League | null,
      variant: string,
      _renderer: ImageRenderer,
      _nowMs: number,
    ) => new TextEncoder().encode(`png:${variant}`),
  ),
);

vi.mock("./leagueImage", () => ({
  renderLeagueImage: renderLeagueImageMock,
  IMAGE_FONT_FILES: {
    unbounded: "/fonts/og/unbounded-latin-700-normal.woff",
    spaceGrotesk: "/fonts/og/space-grotesk-latin-500-normal.woff",
  },
}));

/** Whatever the Function would have imported; the stub never looks at it. */
const RENDERER = {
  fonts: { unbounded: new ArrayBuffer(1), spaceGrotesk: new ArrayBuffer(1) },
  wasm: new ArrayBuffer(1),
} as ImageRenderer;

const IMAGE_LEAGUE_ID = "44444444-4444-4444-8444-444444444444";

beforeEach(() => {
  renderLeagueImageMock.mockClear();
});

/** Same portability note as `pageMeta.test.ts` — cwd is `apps/web`. */
const REAL_INDEX_HTML = readFileSync("index.html", "utf8");

const API_ORIGIN = "https://api.test";
const LEAGUE_ID = "33333333-3333-4333-8333-333333333333";

/** `REAL_INDEX_HTML` with the build-time api-origin meta tag injected — the
 *  shape `vite/pageMeta.ts` actually emits. */
function shellWithApiOrigin(origin: string = API_ORIGIN): string {
  return REAL_INDEX_HTML.replace(
    "</head>",
    `<meta name="${API_ORIGIN_META}" content="${origin}">\n  </head>`,
  );
}

interface FakeAssetsOptions {
  shellHtml?: string;
  shellStatus?: number;
  shellHeaders?: Record<string, string>;
}

/**
 * A fake `env.ASSETS`, shaped like Cloudflare Pages: anything under
 * `/assets/` (or the image endpoint) is a static file, and EVERY other path
 * gets the SPA fallback — the shell — which is what `public/_redirects`
 * configures and what the emulator does. That fallback is why the handler can
 * fetch the shell at the request's own path and still receive HTML.
 */
function fakeAssets(options: FakeAssetsOptions = {}) {
  const shellHtml = options.shellHtml ?? shellWithApiOrigin();
  const fetchSpy = vi.fn<typeof fetch>(async (input) => {
    const requestUrl =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.toString()
          : input;
    const pathname = new URL(requestUrl).pathname;
    if (!pathname.startsWith("/assets/") && !pathname.startsWith("/og/")) {
      return new Response(shellHtml, {
        status: options.shellStatus ?? 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "strict-transport-security": "max-age=63072000; includeSubDomains",
          "content-security-policy": "default-src 'self'",
          // A stale length on purpose — the handler must recompute/drop it
          // once the body it describes has actually changed size. Same for
          // the validator and the encoding: both described the OLD body.
          "content-length": String(shellHtml.length),
          etag: '"shell-v1"',
          "last-modified": "Wed, 03 Sep 2026 00:00:00 GMT",
          "content-encoding": "br",
        },
      });
    }
    // A generic "static asset" answer, distinguishable from the shell so a
    // pass-through test can assert THIS came back rather than the shell.
    return new Response("/* static asset body */", {
      status: 200,
      headers: { "content-type": "application/javascript", "x-asset": "1" },
    });
  });
  return { ASSETS: { fetch: fetchSpy } };
}

function leagueResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

/**
 * A complete league, as the API actually sends it. Complete because
 * `isLeagueLike` checks every field the card and the image read: a partial
 * body reaching `summarizeLeague` means `BigInt(NaN)` — a RangeError — or
 * `formatDate(undefined)` throwing: a thrown PAGE, not a degraded card.
 */
function leagueBody(overrides: Record<string, unknown> = {}) {
  return {
    id: LEAGUE_ID,
    name: "Crypto Clash",
    entry_code: null,
    enrollment_start: "2020-01-01T00:00:00.000Z",
    enrollment_end: "2020-01-02T00:00:00.000Z",
    start_time: "2020-01-02T00:00:00.000Z",
    end_time: "2020-01-09T00:00:00.000Z",
    entry_fee: 0,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 3,
    ...overrides,
  };
}

describe("fetchLeagueForMeta", () => {
  it("fetches origin/leagues/id with an accept: application/json header", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );
    await fetchLeagueForMeta(API_ORIGIN, LEAGUE_ID, fetchSpy, 1500);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_ORIGIN}/leagues/${LEAGUE_ID}`);
    expect(new Headers(init.headers).get("accept")).toBe("application/json");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns the league on a clean 200 JSON body carrying every field it reads", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );
    const league = await fetchLeagueForMeta(
      API_ORIGIN,
      LEAGUE_ID,
      fetchSpy,
      1500,
    );
    expect(league?.name).toBe("Crypto Clash");
  });

  it("returns null on a non-ok status", async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 }),
    );
    expect(
      await fetchLeagueForMeta(API_ORIGIN, LEAGUE_ID, fetchSpy, 1500),
    ).toBeNull();
  });

  it("returns null on a 200 with a text/html body (a bot-protection interstitial)", async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () =>
        new Response("<html>are you a robot?</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    expect(
      await fetchLeagueForMeta(API_ORIGIN, LEAGUE_ID, fetchSpy, 1500),
    ).toBeNull();
  });

  it("returns null on a body with no string name", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      leagueResponse({ id: LEAGUE_ID }),
    );
    expect(
      await fetchLeagueForMeta(API_ORIGIN, LEAGUE_ID, fetchSpy, 1500),
    ).toBeNull();
  });

  it("returns null, never throws, when fetch rejects", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      throw new Error("network down");
    });
    await expect(
      fetchLeagueForMeta(API_ORIGIN, LEAGUE_ID, fetchSpy, 1500),
    ).resolves.toBeNull();
  });

  it("returns null, never throws, on an AbortError (timeout)", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    await expect(
      fetchLeagueForMeta(API_ORIGIN, LEAGUE_ID, fetchSpy, 1500),
    ).resolves.toBeNull();
  });
});

describe("handlePageRequest", () => {
  it("passes a non-page path through untouched", async () => {
    const env = fakeAssets();
    const request = new Request("https://test.league.fun/assets/app-abc123.js");

    const response = await handlePageRequest(request, env);

    expect(await response.text()).toBe("/* static asset body */");
    expect(response.headers.get("x-asset")).toBe("1");
    // The Function ran but chose to pass through — distinguishable from the
    // Function never running at all.
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("passthrough");
    // Never touched the shell.
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
  });

  it("passes a POST to a page route through untouched", async () => {
    const env = fakeAssets();
    const request = new Request("https://test.league.fun/leagues", {
      method: "POST",
    });

    const response = await handlePageRequest(request, env);

    expect(response.headers.get("x-leaguefun-page-meta")).toBe("passthrough");
    // Handed to the asset layer exactly once, and NOT rewritten: the body is
    // whatever ASSETS said, with none of the tags this module owns.
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
    expect(await response.text()).not.toContain("og:title");
  });

  it("/leagues gets the static Leagues card and never calls fetchImpl", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>();
    const request = new Request("https://test.league.fun/leagues");

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.headers.get("x-leaguefun-page-meta")).toBe("static");
    const body = await response.text();
    expect(body).toContain("<title>Leagues — League.fun</title>");
    expect(body).toContain(
      '<meta property="og:title" content="Leagues — League.fun">',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("/leagues/<uuid> with a 200 JSON league builds the rich card", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.headers.get("x-leaguefun-page-meta")).toBe("league");
    const body = await response.text();
    expect(body).toContain("Crypto Clash — League.fun");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchImpl.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe(`${API_ORIGIN}/leagues/${LEAGUE_ID}`);
    expect(new Headers(calledInit.headers).get("accept")).toBe(
      "application/json",
    );
  });

  it("a 404 from the API degrades to the fallback card, cover included", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 }),
    );
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-fallback",
    );
    const body = await response.text();
    expect(body).toContain("<title>League — League.fun</title>");
    expect(body).toContain(
      `<meta property="og:image" content="https://test.league.fun${leagueCoverUrl(LEAGUE_ID)}">`,
    );
  });

  it("a 200 with an HTML body (bot-protection interstitial) degrades to the fallback", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response("<html>verify you are human</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-fallback",
    );
  });

  it("a rejected fetch degrades to the fallback rather than failing the page", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("connection reset");
    });
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-fallback",
    );
  });

  it("an AbortError (timeout) degrades to the fallback rather than failing the page", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-fallback",
    );
  });

  it("a shell with no api-origin meta falls back WITHOUT ever calling fetchImpl", async () => {
    // No meta tag injected — the plain, unmodified index.html.
    const env = fakeAssets({ shellHtml: REAL_INDEX_HTML });
    const fetchImpl = vi.fn<typeof fetch>();
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-fallback",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks the asset layer for the REQUEST's own path, so path-scoped _headers apply", async () => {
    // `_headers` rules are per URL. Fetching `/` and copying its headers onto
    // a `/wallet` response would silently serve the homepage's policy there —
    // a stricter CSP on one route would simply never arrive. Pages answers any
    // unmatched path with the SPA fallback (index.html), so asking for the
    // real path costs nothing and keeps the headers honest.
    const shellHtml = shellWithApiOrigin();
    const paths: string[] = [];
    const env = {
      ASSETS: {
        fetch: vi.fn<typeof fetch>(async (input) => {
          const target = input instanceof Request ? input.url : String(input);
          paths.push(new URL(target).pathname);
          return new Response(shellHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }),
      },
    };

    await handlePageRequest(
      new Request("https://league.fun/settings/notifications"),
      env,
      { fetchImpl: vi.fn<typeof fetch>() },
    );

    expect(paths).toEqual(["/settings/notifications"]);
  });

  it("follows one same-origin redirect, because a trailing slash is a 308", async () => {
    // Pages normalises some paths with a redirect (`/index.html` → `/` is the
    // one that started this). One hop keeps the page rewritten instead of
    // handing a scraper a bare 308; a second is returned as-is and tagged, so
    // a redirect loop cannot become an infinite Worker.
    const shellHtml = shellWithApiOrigin();
    const paths: string[] = [];
    const env = {
      ASSETS: {
        fetch: vi.fn<typeof fetch>(async (input) => {
          const target = input instanceof Request ? input.url : String(input);
          const pathname = new URL(target).pathname;
          paths.push(pathname);
          if (pathname === "/leagues") {
            return new Response(null, {
              status: 308,
              headers: { location: "/leagues/" },
            });
          }
          return new Response(shellHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }),
      },
    };

    const response = await handlePageRequest(
      new Request("https://league.fun/leagues"),
      env,
      { fetchImpl: vi.fn<typeof fetch>() },
    );

    expect(paths).toEqual(["/leagues", "/leagues/"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("static");
    expect(await response.text()).toContain(
      "<title>Leagues — League.fun</title>",
    );
  });

  it("a HEAD gets the rewritten response's headers and no body", async () => {
    // `curl -I` — the runbook's check — is a HEAD. It must see the diagnostic
    // header and the content type a GET would produce, and nothing else.
    const env = fakeAssets();
    const response = await handlePageRequest(
      new Request("https://league.fun/leagues", { method: "HEAD" }),
      env,
      { fetchImpl: vi.fn<typeof fetch>() },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("static");
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toBe("");
  });

  it("tags a shell the asset layer could not serve as passthrough, unrewritten", async () => {
    // A 404 or a non-HTML answer for /index.html is not this Function's to
    // paper over, but the runbook still has to be able to tell that the
    // Function RAN — so the diagnostic header rides along on the unchanged
    // answer.
    const env = fakeAssets({ shellStatus: 404 });
    const response = await handlePageRequest(
      new Request("https://league.fun/leagues"),
      env,
      { fetchImpl: vi.fn<typeof fetch>() },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("passthrough");
    expect(await response.text()).not.toContain('property="og:title"');
  });

  it("fetches the shell as a plain GET, never forwarding the browser's conditional or encoding headers", async () => {
    const env = fakeAssets();
    const request = new Request("https://league.fun/leagues", {
      headers: {
        "if-none-match": '"shell-v1"',
        "accept-encoding": "br, gzip",
        cookie: "session=abc",
      },
    });

    await handlePageRequest(request, env, { fetchImpl: vi.fn<typeof fetch>() });

    const shellCall = env.ASSETS.fetch.mock.calls.find(([input]) => {
      const target = input instanceof Request ? input.url : String(input);
      return new URL(target).pathname === "/leagues";
    });
    expect(shellCall).toBeDefined();
    const shellRequest = shellCall?.[0];
    if (!(shellRequest instanceof Request)) {
      throw new Error("expected the shell to be fetched with a Request");
    }
    // A 304 has no body to rewrite, a compressed body would be mislabelled,
    // and a cookie has no business reaching an asset fetch at all.
    expect(shellRequest.headers.get("if-none-match")).toBeNull();
    expect(shellRequest.headers.get("accept-encoding")).toBeNull();
    expect(shellRequest.headers.get("cookie")).toBeNull();
  });

  it("preserves shell response headers and drops the now-stale content-length", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 }),
    );
    const request = new Request("https://test.league.fun/leagues");

    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'self'",
    );
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("etag")).toBeNull();
    // A validator for a body that never existed at the origin: a conditional
    // request carrying it could revalidate one route's rewrite against
    // another's.
    expect(response.headers.get("last-modified")).toBeNull();
  });

  it("escapes a malicious league name rather than passing it through raw", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody({ name: `"><script>alert(1)</script>` })),
    );
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    const response = await handlePageRequest(request, env, { fetchImpl });
    const body = await response.text();

    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("uses the REQUEST's origin for og:url and og:image, not a baked constant", async () => {
    const env = fakeAssets();
    const request = new Request("https://test.league.fun/leaderboard");

    const response = await handlePageRequest(request, env);
    const body = await response.text();

    expect(body).toContain(
      '<meta property="og:url" content="https://test.league.fun/leaderboard">',
    );
    expect(body).toContain('content="https://test.league.fun/og/card.png"');
  });

  it("a different request origin gets its own canonical URL", async () => {
    const env = fakeAssets();
    const request = new Request("https://league.fun/leaderboard");

    const response = await handlePageRequest(request, env);
    const body = await response.text();

    expect(body).toContain(
      '<link rel="canonical" href="https://league.fun/leaderboard">',
    );
  });
});

describe("league validation", () => {
  /** Every one of these would THROW inside `summarizeLeague`. */
  it.each([
    ["a name-only body (an error envelope)", { name: "Crypto Clash" }],
    ["a string entry_fee", leagueBody({ entry_fee: "5" })],
    ["a null participant_count", leagueBody({ participant_count: null })],
    ["a NaN sponsor amount", leagueBody({ sponsor_amount_usdt: Number.NaN })],
    [
      "an unparseable enrollment_start",
      leagueBody({ enrollment_start: "soon" }),
    ],
    ["a missing end_time", leagueBody({ end_time: undefined })],
    ["a numeric league_type", leagueBody({ league_type: 3 })],
    ["a non-string entry_code", leagueBody({ entry_code: 7 })],
  ])("%s is not a league, and the page still serves", async (_label, body) => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () => leagueResponse(body));
    const request = new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`);

    // `atomicFromCents(undefined)` is `BigInt(NaN)` — a RangeError — and
    // `formatDate(undefined)` is "Invalid time value". Either one thrown here
    // is a 500 on a page, not a plain card.
    const response = await handlePageRequest(request, env, { fetchImpl });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-fallback",
    );
    expect(await response.text()).toContain(
      "<title>League — League.fun</title>",
    );
  });

  it("accepts the real shape, so the guard is not just refusing everything", async () => {
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );

    const response = await handlePageRequest(
      new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`),
      env,
      { fetchImpl },
    );

    expect(response.headers.get("x-leaguefun-page-meta")).toBe("league");
  });
});

describe("the API base URL", () => {
  it("keeps a path prefix, so a versioned API is not silently 404ed", async () => {
    // `https://api.league.fun/v2` reduced to its origin would ask
    // `https://api.league.fun/leagues/<id>` — a 404 forever, degrading every
    // league card to the fallback on a page that looks completely fine.
    const env = fakeAssets({
      shellHtml: shellWithApiOrigin("https://api.league.fun/v2/"),
    });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );

    await handlePageRequest(
      new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`),
      env,
      { fetchImpl },
    );

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      `https://api.league.fun/v2/leagues/${LEAGUE_ID}`,
    );
  });
});

describe("browsers do not wait on the API", () => {
  const CHROME =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

  it("serves a browser the fallback card immediately, without an API fetch", async () => {
    // `PageTitle` writes the tab title client-side from the same table, and
    // nothing else in these tags is rendered to a person — so the fetch would
    // only delay the first byte of the page a player is waiting for.
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await handlePageRequest(
      new Request(`https://test.league.fun/leagues/${LEAGUE_ID}`, {
        headers: { "user-agent": CHROME },
      }),
      env,
      { fetchImpl },
    );

    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-skipped-browser",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [
      "facebookexternalhit",
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    ],
    ["Twitterbot", "Mozilla/5.0 (compatible; Twitterbot/1.0)"],
    [
      "Discordbot",
      "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    ],
    ["Slackbot", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"],
    ["a bare curl", "curl/8.7.1"],
    ["no user agent at all", null],
  ])("still fetches for %s", async (_label, userAgent) => {
    // Anything unrecognised is treated as a scraper: a wrong guess there costs
    // one API fetch, while the other direction ships a generic card to X.
    const env = fakeAssets();
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );

    const response = await handlePageRequest(
      new Request(
        `https://test.league.fun/leagues/${LEAGUE_ID}`,
        userAgent === null ? {} : { headers: { "user-agent": userAgent } },
      ),
      env,
      { fetchImpl },
    );

    expect(response.headers.get("x-leaguefun-page-meta")).toBe("league");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

/** A Cache API stand-in: a Map keyed by URL, with the two methods used. */
function fakeCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (request: Request) => {
      const hit = store.get(request.url);
      return hit === undefined ? undefined : hit.clone();
    }),
    put: vi.fn(async (request: Request, response: Response) => {
      store.set(request.url, response);
    }),
  };
}

describe("the page cache", () => {
  it("stores a scraper's rewritten page and serves the next one from it", async () => {
    const cache = fakeCache();
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody()),
    );
    const url = `https://test.league.fun/leagues/${LEAGUE_ID}`;

    const first = await handlePageRequest(new Request(url), fakeAssets(), {
      fetchImpl,
      cache,
    });
    expect(first.headers.get("x-leaguefun-page-meta")).toBe("league");
    // Only the STORED copy carries the edge TTL; the browser still gets
    // whatever `_headers` says about the shell.
    expect(cache.store.get(url)?.headers.get("cache-control")).toBe(
      "public, max-age=300",
    );

    const second = await handlePageRequest(new Request(url), fakeAssets(), {
      fetchImpl,
      cache,
    });

    expect(second.headers.get("x-leaguefun-page-meta")).toBe("league-cached");
    expect(await second.text()).toContain("Crypto Clash — League.fun");
    // The whole point: one league fetch for two unfurls of the same link.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never reads or writes the cache for a browser", async () => {
    // A browser gets the FALLBACK card by design. Serving that to a scraper
    // out of the same cache entry would undo the entire feature.
    const cache = fakeCache();
    const request = new Request(
      `https://test.league.fun/leagues/${LEAGUE_ID}`,
      {
        headers: {
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/141",
        },
      },
    );

    await handlePageRequest(request, fakeAssets(), {
      fetchImpl: vi.fn<typeof fetch>(),
      cache,
    });

    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("renders anyway when the cache itself throws", async () => {
    const cache = {
      match: vi.fn(async () => {
        throw new Error("cache unavailable");
      }),
      put: vi.fn(async () => {
        throw new Error("cache unavailable");
      }),
    };

    const response = await handlePageRequest(
      new Request("https://test.league.fun/leagues"),
      fakeAssets(),
      { fetchImpl: vi.fn<typeof fetch>(), cache },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("static");
  });
});

describe("handleLeagueImageRequest", () => {
  const IMAGE_URL = `https://test.league.fun/og/league/${IMAGE_LEAGUE_ID}/card.png`;

  it("renders the league at the requested variant", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      leagueResponse(leagueBody({ id: IMAGE_LEAGUE_ID })),
    );

    const response = await handleLeagueImageRequest(
      new Request(IMAGE_URL),
      fakeAssets(),
      { fetchImpl, renderer: RENDERER, now: () => 1_700_000_000_000 },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=300, s-maxage=3600",
    );
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("league-image");
    expect(await response.text()).toBe("png:card");

    const [league, variant, renderer, nowMs] =
      renderLeagueImageMock.mock.calls[0] ?? [];
    expect(league).toMatchObject({ name: "Crypto Clash" });
    expect(variant).toBe("card");
    expect(renderer).toBe(RENDERER);
    expect(nowMs).toBe(1_700_000_000_000);
  });

  it("draws Farcaster's 3:2 for the embed variant", async () => {
    const response = await handleLeagueImageRequest(
      new Request(
        `https://test.league.fun/og/league/${IMAGE_LEAGUE_ID}/embed.png`,
      ),
      fakeAssets(),
      {
        fetchImpl: vi.fn<typeof fetch>(async () =>
          leagueResponse(leagueBody({ id: IMAGE_LEAGUE_ID })),
        ),
        renderer: RENDERER,
      },
    );

    expect(renderLeagueImageMock.mock.calls[0]?.[1]).toBe("embed");
    expect(await response.text()).toBe("png:embed");
  });

  it("draws the fallback frame when the league cannot be read", async () => {
    // A scraper shows a broken-image icon for a 500, on somebody's shared
    // link. A picture that says "League.fun" is strictly better.
    const response = await handleLeagueImageRequest(
      new Request(IMAGE_URL),
      fakeAssets(),
      {
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(null, { status: 404 }),
        ),
        renderer: RENDERER,
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-image-fallback",
    );
    expect(renderLeagueImageMock.mock.calls[0]?.[0]).toBeNull();
  });

  it("never fetches when the shell names no API", async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const response = await handleLeagueImageRequest(
      new Request(IMAGE_URL),
      fakeAssets({ shellHtml: REAL_INDEX_HTML }),
      { fetchImpl, renderer: RENDERER },
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-image-fallback",
    );
  });

  it("500s in plain text when there is nothing to render with", async () => {
    // The one 500 this Function may produce, and it is safe precisely because
    // the image is a separate request: the page is unaffected.
    const response = await handleLeagueImageRequest(
      new Request(IMAGE_URL),
      fakeAssets(),
      { fetchImpl: vi.fn<typeof fetch>(), renderer: undefined },
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-image-error",
    );
    expect(await response.text()).toContain("no image renderer configured");
  });

  it("500s when the renderer itself throws", async () => {
    renderLeagueImageMock.mockRejectedValueOnce(new Error("wasm exploded"));

    const response = await handleLeagueImageRequest(
      new Request(IMAGE_URL),
      fakeAssets(),
      {
        fetchImpl: vi.fn<typeof fetch>(async () =>
          leagueResponse(leagueBody({ id: IMAGE_LEAGUE_ID })),
        ),
        renderer: RENDERER,
      },
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("wasm exploded");
  });

  it("a HEAD gets the headers and no body", async () => {
    const response = await handleLeagueImageRequest(
      new Request(IMAGE_URL, { method: "HEAD" }),
      fakeAssets(),
      {
        fetchImpl: vi.fn<typeof fetch>(async () =>
          leagueResponse(leagueBody({ id: IMAGE_LEAGUE_ID })),
        ),
        renderer: RENDERER,
      },
    );

    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("league-image");
    expect(await response.text()).toBe("");
  });

  it.each([
    ["a non-UUID id", "https://test.league.fun/og/league/nope/card.png"],
    [
      "an unknown variant",
      `https://test.league.fun/og/league/${IMAGE_LEAGUE_ID}/square.png`,
    ],
  ])("hands %s to the asset layer untouched", async (_label, url) => {
    const env = fakeAssets();

    const response = await handleLeagueImageRequest(new Request(url), env, {
      renderer: RENDERER,
    });

    expect(response.headers.get("x-leaguefun-page-meta")).toBe("passthrough");
    expect(renderLeagueImageMock).not.toHaveBeenCalled();
  });

  it("serves a cache hit without rendering, and stores a miss", async () => {
    const cache = fakeCache();
    const deps = {
      fetchImpl: vi.fn<typeof fetch>(async () =>
        leagueResponse(leagueBody({ id: IMAGE_LEAGUE_ID })),
      ),
      renderer: RENDERER,
      cache,
    };

    await handleLeagueImageRequest(new Request(IMAGE_URL), fakeAssets(), deps);
    expect(cache.put).toHaveBeenCalledTimes(1);

    const second = await handleLeagueImageRequest(
      new Request(IMAGE_URL),
      fakeAssets(),
      deps,
    );

    expect(second.headers.get("x-leaguefun-page-meta")).toBe(
      "league-image-cached",
    );
    expect(await second.text()).toBe("png:card");
    // A render is ~150ms of paid CPU; the cache is what keeps one popular
    // league from paying it once per scraper.
    expect(renderLeagueImageMock).toHaveBeenCalledTimes(1);
  });
});

describe("handleEdgeRequest", () => {
  it("routes an image path to the renderer and a page path to the rewrite", async () => {
    const deps = {
      fetchImpl: vi.fn<typeof fetch>(async () =>
        leagueResponse(leagueBody({ id: IMAGE_LEAGUE_ID })),
      ),
      renderer: RENDERER,
    };

    const image = await handleEdgeRequest(
      new Request(
        `https://test.league.fun/og/league/${IMAGE_LEAGUE_ID}/card.png`,
      ),
      fakeAssets(),
      deps,
    );
    const page = await handleEdgeRequest(
      new Request("https://test.league.fun/leaderboard"),
      fakeAssets(),
      deps,
    );

    expect(image.headers.get("content-type")).toBe("image/png");
    expect(page.headers.get("x-leaguefun-page-meta")).toBe("static");
  });

  it("serves the untouched shell when anything below it throws", async () => {
    // This is the outermost frame of a Worker `_routes.json` puts in front of
    // `/` and every navigable route. An unhandled rejection there is not a
    // degraded card — it is Cloudflare's error page for every page view.
    let call = 0;
    const shell = shellWithApiOrigin();
    const env = {
      ASSETS: {
        fetch: vi.fn<typeof fetch>(async () => {
          call += 1;
          if (call === 1) throw new Error("asset layer blew up");
          return new Response(shell, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }),
      },
    };

    const response = await handleEdgeRequest(
      new Request("https://test.league.fun/leaderboard"),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("error");
    // The shell, unrewritten — the app boots and renders normally; only the
    // per-route tags are missing, which is the shell's build-time behaviour.
    expect(await response.text()).toContain('<div id="root"></div>');
  });

  it("fails an image request as a 500, never as HTML", async () => {
    const env = {
      ASSETS: {
        fetch: vi.fn<typeof fetch>(async () => {
          throw new Error("asset layer blew up");
        }),
      },
    };

    const response = await handleEdgeRequest(
      new Request(
        `https://test.league.fun/og/league/${IMAGE_LEAGUE_ID}/card.png`,
      ),
      env,
      { renderer: RENDERER },
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe(
      "league-image-error",
    );
  });

  it("answers with a plain 500 when even the asset layer cannot be reached", async () => {
    const env = {
      ASSETS: {
        fetch: vi.fn<typeof fetch>(async () => {
          throw new Error("nothing works");
        }),
      },
    };

    const response = await handleEdgeRequest(
      new Request("https://test.league.fun/leaderboard"),
      env,
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-leaguefun-page-meta")).toBe("error");
  });
});

describe("isLikelyBrowser", () => {
  it("is false for anything without Mozilla/, so an unknown client is a scraper", () => {
    expect(isLikelyBrowser(null)).toBe(false);
    expect(isLikelyBrowser("curl/8.7.1")).toBe(false);
    expect(isLikelyBrowser("")).toBe(false);
  });

  it("is false for a bot that dresses as a browser", () => {
    expect(isLikelyBrowser("Mozilla/5.0 (compatible; Twitterbot/1.0)")).toBe(
      false,
    );
    expect(
      isLikelyBrowser("Mozilla/5.0 (compatible; TelegramBot; like TwitterBot)"),
    ).toBe(false);
  });

  it("is true for the real ones", () => {
    expect(
      isLikelyBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe(true);
  });
});
