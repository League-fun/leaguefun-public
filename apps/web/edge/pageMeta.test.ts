import { readFileSync } from "node:fs";
import type { League } from "@leaguefun/core";
import { formatDate, leagueCoverUrl } from "@leaguefun/core";
import { describe, expect, it } from "vitest";
import { FAQS } from "./faq";
import {
  applyPageMeta,
  COVER_IMAGE_SIZE,
  DEFAULT_DESCRIPTION,
  DEFAULT_IMAGE_PATH,
  DEFAULT_IMAGE_SIZE,
  DEFAULT_TITLE,
  defaultPageMeta,
  EDGE_ROUTE_PATTERNS,
  FARCASTER_HERO_PATH,
  LEAGUE_IMAGE_VARIANTS,
  leagueImagePath,
  leaguePageMeta,
  matchLeagueImageRoute,
  matchPageRoute,
  PAGE_ROUTE_PATTERNS,
  type PageMeta,
  type PageRoute,
  pageMetaFor,
  renderMetaTags,
  SITE_NAME,
  staticPageMeta,
} from "./pageMeta";

const ORIGIN = "https://test.league.fun";

/**
 * cwd is `apps/web` (the vitest root) whether run locally or in the
 * `tools` container, so a plain relative path reads the real shipped file —
 * `import.meta.url` does NOT work here: vitest serves modules over http, so
 * its `import.meta.url` is not a `file:` URL and `readFileSync` rejects it
 * (see `apps/admin/edge/apiProxy.test.ts`'s own portability test for the
 * same note).
 */
const REAL_INDEX_HTML = readFileSync("index.html", "utf8");
const APP_ROUTES_SOURCE = readFileSync("src/AppRoutes.tsx", "utf8");

function makeLeague(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "11111111-1111-4111-8111-111111111111",
    name: "Crypto Clash",
    entry_code: null,
    enrollment_start: "2026-01-01T00:00:00.000Z",
    enrollment_end: "2026-01-03T00:00:00.000Z",
    start_time: "2026-01-03T00:00:00.000Z",
    end_time: "2026-01-10T00:00:00.000Z",
    entry_fee: 500, // $5.00, cents
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 10,
    prize_pool: "0",
    ...overrides,
  };
}

describe("matchPageRoute", () => {
  // Every route kind the table knows, exercised once each — this IS the
  // route table's contract test: a kind added to `PageRoute` with no entry
  // here is a silent gap between what the type promises and what actually
  // resolves.
  it.each<[string, PageRoute | null]>([
    ["/", { kind: "home" }],
    ["/home", { kind: "home" }],
    ["/leagues", { kind: "leagues" }],
    ["/leaderboard", { kind: "leaderboard" }],
    ["/join", { kind: "join" }],
    ["/referral", { kind: "referral" }],
    ["/rewards", { kind: "rewards" }],
    ["/tutorial", { kind: "tutorial" }],
    ["/how-to-play", { kind: "tutorial" }],
    ["/login", { kind: "login" }],
    ["/profile", { kind: "profile" }],
    ["/reward-hub", { kind: "rewardHub" }],
    ["/wallet", { kind: "wallet" }],
    ["/settings/notifications", { kind: "notifications" }],
    ["/redeem", { kind: "redeem" }],
    [
      "/leagues/11111111-1111-4111-8111-111111111111",
      { kind: "league", id: "11111111-1111-4111-8111-111111111111" },
    ],
    [
      "/leagues/11111111-1111-4111-8111-111111111111/draft",
      { kind: "draft", id: "11111111-1111-4111-8111-111111111111" },
    ],
  ])("%s -> %j", (pathname, expected) => {
    expect(matchPageRoute(pathname)).toEqual(expected);
  });

  it("tolerates a trailing slash on a static route", () => {
    expect(matchPageRoute("/leagues/")).toEqual({ kind: "leagues" });
  });

  it("tolerates a trailing slash on a league route", () => {
    expect(
      matchPageRoute("/leagues/11111111-1111-4111-8111-111111111111/"),
    ).toEqual({
      kind: "league",
      id: "11111111-1111-4111-8111-111111111111",
    });
  });

  it("never rewrites the root path away", () => {
    expect(matchPageRoute("/")).toEqual({ kind: "home" });
  });

  it("returns null for a non-UUID league id — the SPA redirects it, we never fetch it", () => {
    expect(matchPageRoute("/leagues/not-a-uuid")).toBeNull();
  });

  it("returns null for a non-UUID draft id", () => {
    expect(matchPageRoute("/leagues/not-a-uuid/draft")).toBeNull();
  });

  it("returns null for an unknown path", () => {
    expect(matchPageRoute("/nope-not-a-route")).toBeNull();
  });

  it("is case-insensitive on the UUID itself (paths stay case-sensitive)", () => {
    const upperId = "11111111-1111-4111-8111-111111111111".toUpperCase();
    expect(matchPageRoute(`/leagues/${upperId}`)).toEqual({
      kind: "league",
      id: upperId,
    });
  });
});

describe("the canonical URL disagrees with the alias on purpose", () => {
  // "/how-to-play" resolves to the SAME route kind as "/tutorial" (tested
  // above), but the copy table says the canonical link/og:url is always
  // `/tutorial` — a scraper that followed a `/how-to-play` share must not
  // mint a second, duplicate URL for the identical page.
  it("staticPageMeta's url is always /tutorial, from either alias", () => {
    const viaTutorial = staticPageMeta({ kind: "tutorial" }, ORIGIN);
    expect(viaTutorial.url).toBe(`${ORIGIN}/tutorial`);
  });
});

describe("PAGE_ROUTE_PATTERNS", () => {
  /** Every `path="..."` literal in AppRoutes.tsx, in source order, `"*"` kept. */
  function extractRoutePaths(source: string): string[] {
    const matches = source.matchAll(/path="([^"]*)"/g);
    return Array.from(matches, (match) => match[1] ?? "");
  }

  /** React Router paths are relative to their parent; normalize to absolute. */
  function toAbsolute(path: string): string {
    return path.startsWith("/") ? path : `/${path}`;
  }

  /** The one wildcard shape `_routes.json` uses: a `/*` suffix is a prefix match. */
  function matchesPattern(pattern: string, path: string): boolean {
    if (pattern.endsWith("/*")) {
      return path.startsWith(pattern.slice(0, -1));
    }
    return pattern === path;
  }

  it("covers every routed path in AppRoutes.tsx except the wildcard redirect", () => {
    // `maintenance` is left out on purpose: the edge must answer it from the
    // asset layer (next test).
    const literals = extractRoutePaths(APP_ROUTES_SOURCE).filter(
      (path) => path !== "*" && path !== "maintenance",
    );
    // Sanity: the extraction itself found something, so a change to
    // AppRoutes.tsx's route syntax that broke the regex fails LOUDLY here
    // rather than this test silently asserting nothing.
    expect(literals.length).toBeGreaterThan(10);

    for (const literal of literals) {
      const absolute = toAbsolute(literal);
      const covered = PAGE_ROUTE_PATTERNS.some((pattern) =>
        matchesPattern(pattern, absolute),
      );
      expect(
        covered,
        `${literal} (as ${absolute}) is not covered by any pattern`,
      ).toBe(true);
    }
  });

  it("never sends the maintenance probe path to the Function", () => {
    // Every open tab sends a HEAD to it once a minute (core `maintenance.ts`).
    // In `_routes.json` each one would be a billed Function invocation.
    expect(extractRoutePaths(APP_ROUTES_SOURCE)).toContain("maintenance");
    expect(
      EDGE_ROUTE_PATTERNS.some((pattern) =>
        matchesPattern(pattern, "/maintenance"),
      ),
    ).toBe(false);
  });

  it("uses one wildcard for both /leagues/:id and /leagues/:id/draft", () => {
    expect(PAGE_ROUTE_PATTERNS).toContain("/leagues/*");
    expect(
      PAGE_ROUTE_PATTERNS.filter((p) => p.startsWith("/leagues")).length,
    ).toBe(
      2, // "/leagues" itself, plus the wildcard — no third, per-depth entry.
    );
  });

  it("matches the brief's exact list, in order", () => {
    expect(PAGE_ROUTE_PATTERNS).toEqual([
      "/",
      "/home",
      "/leagues",
      "/leagues/*",
      "/leaderboard",
      "/join",
      "/referral",
      "/rewards",
      "/tutorial",
      "/how-to-play",
      "/login",
      "/profile",
      "/reward-hub",
      "/wallet",
      "/settings/notifications",
      "/redeem",
    ]);
  });
});

describe("staticPageMeta", () => {
  it("the homepage keeps the site's existing default title/description verbatim", () => {
    const meta = staticPageMeta({ kind: "home" }, ORIGIN);
    expect(meta.title).toBe(DEFAULT_TITLE);
    expect(meta.description).toBe(DEFAULT_DESCRIPTION);
    expect(meta.url).toBe(`${ORIGIN}/`);
    expect(meta.image).toBe(`${ORIGIN}${DEFAULT_IMAGE_PATH}`);
    expect(meta.noindex).toBe(false);
  });

  it("guarded personal pages are noindex and data-free", () => {
    for (const kind of [
      "profile",
      "rewardHub",
      "wallet",
      "notifications",
      "login",
    ] as const) {
      const meta = staticPageMeta({ kind }, ORIGIN);
      expect(meta.noindex).toBe(true);
    }
  });

  it("/join is noindex (a redirect, not a destination)", () => {
    expect(staticPageMeta({ kind: "join" }, ORIGIN).noindex).toBe(true);
  });

  it("league fallback needs no fetch: the cover is deterministic from the id alone", () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const meta = staticPageMeta({ kind: "league", id }, ORIGIN);
    expect(meta.title).toBe("League — League.fun");
    expect(meta.url).toBe(`${ORIGIN}/leagues/${id}`);
    expect(meta.image).toBe(`${ORIGIN}${leagueCoverUrl(id)}`);
    expect(meta.imageWidth).toBe(COVER_IMAGE_SIZE.width);
    expect(meta.imageHeight).toBe(COVER_IMAGE_SIZE.height);
    // The alt describes the picture (cover art), not the site.
    expect(meta.imageAlt).toBe("League cover — League.fun");
    // Farcaster gets the cover too, NOT the image endpoint: this branch exists
    // because the league could not be read, and the renderer would fail the
    // same fetch for one more request and the identical fallback frame.
    expect(meta.farcasterImage).toBe(`${ORIGIN}${leagueCoverUrl(id)}`);
    // A SOFT 404 — a private league, a deleted one, a mistyped UUID — and it
    // must not be indexed with a canonical link pointing at itself.
    expect(meta.noindex).toBe(true);
  });

  it("draft fallback names the draft path and keeps the draft copy", () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const meta = staticPageMeta({ kind: "draft", id }, ORIGIN);
    expect(meta.title).toBe("Draft your team — League.fun");
    expect(meta.url).toBe(`${ORIGIN}/leagues/${id}/draft`);
    expect(meta.image).toBe(`${ORIGIN}${leagueCoverUrl(id)}`);
  });
});

describe("defaultPageMeta", () => {
  it("matches the homepage card, at the requested (unmatched) path", () => {
    const meta = defaultPageMeta(ORIGIN, "/some/unmatched/path");
    expect(meta.title).toBe(DEFAULT_TITLE);
    expect(meta.description).toBe(DEFAULT_DESCRIPTION);
    expect(meta.image).toBe(`${ORIGIN}${DEFAULT_IMAGE_PATH}`);
    expect(meta.imageWidth).toBe(DEFAULT_IMAGE_SIZE.width);
    expect(meta.imageHeight).toBe(DEFAULT_IMAGE_SIZE.height);
    expect(meta.url).toBe(`${ORIGIN}/some/unmatched/path`);
    expect(meta.noindex).toBe(false);
  });
});

describe("leaguePageMeta", () => {
  const UPCOMING_NOW = Date.parse("2025-12-20T00:00:00.000Z");
  const ENROLLING_NOW = Date.parse("2026-01-02T00:00:00.000Z");
  const ACTIVE_NOW = Date.parse("2026-01-05T00:00:00.000Z");
  const COMPLETED_NOW = Date.parse("2026-01-15T00:00:00.000Z");

  it("a paid league, enrolling: exact copy-table shape", () => {
    const league = makeLeague({ entry_fee: 500, participant_count: 10 });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );

    expect(meta.title).toBe("Crypto Clash — League.fun");
    expect(meta.description).toBe(
      `$5 entry · $47.50 prize pool · 10 players · Starts ${formatDate(league.enrollment_end, "en-US")}. Draft five coins and compete head-to-head on Base.`,
    );
    expect(meta.url).toBe(`${ORIGIN}/leagues/${league.id}`);
    // The RENDERED card, not the deterministic cover — this branch has the
    // league, so the picture can carry the name, the money and the deadline.
    expect(meta.image).toBe(`${ORIGIN}/og/league/${league.id}/card.png`);
    expect(meta.imageWidth).toBe(LEAGUE_IMAGE_VARIANTS.card.width);
    expect(meta.imageHeight).toBe(LEAGUE_IMAGE_VARIANTS.card.height);
    expect(meta.imageAlt).toBe(
      "Crypto Clash — entry, prize pool and players on League.fun",
    );
    // Farcaster's strict 3:2 is a DIFFERENT render of the same frame, because
    // its clients crop anything else.
    expect(meta.farcasterImage).toBe(
      `${ORIGIN}/og/league/${league.id}/embed.png`,
    );
    expect(meta.noindex).toBe(false);
  });

  it("a free league says 'Free entry', never '$0 entry'", () => {
    const league = makeLeague({ entry_fee: 0, participant_count: 4 });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.description).toMatch(/^Free entry · /);
    expect(meta.description).not.toContain("$0 entry");
  });

  it("a sponsored league folds the sponsor seed into the prize pool", () => {
    const league = makeLeague({
      entry_fee: 0,
      sponsor_amount_usdt: 10_000, // $100.00 seed
      participant_count: 5,
    });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.description).toBe(
      `Free entry · $100 prize pool · 5 players · Starts ${formatDate(league.enrollment_end, "en-US")}. Draft five coins and compete head-to-head on Base.`,
    );
  });

  it("an XP-only league names XP, not a $0 pool", () => {
    const league = makeLeague({
      entry_fee: 0,
      sponsor_amount_usdt: 0,
      participant_count: 5,
    });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.description).toBe(
      `Free entry · XP prize · 5 players · Starts ${formatDate(league.enrollment_end, "en-US")}. Draft five coins and compete head-to-head on Base.`,
    );
  });

  it.each([
    [
      "upcoming",
      UPCOMING_NOW,
      (l: League) =>
        `Enrollment opens ${formatDate(l.enrollment_start, "en-US")}`,
    ],
    [
      "enrolling",
      ENROLLING_NOW,
      (l: League) => `Starts ${formatDate(l.enrollment_end, "en-US")}`,
    ],
    [
      "active",
      ACTIVE_NOW,
      (l: League) => `Ends ${formatDate(l.end_time, "en-US")}`,
    ],
    [
      "completed",
      COMPLETED_NOW,
      (l: League) => `Ended ${formatDate(l.end_time, "en-US")}`,
    ],
  ] as const)(
    "phase %s composes the matching phase line",
    (_phase, nowMs, expectedLine) => {
      const league = makeLeague();
      const meta = leaguePageMeta(
        { kind: "league", id: league.id },
        league,
        ORIGIN,
        nowMs,
      );
      expect(meta.description).toContain(expectedLine(league));
    },
  );

  it("a cancelled league's card says it was cancelled", () => {
    const league = makeLeague({ cancelled_at: "2026-09-01T00:00:00Z" });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.description).toContain("Cancelled");
    expect(meta.description).not.toContain("Starts ");
  });

  it("draft card leads with the draft pitch and drops the phase/player count", () => {
    const league = makeLeague({ entry_fee: 500, participant_count: 10 });
    const meta = leaguePageMeta(
      { kind: "draft", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.title).toBe("Draft your team for Crypto Clash — League.fun");
    expect(meta.description).toBe(
      "Pick a captain and four coins from the league's coin pool — the captain scores double. $5 entry · $47.50 prize pool.",
    );
    expect(meta.url).toBe(`${ORIGIN}/leagues/${league.id}/draft`);
  });

  it("truncates a long league name to 60 characters, ellipsis included", () => {
    const longName = "A".repeat(80);
    const league = makeLeague({ name: longName });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    const truncatedName = `${"A".repeat(59)}…`;
    expect(truncatedName.length).toBe(60);
    expect(meta.title).toBe(`${truncatedName} — League.fun`);
    expect(meta.imageAlt).toBe(
      `${truncatedName} — entry, prize pool and players on League.fun`,
    );
  });

  it("counts code points, so an emoji name is never cut between surrogates", () => {
    // 🏈 is one code point but two UTF-16 units; a `.slice`-based cut at 59
    // units would end on a lone high surrogate.
    const league = makeLeague({ name: "🏈".repeat(70) });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.title.startsWith(`${"🏈".repeat(59)}…`)).toBe(true);
    expect(Array.from(meta.title.replace(" — League.fun", "")).length).toBe(60);
  });

  it("does not truncate a name that already fits in 60 characters", () => {
    const exactName = "B".repeat(60);
    const league = makeLeague({ name: exactName });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.title).toBe(`${exactName} — League.fun`);
  });

  it("caps the description at 200 characters, ellipsis included", () => {
    // Unrealistic amounts, chosen only to blow the 200-char budget
    // deterministically regardless of formatUsdc's exact digit count —
    // the assertion is about the CAP, not about these specific numbers.
    const league = makeLeague({
      entry_fee: 1e30,
      sponsor_amount_usdt: 1e30,
      participant_count: 1e15,
    });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.description.length).toBe(200);
    expect(meta.description.endsWith("…")).toBe(true);
  });

  it("a short description is left completely alone (no dangling ellipsis)", () => {
    const league = makeLeague({ entry_fee: 0, participant_count: 1 });
    const meta = leaguePageMeta(
      { kind: "league", id: league.id },
      league,
      ORIGIN,
      ENROLLING_NOW,
    );
    expect(meta.description.length).toBeLessThan(200);
    expect(meta.description.endsWith("…")).toBe(false);
    expect(meta.description).toMatch(/^Free entry · XP prize · 1 player · /);
  });
});

describe("renderMetaTags / applyPageMeta escaping", () => {
  function metaWith(value: string): PageMeta {
    return {
      title: value,
      description: value,
      url: `${ORIGIN}/leagues/x`,
      image: `${ORIGIN}${DEFAULT_IMAGE_PATH}`,
      imageWidth: DEFAULT_IMAGE_SIZE.width,
      imageHeight: DEFAULT_IMAGE_SIZE.height,
      imageAlt: value,
      farcasterImage: `${ORIGIN}${FARCASTER_HERO_PATH}`,
      noindex: false,
    };
  }

  it("escapes a script-breakout league name", () => {
    const payload = `"><script>alert(1)</script>`;
    const html = renderMetaTags(metaWith(payload));
    // The raw payload, un-escaped, must not survive anywhere in the output —
    // not as a substring check against '">' (every tag legitimately ends
    // `attr="value">`, so that substring is not itself a signal), but as the
    // literal breakout sequence a browser or scraper would parse as markup.
    expect(html).not.toContain('"><script>');
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("escapes &, <, >, ' individually", () => {
    const html = renderMetaTags(metaWith(`Fish & Chips <best> 'ever'`));
    expect(html).toContain("Fish &amp; Chips &lt;best&gt; &#39;ever&#39;");
    // The raw, unescaped fragment must not appear anywhere in the output.
    expect(html).not.toContain("<best>");
    expect(html).not.toContain("'ever'");
  });

  it("strips control characters rather than passing them through", () => {
    // Built with fromCharCode, not a literal escape, so the control byte
    // never has to survive a round trip through this source file itself.
    const bell = String.fromCharCode(7);
    const nul = String.fromCharCode(0);
    const html = renderMetaTags(metaWith(`Loud${bell}League${nul}Name`));
    expect(html).toContain("LoudLeagueName");
    expect(html).not.toContain(bell);
    expect(html).not.toContain(nul);
  });

  it("emits the site name and og:site_name unescaped-but-safe", () => {
    const html = renderMetaTags(metaWith("Plain Title"));
    expect(html).toContain(
      `<meta property="og:site_name" content="${SITE_NAME}">`,
    );
  });

  it("emits robots noindex only when the meta says so", () => {
    const indexable = renderMetaTags({ ...metaWith("x"), noindex: false });
    const notIndexable = renderMetaTags({ ...metaWith("x"), noindex: true });
    expect(indexable).not.toContain('name="robots"');
    expect(notIndexable).toContain('<meta name="robots" content="noindex">');
  });
});

describe("applyPageMeta against the real apps/web/index.html", () => {
  const META = staticPageMeta({ kind: "leagues" }, ORIGIN);

  function countOccurrences(haystack: string, needle: RegExp): number {
    return (haystack.match(needle) ?? []).length;
  }

  it("produces exactly one <title>, one description, one og:title, and a canonical link", () => {
    const result = applyPageMeta(REAL_INDEX_HTML, META);
    expect(countOccurrences(result, /<title\b/gi)).toBe(1);
    expect(countOccurrences(result, /<meta\s+name="description"/gi)).toBe(1);
    expect(countOccurrences(result, /property="og:title"/gi)).toBe(1);
    expect(result).toContain(`<link rel="canonical" href="${ORIGIN}/leagues">`);
  });

  it('leaves <div id="root"> and the app\'s bootstrap script intact', () => {
    const result = applyPageMeta(REAL_INDEX_HTML, META);
    expect(result).toContain('<div id="root"></div>');
    expect(result).toContain(
      '<script type="module" src="/src/main.tsx"></script>',
    );
  });

  it("carries the new title and description through", () => {
    const result = applyPageMeta(REAL_INDEX_HTML, META);
    expect(result).toContain("<title>Leagues — League.fun</title>");
    expect(result).toContain(
      'content="Pick a league, draft five coins and compete head-to-head for USDC prizes. New waves open on a fixed cadence."',
    );
  });

  it("is idempotent: applying twice equals applying once", () => {
    const once = applyPageMeta(REAL_INDEX_HTML, META);
    const twice = applyPageMeta(once, META);
    expect(twice).toBe(once);
  });

  it("replaces pre-existing og:*/twitter:* tags rather than accumulating them", () => {
    const staleHtml = REAL_INDEX_HTML.replace(
      "</head>",
      [
        '<meta property="og:title" content="League.fun">',
        '<meta property="og:description" content="stale generic copy">',
        '<meta property="og:image" content="/cover/1.webp">',
        '<meta name="twitter:card" content="summary_large_image">',
        // The build stamps the HOMEPAGE's embed into dist/index.html, so every
        // rewritten league page starts from a shell carrying one. Stripping it
        // is what stops a league URL from launching the mini app at `/`.
        '<meta name="fc:miniapp" content="{&quot;url&quot;:&quot;stale&quot;}">',
        '<meta name="fc:frame" content="{&quot;url&quot;:&quot;stale&quot;}">',
        "</head>",
      ].join("\n"),
    );

    const result = applyPageMeta(staleHtml, META);

    expect(result).not.toContain("stale generic copy");
    expect(result).not.toContain("/cover/1.webp");
    expect(result).not.toContain("&quot;stale&quot;");
    expect(countOccurrences(result, /property="og:title"/gi)).toBe(1);
    expect(countOccurrences(result, /property="og:description"/gi)).toBe(1);
    expect(countOccurrences(result, /name="twitter:card"/gi)).toBe(1);
    expect(countOccurrences(result, /name="fc:miniapp"/gi)).toBe(1);
    expect(countOccurrences(result, /name="fc:frame"/gi)).toBe(1);
    expect(result).toContain('content="Leagues — League.fun"');
  });

  it("inserts a name full of $-patterns verbatim, never as a substitution", () => {
    // `$&`, `$'` and `` $` `` mean "the match", "everything after it" and
    // "everything before it" in a String.replace replacement STRING. Escaping
    // turns an apostrophe into `&#39;`, so a plain "$'" becomes "$&#39;" —
    // which is exactly `$&` followed by text. A string replacement would
    // splice a literal </head> into the attribute and, for "$`", the whole
    // preceding <head>; only a replacer function is safe.
    const meta: PageMeta = {
      ...staticPageMeta({ kind: "leagues" }, ORIGIN),
      title: "Cup $& $' $` $$ $1 Team",
      description: "Cup $& $' $` $$ $1 Team",
    };

    const result = applyPageMeta(REAL_INDEX_HTML, meta);

    expect(result).toContain("<title>Cup $&amp; $&#39; $` $$ $1 Team</title>");
    expect(countOccurrences(result, /<\/head>/gi)).toBe(1);
    expect(countOccurrences(result, /<head>/gi)).toBe(1);
    expect(countOccurrences(result, /<meta\s+charset/gi)).toBe(1);
  });

  it("also replaces a stale canonical link and robots tag", () => {
    const staleHtml = REAL_INDEX_HTML.replace(
      "</head>",
      [
        '<link rel="canonical" href="https://old.example.com/somewhere">',
        '<meta name="robots" content="noindex">',
        "</head>",
      ].join("\n"),
    );

    const result = applyPageMeta(staleHtml, META); // META.noindex === false
    expect(result).not.toContain("old.example.com");
    expect(countOccurrences(result, /<link[^>]*rel="canonical"/gi)).toBe(1);
    expect(result).not.toContain('name="robots"');
  });
});

describe("home page structured data", () => {
  const home = staticPageMeta({ kind: "home" }, ORIGIN);

  function jsonLdOf(html: string): unknown[] {
    return [
      ...html.matchAll(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
      ),
    ].map((match) => JSON.parse(match[1] ?? ""));
  }

  it("publishes the page's own FAQ, question for question", () => {
    const [graph] = jsonLdOf(renderMetaTags(home)) as [
      { "@graph": Array<{ "@type": string; mainEntity?: unknown[] }> },
    ];
    const faq = graph["@graph"].find((node) => node["@type"] === "FAQPage");
    expect(faq?.mainEntity).toEqual(
      FAQS.map(({ question, answer }) => ({
        "@type": "Question",
        name: question,
        acceptedAnswer: { "@type": "Answer", text: answer },
      })),
    );
  });

  it("is on the home page only", () => {
    expect(staticPageMeta({ kind: "leagues" }, ORIGIN).jsonLd).toBeUndefined();
    expect(defaultPageMeta(ORIGIN, "/nope").jsonLd).toBeUndefined();
  });

  it("strips a stale block, so a shell built for home carries none onto another page", () => {
    const homeShell = applyPageMeta(REAL_INDEX_HTML, home);
    expect(jsonLdOf(homeShell)).toHaveLength(1);
    const leagues = applyPageMeta(
      homeShell,
      staticPageMeta({ kind: "leagues" }, ORIGIN),
    );
    expect(jsonLdOf(leagues)).toHaveLength(0);
    expect(applyPageMeta(homeShell, home)).toBe(homeShell);
  });

  it("preloads the hero on home only, and leaves the font preloads alone", () => {
    const preloads = (html: string) =>
      html.match(/<link rel="preload" as="image"[^>]*>/g) ?? [];
    const homeShell = applyPageMeta(REAL_INDEX_HTML, home);
    expect(preloads(homeShell)).toEqual([
      '<link rel="preload" as="image" href="/landing/hero-portrait.webp" media="(width &lt; 640px)" fetchpriority="high">',
      '<link rel="preload" as="image" href="/landing/hero.webp" media="(width &gt;= 640px)" fetchpriority="high">',
    ]);
    const leagues = applyPageMeta(
      homeShell,
      staticPageMeta({ kind: "leagues" }, ORIGIN),
    );
    expect(preloads(leagues)).toEqual([]);
    expect(leagues.match(/as="font"/g)).toHaveLength(2);
    // The built shell is what the service worker serves for every route.
    expect(defaultPageMeta(ORIGIN, "/").preloadImages).toBeUndefined();
  });

  it("cannot close its own script element", () => {
    const html = renderMetaTags({ ...home, jsonLd: { name: "</script><x>" } });
    expect(html).not.toContain("</script><x>");
    expect(html).toContain("\\u003c/script>");
  });
});

describe("the league image route", () => {
  const id = "22222222-2222-4222-8222-222222222222";

  it("builds the path the card and the embed point at", () => {
    expect(leagueImagePath(id, "card")).toBe(`/og/league/${id}/card.png`);
    expect(leagueImagePath(id, "embed")).toBe(`/og/league/${id}/embed.png`);
  });

  it("round-trips: every path it builds, it matches", () => {
    for (const variant of ["card", "embed"] as const) {
      expect(matchLeagueImageRoute(leagueImagePath(id, variant))).toEqual({
        id,
        variant,
      });
    }
  });

  it("refuses a non-UUID id, exactly as matchPageRoute does", () => {
    // A malformed id is a string the API was always going to reject. Matching
    // it would mean one league fetch and one 1200x630 render per crawler that
    // guesses a URL; `null` falls through to the asset layer, which 404s.
    expect(matchLeagueImageRoute("/og/league/not-a-uuid/card.png")).toBeNull();
  });

  it("refuses a variant nobody asked for, and any other shape", () => {
    for (const path of [
      `/og/league/${id}/square.png`,
      `/og/league/${id}/card.jpg`,
      `/og/league/${id}`,
      `/og/league/${id}/card.png/extra`,
      "/og/card.png",
      `/leagues/${id}`,
    ]) {
      expect(matchLeagueImageRoute(path)).toBeNull();
    }
  });

  it("tolerates a trailing slash, like every other route here", () => {
    expect(matchLeagueImageRoute(`/og/league/${id}/card.png/`)).toEqual({
      id,
      variant: "card",
    });
  });

  it("keeps the two variants at the two ratios each client wants", () => {
    // 1.91:1 for OG, a strict 3:2 for Farcaster. Getting these wrong is
    // invisible in code review and obvious in a cast.
    expect(LEAGUE_IMAGE_VARIANTS.card).toEqual({ width: 1200, height: 630 });
    expect(LEAGUE_IMAGE_VARIANTS.embed).toEqual({ width: 1200, height: 800 });
  });
});

describe("EDGE_ROUTE_PATTERNS", () => {
  it("is every page pattern plus the image endpoint, and nothing else", () => {
    // `_routes.json` is emitted from THIS list. A pattern missing here means
    // Cloudflare never invokes the Function for it; an extra one means the
    // Function runs in front of assets it has nothing to say about.
    expect(EDGE_ROUTE_PATTERNS).toEqual([
      ...PAGE_ROUTE_PATTERNS,
      "/og/league/*",
    ]);
  });

  it("covers every path matchLeagueImageRoute answers", () => {
    const path = leagueImagePath(
      "22222222-2222-4222-8222-222222222222",
      "card",
    );
    expect(
      EDGE_ROUTE_PATTERNS.some(
        (pattern) =>
          pattern.endsWith("/*") && path.startsWith(pattern.slice(0, -1)),
      ),
    ).toBe(true);
  });
});

describe("the Farcaster embed tags", () => {
  /** The attribute value, decoded the way an HTML parser would decode it. */
  function embedPayload(html: string, name: string): unknown {
    const tag = new RegExp(`<meta name="${name}" content="([^"]*)">`).exec(
      html,
    );
    if (tag === null) throw new Error(`no <meta name="${name}"> in output`);
    const decoded = (tag[1] ?? "")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    return JSON.parse(decoded);
  }

  it("launches the mini app at the page's own URL", () => {
    // One build-time payload on every page would have an action.url of
    // `<appUrl>/`, so a shared league link would open the mini app on the
    // homepage.
    const league = makeLeague();
    const html = renderMetaTags(
      leaguePageMeta(
        { kind: "league", id: league.id },
        league,
        ORIGIN,
        Date.parse("2026-01-02T00:00:00.000Z"),
      ),
    );

    expect(embedPayload(html, "fc:miniapp")).toMatchObject({
      version: "1",
      imageUrl: `${ORIGIN}/og/league/${league.id}/embed.png`,
      button: {
        action: {
          type: "launch_miniapp",
          url: `${ORIGIN}/leagues/${league.id}`,
          splashImageUrl: `${ORIGIN}/farcaster/splash.png`,
        },
      },
    });
  });

  it("emits fc:frame with the same payload under the legacy action name", () => {
    const html = renderMetaTags(staticPageMeta({ kind: "leagues" }, ORIGIN));
    const miniapp = embedPayload(html, "fc:miniapp") as {
      button: { action: { type: string } };
    };
    const frame = embedPayload(html, "fc:frame") as typeof miniapp;

    expect(frame.button.action.type).toBe("launch_frame");
    frame.button.action.type = "launch_miniapp";
    expect(frame).toEqual(miniapp);
  });

  it("a static route embeds the strict 3:2 hero, not the OG card", () => {
    // og/card.png is 1.91:1 and a Farcaster client crops it, which is how a
    // wordmark ends up half-missing in a cast.
    expect(
      embedPayload(
        renderMetaTags(staticPageMeta({ kind: "home" }, ORIGIN)),
        "fc:miniapp",
      ),
    ).toMatchObject({ imageUrl: `${ORIGIN}${FARCASTER_HERO_PATH}` });
  });

  it("survives a league name full of quotes through a real HTML parse", () => {
    // The payload is JSON, so it is FULL of `"` before escaping. If the
    // escaping were wrong the attribute would end early and the rest of the
    // JSON would become markup — and the failure mode is a cast that renders
    // as a bare link, which nothing in this app can observe.
    const league = makeLeague({ name: `"><script>alert('x')</script>` });
    const html = applyPageMeta(
      REAL_INDEX_HTML,
      leaguePageMeta(
        { kind: "league", id: league.id },
        league,
        ORIGIN,
        Date.parse("2026-01-02T00:00:00.000Z"),
      ),
    );

    expect(html).not.toContain("<script>alert('x')</script>");
    const parsed = embedPayload(html, "fc:miniapp") as {
      button: { action: { url: string } };
    };
    expect(parsed.button.action.url).toBe(`${ORIGIN}/leagues/${league.id}`);
  });
});

describe("league ids are case-normalised", () => {
  const UPPER = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
  const lower = UPPER.toLowerCase();

  it("matchPageRoute lower-cases the id", () => {
    // A UUID is case-insensitive as an identifier and not as a STRING, and two
    // things treat it as one: `leagueCoverUrl` hashes its char codes, so the
    // two spellings drew different cover art for the same league, and the
    // canonical URL is built from it, so both declared themselves canonical.
    expect(matchPageRoute(`/leagues/${UPPER}`)).toEqual({
      kind: "league",
      id: lower,
    });
    expect(matchPageRoute(`/leagues/${UPPER}/draft`)).toEqual({
      kind: "draft",
      id: lower,
    });
  });

  it("the canonical URL and the cover follow the lower-case id", () => {
    const route = matchPageRoute(`/leagues/${UPPER}`);
    if (route === null) throw new Error("expected a route");
    const meta = staticPageMeta(route, ORIGIN);

    expect(meta.url).toBe(`${ORIGIN}/leagues/${lower}`);
    expect(meta.image).toBe(`${ORIGIN}${leagueCoverUrl(lower)}`);
  });

  it("the image route lower-cases it too", () => {
    expect(matchLeagueImageRoute(`/og/league/${UPPER}/card.png`)).toEqual({
      id: lower,
      variant: "card",
    });
  });
});

describe("pageMetaFor", () => {
  const id = "22222222-2222-4222-8222-222222222222";

  it("is the decision the edge, the vite plugin and PageTitle all make", () => {
    // One function, three callers: a four-branch `if` written three times is
    // three chances for the tab title, the dev server and the deployed edge
    // to describe a URL differently.
    const league = makeLeague({ id });
    const nowMs = Date.parse("2026-01-02T00:00:00.000Z");

    expect(
      pageMetaFor({
        route: { kind: "league", id },
        origin: ORIGIN,
        pathname: `/leagues/${id}`,
        league,
        nowMs,
      }),
    ).toEqual(leaguePageMeta({ kind: "league", id }, league, ORIGIN, nowMs));
  });

  it("treats 'asked and got nothing' and 'never asked' as the same card", () => {
    // They are different FACTS — only the caller knows which it holds — and
    // they happen to produce the same fallback today.
    const base = {
      route: { kind: "league", id } as const,
      origin: ORIGIN,
      pathname: `/leagues/${id}`,
      nowMs: 0,
    };
    const fallback = staticPageMeta({ kind: "league", id }, ORIGIN);

    expect(pageMetaFor({ ...base, league: null })).toEqual(fallback);
    expect(pageMetaFor({ ...base, league: undefined })).toEqual(fallback);
  });

  it("an unmatched path gets the homepage card at that path", () => {
    expect(
      pageMetaFor({
        route: null,
        origin: ORIGIN,
        pathname: "/nope",
        nowMs: 0,
      }),
    ).toEqual(defaultPageMeta(ORIGIN, "/nope"));
  });
});
