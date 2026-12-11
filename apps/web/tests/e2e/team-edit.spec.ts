import type {
  League,
  LeagueLeaderboardEntry,
  SwapTeamRequest,
  TeamParticipation,
} from "@leaguefun/core";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { expectPressable, signInAsAnvil } from "./stack";

/**
 * The in-place team editor on the Team tab, at both widths.
 *
 * Two input paths reach one draft: a mouse drags a coin onto a slot, and a
 * touch user activates a slot and then its target. jsdom has neither a drag
 * event nor a touch, so `TeamEditor.test.tsx` cannot exercise either one. This
 * spec drives both, and it reads the body the editor POSTs, because that
 * payload is what restarts a player's scoring.
 *
 * The team is MOCKED, as `league-sidebar.spec.ts` and `profile.spec.ts` mock
 * theirs, and for the same reason: the gate's stack has no joined team with a
 * bench. `dev/e2e-web.sh` boots with `LF_DEV_SEED_PLAY=0`, which keeps the two
 * seeded leagues empty and joinable, and the play seed drafts no reserves in
 * any case. So the routes below answer the reads this page issues for one
 * league id that no boot mints, plus the swap it sends. The app, its CSS and
 * the browser's layout are real, and they are all this spec measures.
 */

/** An id no boot will ever mint — the route below is the only thing that answers it. */
const LEAGUE_ID = "e2e00000-0000-4000-8000-000000000090";

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

const league: League = {
  chain: "eip155:8453",
  chain_name: "Base",
  deployment_id: "base-deployment",
  id: LEAGUE_ID,
  name: "Swap League '26 - #90",
  entry_code: null,
  enrollment_start: hoursAgo(48),
  enrollment_end: hoursAgo(47),
  start_time: hoursAgo(47),
  // In the future, because core's `editAvailability` disables Edit team the
  // moment a league ends.
  end_time: new Date(Date.now() + 24 * 3_600_000).toISOString(),
  entry_fee: 500,
  prize_pool: "0",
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
};

/** Nobody ranked: the sidebar prints its "—"; the pitch is what is measured. */
const leaderboard: LeagueLeaderboardEntry[] = [];

/**
 * The roster every test starts from. It sets the slot names the tests use:
 * BTC is captain, ETH/XRP/SOL/TRX are starters 1 to 4, and DOGE/ADA/DOT are
 * super subs 1 to 3.
 */
const team: TeamParticipation = {
  league_id: LEAGUE_ID,
  joined_at: hoursAgo(47),
  captain: "bitcoin",
  players: ["ethereum", "ripple", "solana", "tron"],
  reserves: ["dogecoin", "cardano", "polkadot"],
  matches: [],
};

interface TeamFixture {
  /** Every body POSTed to the swap endpoint, in order. */
  readonly swaps: SwapTeamRequest[];
}

/**
 * Answers this league's own reads and its swap, and nothing else. Matched on
 * path rather than origin so it holds whichever host the web container was
 * told the API lives at — which is also why the page's OWN navigation is let
 * through by resource type: `/leagues/:id` is the SPA route as well as the API
 * read, and serving the league JSON as the document shows the browser a wall
 * of JSON at the app's url.
 *
 * The API is a different origin, so the browser preflights the authenticated
 * reads and the swap POST. The OPTIONS is answered here too, with the headers
 * the real API's CORS middleware sends, or the fetch fails before this route's
 * body is ever read.
 */
async function serveJoinedLeague(
  page: Page,
  shorts: string[] = [],
): Promise<TeamFixture> {
  const prefix = `/leagues/${LEAGUE_ID}`;
  const swaps: SwapTeamRequest[] = [];
  let roster: TeamParticipation = { ...team, short_coins: shorts };

  await page.route(
    (url) => url.pathname.startsWith(prefix),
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

      if (path === `${prefix}/teams/me/swap`) {
        const body = request.postDataJSON() as SwapTeamRequest;
        swaps.push(body);
        // `swapTeamMutation` invalidates the whole league subtree on success,
        // so `/teams/me` is read again: answer it with the roster the player
        // just confirmed, or the pitch contradicts the request that moved it.
        roster = {
          ...roster,
          captain: body.captain,
          players: body.players,
          reserves: body.reserves ?? [],
        };
        await route.fulfill({
          status: 200,
          json: { message: "Team updated successfully" },
          headers: cors,
        });
        return;
      }

      // This league is running, so the page asks for the next match too. 204
      // is the API's own answer for "none pending".
      if (path === `${prefix}/next-match`) {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }

      const bodies: Record<string, unknown> = {
        [prefix]: league,
        [`${prefix}/leaderboard`]: leaderboard,
        [`${prefix}/teams/me`]: roster,
      };
      const body = bodies[path];
      if (body === undefined) {
        await route.continue();
        return;
      }
      await route.fulfill({ json: body, headers: cors });
    },
  );

  return { swaps };
}

/**
 * Activate a control the way the project's device does. The mobile project
 * runs with `hasTouch`, where a player taps; `click()` there would drive a
 * mouse the device does not have.
 */
async function activate(target: Locator, isMobile: boolean): Promise<void> {
  if (isMobile) {
    await target.tap();
    return;
  }
  await target.click();
}

/** Sign in, then open the mocked league. It opens on the Team tab. */
async function openTeam(
  page: Page,
  shorts: string[] = [],
): Promise<TeamFixture> {
  // The routes go in first, so no read of this league can reach the stack.
  const fixture = await serveJoinedLeague(page, shorts);
  await signInAsAnvil(page);
  await page.goto(`/leagues/${LEAGUE_ID}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "Edit team" })).toBeEnabled();
  return fixture;
}

/** Enter edit mode and put the pitch where every slot is reachable. */
async function openEditor(page: Page, isMobile: boolean): Promise<void> {
  await activate(page.getByRole("button", { name: "Edit team" }), isMobile);
  await expect(
    page.getByRole("button", { name: "Confirm choice" }),
  ).toBeVisible();
  // The phone's bottom tab bar covers the last rows of the page, and a tap on
  // a covered slot lands on the bar.
  await page
    .locator('[data-slot="team-pitch"]')
    .evaluate((el) => el.scrollIntoView({ block: "center" }));
}

/**
 * The scoring notice, found by the "Heads up:" lead. The nearest div above the
 * lead is the warning box, which carries every sentence of the notice however
 * the sentences are marked up.
 */
function scoringNotice(page: Page): Locator {
  return page.getByText("Heads up:").locator("xpath=ancestor::div[1]");
}

/**
 * Drag events are DISPATCHED here rather than driven through
 * `locator.dragTo`, and that is a deliberate trade with a measured reason.
 *
 * `dragTo` hangs in this container. Playwright intercepts the native drag over
 * CDP and never completes the drop: the trace stops at "performing move and up
 * action" and stays there past a 120-second budget, so the action timeout does
 * not bound it either. It reproduces on `origin/prod` too, so it is neither a
 * regression nor anything the app can fix. A test that never finishes reports
 * nothing and blocks every signoff.
 *
 * WHAT THIS GIVES UP: the browser is no longer the thing that decides the drop
 * is allowed, so a `dragover` that forgot `preventDefault` would not be caught
 * here the way a real drag would catch it. What it keeps is everything the app
 * owns — the slot the drag carries, the legality rule, the swap the editor
 * builds, and the payload it POSTs.
 *
 * It is also a sharper test of one thing than `dragTo` was: the five events go
 * out in ONE tick, so React never commits between `dragstart` and `drop`. That
 * is what `TeamEditor`'s `dragging` ref exists for, and reverting the ref turns
 * this red.
 */
async function dragSlotOnto(page: Page, from: string, to: string) {
  await page.evaluate(
    ([fromLabel, toLabel]) => {
      const src = document.querySelector<HTMLElement>(
        `[aria-label="${fromLabel}"]`,
      );
      const dst = document.querySelector<HTMLElement>(
        `[aria-label="${toLabel}"]`,
      );
      if (!src || !dst)
        throw new Error(`missing slot: ${fromLabel} -> ${toLabel}`);
      // One DataTransfer for the whole gesture, as a real drag has.
      const dataTransfer = new DataTransfer();
      const fire = (el: HTMLElement, type: string) =>
        el.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        );
      fire(src, "dragstart");
      fire(dst, "dragenter");
      fire(dst, "dragover");
      fire(dst, "drop");
      fire(src, "dragend");
    },
    [from, to] as const,
  );
}

test.describe("edit team — the drag path", () => {
  // The mobile project has no mouse and gets no `draggable`; the
  // select-then-select tests below cover that device.
  test.skip(({ isMobile }) => isMobile, "native drag needs a mouse");

  test("a starter dragged onto the captain slot becomes captain", async ({
    page,
    isMobile,
  }) => {
    const { swaps } = await openTeam(page);
    await openEditor(page, isMobile);

    await dragSlotOnto(page, "ETH, starter 1", "BTC, captain");

    // A move is a swap of two slot values, so both active slots change
    // occupant and the backend writes a swap event for each.
    await expect(
      page.getByRole("button", { name: "ETH, captain" }),
    ).toBeVisible();
    await expect(scoringNotice(page)).toContainText(
      "2 slots restart scoring when you confirm.",
    );

    await activate(
      page.getByRole("button", { name: "Confirm choice" }),
      isMobile,
    );

    await expect(page.getByText("Team updated.")).toBeVisible();
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toEqual({
      captain: "ethereum",
      players: ["bitcoin", "ripple", "solana", "tron"],
      reserves: ["dogecoin", "cardano", "polkadot"],
    });
    await expect(page.getByRole("button", { name: "Edit team" })).toBeVisible();
  });
});

test.describe("edit team — the select-then-select path", () => {
  test("a tapped super sub takes a starter's place", async ({
    page,
    isMobile,
  }) => {
    const { swaps } = await openTeam(page);
    await openEditor(page, isMobile);

    // The two things a tap must reach: the control that spends the move, and
    // the bench slot the move starts from. Both are measured rather than
    // clicked, because Playwright scrolls an element into view before a click
    // and would pass on a control the player could never touch.
    await expectPressable(
      page.getByRole("button", { name: "Confirm choice" }),
      "Confirm choice",
    );
    await expectPressable(
      page.getByRole("button", { name: "DOGE, super sub 1" }),
      "DOGE, super sub 1",
    );

    await activate(
      page.getByRole("button", { name: "DOGE, super sub 1" }),
      isMobile,
    );
    await activate(
      page.getByRole("button", { name: "XRP, starter 2" }),
      isMobile,
    );

    // One active slot changes occupant: a reserve slot never scores.
    await expect(scoringNotice(page)).toContainText(
      "1 slot restarts scoring when you confirm.",
    );

    await activate(
      page.getByRole("button", { name: "Confirm choice" }),
      isMobile,
    );

    await expect(page.getByText("Team updated.")).toBeVisible();
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toEqual({
      captain: "bitcoin",
      players: ["ethereum", "dogecoin", "solana", "tron"],
      reserves: ["ripple", "cardano", "polkadot"],
    });
    await expect(page.getByRole("button", { name: "Edit team" })).toBeVisible();
  });

  test("a starter cannot trade places with another starter", async ({
    page,
    isMobile,
  }) => {
    const { swaps } = await openTeam(page);
    await openEditor(page, isMobile);

    await activate(
      page.getByRole("button", { name: "ETH, starter 1" }),
      isMobile,
    );
    await activate(
      page.getByRole("button", { name: "SOL, starter 3" }),
      isMobile,
    );

    // A reorder of two starters has no effect on the game, so the editor
    // refuses it and the draft still equals the team.
    await expect(
      page.getByRole("button", { name: "ETH, starter 1" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "SOL, starter 3" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Confirm choice" }),
    ).toBeDisabled();
    await expect(page.getByText("Heads up:")).toHaveCount(0);
    expect(swaps).toHaveLength(0);
  });

  test("Cancel discards the draft", async ({ page, isMobile }) => {
    const { swaps } = await openTeam(page);
    await openEditor(page, isMobile);

    await activate(
      page.getByRole("button", { name: "ETH, starter 1" }),
      isMobile,
    );
    await activate(
      page.getByRole("button", { name: "BTC, captain" }),
      isMobile,
    );
    await expect(
      page.getByRole("button", { name: "ETH, captain" }),
    ).toBeVisible();

    await activate(page.getByRole("button", { name: "Cancel" }), isMobile);

    await expect(page.getByRole("button", { name: "Edit team" })).toBeVisible();
    // View mode names the captain in the pitch slot that carries the crown's
    // sr-only text.
    await expect(
      page
        .locator('[data-slot="pitch-coin"]')
        .filter({ hasText: "2× Captain" }),
    ).toContainText("BTC");
    expect(swaps).toHaveLength(0);
  });
});

test.describe("edit team — direction", () => {
  test("every slot wears its coin's direction, and a move keeps it on the coin", async ({
    page,
    isMobile,
  }) => {
    // SOL is Down; everything else is Up. A direction belongs to the coin,
    // so the badge must sit on SOL's slot before the move and on the captain
    // slot after it — and the request must carry no direction at all.
    const { swaps } = await openTeam(page, ["solana"]);
    await openEditor(page, isMobile);

    const starterSol = page.getByRole("button", { name: "SOL, starter 3" });
    await expect(starterSol.locator('[data-direction="down"]')).toHaveCount(1);

    await activate(starterSol, isMobile);
    await activate(
      page.getByRole("button", { name: "BTC, captain" }),
      isMobile,
    );

    const captainSol = page.getByRole("button", { name: "SOL, captain" });
    await expect(captainSol).toBeVisible();
    await expect(captainSol.locator('[data-direction="down"]')).toHaveCount(1);

    await activate(
      page.getByRole("button", { name: "Confirm choice" }),
      isMobile,
    );

    await expect(page.getByText("Team updated.")).toBeVisible();
    expect(swaps).toHaveLength(1);
    const body = swaps[0] as SwapTeamRequest;
    expect(body).toEqual({
      captain: "solana",
      players: ["ethereum", "ripple", "bitcoin", "tron"],
      reserves: ["dogecoin", "cardano", "polkadot"],
    });
    expect("short_coins" in body).toBe(false);
  });
});
