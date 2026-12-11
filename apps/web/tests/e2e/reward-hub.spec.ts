import { expect, test } from "@playwright/test";
import {
  devPost,
  dismissOnboarding,
  expectPressable,
  freeLeagueId,
  noSidewaysScroll,
  signInAsAnvil,
} from "./stack";

/**
 * The Reward Hub at both widths: a player under 100 XP meets the free
 * league's XP gate, earns the 100 XP with the @Leaguedotfun follow quest, and
 * the free league opens (docs/DECISIONS.md, 2026-11-20, rows 1 and 19).
 *
 * The claim is real: the dev X gate passes every player that no test set
 * otherwise. A claim pays one account once, so each project has its own
 * account. #3 and #5 join only custom leagues with an entry code
 * (`chains.spec.ts`), which no XP gate covers. The XP seam sets their XP to 0
 * first.
 */
const ACCOUNT = { desktop: 3, mobile: 5 } as const;

test("a player under 100 XP earns it with the follow quest and enters a free league", async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const mobile = info.project.name === "mobile";
  const account = mobile ? ACCOUNT.mobile : ACCOUNT.desktop;
  const leagueId = await freeLeagueId(page);

  await signInAsAnvil(page, new RegExp(`^anvil #${account}\\b`));
  expect(await devPost(page, account, "/dev/user/xp", { xp: 0 })).toBe(true);

  // The free league refuses the player for XP, and sends them to the hub.
  await page.goto(`/leagues/${leagueId}/draft`, {
    waitUntil: "domcontentloaded",
  });
  await dismissOnboarding(page);
  await expect(
    page.getByText("You need 100 XP to enter this league.", { exact: false }),
  ).toBeVisible();
  const earn = page.getByRole("link", {
    name: "Earn 100 XP in the Reward Hub",
  });
  await expectPressable(earn, "the Reward Hub link on the XP gate");
  await earn.click();
  await expect(page).toHaveURL(/\/reward-hub$/);

  await expect(page.getByRole("heading", { name: "Reward Hub" })).toBeVisible();
  await expect(page.getByTestId("reward-hub-xp")).toHaveText("0.00");

  const follow = page.getByTestId("quest-x_follow");
  const followed = follow.getByRole("button", { name: "I followed" });
  await expect(
    followed,
    "the follow quest offers no claim. A claim pays once per account, so a stack this spec already ran on has none left: run it on a fresh stack (dev/e2e-web.sh without --dirty)",
  ).toBeVisible();
  const open = follow.getByRole("link", { name: "Open X" });
  await expect(open).toHaveAttribute("href", "https://x.com/Leaguedotfun");
  await expect(open).toHaveAttribute("target", "_blank");
  await expectPressable(open, "Open X");
  await followed.scrollIntoViewIfNeeded();
  await expectPressable(followed, "I followed");
  await noSidewaysScroll(page);

  await followed.click();
  await expect(page.getByText("You got 100 XP.")).toBeVisible();
  await expect(follow.getByText("Completed")).toBeVisible();
  await expect(follow.getByRole("button")).toHaveCount(0);
  await expect(page.getByTestId("reward-hub-xp")).toHaveText("100.00");
  const history = page.locator("section", {
    has: page.getByRole("heading", { name: "XP history" }),
  });
  await expect(history.getByText("Follow League.fun on X")).toBeVisible();
  await expect(history.getByText("+100.00 XP")).toBeVisible();

  if (mobile) {
    await page.setViewportSize({ width: 320, height: 844 });
    await noSidewaysScroll(page);
    const tab = page
      .getByTestId("bottom-tab-bar")
      .getByRole("link", { name: "XP" });
    await expectPressable(tab, "the XP tab");
    await expect(tab).toHaveAttribute("aria-current", "page");
  } else {
    const pill = page
      .locator("header")
      .getByRole("link", { name: "Reward Hub" });
    await expectPressable(pill, "the Reward Hub header pill");
    await expect(pill).toHaveAttribute("aria-current", "page");
  }

  // Back to the league: the claim refetched the eligibility, so the draft
  // opens without a reload.
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Build your team" }),
  ).toBeVisible();
  await expect(
    page.getByText("You need 100 XP to enter this league.", { exact: false }),
  ).toHaveCount(0);
});
