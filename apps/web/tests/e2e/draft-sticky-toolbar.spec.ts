import { expect, type Page, test } from "@playwright/test";
import { openDraft, openLeagueId } from "./stack";

/**
 * The draft toolbar stays reachable while the coin list scrolls — in BOTH
 * presentations of the draft screen.
 *
 * WHY THIS NEEDS A BROWSER. `position: sticky` has no behaviour in jsdom, so a
 * unit test can assert the class strings and nothing else. It cannot see the
 * two things that can go wrong here:
 *
 *  - whether the bar is still on screen after a scroll at all, and
 *  - whether it stops in the right PLACE. Offsetting it by the routed app
 *    header's 85px is correct on a routed page and wrong inside the desktop
 *    Overlay, whose scrollport starts below its own close-button row. That
 *    leaves a visible gap at tablet widths — the overlay is active from 768px
 *    while the sticky only switches off at `lg` (1024px).
 *
 * Both cases are driven at 820px, inside that band.
 */

/** The search box's distance from the top of the viewport. */
async function searchBoxTop(page: Page): Promise<number> {
  const box = await page
    .getByRole("searchbox", { name: /search coins/i })
    .boundingBox();
  expect(box, "the search box is not laid out at all").not.toBeNull();
  return (box as { y: number }).y;
}

test.describe("the draft toolbar stays in reach", () => {
  test.use({ viewport: { width: 820, height: 720 } });

  test("stays on screen when the routed draft page scrolls", async ({
    page,
  }) => {
    await page.goto(`/leagues/${await openLeagueId(page)}/draft`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByRole("searchbox", { name: /search coins/i }),
    ).toBeVisible();

    await page.mouse.wheel(0, 1200);
    await page.waitForTimeout(150);

    // Still visible, and pinned rather than carried away by the scroll.
    await expect(
      page.getByRole("searchbox", { name: /search coins/i }),
    ).toBeVisible();

    // And it clears the fixed app header rather than hiding behind it: the
    // header owns the top 85px of a routed page.
    expect(await searchBoxTop(page)).toBeGreaterThanOrEqual(85);
  });

  test("pins to the dialog's own top when opened over the grid", async ({
    page,
  }) => {
    // The overlay presentation: reached from the grid, not by deep link.
    // A card with no XP gate, not the first link: the hero can promote the
    // free league, whose draft shows the gate to an account with no XP.
    await page.goto("/leagues", { waitUntil: "domcontentloaded" });
    await openDraft(page);

    const searchbox = page.getByRole("searchbox", { name: /search coins/i });

    const dialog = page.getByRole("dialog");
    // Visibility arrives before the overlay's entrance animation has finished.
    // Measuring its starting transform makes the later, settled search-box
    // position look hundreds of pixels away from the dialog that contains it.
    await dialog.evaluate(async (node) => {
      await Promise.all(
        node
          .getAnimations()
          .map((animation) => animation.finished.catch(() => undefined)),
      );
    });
    const dialogBox = await dialog.boundingBox();
    expect(
      dialogBox,
      "no dialog — this is the routed presentation",
    ).not.toBeNull();

    // The wheel has to land INSIDE the dialog: this presentation scrolls its
    // own panel, not the document, and Playwright's wheel goes wherever the
    // pointer happens to be (the top-left corner by default, outside it).
    const box = dialogBox as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 1200);
    await page.waitForTimeout(150);

    await expect(searchbox).toBeVisible();

    // Offset by the app header's 85px, the bar would stop ~85px below the
    // dialog's own top edge instead of at it. Allow the panel's own chrome
    // (the close-button row) but not a header's worth of empty space.
    const gap = (await searchBoxTop(page)) - (dialogBox as { y: number }).y;
    expect(
      gap,
      "the toolbar is pinned far below the dialog's top — it is using the routed page's header offset",
    ).toBeLessThan(85);
  });
});
