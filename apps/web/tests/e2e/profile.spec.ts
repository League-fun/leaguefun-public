import type {
  League,
  LeagueLeaderboardEntry,
  StreakStatus,
} from "@leaguefun/core";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { leagueListBody } from "../../src/test/leagueList";
import { dialogLayer, expectPressable, signInAsAnvil } from "./stack";

/**
 * The profile's badge ladder and past-league card, measured in a browser at
 * both widths. `figma-fidelity.spec.ts` covers the summary panel above them.
 *
 * jsdom cannot see a tile that overlaps its neighbour, a Share button parked
 * under the cover art, or a card that pushes the page sideways at 320px, and
 * those are the failures a rebuilt layout produces. Content is pinned in
 * `StreaksAndBadges.test.tsx` and `PastLeagues.test.tsx`; this file only
 * measures.
 *
 * A finished league is served from here, as `league-sidebar.spec.ts` does and
 * for the same reason: the gate's stack has no played-out league, and playing
 * one out is the API suite's job. `GET /leagues` answers with one completed
 * league the viewer joined; its standings answer under its id. The streak is
 * served too, so the tile geometry does not depend on what the seeded
 * account has earned. Every other request reaches the stack. The standings row carries the viewer's own
 * DID, read off the app's `/users/self` response, so the card has a rank, a
 * prize and a Share button.
 */

/**
 * Ids no boot will ever mint — the routes below are the only thing that
 * answers them. The first is the card the tests read; the rest exist to fill
 * a pager.
 */
const ID_PREFIX = "e2e00000-0000-4000-8000-00000000";
const LEAGUE_ID = `${ID_PREFIX}0087`;

function finishedLeagues(count: number): League[] {
  return Array.from({ length: count }, (_, index) =>
    index === 0
      ? league
      : {
          ...league,
          id: `${ID_PREFIX}${String(100 + index).padStart(4, "0")}`,
          name: `Degen Summer '26 - #${100 + index}`,
          end_time: hoursAgo(1 + index),
        },
  );
}

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

const league: League = {
  chain: "eip155:8453",
  chain_name: "Base",
  deployment_id: "base-deployment",
  id: LEAGUE_ID,
  name: "Degen Summer '26 - #87",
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
  participant_count: 20,
  prize_pool: "0",
};

/** No wave yet, so every tile reads "Still grinding" whatever the seed did. */
const noStreak: StreakStatus = {
  current_streak: 0,
  earned_badges: [],
  claimed_badge: null,
  claimed_at: null,
};

function standingsFor(did: string): LeagueLeaderboardEntry[] {
  return [
    {
      id: did,
      username: "anvil",
      x_handle: null,
      pfp_index: 1,
      captain: "bitcoin",
      players: ["ethereum", "solana", "dogecoin", "cardano"],
      lp: 42.5,
      rank: 2,
      expected_payout_usdt: "12500000",
      expected_payout_usdt_decimal: "12.50",
      claimed_badge: null,
    },
  ];
}

/**
 * The viewer's DID, off the app's own `/users/self` read. Registered before
 * sign-in, because the first such read happens on the page sign-in lands on.
 *
 * A route that fetches and re-serves the real answer, not `waitForResponse`:
 * the body of a response is read here BEFORE the browser gets it. Read after
 * the fact, it is gone as soon as the page navigates on, which the sign-in
 * redirect does within the same second.
 */
async function captureDid(page: Page): Promise<() => Promise<string>> {
  let resolve: (did: string) => void = () => {};
  const did = new Promise<string>((done) => {
    resolve = done;
  });
  const isSelf = (url: URL) => url.pathname === "/users/self";
  await page.route(isSelf, async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    if (response.ok()) {
      const body = (await response.json()) as { privy_user_id: string };
      resolve(body.privy_user_id);
      await route.fulfill({ response, json: body });
      // One read is the job. Every later `/users/self` goes straight to the
      // stack on the page's own credentials. After the fulfil: unrouting
      // first marks this route as handled and the fulfil throws.
      await page.unroute(isSelf);
      return;
    }
    await route.fulfill({ response });
  });
  // Bounded, and named: a non-OK first read (a 401 before the token, a 404
  // for a fresh account) would otherwise park every standings route on this
  // promise and fail the test on an unrelated assertion 30s later. Each call
  // gets its own budget, so the clock measures the wait it bounds.
  return () =>
    Promise.race([
      did,
      new Promise<string>((_, reject) =>
        setTimeout(
          () => reject(new Error("never saw a successful GET /users/self")),
          10_000,
        ),
      ),
    ]);
}

/**
 * Serves the finished league. Matched on path, not origin, so it holds
 * whichever host the API lives at; the SPA's own `/leagues` document
 * navigation is let through by resource type, or the browser would show the
 * list JSON at the app's url. The API is another origin, so the browser
 * preflights the authenticated GETs: OPTIONS is answered with the headers the
 * real CORS middleware sends.
 */
async function serveFinishedLeagues(
  page: Page,
  did: () => Promise<string>,
  count: number,
) {
  const prefix = `/leagues/${ID_PREFIX}`;
  await page.route(
    (url) =>
      url.pathname === "/leagues" ||
      url.pathname === "/users/self/streak" ||
      url.pathname.startsWith(prefix),
    async (route) => {
      const request = route.request();
      if (request.resourceType() === "document") {
        await route.continue();
        return;
      }
      const path = new URL(request.url()).pathname;
      const body =
        path === "/leagues"
          ? leagueListBody(finishedLeagues(count))
          : path === "/users/self/streak"
            ? noStreak
            : path.endsWith("/leaderboard")
              ? // Called here, not at registration: `captureDid`'s 10s bound
                // starts with the call, and sign-in happens between the two.
                standingsFor(await did())
              : undefined;
      if (body === undefined) {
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
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      await route.fulfill({ json: body, headers: cors });
    },
  );
}

async function openProfile(page: Page, count = 1): Promise<void> {
  const did = await captureDid(page);
  // Routes go in BEFORE sign-in. Its landing page fetches `/leagues` and
  // caches it for 30s, so a route registered after that fetch serves nothing
  // and the profile reads the real, empty history from the cache.
  await serveFinishedLeagues(page, did, count);
  await signInAsAnvil(page);
  await page.goto("/profile", { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("heading", { name: "Streaks and badges" }),
  ).toBeVisible();
}

/** Two boxes overlap when they share both an x-range and a y-range. */
function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

/**
 * What the browser would really hand a click, at every point of the card,
 * from wherever the page is scrolled right now.
 *
 * Keys are card-RELATIVE points, so two sweeps taken at different scroll
 * positions describe one grid and merge.
 *
 * Two resolutions, because a sweep can only see a dead zone wider than its
 * own step. The coarse pass walks the whole face at 20x14px. The dense pass
 * walks 2px over each control's box plus a 12px margin — which is where the
 * next dead ring will be, since draft 1 of this change wrapped Share in a
 * `pointer-events-auto` div whose padding answered no click.
 *
 * A point the app bar or the tab bar covers, or one off the viewport, is
 * recorded as `unavailable` rather than dropped: the caller sweeps again
 * with the card's foot clear and must be left with none.
 */
async function sweepCard(
  card: Locator,
  leagueHref: string,
): Promise<Record<string, string>> {
  return await card.evaluate((el, href) => {
    const box = el.getBoundingClientRect();
    const radius =
      Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    const clamp = (v: number, lo: number, hi: number) =>
      v < lo ? lo : v > hi ? hi : v;
    // The outer 2px of a rounded corner is the card's edge, not its face:
    // the card's own border sits there and the stretched layer is inset
    // behind it.
    const onFace = (px: number, py: number) => {
      if (px < box.x || px > box.right || py < box.y || py > box.bottom) {
        return false;
      }
      const cx = clamp(px, box.x + radius, box.right - radius);
      const cy = clamp(py, box.y + radius, box.bottom - radius);
      return Math.hypot(px - cx, py - cy) <= radius - 2;
    };
    // Identity by TARGET and by kind, never by wording: a control that gains
    // a word must not fail this test with a diff about copy.
    const owner = (px: number, py: number) => {
      const at = document.elementFromPoint(px, py);
      if (at === null || !el.contains(at)) return "unavailable";
      const hit = at.closest("a, button");
      if (hit === null) return "dead";
      if (hit instanceof HTMLAnchorElement) {
        return hit.getAttribute("href") === href
          ? "the league"
          : `another link: ${hit.getAttribute("href")}`;
      }
      return "a control";
    };
    const seen: Record<string, string> = {};
    const sample = (px: number, py: number) => {
      if (!onFace(px, py)) return;
      const key = `${Math.round(px - box.x)},${Math.round(py - box.y)}`;
      if (seen[key] === undefined || seen[key] === "unavailable") {
        seen[key] = owner(px, py);
      }
    };
    for (let px = box.x + 2; px < box.right - 2; px += 20) {
      for (let py = box.y + 2; py < box.bottom - 2; py += 14) sample(px, py);
    }
    for (const control of el.querySelectorAll("button")) {
      const b = control.getBoundingClientRect();
      for (let px = b.x - 12; px <= b.right + 12; px += 2) {
        for (let py = b.y - 12; py <= b.bottom + 12; py += 2) sample(px, py);
      }
    }
    return seen;
  }, leagueHref);
}

test.describe("profile — streaks and badges", () => {
  test("the four tiles sit apart, and both actions are thumb-sized", async ({
    page,
  }) => {
    await openProfile(page);

    // Every tile names its tier; the fresh dev account has earned none, so
    // every footer reads "Still grinding".
    const grinding = page.getByText("Still grinding");
    await expect(grinding).toHaveCount(4);

    // All four boxes from one scroll position: `boundingBox` is
    // viewport-relative, so boxes read across scrolls cannot be compared.
    const boxes = [];
    for (const tile of await grinding.all()) {
      const box = await tile
        .locator("xpath=ancestor::div[contains(@class,'rounded-lg')][1]")
        .boundingBox();
      expect(box).not.toBeNull();
      if (box) boxes.push(box);
    }
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i];
        const b = boxes[j];
        if (!a || !b) continue;
        expect(overlaps(a, b), `tile ${i} overlaps tile ${j}`).toBe(false);
      }
    }

    for (const name of ["Become a PRO now", "More info"]) {
      // The first is Base's card; a Solana card below it has its own Deposit.
      const button = page.getByRole("button", { name }).first();
      await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const hit = await expectPressable(button, name);
      expect(hit.height, `${name} is a touch target`).toBeGreaterThanOrEqual(
        44,
      );
    }

    // "More info" opens the explainer as a dialog over the page, not inside
    // a glass tile.
    await page.getByRole("button", { name: "More info" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});

test.describe("profile — past leagues", () => {
  test("the card carries its figures, its rank and a pressable Share", async ({
    page,
  }) => {
    await openProfile(page);

    const name = page.getByRole("link", { name: league.name });
    await name.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(name).toBeVisible();
    const card = name.locator("xpath=ancestor::article[1]");

    await expect(card.getByText("20 Players")).toBeVisible();
    await expect(card.getByText("#2", { exact: true })).toBeVisible();
    await expect(card.getByText("League points earned")).toBeVisible();
    await expect(card.getByText("+42.50 LP")).toBeVisible();
    await expect(card.getByText("Total prize")).toBeVisible();
    await expect(card.getByText("$12.50")).toBeVisible();

    const share = card.getByRole("button", { name: /^Share / });
    await share.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const hit = await expectPressable(share, "Share");
    expect(hit.height, "Share is a touch target").toBeGreaterThanOrEqual(44);

    // The dialog covers the page: the rule every dialog in the app keeps.
    await share.click();
    const dialog = page.getByRole("dialog", { name: "Share your results" });
    await expect(dialog).toBeVisible();
    await expectPressable(
      dialog.getByRole("button", { name: "Save image" }),
      "Save image",
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // The figures sit inside the card, not spilling past its edge.
    const cardBox = await card.boundingBox();
    const prizeBox = await card.getByText("$12.50").boundingBox();
    expect(cardBox).not.toBeNull();
    expect(prizeBox).not.toBeNull();
    if (cardBox && prizeBox) {
      expect(prizeBox.x + prizeBox.width).toBeLessThanOrEqual(
        cardBox.x + cardBox.width + 1,
      );
    }
  });

  test("every point on the card opens the league, except its controls", async ({
    page,
  }) => {
    await openProfile(page);

    const name = page.getByRole("link", { name: league.name });
    const card = name.locator("xpath=ancestor::article[1]");
    await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(card.getByText("+42.50 LP")).toBeVisible();

    // The glass panel is the hard part: its `backdrop-filter` makes it a
    // stacking context, so nothing inside it can be lifted over the link's
    // stretched layer by z-index — a click there has to fall THROUGH the
    // panel to the link.
    const href = `/leagues/${LEAGUE_ID}`;
    const swept = await sweepCard(card, href);

    // Again with the card's foot at mid-screen. On a phone the card is
    // taller than the band between the app bar and the tab bar, and the
    // foot is where a thumb lands — so one sweep cannot be the whole test.
    await card.evaluate((el) =>
      window.scrollBy(
        0,
        el.getBoundingClientRect().bottom - window.innerHeight / 2,
      ),
    );
    for (const [point, owner] of Object.entries(await sweepCard(card, href))) {
      if (swept[point] === undefined || swept[point] === "unavailable") {
        swept[point] = owner;
      }
    }

    const pointsAnswering = (want: string) =>
      Object.entries(swept)
        .filter(([, owner]) => owner === want)
        .map(([point]) => point);
    // A point no sweep could reach is a hole in this test, not a pass.
    expect(pointsAnswering("unavailable"), "points left unmeasured").toEqual(
      [],
    );
    expect(pointsAnswering("dead"), "points that answer no click").toEqual([]);
    // Two answers on the whole face, and no third.
    expect([...new Set(Object.values(swept))].sort()).toEqual([
      "a control",
      "the league",
    ]);

    // And a real click on the plainest spot of all — a figure label, which
    // is nobody's control — lands on the league.
    const label = await card.getByText("League points earned").boundingBox();
    expect(label).not.toBeNull();
    if (!label) throw new Error("no figure label");
    // The mouse, not `click()`: Playwright's actionability check refuses an
    // element that does not receive its own clicks, which is the whole point
    // of this one. The browser routes the event to whatever is really there.
    await page.mouse.click(
      label.x + label.width / 2,
      label.y + label.height / 2,
    );

    await page.waitForURL(`**/leagues/${LEAGUE_ID}`);
  });

  test("no sideways scroll at 320px, with a full pager on screen", async ({
    page,
  }) => {
    // Twenty-six finished leagues: six pages, so the pager draws its first
    // three numbers, a gap and the last — seven 44px controls in a 296px
    // column, which only fit because the row wraps.
    await openProfile(page, 26);
    await expect(page.getByRole("link", { name: league.name })).toBeVisible();
    await expect(
      page.getByRole("navigation", { name: "Past leagues pages" }),
    ).toBeVisible();

    await page.setViewportSize({ width: 320, height: 844 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      )
      .toBeLessThanOrEqual(0);
  });
});

/**
 * The two money dialogs open on the profile itself, inside the balance
 * `Card` — a glass surface, so `backdrop-filter` makes it the containing
 * block for a `fixed inset-0` layer unless `dialogPortal` lifts it out. That
 * is the JoinConfirmModal failure exactly, and only a browser can see it.
 */
test.describe("profile — the money dialogs open in place", () => {
  for (const name of ["Deposit", "Withdraw"] as const) {
    test(`${name} opens over the profile, covering the viewport`, async ({
      page,
    }) => {
      await signInAsAnvil(page);
      await page.goto("/profile", { waitUntil: "domcontentloaded" });

      const button = page.getByRole("button", { name, exact: true });
      await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await expectPressable(button, name);
      await button.click();

      const dialog = page.getByRole("dialog", { name });
      await expect(dialog).toBeVisible();
      // The player never left the profile — the point of the change.
      expect(new URL(page.url()).pathname).toBe("/profile");

      const viewport = page.viewportSize();
      if (viewport === null) throw new Error("no viewport");
      const layer = await dialogLayer(dialog).boundingBox();
      expect(layer, `the ${name} dialog's fixed layer`).not.toBeNull();
      expect(
        {
          width: layer?.width,
          height: layer?.height,
          x: layer?.x,
          y: layer?.y,
        },
        "the layer must cover the viewport, not the balance card",
      ).toEqual({ width: viewport.width, height: viewport.height, x: 0, y: 0 });

      // Nothing clipped away above or below — a card's `overflow: hidden` cut
      // "Pay and Confirm" off exactly this way.
      const panel = await dialog.boundingBox();
      expect(panel).not.toBeNull();
      expect(panel?.y ?? -1).toBeGreaterThanOrEqual(0);
      expect((panel?.y ?? 0) + (panel?.height ?? 0)).toBeLessThanOrEqual(
        viewport.height,
      );
    });
  }
});
