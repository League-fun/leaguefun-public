import { expect, type Page, test } from "@playwright/test";
import { openLeagueId } from "./stack";

/**
 * The Up/Down control on the draft screen, in a real browser.
 *
 * WHY THIS NEEDS A BROWSER. The sub-row is a SECOND LINE inside a row that had
 * no spare width to begin with — `DraftCoinRow`'s own header does the 320px
 * arithmetic — and jsdom has no layout, so `DraftPage.test.tsx` can prove the
 * two pills are in the DOM and nothing at all about whether they fit. The
 * direction badge on the team preview has the same problem twice over: it is
 * positioned inside the avatar's box precisely so an `overflow-hidden`
 * ancestor cannot clip it, and clipping is a layout fact.
 *
 * It reuses `draft-autopick.spec.ts`'s way in — a deep link to the first
 * seeded league — for the same reason that file gives: the journey through the
 * grid belongs to the join flow, and a deep link is the presentation this
 * route has to work in on a phone anyway.
 */

async function openDraft(page: Page): Promise<void> {
  await page.goto(`/leagues/${await openLeagueId(page)}/draft`, {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.getByRole("searchbox", { name: /search coins/i }),
  ).toBeVisible();
}

/** The first coin row in the picker, whatever the league's pool happens to be. */
function firstRow(page: Page) {
  return page.locator('[data-slot="draft-coin-row"]').first();
}

/** Makes the first coin the captain and answers with its ticker. */
async function captainTheFirstCoin(page: Page): Promise<string> {
  const row = firstRow(page);
  await expect(row).toBeVisible();
  const captain = row.getByRole("button", { name: /^Captain: / });
  const ticker = ((await captain.getAttribute("aria-label")) ?? "").replace(
    "Captain: ",
    "",
  );
  expect(
    ticker,
    "the first coin row has no ticker on its role button",
  ).not.toBe("");
  await captain.click();
  return ticker;
}

test.describe("draft screen — Up or Down", () => {
  test("the direction sub-row appears with the pick and Down takes the press", async ({
    page,
  }) => {
    await openDraft(page);
    const row = firstRow(page);

    // Nothing is picked yet, so there is no direction to choose.
    await expect(row.getByText("Are you bullish or bearish?")).toHaveCount(0);

    const ticker = await captainTheFirstCoin(page);

    const question = row.getByText("Are you bullish or bearish?");
    await expect(question).toBeVisible();
    await expect(
      row.getByText("You are choosing the asset's direction in your team."),
    ).toBeVisible();

    const up = row.getByRole("button", { name: `Up: ${ticker}` });
    const down = row.getByRole("button", { name: `Down: ${ticker}` });

    // Up is the default: a team always has a direction for every coin on it.
    await expect(up).toHaveAttribute("aria-pressed", "true");
    await expect(down).toHaveAttribute("aria-pressed", "false");

    // Both pills are real touch targets, not decorations squeezed to nothing.
    for (const pill of [up, down]) {
      const box = await pill.boundingBox();
      expect(box, "a direction pill has no box at all").not.toBeNull();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
    }

    await down.click();
    await expect(down).toHaveAttribute("aria-pressed", "true");
    await expect(up).toHaveAttribute("aria-pressed", "false");
  });

  test("the preview captain slot carries the Down badge", async ({ page }) => {
    // The badge lives INSIDE the avatar's own box so an `overflow-hidden`
    // ancestor cannot clip it. jsdom cannot tell a clipped badge from a drawn
    // one; a browser can, which is the whole reason this assertion is here.
    await openDraft(page);
    const ticker = await captainTheFirstCoin(page);
    await firstRow(page)
      .getByRole("button", { name: `Down: ${ticker}` })
      .click();

    const slot = page.locator('[data-slot="draft-slot-filled"]').first();
    await expect(slot).toHaveAttribute(
      "aria-label",
      new RegExp(`Remove ${ticker} from your captain slot — running Down`, "i"),
    );

    const badge = slot.locator('[data-slot="coin-direction"]');
    await expect(badge).toHaveAttribute("data-direction", "down");
    await expect(badge.getByText("Down")).toHaveCount(1);

    // Drawn, and drawn inside the avatar: a badge hanging off the circle is
    // the one that an `overflow-hidden` ancestor eats.
    const badgeBox = await badge.boundingBox();
    const avatarBox = await slot
      .locator('[data-slot="coin-avatar"]')
      .boundingBox();
    expect(badgeBox, "the direction badge has no box at all").not.toBeNull();
    expect(avatarBox).not.toBeNull();
    if (badgeBox && avatarBox) {
      expect(badgeBox.width).toBeGreaterThan(4);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(
        avatarBox.x + avatarBox.width + 1,
      );
      expect(badgeBox.y + badgeBox.height).toBeLessThanOrEqual(
        avatarBox.y + avatarBox.height + 1,
      );
    }
  });

  test("the open sub-row still does not scroll sideways at 320px", async ({
    page,
    isMobile,
  }) => {
    // Phone project only, the same rule (and the same reason) as
    // `draft-autopick.spec.ts`: this is about a narrow width, and re-measuring
    // 320px in the desktop project tests a context the rule is not about.
    test.skip(!isMobile, "a narrow-width rule belongs to the phone project");

    await page.setViewportSize({ width: 320, height: 844 });
    await openDraft(page);
    const ticker = await captainTheFirstCoin(page);
    await firstRow(page)
      .getByRole("button", { name: `Down: ${ticker}` })
      .click();
    await expect(
      firstRow(page).getByText("Are you bullish or bearish?"),
    ).toBeVisible();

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
      "the page scrolls sideways at 320px with the direction row open",
    ).toBeLessThanOrEqual(1);
    expect(
      overflow.row,
      "a coin row scrolls sideways at 320px with the direction row open",
    ).toBeLessThanOrEqual(1);
  });
});
