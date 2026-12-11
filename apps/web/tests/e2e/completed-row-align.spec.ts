import type {
  League,
  LeagueLeaderboardEntry,
  Reward,
  TeamParticipation,
} from "@leaguefun/core";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { dismissOnboarding, signInAsAnvil } from "./stack";

/**
 * The completed rows on `/leagues` put their numbers and buttons at the same x
 * on every row, and no row clips its buttons. Only a browser lays the rows
 * out, so jsdom cannot test this.
 *
 * The suite mocks the finished leagues for the reason `completed-hide.spec.ts`
 * gives: the stack boots with no finished league. Three rows cover the three
 * action groups: a prize to claim, a claimed prize, and a cancelled league.
 */

const SELF_LABEL = /^anvil #1/;
const SELF_DID = "did:privy:anvil-1";

/** Ids no boot will ever mint, and that no other spec claims. */
const OWED_ID = "e2e00000-0000-4000-8000-000000000093";
const CLAIMED_ID = "e2e00000-0000-4000-8000-000000000094";
const CANCELLED_ID = "e2e00000-0000-4000-8000-000000000095";
const IDS = [OWED_ID, CLAIMED_ID, CANCELLED_ID];

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

function finishedLeague(id: string, name: string, cancelled: boolean): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id,
    name,
    entry_code: null,
    enrollment_start: hoursAgo(48),
    enrollment_end: hoursAgo(47),
    start_time: hoursAgo(47),
    end_time: hoursAgo(1),
    entry_fee: 500,
    supported_coins: [
      { id: "bitcoin", symbol: "btc", image: "" },
      { id: "ethereum", symbol: "eth", image: "" },
      { id: "solana", symbol: "sol", image: "" },
      { id: "dogecoin", symbol: "doge", image: "" },
      { id: "cardano", symbol: "ada", image: "" },
    ],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed: false,
    participant_count: 11,
    prize_pool: "0",
    ...(cancelled ? { cancelled_at: hoursAgo(2) } : {}),
  };
}

const leagues = [
  finishedLeague(OWED_ID, "Owed League '26 - #93", false),
  finishedLeague(CLAIMED_ID, "Claimed League '26 - #94", false),
  finishedLeague(CANCELLED_ID, "Cancelled League '26 - #95", true),
];

function reward(leagueId: string, claimed: boolean): Reward {
  return {
    league_id: leagueId,
    user_id: SELF_DID,
    wallet_address: "0x00000000000000000000000000000000000000aa",
    amount_bps: 9500,
    amount_usdt: "4750000",
    amount_usdt_decimal: "4.75",
    claimed,
    claimed_at: claimed ? hoursAgo(0.5) : null,
    claimed_tx_hash: claimed ? `0x${"1".repeat(64)}` : null,
  };
}

function standing(id: string, rank: number): LeagueLeaderboardEntry {
  return {
    id,
    username: id === SELF_DID ? "me" : `rival${rank}`,
    x_handle: null,
    pfp_index: 0,
    captain: "bitcoin",
    players: ["ethereum", "solana", "cardano", "dogecoin"],
    lp: 100 - rank,
    rank,
    expected_payout_usdt: "0",
    expected_payout_usdt_decimal: "0",
    claimed_badge: null,
  };
}

/** Ranks of different text widths: "#1/11" and "#11/11". */
function leaderboard(leagueId: string): LeagueLeaderboardEntry[] {
  const selfRank = leagueId === OWED_ID ? 1 : 11;
  return Array.from({ length: 11 }, (_, i) =>
    standing(i + 1 === selfRank ? SELF_DID : `did:privy:rival-${i}`, i + 1),
  );
}

function team(leagueId: string): TeamParticipation {
  return {
    league_id: leagueId,
    joined_at: hoursAgo(47),
    captain: "bitcoin",
    players: ["ethereum", "solana", "cardano", "dogecoin"],
    reserves: [],
    matches: [],
  };
}

function bodyFor(path: string): unknown {
  if (path === "/leagues") {
    const coins = Object.fromEntries(
      leagues.flatMap((league) =>
        league.supported_coins.map(({ id, symbol, image }) => [
          id,
          { symbol, image },
        ]),
      ),
    );
    return {
      leagues: leagues.map((league) => ({
        ...league,
        supported_coins: league.supported_coins.map(({ id }) => id),
      })),
      coins,
    };
  }
  if (path === "/users/self/rewards") {
    return [reward(OWED_ID, false), reward(CLAIMED_ID, true)];
  }
  for (const league of leagues) {
    const base = `/leagues/${league.id}`;
    if (path === base) return league;
    if (path === `${base}/leaderboard`) return leaderboard(league.id);
    if (path === `${base}/teams/me`) return team(league.id);
    if (path === `${base}/rewards`) {
      return reward(league.id, league.id === CLAIMED_ID);
    }
  }
  return undefined;
}

/** `/leagues` is also the SPA route, so a document request goes through. */
async function serveLeagues(page: Page): Promise<void> {
  await page.route(
    (url) =>
      url.pathname === "/leagues" ||
      url.pathname === "/users/self/rewards" ||
      IDS.some((id) => url.pathname.startsWith(`/leagues/${id}`)),
    async (route) => {
      const request = route.request();
      if (request.resourceType() === "document") {
        await route.continue();
        return;
      }
      const cors = {
        "access-control-allow-origin": request.headers().origin ?? "*",
        "access-control-allow-headers":
          request.headers()["access-control-request-headers"] ??
          "authorization, content-type",
        "access-control-allow-methods": "GET, POST, OPTIONS",
      };
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path.endsWith("/reveal")) {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      const body = bodyFor(path);
      if (body === undefined) {
        await route.continue();
        return;
      }
      await route.fulfill({ json: body, headers: cors });
    },
  );
}

function row(page: Page, leagueId: string): Locator {
  return page.locator(`li[data-league-id="${leagueId}"]`);
}

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  expect(b, "the element lays out").not.toBeNull();
  return b as NonNullable<typeof b>;
}

test("completed rows line up and keep their buttons inside the card", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "below `sm` the row wraps, so it has no columns");
  await serveLeagues(page);
  await signInAsAnvil(page, SELF_LABEL);
  await page.goto("/leagues", { waitUntil: "domcontentloaded" });
  await dismissOnboarding(page);

  await expect(row(page, OWED_ID).getByText("#1/11")).toBeVisible();
  await expect(row(page, CLAIMED_ID).getByText("#11/11")).toBeVisible();
  await expect(row(page, CANCELLED_ID).getByText("Claim refund")).toBeVisible();

  // At desktop width every row starts its stats and its first button at the
  // same x, whatever the text in them.
  const stats = await Promise.all(
    IDS.map((id) => box(row(page, id).locator("dl"))),
  );
  for (const b of stats) expect(b.x).toBeCloseTo(stats[0]?.x ?? 0, 0);
  const view = await box(
    row(page, OWED_ID).getByRole("link", { name: /^View/ }),
  );
  const viewClaimed = await box(
    row(page, CLAIMED_ID).getByRole("link", { name: /^View/ }),
  );
  expect(viewClaimed.x).toBeCloseTo(view.x, 0);

  // Between `sm` and `lg` the row does not wrap. Every button stays inside
  // its card, which clips what overflows.
  await page.setViewportSize({ width: 660, height: 800 });
  for (const id of IDS) {
    const card = await box(row(page, id).locator("article"));
    const last = await box(row(page, id).locator("a, button").last());
    expect(
      last.x + last.width,
      `${id} clips its last button`,
    ).toBeLessThanOrEqual(card.x + card.width);
  }
});
