import { expect, type Page, test } from "@playwright/test";
import { openLeagueId } from "./stack";

/**
 * The draft screen's market decorations, in a real browser: the 24h trend
 * lines beside every coin, and the two buttons that build a whole team out of
 * the 24h table.
 *
 * WHY THIS NEEDS A BROWSER. Two things jsdom cannot answer.
 *
 *  - An inline SVG polyline has no layout in jsdom, so `DraftPage.test.tsx`
 *    can prove a sparkline is in the DOM and nothing more. It cannot see the
 *    row it is in overflowing at 320px, which is the failure mode this row has
 *    the least width to spare for (see `DraftCoinRow`'s own width arithmetic).
 *  - Auto-pick's whole input is a 24h price table. The browser reads it from
 *    our API, which reads coin_snapshots, which the boot seeds with 24 hours of
 *    hourly prices for the fixture catalog (`fixtureHistorySnapshots` in
 *    `apps/api/scheduler/dev-coingecko.go`, called by
 *    `dev/entrypoints/marketseed.sh`). The ramp follows a documented per-rank
 *    formula, so "which coin is the best performer" has exactly one right
 *    answer here. Without that seed this file would assert against the actual
 *    market, or against nothing at all.
 *
 * The fixture's poles among its ten real coins: rank 0 is **bitcoin** at
 * +12.5%, the single biggest gainer, and rank 9 is **stellar** at -10%, the
 * single biggest loser. Everything else steps between them, and the synthetic
 * padding sits at a small positive constant strictly inside that range, so
 * neither answer can be displaced however long the catalog grows. The
 * percentages shrink as the stack ages and their ORDER does not, which is the
 * property this file depends on — see that function's own comment.
 */

/**
 * The draft screen of a seeded league, reached by URL.
 *
 * Deliberately NOT through the grid's join CTA: that path's copy and its
 * intermediate dialog are the join flow's business and have changed more than
 * once, while this file's subject is the draft screen itself. A deep link is
 * also the presentation this route has to work in on a phone anyway.
 */
async function openDraft(page: Page): Promise<void> {
  await page.goto(`/leagues/${await openLeagueId(page)}/draft`, {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.getByRole("searchbox", { name: /search coins/i }),
  ).toBeVisible();
}

/** The auto-pick control, by the sentence it says to a screen reader. */
function autoPick(page: Page, which: "best" | "worst") {
  return page.getByRole("button", {
    name: `Auto-pick the ${which} performers of the last 24h`,
  });
}

/** Waits for the market response to land, which is what enables auto-pick. */
async function waitForPrices(page: Page, which: "best" | "worst") {
  const button = autoPick(page, which);
  await expect(
    button,
    "auto-pick never enabled — GET /coins/simple/price answered no 24h change (did dev/entrypoints/marketseed.sh run?)",
  ).toBeEnabled({ timeout: 15_000 });
  return button;
}

test.describe("draft screen — 24h trend and auto-pick", () => {
  test("every priced coin row draws a trend line", async ({ page }) => {
    await openDraft(page);
    await waitForPrices(page, "best");

    const sparklines = page.locator(
      '[data-slot="draft-coin-row"] [data-slot="sparkline"]',
    );
    await expect(sparklines.first()).toBeVisible();
    expect(await sparklines.count()).toBeGreaterThan(4);

    // It is a real mark with real size, not a collapsed 0x0 box — the one
    // thing a DOM-only test cannot tell apart from a working chart.
    const box = await sparklines.first().boundingBox();
    expect(box, "the first sparkline has no box at all").not.toBeNull();
    expect(box?.width ?? 0).toBeGreaterThan(8);
    expect(box?.height ?? 0).toBeGreaterThan(4);
  });

  test("the row still does not scroll sideways at 320px", async ({
    page,
    isMobile,
  }) => {
    // Phone project only: this is a narrow-width rule, and running it in the
    // desktop project would only re-measure the same 320px viewport in a
    // context (no touch, no tab bar) the rule is not about — the same reason
    // `mobile.spec.ts` skips itself off the phone.
    test.skip(!isMobile, "a narrow-width rule belongs to the phone project");

    // The narrowest phone, and the row with the least spare width in the app:
    // avatar + ticker + price + a trend line + three 44px touch targets.
    await page.setViewportSize({ width: 320, height: 844 });
    await openDraft(page);
    await waitForPrices(page, "best");
    await expect(page.locator('[data-slot="sparkline"]').first()).toBeVisible();

    const overflow = await page.evaluate(() => ({
      doc:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      row: Array.from(
        document.querySelectorAll('[data-slot="draft-coin-row"]'),
      ).reduce(
        (worst, row) => Math.max(worst, row.scrollWidth - row.clientWidth),
        0,
      ),
    }));
    expect(
      overflow.doc,
      "the page scrolls sideways at 320px",
    ).toBeLessThanOrEqual(1);
    expect(
      overflow.row,
      "a coin row scrolls sideways at 320px",
    ).toBeLessThanOrEqual(1);
  });

  test("Worst 24h captains the top loser instead", async ({ page }) => {
    await openDraft(page);
    await (await waitForPrices(page, "worst")).click();

    const filled = page.locator('[data-slot="draft-slot-filled"]');
    await expect(filled).toHaveCount(5);
    // stellar (XLM), the fixture's rank 9 at -10%.
    await expect(filled.first()).toHaveAttribute(
      "aria-label",
      /Remove XLM from your captain slot/i,
    );
  });

  test("clicking the other button keeps the team and only sorts", async ({
    page,
  }) => {
    // On a team with a pick the buttons sort the list and keep the team.
    await openDraft(page);
    await (await waitForPrices(page, "best")).click();
    const filled = page.locator('[data-slot="draft-slot-filled"]');
    // Best 24h fills the whole starting five: captain + four starters. The
    // seeded leagues are scheduled and this visitor is not PRO, so the bench
    // stays locked. The captain is the fixture's biggest gainer, bitcoin
    // (+12.5%).
    await expect(filled).toHaveCount(5);
    await expect(filled.first()).toHaveAttribute(
      "aria-label",
      /Remove BTC from your captain slot/i,
    );

    await page
      .getByRole("button", {
        name: "Sort the coins by the worst performers of the last 24h",
      })
      .click();

    await expect(page.getByLabel("Sort coins")).toHaveValue("losers");
    await expect(filled).toHaveCount(5);
    await expect(filled.first()).toHaveAttribute(
      "aria-label",
      /Remove BTC from your captain slot/i,
    );
  });
});
