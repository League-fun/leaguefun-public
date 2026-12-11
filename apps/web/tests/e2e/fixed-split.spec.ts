import type {
  League,
  LeagueLeaderboardEntry,
  TeamParticipation,
} from "@leaguefun/core";
import { expect, type Page, test } from "@playwright/test";
import { signInAsAnvil } from "./stack";

/**
 * A fixed prize split on the surfaces a player reads it from, in a real
 * browser at both widths.
 *
 * A split pays named places instead of the power-law ladder, and it may name
 * anything from one place to a hundred — each place takes a whole percent of
 * at least 1% and they total 100%, so a hundred is the last split that can be
 * valid. One sentence describes every one of them, and it is rendered in a
 * 280px sidebar, so the two sizes that matter are the smallest and a large
 * one: a handful of places is listed in full, and past that the sentence
 * states the ends and the count instead of growing without limit.
 *
 * The reveal case is the one a unit test keeps getting right for the wrong
 * reason. "Podium finish — a share of the pool is yours" is true under the
 * ladder, where the top three are always paid, and false under a split that
 * pays one place. The outcome is chosen in core from the prize, not the rank,
 * and this drives the whole screen to prove the copy a second-place finisher
 * actually sees.
 *
 * ## The league reads are served from here
 *
 * Same reasoning as league-sidebar.spec.ts: this suite drives the real stack
 * and mocks nothing, but a league with a fixed split that has already paid out
 * needs the scheduler to score, matchmake and distribute it, which would move
 * the fixture under every other spec in this run. So these four reads are
 * answered for ids that exist nowhere, and everything else — sign-in,
 * /users/self, prices, the chain read — reaches the stack. What is measured is
 * the app's own bundle, its CSS and Chromium's layout of them.
 */

/** The account signInAsAnvil takes, and the DID its dev JWT carries. */
const SELF_LABEL = /^anvil #1/;
const SELF_DID = "did:privy:anvil-1";

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();
const hoursAhead = (n: number) => hoursAgo(-n);

const COINS = [
  "bitcoin",
  "ethereum",
  "solana",
  "dogecoin",
  "cardano",
  "ripple",
  "tron",
  "polkadot",
];

function leagueWith(
  id: string,
  split: number[],
  overrides: Partial<League> = {},
): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id,
    name: "Split Check - #1",
    entry_code: null,
    enrollment_start: hoursAgo(48),
    enrollment_end: hoursAgo(47),
    start_time: hoursAgo(47),
    end_time: hoursAhead(24),
    entry_fee: 500,
    supported_coins: COINS.map((coin) => ({
      id: coin,
      symbol: coin,
      image: "",
    })),
    league_type: "custom",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed: false,
    participant_count: 8,
    prize_pool: "38000000",
    fixed_prize_split_bps: split,
    ...overrides,
  } as League;
}

const team: TeamParticipation = {
  league_id: "",
  joined_at: hoursAgo(47),
  captain: "bitcoin",
  players: ["ethereum", "ripple", "solana", "tron"],
  reserves: ["dogecoin", "cardano", "polkadot"],
  matches: [],
};

function standing(
  id: string,
  rank: number,
  username: string,
): LeagueLeaderboardEntry {
  return {
    id,
    username,
    x_handle: null,
    pfp_index: 0,
    captain: "bitcoin",
    players: ["ethereum", "ripple", "solana", "tron"],
    lp: 100 - rank,
    rank,
    expected_payout_usdt: "0",
    expected_payout_usdt_decimal: "0",
    claimed_badge: null,
  };
}

/**
 * Answers one league's reads and nothing else.
 *
 * The API is a different origin from the app, so the browser preflights the
 * authenticated GETs and the OPTIONS has to be answered here too. The SPA
 * route and the API read share a path, so a document request is let through
 * or the browser is shown a wall of JSON at the app's own url.
 *
 * `rewardsStatus` 204 is "distributed, and this player won nothing", which is
 * what a second place under a winner-takes-all split is.
 */
async function serveLeague(
  page: Page,
  league: League,
  leaderboard: LeagueLeaderboardEntry[] = [],
  rewardsStatus = 204,
): Promise<void> {
  const prefix = `/leagues/${league.id}`;
  const bodies: Record<string, unknown> = {
    [prefix]: league,
    [`${prefix}/leaderboard`]: leaderboard,
    [`${prefix}/teams/me`]: { ...team, league_id: league.id },
  };
  await page.route(
    (url) => url.pathname.startsWith(prefix),
    async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.resourceType() === "document") {
        await route.continue();
        return;
      }
      const cors = {
        "access-control-allow-origin": request.headers().origin ?? "*",
        "access-control-allow-headers":
          request.headers()["access-control-request-headers"] ??
          "authorization, content-type",
        // The reveal is a POST, and its preflight is answered here too.
        "access-control-allow-methods": "GET, POST, OPTIONS",
      };
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      if (path === `${prefix}/rewards`) {
        await route.fulfill({ status: rewardsStatus, headers: cors });
        return;
      }
      const body = bodies[path];
      if (body === undefined) {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      await route.fulfill({ json: body, headers: cors });
    },
  );
}

/** Nothing may push the page sideways at any width. */
async function expectNoOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflow, "the league page must not scroll horizontally").toBe(false);
}

test.describe("a league's fixed prize split", () => {
  test("names every place while there are few of them", async ({ page }) => {
    const league = leagueWith(
      "e2e00000-0000-4000-8000-0000000005a1",
      [5_000, 3_000, 2_000],
    );
    await signInAsAnvil(page, SELF_LABEL);
    await serveLeague(page, league);
    await page.goto(`/leagues/${league.id}`, { waitUntil: "domcontentloaded" });

    await expect(
      page.getByText(/Fixed place weights: 1st 50%, 2nd 30%, 3rd 20%\./),
    ).toBeVisible();
    await expectNoOverflow(page);
  });

  test("states the ends and the count when it names many", async ({ page }) => {
    // Twelve places: 20/12/10 and nine of 6, which is 100%.
    const split = [
      2_000,
      1_200,
      1_000,
      ...Array.from({ length: 9 }, () => 600),
    ];
    const league = leagueWith("e2e00000-0000-4000-8000-0000000005a2", split);
    await signInAsAnvil(page, SELF_LABEL);
    await serveLeague(page, league);
    await page.goto(`/leagues/${league.id}`, { waitUntil: "domcontentloaded" });

    const summary = page.getByText(/Fixed place weights, 12 places:/);
    await expect(summary).toBeVisible();
    // The ends, not the middle: a sentence that grew with the split would
    // carry "4th" through "11th" as well.
    await expect(summary).toContainText("1st 20%, 2nd 12%");
    await expect(summary).toContainText("down to 6% for 12th");
    await expect(summary).not.toContainText("7th");
    await expectNoOverflow(page);

    // And it stays inside whatever column it was given, rather than setting
    // the width of the page itself.
    const box = await summary.boundingBox();
    expect(box).not.toBeNull();
    const viewport = page.viewportSize();
    if (box === null || viewport === null) return;
    expect(box.width).toBeLessThanOrEqual(viewport.width);
  });

  test("the draft screen states the split before the player pays", async ({
    page,
  }) => {
    // An entry code opens the draft directly, and a private league's detail
    // page returns 404 to an outsider, so a player reads the split only here.
    const league = leagueWith(
      "e2e00000-0000-4000-8000-0000000005a4",
      [10_000],
      {
        enrollment_start: hoursAgo(1),
        enrollment_end: hoursAhead(24),
        start_time: hoursAhead(24),
        end_time: hoursAhead(48),
        joined: false,
      },
    );
    await signInAsAnvil(page, SELF_LABEL);
    await serveLeague(page, league);
    await page.goto(`/leagues/${league.id}/draft`, {
      waitUntil: "domcontentloaded",
    });

    const shape = page.locator('[data-slot="draft-prize-shape"]');
    await expect(shape).toBeVisible();
    await expect(shape).toContainText("Fixed place weights: 1st 100%.");
    await expect(shape).toContainText("There is no entry-fee minimum.");
    await expectNoOverflow(page);
  });

  test("a second place that wins nothing is not called a podium", async ({
    page,
  }) => {
    const league = leagueWith(
      "e2e00000-0000-4000-8000-0000000005a3",
      [10_000],
      { end_time: hoursAgo(1), revealed: false },
    );
    await signInAsAnvil(page, SELF_LABEL);
    await serveLeague(page, league, [
      standing("did:privy:somebody-else", 1, "winner"),
      standing(SELF_DID, 2, "runner_up"),
    ]);
    await page.goto(`/leagues/${league.id}`, { waitUntil: "domcontentloaded" });

    // The banner states the shape, so a player who won nothing can see why.
    // The sidebar states it too, which is why this is scoped to the banner.
    const banner = page.getByText(/This one didn't pay out\./);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Fixed place weights: 1st 100%.");

    await page.getByRole("button", { name: "Reveal winners" }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();

    // Winner takes all: rank 2 is outside the paying places, whatever the
    // ladder would have said about a top-three finish.
    await expect(sheet).toContainText("League finished");
    await expect(sheet).toContainText("No payout this time.");
    await expect(sheet).not.toContainText("Podium finish");
    await expect(sheet).not.toContainText("a share of the pool is yours");
    await expectNoOverflow(page);
  });
});
