import type {
  League,
  LeagueLeaderboardEntry,
  Reward,
  TeamParticipation,
} from "@leaguefun/core";
import { expect, type Page, test } from "@playwright/test";
import { dismissOnboarding, expectPressable, signInAsAnvil } from "./stack";

/**
 * The owner's reports, driven in a browser. A finished league's card shows
 * where the player finished, and seeing it counts as the reveal: the league
 * leaves the dashboard on the next visit, unless it still owes the player
 * money. Claim opens the winners reveal over the grid, under a scratch foil
 * (`docs/DECISIONS.md`, 2026-12-01).
 *
 * The vitest suites already pin the rule as arithmetic. What only a browser can
 * show is the JOURNEY it lives in: the card on screen, the sheet over the grid,
 * and the grid on the next visit. Only a browser lays the card's two buttons
 * out at 390px, and only a browser can say the foil does not cover Claim.
 *
 * ## Two leagues, one test
 *
 * Both halves of the rule run against ONE grid rather than one test each. That
 * is the stronger assertion — the rule has to tell two revealed leagues apart,
 * not just hide or not hide — and it is the cheaper one: a sign-in is the
 * expensive part of a signed-in spec, and this suite shares the gate's four
 * workers with a timing-sensitive recovery spec that fails when the queue grows.
 *
 * ## Why this suite mocks, when the others do not
 *
 * The same reason `league-sidebar.spec.ts` does, and its comment carries it in
 * full: `dev/e2e-web.sh` boots with `LF_DEV_SEED_PLAY=0`, so no seeded league is
 * finished, and finishing one would move the fixture under every other spec in
 * the run. Served here: the dashboard list, this account's rewards, the reveal
 * write, and the two mocked leagues' own reads. The mock keeps the reveal state
 * the way the API does, so a reload reads it back. Everything else reaches the
 * stack, and the app, its CSS and Chromium's layout are real.
 */

/** The account this spec signs in as, and the DID its dev JWT carries. */
const SELF_LABEL = /^anvil #1/;
const SELF_DID = "did:privy:anvil-1";

/** Ids no boot will ever mint, and that no other spec claims. */
const CLAIMED_ID = "e2e00000-0000-4000-8000-000000000088";
const UNCLAIMED_ID = "e2e00000-0000-4000-8000-000000000089";

const CLAIMED_NAME = "Settled League '26 - #88";
const UNCLAIMED_NAME = "Owed League '26 - #89";

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

function playedLeague(id: string, name: string, revealed: boolean): League {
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
    revealed,
    participant_count: 3,
    prize_pool: "0",
  };
}

function reward(leagueId: string, claimed: boolean): Reward {
  return {
    league_id: leagueId,
    user_id: "did:privy:e2e-winner",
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

/** The player finished second of three in both leagues. */
const leaderboard: LeagueLeaderboardEntry[] = [
  standing("did:privy:rival-1", 1),
  standing(SELF_DID, 2),
  standing("did:privy:rival-3", 3),
];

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

/** The mocked API's answer for a GET, from the reveals recorded so far. */
function bodyFor(path: string, revealed: ReadonlySet<string>): unknown {
  const leagues = [
    playedLeague(CLAIMED_ID, CLAIMED_NAME, revealed.has(CLAIMED_ID)),
    playedLeague(UNCLAIMED_ID, UNCLAIMED_NAME, revealed.has(UNCLAIMED_ID)),
  ];
  // The coin-map shape the API sends for the client's ?coins=map.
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
    return [reward(CLAIMED_ID, true), reward(UNCLAIMED_ID, false)];
  }
  for (const league of leagues) {
    const base = `/leagues/${league.id}`;
    if (path === base) return league;
    if (path === `${base}/leaderboard`) return leaderboard;
    if (path === `${base}/teams/me`) return team(league.id);
    if (path === `${base}/rewards`) {
      return reward(league.id, league.id === CLAIMED_ID);
    }
  }
  return undefined;
}

/**
 * `/leagues` is the SPA route as well as the API read, so a document request is
 * always let through — serving JSON as the document shows the browser a wall of
 * text at the app's own url.
 */
async function serveLeagues(page: Page): Promise<void> {
  const revealed = new Set<string>();

  await page.route(
    (url) =>
      url.pathname === "/leagues" ||
      url.pathname === "/users/self/rewards" ||
      url.pathname.startsWith(`/leagues/${CLAIMED_ID}`) ||
      url.pathname.startsWith(`/leagues/${UNCLAIMED_ID}`),
    async (route) => {
      const request = route.request();
      if (request.resourceType() === "document") {
        await route.continue();
        return;
      }
      // The API is a different origin, so the authenticated calls preflight.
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
      const reveal = /^\/leagues\/([^/]+)\/reveal$/.exec(path);
      if (reveal?.[1] && request.method() === "POST") {
        revealed.add(reveal[1]);
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      const body = bodyFor(path, revealed);
      if (body === undefined) {
        await route.continue();
        return;
      }
      await route.fulfill({ json: body, headers: cors });
    },
  );
}

/** A POST /leagues/:id/reveal, the record that retires a league. */
function revealRecorded(page: Page, leagueId: string) {
  return page.waitForResponse(
    (response) =>
      response.url().endsWith(`/leagues/${leagueId}/reveal`) &&
      response.request().method() === "POST",
  );
}

function card(page: Page, leagueId: string) {
  return page.locator(`li[data-league-id="${leagueId}"]`);
}

test("a finished league's card shows the result, claims in place, and leaves after the visit", async ({
  page,
}) => {
  // A lazy chunk, the claim reads and a reload in one test.
  test.slow();
  await serveLeagues(page);
  await signInAsAnvil(page, SELF_LABEL);
  const claimedSeen = revealRecorded(page, CLAIMED_ID);
  const unclaimedSeen = revealRecorded(page, UNCLAIMED_ID);
  await page.goto("/leagues", { waitUntil: "domcontentloaded" });
  await dismissOnboarding(page);

  const settled = card(page, CLAIMED_ID);
  const owed = card(page, UNCLAIMED_ID);
  await owed.scrollIntoViewIfNeeded();

  // The card says where the player finished, and seeing it is the reveal.
  await expect(owed.getByText("Final position")).toBeVisible();
  await expect(owed.getByText("#2/3")).toBeVisible();
  await expect(owed.getByText("Prize to claim")).toBeVisible();
  await expect(settled.getByText("Claimed").first()).toBeVisible();
  await claimedSeen;
  await unclaimedSeen;

  // The record must not take a card off the screen the player is reading.
  await expect(page.getByText(CLAIMED_NAME)).toBeVisible();
  await expect(settled.getByRole("button", { name: "Claimed" })).toBeDisabled();

  // Both buttons are real targets at this width.
  const claim = owed.getByRole("link", { name: "Claim" });
  await expectPressable(claim, "Claim");
  await expectPressable(
    owed.getByRole("link", { name: /^View final standings/ }),
    "View",
  );

  // Claim opens the reveal over the grid: the page does not change.
  await claim.click();
  // The reveal is a lazy chunk; see `playwright.config.ts` for the budget.
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible({ timeout: 20_000 });
  expect(new URL(page.url()).pathname).toBe("/leagues");
  expect(new URL(page.url()).searchParams.get("reveal")).toBe(UNCLAIMED_ID);

  // The foil hides the amount until the player uncovers it.
  await expect(sheet.getByTestId("scratch-foil")).toBeVisible();
  const uncover = sheet.getByRole("button", { name: "Reveal your prize" });
  await expectPressable(uncover, "Reveal your prize");
  // The amount is in the DOM under the foil, hidden from assistive
  // technology. What a sighted player sees is the foil over it.
  // The two boxes are read one after the other. On a phone the sheet is still
  // rising, so a read mid-animation puts the amount above the foil.
  await sheet.evaluate((el) =>
    Promise.all(el.getAnimations().map((animation) => animation.finished)),
  );
  const foilBox = await sheet.getByTestId("scratch-foil").boundingBox();
  const amountBox = await sheet
    .getByText("4.75", { exact: true })
    .boundingBox();
  expect(
    foilBox && amountBox,
    "the foil and the amount both lay out",
  ).toBeTruthy();
  if (foilBox && amountBox) {
    expect(amountBox.x).toBeGreaterThanOrEqual(foilBox.x);
    expect(amountBox.y).toBeGreaterThanOrEqual(foilBox.y);
    expect(amountBox.x + amountBox.width).toBeLessThanOrEqual(
      foilBox.x + foilBox.width,
    );
    expect(amountBox.y + amountBox.height).toBeLessThanOrEqual(
      foilBox.y + foilBox.height,
    );
  }
  await expect(sheet.getByRole("button", { name: /^Claim/ })).toHaveCount(0);
  await uncover.click();
  await expect(sheet.getByTestId("scratch-foil")).toBeHidden();
  await expect(sheet.getByRole("link", { name: "Share on X" })).toBeVisible();
  // The footer moves on to the claim, which names the amount before the
  // press that signs. What it offers depends on the stack's wallets.
  await expect(uncover).toBeHidden();
  // The confetti layer takes no pointer events, so it never covers the
  // footer while it falls.
  const confetti = page.getByTestId("confetti");
  if (await confetti.count()) {
    await expect(confetti).toHaveCSS("pointer-events", "none");
  }

  // Closing returns to the grid and drops the parameter.
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  expect(new URL(page.url()).searchParams.has("reveal")).toBe(false);

  // The next visit reads the reveals back: the settled league is gone, the
  // owed one stays, because the grid is where its claim lives.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText(UNCLAIMED_NAME)).toBeVisible();
  await expect(page.getByText(CLAIMED_NAME)).toBeHidden();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, "the dashboard scrolls sideways").toBeLessThanOrEqual(0);
});
