import type {
  League,
  LeagueLeaderboardEntry,
  Reward,
  TeamParticipation,
} from "@leaguefun/core";
import { expect, type Page, test } from "@playwright/test";
import { expectPressable, signInAsAnvil } from "./stack";

/**
 * The joined-league sidebar with a finished league's reward card in it, at
 * both widths — the one surface a winner is sent to, measured rather than
 * rendered.
 *
 * The failure mode is a card that reads
 *
 *     Claimed  You     [Reveal winners]
 *              won
 *              4.75
 *              USDC
 *              in
 *              this
 *              league.
 *
 * — pill, sentence and button in one WRAPPING flex row, the sentence on
 * `flex-1`. A wrapping row decides what fits by each item's flex BASIS, and
 * `flex-1` is `flex: 1 1 0%`, so a sentence with a basis of zero always fits:
 * the row never wraps, and in the 280px sidebar the sentence is left the
 * ~60px the pill and the button did not take. Every unit test passes. jsdom
 * has no layout, and the page's *.test.tsx asserts what the card SAYS, which
 * is right throughout.
 *
 * So this is written against geometry, as join.spec.ts is: the sentence gets
 * a real share of the card and reads as a paragraph, and the one thing to
 * press is thumb-sized, on screen and hit-testable. That is a rule for every
 * card with copy beside a control, not a fact about this one.
 *
 * ## The four league reads are served from here, and that is a first
 *
 * This suite drives the real stack and mocks nothing (playwright.config.ts).
 * It cannot do that for a finished league: `dev/e2e-web.sh` boots with
 * `LF_DEV_SEED_PLAY=0` so the two seeded leagues stay untouched for the join
 * journey, and a league that has paid out needs the scheduler to score,
 * matchmake and distribute it — the whole money path `apps/api/tests` drives,
 * which would change the fixture under every other spec in this run.
 *
 * So `serveCompletedLeague` answers `GET /leagues/:id` (and its leaderboard,
 * team and reward) for one id that exists nowhere, and lets every other
 * request — sign-in, /users/self, the chain read, prices — reach the stack.
 * What is measured is the app's own bundle, its CSS, and Chromium's layout of
 * it, none of which is stubbed. The bodies are the same shapes the page's
 * vitest file feeds it, typed against `@leaguefun/core` so a wire change
 * fails typecheck here rather than turning the spec into a fiction.
 */

/** An id no boot will ever mint — the route below is the only thing that answers it. */
const LEAGUE_ID = "e2e00000-0000-4000-8000-000000000086";

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

const league: League = {
  chain: "eip155:8453",
  chain_name: "Base",
  deployment_id: "base-deployment",
  id: LEAGUE_ID,
  name: "Moonshot League '26 - #86",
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
    { id: "ripple", symbol: "xrp", image: "" },
    { id: "tron", symbol: "trx", image: "" },
    { id: "polkadot", symbol: "dot", image: "" },
  ],
  league_type: "scheduled",
  sponsor_amount_usdt: 0,
  super_subs: null,
  joined: true,
  revealed: false,
  participant_count: 1,
  prize_pool: "0",
};

/**
 * GET /leagues/:id/leaderboard: nobody ranked, so the sidebar's rank and
 * expected winnings print their "—" — the reward card is what is measured,
 * and it reads the reward, not the board.
 */
const leaderboard: LeagueLeaderboardEntry[] = [];

const team: TeamParticipation = {
  league_id: LEAGUE_ID,
  joined_at: hoursAgo(47),
  captain: "bitcoin",
  players: ["ethereum", "ripple", "solana", "tron"],
  reserves: ["dogecoin", "cardano", "polkadot"],
  matches: [],
};

/** GET /leagues/:id/rewards, 200: the claimed prize from the owner's report. */
const reward: Reward = {
  league_id: LEAGUE_ID,
  user_id: "did:privy:e2e-winner",
  wallet_address: "0x00000000000000000000000000000000000000aa",
  amount_bps: 9500,
  amount_usdt: "4750000",
  amount_usdt_decimal: "4.75",
  claimed: true,
  claimed_at: hoursAgo(0.5),
  claimed_tx_hash: `0x${"1".repeat(64)}`,
};

/**
 * Answers the completed league's own reads and nothing else. Matched on path
 * rather than origin so it holds whichever host the web container was told
 * the API lives at — which is also why the page's OWN navigation has to be
 * let through by resource type: `/leagues/:id` is the SPA route as well as
 * the API read, and serving the league JSON as the document shows the
 * browser a wall of JSON at the app's url, so the spec fails on a sentence
 * that never rendered.
 *
 * The API is a different origin from the app, so the browser preflights the
 * authenticated GETs: the OPTIONS is answered here too, with the headers the
 * real API's CORS middleware sends, or the fetch fails before this route's
 * body is ever read.
 */
async function serveCompletedLeague(
  page: Page,
  /** What this run's league differs by — `revealed`, for the test below. */
  overrides: Partial<League> = {},
  /** `null` answers 204: distributed, and this player won nothing. */
  rewardBody: Reward | null = reward,
): Promise<void> {
  const prefix = `/leagues/${LEAGUE_ID}`;
  const bodies: Record<string, unknown> = {
    [prefix]: { ...league, ...overrides },
    [`${prefix}/leaderboard`]: leaderboard,
    [`${prefix}/teams/me`]: team,
    [`${prefix}/rewards`]: rewardBody,
  };
  await page.route(
    (url) => url.pathname.startsWith(prefix),
    async (route) => {
      const request = route.request();
      const body = bodies[new URL(request.url()).pathname];
      if (body === undefined || request.resourceType() === "document") {
        await route.continue();
        return;
      }
      const cors = {
        "access-control-allow-origin": request.headers().origin ?? "*",
        "access-control-allow-headers":
          request.headers()["access-control-request-headers"] ??
          "authorization, content-type",
        "access-control-allow-methods": "GET, OPTIONS",
      };
      if (request.method() === "OPTIONS" || body === null) {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      await route.fulfill({ json: body, headers: cors });
    },
  );
}

test.describe("league sidebar — the reward card", () => {
  test("the sentence reads as a paragraph and the action is thumb-sized", async ({
    page,
  }) => {
    await signInAsAnvil(page);
    await serveCompletedLeague(page);
    await page.goto(`/leagues/${LEAGUE_ID}`, { waitUntil: "domcontentloaded" });

    const sentence = page.getByText(/in this league\./);
    await expect(sentence).toBeVisible();
    // The Card primitive renders a <section>; the sentence's nearest one is the
    // reward card, whatever sits between them.
    const card = sentence.locator("xpath=ancestor::section[1]");

    const cardBox = await card.boundingBox();
    const sentenceBox = await sentence.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(sentenceBox).not.toBeNull();
    if (cardBox === null || sentenceBox === null) return;

    // A sentence beside a pill gets the rest of the card, which is more than
    // half of it at either width — not a 61px column seven lines tall.
    expect(
      sentenceBox.width,
      `the sentence is ${Math.round(sentenceBox.width)}px wide in a ${Math.round(cardBox.width)}px card — squeezed beside its controls`,
    ).toBeGreaterThanOrEqual(cardBox.width / 2);

    // And it wraps like a paragraph: two lines at most, in the sentence's own
    // line-height rather than a typed pixel count, so a type-scale change
    // cannot silently loosen this.
    const lineHeight = await sentence.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).lineHeight),
    );
    expect(lineHeight).toBeGreaterThan(0);
    expect(
      sentenceBox.height,
      `the sentence is ${Math.round(sentenceBox.height / lineHeight)} lines tall — it is wrapping word by word`,
    ).toBeLessThanOrEqual(lineHeight * 2 + 1);

    // The one thing to press in this card. On a phone the card sits under the
    // stats, near or below the fold, so bring it to where a real scroll would
    // leave it — `expectPressable` measures reachability, not first paint.
    const reveal = page.getByRole("button", { name: "Reveal winners" });
    await reveal.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const hit = await expectPressable(reveal, "Reveal winners");
    expect(
      hit.height,
      "Reveal winners is a touch target",
    ).toBeGreaterThanOrEqual(44);
    // Edge to edge inside the card's padding: not a pill parked beside the
    // sentence's remains. The content box is read off the card rather than
    // typed — its `p-4` and 1px border are the Card primitive's to change.
    const contentWidth = await card.evaluate((el) => {
      const style = getComputedStyle(el);
      return (
        el.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight)
      );
    });
    expect(
      hit.width,
      `Reveal winners is ${Math.round(hit.width)}px wide in a card whose content box is ${Math.round(contentWidth)}px`,
    ).toBeGreaterThanOrEqual(contentWidth - 1);

    // The same rule the grid keeps (mobile.spec.ts): nothing on this page is
    // wider than the viewport.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, "the league page scrolls sideways").toBeLessThanOrEqual(0);
  });
});

/**
 * A league that paid nothing appends the whole prize-shape sentence to its
 * message. A fixed split makes that the longest copy this card holds, and it
 * cannot fit two lines in the 280px column. So this checks the rule the squeeze
 * broke. The sentence gets more than half the card. It wraps as a paragraph,
 * not a word at a time.
 */
test.describe("league sidebar — a fixed split that paid nothing", () => {
  test("the long sentence still reads as a paragraph", async ({ page }) => {
    await signInAsAnvil(page);
    await serveCompletedLeague(
      page,
      { fixed_prize_split_bps: [5_000, 3_000, 2_000] },
      null,
    );
    await page.goto(`/leagues/${LEAGUE_ID}`, { waitUntil: "domcontentloaded" });

    const sentence = page.getByText(/This one didn't pay out\./);
    await expect(sentence).toBeVisible();
    await expect(sentence).toContainText("There is no entry-fee minimum.");
    const card = sentence.locator("xpath=ancestor::section[1]");

    const cardBox = await card.boundingBox();
    const sentenceBox = await sentence.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(sentenceBox).not.toBeNull();
    if (cardBox === null || sentenceBox === null) return;

    expect(
      sentenceBox.width,
      `the sentence is ${Math.round(sentenceBox.width)}px wide in a ${Math.round(cardBox.width)}px card — squeezed beside its controls`,
    ).toBeGreaterThanOrEqual(cardBox.width / 2);

    // Word by word is a handful of characters a line. A paragraph in this
    // column carries well over twenty.
    const lineHeight = await sentence.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).lineHeight),
    );
    expect(lineHeight).toBeGreaterThan(0);
    const lines = Math.max(1, Math.round(sentenceBox.height / lineHeight));
    const characters = (await sentence.textContent())?.length ?? 0;
    expect(
      characters / lines,
      `${characters} characters on ${lines} lines — it is wrapping word by word`,
    ).toBeGreaterThanOrEqual(20);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, "the league page scrolls sideways").toBeLessThanOrEqual(0);
  });
});

/**
 * Seeing a result is not spending it. `revealed` retires a finished league's
 * card from the dashboard and nothing else: the league keeps its page, the
 * profile keeps its past-league card, and this button keeps opening the
 * sheet. Only a browser can show that the second press still produces a
 * dialog, because the state lives in the URL and the sheet is a portal.
 */
test.describe("league sidebar — a result already seen", () => {
  test("the reveal opens again, and is not recorded twice", async ({
    page,
  }) => {
    await signInAsAnvil(page);
    // The league as it stands AFTER a first look: the dashboard has retired
    // its card, and this page is the way back to the result.
    await serveCompletedLeague(page, { revealed: true });

    // `POST /leagues/:id/reveal` is the write that retires the card. It has
    // already happened, so a second look must not send it again.
    const recorded: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === `/leagues/${LEAGUE_ID}/reveal`
      ) {
        recorded.push(request.url());
      }
    });

    await page.goto(`/leagues/${LEAGUE_ID}`, { waitUntil: "domcontentloaded" });

    const reveal = page.getByRole("button", { name: "Reveal winners" });
    await reveal.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await reveal.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(new URL(page.url()).searchParams.get("reveal")).toBe("1");

    // Dismissed and opened again — the second press is the whole question.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get("reveal")).toBeNull();

    await reveal.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await reveal.click();
    await expect(page.getByRole("dialog")).toBeVisible();

    expect(recorded, "the reveal was recorded again").toEqual([]);
  });
});
