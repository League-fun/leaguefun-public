import { expect, test } from "@playwright/test";
import {
  answerUsdcBalances,
  dialogLayer,
  noSidewaysScroll,
  pressable,
  reachDepositBlocker,
} from "./stack";

/**
 * "Pay from your wallet" in the join sheet, at both widths and at 320px.
 *
 * The dev seam `leaguefun.dev-brought-wallet.v1` lists a second anvil account
 * as a connected linked wallet (`devBroughtAccount`). Nothing is signed: the
 * spec stops at the pay button.
 */

const BROUGHT_WALLET_KEY = "leaguefun.dev-brought-wallet.v1";
/** Clear of the default account and of the PRO account (#9). */
const BROUGHT_INDEX = "8";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, index]) => {
      try {
        window.localStorage.setItem(key, index);
      } catch {
        // The tile then stays hidden and the spec fails on it.
      }
    },
    [BROUGHT_WALLET_KEY, BROUGHT_INDEX] as const,
  );
});

test.describe("pay from your wallet in the join sheet", () => {
  // Sign-in, the leagues page and the draft are three page loads before the
  // join sheet opens; the default 20s covers one.
  test.slow();

  test("is the first choice and pays the shortfall in one step", async ({
    page,
  }) => {
    await reachDepositBlocker(page);
    // The blocker read zero for the League.fun wallet. The brought wallet holds 10.
    await answerUsdcBalances(page, 10_000_000n);

    const dialog = page.getByRole("dialog");
    const choices = dialog.getByRole("button", {
      name: /^(Pay from your wallet|USDC on Base|Card)/,
    });
    await expect(choices.first()).toHaveAccessibleName(/^Pay from your wallet/);

    (await pressable(page, /^Pay from your wallet/)).click();
    const panel = page.getByRole("region", { name: "Pay from your wallet" });
    await expect(panel).toBeVisible();
    await expect(panel.getByText(/^0x[0-9a-fA-F]{40}$/)).toBeVisible();
    await expect(panel.getByText("Balance: 10.00 USDC")).toBeVisible();
    await pressable(page, "Pay 5.00 USDC");

    // The outermost dialog's fixed layer covers the viewport: no glass ancestor
    // captured it. On desktop the sheet opens inside the draft overlay.
    const viewport = page.viewportSize();
    if (viewport === null) throw new Error("no viewport");
    const layer = await dialogLayer(dialog.first()).boundingBox();
    expect(
      { width: layer?.width, height: layer?.height, x: layer?.x, y: layer?.y },
      "the dialog's fixed layer must cover the viewport",
    ).toEqual({ width: viewport.width, height: viewport.height, x: 0, y: 0 });

    (await pressable(page, "Back to deposit options")).click();
    await pressable(page, /^USDC on Base/);
    await pressable(page, "I've deposited");
  });

  test("does not scroll sideways at 320px", async ({ page, isMobile }) => {
    test.skip(!isMobile, "the phone project measures 320px");
    await reachDepositBlocker(page);
    await answerUsdcBalances(page, 10_000_000n);
    await page.setViewportSize({ width: 320, height: 844 });
    (await pressable(page, /^Pay from your wallet/)).click();
    await noSidewaysScroll(page);
    await pressable(page, "Pay 5.00 USDC");
  });
});
