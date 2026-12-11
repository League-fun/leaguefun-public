import { expect, type Page, test } from "@playwright/test";
import { openLeagues, signInAsAnvil } from "./stack";

/**
 * The widths between the two projects, and the pointer.
 *
 * `playwright.config.ts` drives a 1280px desk and a 390px phone. Nothing
 * there sees 640px to 1023px, which is where a window is neither: the
 * header is the desktop one, the nav is the desktop one, and every grid
 * has to pick a column count for a column too narrow for three cards and
 * too wide for one. Each test here sets its own width for that reason.
 *
 * Desktop project only. The mobile project emulates touch, and the hover
 * rule at the end is a pointer rule.
 */
test.describe("between the phone and the desk", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "pointer and tablet rules; the mobile project emulates a phone",
  );

  /** The first section's league cards, as the boxes a reader sees. */
  async function upcomingCardBoxes(page: Page) {
    const cards = page
      .getByRole("region", { name: "Upcoming leagues" })
      .getByRole("listitem");
    await expect(cards.first()).toBeVisible();
    const boxes = [];
    for (const card of await cards.all()) {
      // Each card rises in on its own delay, so a box read mid-animation
      // sits a few pixels lower than its row neighbor.
      await card.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished)),
      );
      const box = await card.boundingBox();
      if (box) boxes.push(box);
    }
    return boxes;
  }

  test("the leagues grid holds two columns from 640px", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 900 });
    await openLeagues(page);
    const boxes = await upcomingCardBoxes(page);
    // The gate stack seeds two enrollable leagues, so the section has two
    // cards. One card in this band stretches to the whole 608px column, and
    // a 240px hero across that width reads as a banner rather than a card.
    expect(
      boxes.length,
      "this suite's stack seeds two enrollable leagues",
    ).toBeGreaterThanOrEqual(2);
    const [first, second] = boxes;
    if (!first || !second) throw new Error("the first two cards are missing");
    expect(
      Math.abs(first.y - second.y),
      "the first two cards share a row",
    ).toBeLessThanOrEqual(1);
    expect(first.width, "a card takes half the column").toBeLessThan(320);
    // The label that lost first when the card narrowed. Truncation leaves
    // an ellipsis in the text; the rendered label must be the whole phrase.
    const label = page
      .locator("[data-league-id]")
      .getByText(/^Starts in /)
      .first();
    await expect(label).toBeVisible();
    const clipped = await label.evaluate(
      (el) => el.scrollWidth > el.clientWidth,
    );
    expect(clipped, '"Starts in" is cut off').toBe(false);
  });

  test("a league card lifts under the pointer and rests with no transform", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await openLeagues(page);
    // The card's shell is the list item's one child. The hero has a cover
    // too, and it does not lift.
    const shell = page
      .locator("#leagues-upcoming [data-league-id] > div")
      .first();
    const translateOf = () =>
      shell.evaluate((el) => getComputedStyle(el).translate);
    const transformOf = () =>
      shell.evaluate((el) => getComputedStyle(el).transform);

    await expect.poll(translateOf).toBe("none");
    await shell.hover();
    await expect.poll(translateOf).toBe("0px -2px");

    // At rest the card carries no transform. A lingering one would make
    // the card the containing block for a `position: fixed` descendant, the
    // hazard `Overlay` and the motion recipes document.
    await page.mouse.move(0, 0);
    await expect.poll(translateOf).toBe("none");
    expect(await transformOf()).toBe("none");
  });

  test("the profile stacks its balance and portfolio cards below 768px", async ({
    page,
  }) => {
    await signInAsAnvil(page);
    await page.setViewportSize({ width: 700, height: 900 });
    await page.goto("/profile", { waitUntil: "domcontentloaded" });
    const balance = page
      .getByText("Your balance")
      .locator("xpath=ancestor::section[1]");
    const portfolio = page
      .getByText("Portfolio summary")
      .locator("xpath=ancestor::section[1]");
    await expect(balance).toBeVisible();
    await expect(portfolio).toBeVisible();
    const balanceBox = await balance.boundingBox();
    const portfolioBox = await portfolio.boundingBox();
    if (!balanceBox || !portfolioBox)
      throw new Error("a profile card is missing");
    // Side by side, the balance card gets ~290px here: "Hide" drops under
    // the figure and Deposit and Withdraw fall onto two rows.
    expect(
      portfolioBox.y,
      "the portfolio card sits below the balance card",
    ).toBeGreaterThanOrEqual(balanceBox.y + balanceBox.height);
    expect(
      Math.abs(balanceBox.width - portfolioBox.width),
      "both cards take the full column",
    ).toBeLessThanOrEqual(1);
  });

  test("the referral steps read as rows below 768px", async ({ page }) => {
    await signInAsAnvil(page);
    await page.setViewportSize({ width: 700, height: 900 });
    await page.goto("/referral", { waitUntil: "domcontentloaded" });
    const steps = [
      page.getByRole("heading", { name: /1\. Share your link/i }),
      page.getByRole("heading", { name: /2\. They join/i }),
      page.getByRole("heading", { name: /3\. \.\.\.You earn fees/i }),
    ];
    const tops: number[] = [];
    for (const step of steps) {
      await expect(step).toBeVisible();
      const box = await step.boundingBox();
      if (!box) throw new Error("a step heading is missing");
      // A billboard centers its title over a ~150px column and wraps it to
      // three lines. A row keeps it on one.
      expect(box.height, "the title fits one line").toBeLessThan(45);
      tops.push(box.y);
    }
    const [one, two, three] = tops;
    if (one === undefined || two === undefined || three === undefined)
      throw new Error("a step heading is missing");
    expect(two, "step 2 sits under step 1").toBeGreaterThan(one);
    expect(three, "step 3 sits under step 2").toBeGreaterThan(two);
  });

  test("the leaderboard table fits the 640px column with no sideways scroll", async ({
    page,
  }) => {
    await signInAsAnvil(page);
    await page.setViewportSize({ width: 640, height: 900 });
    await page.goto("/leaderboard", { waitUntil: "domcontentloaded" });
    const table = page.getByRole("table", { name: "Global leaderboard" });
    await expect(table).toBeVisible();
    // The table's own scroller (DataTable) has nothing to scroll: every
    // column is on screen, so the last two are not off the card's edge.
    const hidden = await table.evaluate((node) => {
      const scroller = node.parentElement;
      return scroller ? scroller.scrollWidth - scroller.clientWidth : -1;
    });
    expect(hidden, "columns hidden past the card's edge").toBeLessThanOrEqual(
      0,
    );
  });

  // Each width is where a header control turns on or grows: the pills at
  // 640px, Invite friends and the larger logo at 1024px, the name at 1280px.
  for (const width of [640, 768, 1024, 1280]) {
    test(`the header's three pills clear the account cluster at ${width}px`, async ({
      page,
    }) => {
      await signInAsAnvil(page);
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/leagues", { waitUntil: "domcontentloaded" });
      const nav = page.locator("header").getByRole("navigation", {
        name: "Main",
      });
      const hub = nav.getByRole("link", { name: "Reward Hub" });
      await expect(hub).toBeVisible();
      await expect(hub).toHaveAttribute("href", "/reward-hub");

      // The right-hand cluster starts with Invite friends from 1024px, and
      // with the bell below that.
      const header = page.locator("header");
      const invite = header.getByRole("link", { name: "Invite friends" });
      const first = (await invite.isVisible())
        ? invite
        : header.getByRole("button", { name: "Notifications" });
      const hubBox = await hub.boundingBox();
      const firstBox = await first.boundingBox();
      if (!hubBox || !firstBox) throw new Error("a header control has no box");
      expect(
        firstBox.x - (hubBox.x + hubBox.width),
        "the last pill runs under the right-hand cluster",
      ).toBeGreaterThanOrEqual(8);
      const clipped = await hub.evaluate(
        (el) => el.scrollWidth > el.clientWidth,
      );
      expect(clipped, '"Reward Hub" is cut off').toBe(false);
    });
  }
});
