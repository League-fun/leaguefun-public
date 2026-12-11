import { expect, test } from "@playwright/test";
import { noSidewaysScroll, pressable, reachDepositBlocker } from "./stack";

/**
 * The deposit chooser inside the join sheet, at both widths and at 320px.
 *
 * The chooser and the card form render inside the join sheet, which at
 * ≥768px sits inside the draft's own overlay. So this measures the nesting
 * the glass-ancestor trap lives in, on the screen a player meets when the
 * wallet is short.
 */

test.describe("the deposit chooser in the join sheet", () => {
  // Sign-in, the leagues page and the draft load before the sheet opens; the default 20s covers one.
  test.slow();

  test("offers each method in place, one view at a time", async ({ page }) => {
    await reachDepositBlocker(page);

    // The league fixes the network, so the join has no network step.
    await expect(
      page.getByRole("group", { name: "Choose a network" }),
    ).toHaveCount(0);
    await expect(page.getByText("Deposit on Base")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Back to networks" }),
    ).toHaveCount(0);
    await pressable(page, /^USDC on Base/);
    await pressable(page, "I've deposited");

    (await pressable(page, /^Card/)).click();
    await expect(
      page.getByRole("region", { name: "Buy USDC with card" }),
    ).toBeVisible();
    await pressable(page, "Continue with card");

    (await pressable(page, "Back to deposit options")).click();
    (await pressable(page, /^USDC on Base/)).click();
    await pressable(page, "Copy address");
    await expect(page.getByText(/only supports USDC on/)).toBeVisible();
  });

  test("does not scroll sideways at 320px", async ({ page, isMobile }) => {
    // Below 768px the draft is a page, not an overlay, so shrinking a desktop
    // context remounts it and closes the sheet. The phone project is the one
    // that reaches 320px.
    test.skip(!isMobile, "the phone project measures 320px");
    await reachDepositBlocker(page);
    await page.setViewportSize({ width: 320, height: 844 });
    await noSidewaysScroll(page);
    await pressable(page, /^Card/);
    (await pressable(page, /^USDC on Base/)).click();
    await noSidewaysScroll(page);
    await pressable(page, "Copy address");
    await pressable(page, "I've deposited");
  });
});
