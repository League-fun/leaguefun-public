import { expect, type Locator, test } from "@playwright/test";
import { expectPressable, signInAsAnvil, signInAsPro } from "./stack";

/**
 * Real-browser coverage for Profile, Referral and Leaderboard. jsdom (every
 * vitest file for these pages) has no layout, so it cannot catch an off-screen
 * control or a sideways scroll — exactly the class of bug this file exists
 * for, same rationale as join.spec.ts. Content correctness (what number
 * appears where) stays in each page's *.test.tsx; this file only measures what
 * a browser measures.
 */

test.describe("profile — portfolio and balance cards", () => {
  test("Your balance and Portfolio summary are visible, pressable, and don't overlap", async ({
    page,
  }) => {
    await signInAsAnvil(page);
    await page.goto("/profile", { waitUntil: "domcontentloaded" });

    await expect(page.getByText("Your balance")).toBeVisible();
    await expect(page.getByText("Portfolio summary")).toBeVisible();
    await expect(page.getByText("Active teams")).toBeVisible();
    await expect(page.getByText("Unclaimed rewards")).toBeVisible();

    // Every link sits well down a long page — on mobile, below the fold
    // beneath the fixed bottom tab bar, exactly like any other card here.
    // `expectPressable` measures "reachable after the app's own scroll",
    // not "already on screen on load", so scroll each into view first, the
    // same thing a real tap would do.
    // `scrollIntoViewIfNeeded` (block: "nearest") can park an element's edge
    // exactly behind the fixed bottom tab bar, which native scrolling knows
    // nothing about — center it instead, the same distance a real scroll
    // gesture would leave once the user has actually found the control.
    //
    // Deposit and withdraw open their dialog on this page, so reachability
    // is what this measures; `profile.spec.ts` measures the dialogs.
    // The first is Base's card; a Solana card below it carries its own.
    const deposit = page.getByRole("button", { name: "Deposit" }).first();
    await deposit.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expectPressable(deposit, "Deposit");
    await expect(deposit).toBeEnabled();

    const withdraw = page.getByRole("button", {
      name: "Withdraw",
      exact: true,
    });
    await withdraw.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expectPressable(withdraw, "Withdraw");
    await expect(withdraw).toBeEnabled();

    // One label in every state (docs/DECISIONS.md, 2026-09-07): a fresh dev
    // account has nothing to claim, and the button still reads "Claim
    // rewards", points at /rewards and is reachable.
    const rewardsLink = page.getByRole("link", { name: "Claim rewards" });
    await rewardsLink.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const hit = await expectPressable(rewardsLink, "rewards link");
    await expect(rewardsLink).toHaveAttribute("href", "/rewards");

    // The two cards sit side by side on desktop, stacked on mobile — either
    // way their boxes must not overlap (a regression a text-only jsdom
    // assertion could never catch).
    const walletBox = await page
      .getByText("Your balance")
      .locator("xpath=ancestor::section[1]")
      .boundingBox();
    const portfolioBox = await page
      .getByText("Portfolio summary")
      .locator("xpath=ancestor::section[1]")
      .boundingBox();
    expect(walletBox).not.toBeNull();
    expect(portfolioBox).not.toBeNull();
    if (walletBox && portfolioBox) {
      const overlapsX =
        walletBox.x < portfolioBox.x + portfolioBox.width &&
        portfolioBox.x < walletBox.x + walletBox.width;
      const overlapsY =
        walletBox.y < portfolioBox.y + portfolioBox.height &&
        portfolioBox.y < walletBox.y + walletBox.height;
      expect(
        overlapsX && overlapsY,
        `wallet box ${JSON.stringify(walletBox)} overlaps portfolio box ${JSON.stringify(portfolioBox)}`,
      ).toBe(false);
    }
    expect(hit.height).toBeGreaterThan(0);
  });
});

test.describe("referral — the unlock card is the whole gate", () => {
  test("the three steps, the fee-tier popup and Become PRO stay visible and pressable", async ({
    page,
  }) => {
    test.setTimeout(35_000);
    // A freshly registered dev account has no badge, so it lands on the
    // unlock card — production's shape (owner, 2026-09-01): the 3-step
    // explainer, then ONE card, with no locked code/link fields on screen.
    // Account #8 is reserved for these non-PRO assertions. The default account
    // is shared by read-only specs, while the full suite also promotes and
    // transacts with other accounts in parallel.
    await signInAsAnvil(page, /^anvil #8/);
    await page.goto("/referral", { waitUntil: "domcontentloaded" });

    await expect(
      page.getByRole("heading", { name: "Unlock invites with the PRO badge" }),
    ).toBeVisible({ timeout: 15_000 });

    // The 3-step explainer survives the gate — it is what teaches the offer.
    await expect(page.getByText("1. Share your link")).toBeVisible();
    await expect(page.getByText("2. They join...")).toBeVisible();
    await expect(page.getByText("3. ...You earn fees!")).toBeVisible();

    // No dead controls behind the gate.
    await expect(page.getByLabel("Your referral code")).toHaveCount(0);
    await expect(page.getByLabel("Your referral link")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copy" })).toHaveCount(0);

    // On a phone the unlock card sits below the three step cards, so the
    // button is legitimately under the fold of a page that scrolls — bring it
    // into view first and assert pressability there, the same stance the
    // custom-league spec takes on a long form. What must NOT need scrolling
    // is asserted above: the gate's headline and the explainer.
    const becomePro = page.getByRole("button", { name: "Become PRO" });
    await becomePro.scrollIntoViewIfNeeded();
    const hit = await expectPressable(becomePro, "Become PRO");
    expect(hit.height).toBeGreaterThanOrEqual(44);

    // The fee-tier (i) popup on step 3.
    await page.getByRole("button", { name: "Fee tier details" }).click();
    const dialog = page.getByRole("dialog", { name: "Fee tier details" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/invited/).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("no sideways scroll at 320px", async ({ page }) => {
    test.setTimeout(30_000);
    await signInAsAnvil(page, /^anvil #8/);
    await page.goto("/referral", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { name: "Unlock invites with the PRO badge" }),
    ).toBeVisible({ timeout: 15_000 });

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

test.describe("referral — the unlocked invite card on a phone", () => {
  /**
   * A row handing out the width it has left — which a bounding box catches
   * and jsdom cannot see at all. Measured on the pre-fix layout at 320px,
   * the link input was 29.8px wide, showing "http".
   *
   * The card is PRO-gated, so the viewer is SEEDED with the badge
   * (`signInAsPro`) rather than hoped for. It uses its own anvil account:
   * this suite is `fullyParallel` against a shared stack, and several specs
   * depend on the default account NOT being PRO.
   *
   * The other half of that fix — a friend's username measuring 0px beside
   * its figures — is pinned in `referee-row.spec.ts`, which needs no
   * referee to exist on the stack.
   */
  test("the referral link keeps its width at 320px", async ({ page }) => {
    // `signInAsPro` seeds the badge rather than hoping for one: without it
    // this test skipped on every signoff, which is not the test that would
    // have caught the bug. An absent card now FAILS here.
    await signInAsPro(page);
    await page.goto("/referral", { waitUntil: "domcontentloaded" });
    const link = page.getByLabel("Your referral link");
    await expect(
      link,
      "the PRO viewer should see the invite card",
    ).toBeVisible();

    await page.setViewportSize({ width: 320, height: 844 });
    await link.scrollIntoViewIfNeeded();
    const linkBox = await link.boundingBox();
    expect(
      linkBox?.width,
      "the link field has room to show a link",
    ).toBeGreaterThan(180);
  });
});

test.describe("leaderboard — pinned rank and podium stay on screen", () => {
  test("a top-3 podium, when present, is fully on screen", async ({ page }) => {
    // This suite's tests are read-only journeys against a SHARED stack
    // (playwright.config.ts, `fullyParallel`) — registering three fresh
    // accounts here to force a podium would be a write another parallel
    // test could observe. So this checks geometry ONLY if three ranked
    // players already exist (podium content/threshold logic itself is
    // pinned in LeaderboardPage.test.tsx, which can force that fixture);
    // this test's job is the thing jsdom can't check — that a real podium
    // card is actually on screen and pressable, not clipped or covered.
    await signInAsAnvil(page);
    await page.goto("/leaderboard", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { name: "Leaderboard" }),
    ).toBeVisible();

    // "1°", not "1st": the production podium prints a degree mark, and the
    // ordinal belongs to the footer line under the table.
    const first = page.getByText("1°", { exact: true });
    if ((await first.count()) === 0) {
      test.skip(true, "fewer than 3 ranked players on this stack right now");
      return;
    }
    await expectPressable(first, "1st podium card");
    await expectPressable(
      page.getByText("2°", { exact: true }),
      "2nd podium card",
    );
    await expectPressable(
      page.getByText("3°", { exact: true }),
      "3rd podium card",
    );
  });

  test("the five-column table scrolls itself, not the page, at 320px", async ({
    page,
  }) => {
    // The board's columns cannot reflow onto a phone, so DataTable gives the
    // table a min-width AND its own overflow-x box. The failure this guards
    // is the pairing coming apart: a wide table with no scroller pushes the
    // whole document sideways. The page check at the end catches that, and
    // the scroller check says WHERE the scroll is supposed to live, so the
    // fix is not "make the table narrower".
    await signInAsAnvil(page);
    await page.goto("/leaderboard", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { name: "Leaderboard" }),
    ).toBeVisible();
    await page.setViewportSize({ width: 320, height: 844 });

    const table = page.getByRole("table", { name: "Global leaderboard" });
    await expect(table).toBeVisible();
    const scrollerOverflow = await table.evaluate((node) => {
      const scroller = node.parentElement;
      return scroller ? getComputedStyle(scroller).overflowX : "";
    });
    expect(scrollerOverflow).toBe("auto");
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      )
      .toBeLessThanOrEqual(0);
  });
});

test.describe("home — the landing page", () => {
  test("every link is a touch target, and no two hit boxes overlap", async ({
    page,
  }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const links = page.locator("footer").getByRole("link");
    await links.first().scrollIntoViewIfNeeded();

    const boxes = [];
    for (const link of await links.all()) {
      const box = await link.boundingBox();
      if (!box) throw new Error("a footer link is missing");
      expect(
        box.height,
        "a footer link is a touch target",
      ).toBeGreaterThanOrEqual(44);
      boxes.push(box);
    }
    expect(boxes.length).toBeGreaterThanOrEqual(4);
    for (const [index, a] of boxes.entries()) {
      for (const b of boxes.slice(index + 1)) {
        const apart =
          a.x + a.width <= b.x + 0.5 ||
          b.x + b.width <= a.x + 0.5 ||
          a.y + a.height <= b.y + 0.5 ||
          b.y + b.height <= a.y + 0.5;
        expect(apart, "adjacent hit boxes do not overlap").toBe(true);
      }
    }
  });

  // html and body clip overflow-x, so scrollWidth cannot see a clipped
  // control. Each hexagon CTA has a fixed width, so measure its own box
  // against its bar: the header, or the banner that clips it. The signed-in
  // label "Dashboard" is the longer one, so the test checks both labels.
  test("each hexagon CTA fits inside its bar at 320px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const header = page
      .locator("header")
      .getByRole("link", { name: /^(Play now|Dashboard)$/ });
    await expect(header).toBeVisible();
    for (const label of ["Play now", "Dashboard"]) {
      await header.evaluate((link, text) => {
        const span = [...link.querySelectorAll("span")].find((node) =>
          /play now|dashboard/i.test(node.textContent ?? ""),
        );
        if (span) span.textContent = text;
      }, label);
      await expectInsideBar(header, `the ${label} CTA`);
    }
    await expectInsideBar(
      page.getByRole("link", { name: "Create private league" }),
      "the private league CTA",
    );
  });

  // A gated league's card carries up to four badges on its cover. The card
  // clips overflow, so the badge row must wrap inside it.
  test("a gated league card shows every badge inside the card", async ({
    page,
  }) => {
    const hours = (n: number) =>
      new Date(Date.now() + n * 3_600_000).toISOString();
    const gated = {
      id: "e2e-gated",
      name: "Gated Cup",
      entry_code: null,
      enrollment_start: hours(-1),
      enrollment_end: hours(27),
      start_time: hours(27),
      end_time: hours(99),
      entry_fee: 500,
      supported_coins: ["bitcoin"],
      league_type: "scheduled",
      sponsor_amount_usdt: 15000,
      super_subs: null,
      joined: false,
      revealed: false,
      participant_count: 8,
      chain: "eip155:8453",
      chain_name: "Base",
      deployment_id: "e2e",
      prize_pool: "900000000",
      min_xp: 100,
      discord_gate: {
        guild_name: "League.fun",
        role_names: [],
        invite_url: null,
      },
      unlisted: false,
    };
    await page.route(
      (url) =>
        url.pathname === "/leagues" &&
        url.searchParams.get("anonymous") === "1",
      async (route) => {
        const request = route.request();
        if (request.resourceType() === "document") {
          await route.continue();
          return;
        }
        await route.fulfill({
          headers: {
            "access-control-allow-origin": request.headers().origin ?? "*",
          },
          json: {
            coins: { bitcoin: { symbol: "btc", image: "" } },
            leagues: [gated],
          },
        });
      },
    );

    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const card = page
        .locator("#leagues")
        .getByRole("listitem")
        .filter({ hasText: "Gated Cup" });
      await card.scrollIntoViewIfNeeded();
      const cardBox = await card.boundingBox();
      if (!cardBox) throw new Error("the gated card is missing");
      for (const label of ["Sponsored", "100+ XP", "Members of League.fun"]) {
        const badge = await card
          .getByText(label, { exact: true })
          .boundingBox();
        if (!badge) throw new Error(`the ${label} badge is missing`);
        expect(badge.x, `${label} starts in the card`).toBeGreaterThanOrEqual(
          cardBox.x,
        );
        expect(
          badge.x + badge.width,
          `${label} ends in the card at ${width}px`,
        ).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
      }
    }
  });
});

/** Fails when a control spills past its header or its clipping ancestor. */
async function expectInsideBar(control: Locator, what: string): Promise<void> {
  await control.scrollIntoViewIfNeeded();
  const spill = await control.evaluate((node) => {
    const box = node.getBoundingClientRect();
    let bar = node.parentElement;
    while (bar && bar !== document.body) {
      const style = getComputedStyle(bar);
      if (bar.tagName === "HEADER" || /hidden|clip/.test(style.overflowX))
        break;
      bar = bar.parentElement;
    }
    const edge = (bar ?? document.body).getBoundingClientRect();
    return Math.max(edge.left - box.left, box.right - edge.right, 0);
  });
  expect(spill, `${what} stays inside its bar`).toBeLessThanOrEqual(0.5);
}
