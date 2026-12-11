import { expect, test } from "@playwright/test";
import { expectPressable, noSidewaysScroll, signInAsAnvil } from "./stack";

/**
 * Every view of the player's wallet shows both League.fun wallets, Base and
 * Solana (docs/DECISIONS.md, 2026-10-14). The local stack runs a Solana
 * validator, so the Solana row reads a real balance here. Content is pinned
 * in vitest; this file measures what only a browser can: the rows fit, and
 * the controls are reachable.
 */

const EVM_SHORT = /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/;
const SOLANA_SHORT = /^[1-9A-HJ-NP-Za-km-z]{4}…[1-9A-HJ-NP-Za-km-z]{4}$/;

test("the header dropdown shows both addresses, each with its logo", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "the account dropdown is hidden below 640px");
  await signInAsAnvil(page);
  // A route change closes the menu, and sign-in can still be redirecting,
  // so open it again until it stays open.
  const menu = page.getByRole("menu", { name: "Account" });
  await expect(async () => {
    if (!(await menu.isVisible())) {
      await page.getByRole("button", { name: "Account menu" }).click();
    }
    await expect(menu.locator('[data-wallet="solana"]')).toBeVisible({
      timeout: 1_000,
    });
  }).toPass({ timeout: 15_000 });

  const base = menu.locator('[data-wallet="base"]');
  const solana = menu.locator('[data-wallet="solana"]');
  await expect(base.getByRole("img", { name: "Base" })).toBeVisible();
  await expect(base.getByText(EVM_SHORT)).toBeVisible();
  await expect(solana.getByRole("img", { name: "Solana" })).toBeVisible();
  await expect(solana.getByText(SOLANA_SHORT)).toBeVisible();
  for (const name of [/^Copy Base address 0x/, /^Copy Solana address /]) {
    await expectPressable(menu.getByRole("menuitem", { name }), String(name));
  }
});

test("the profile lists both wallets, and deposit offers both networks", async ({
  page,
}) => {
  await signInAsAnvil(page);
  await page.goto("/profile", { waitUntil: "domcontentloaded" });

  const solana = page.locator('[data-wallet="solana"]');
  await expect(solana.getByText("Solana", { exact: true })).toBeVisible();
  await expect(solana.getByText(SOLANA_SHORT)).toBeVisible();
  // The balance read reaches the local validator on the chain's own mint.
  await expect(solana.getByText(/^\$\d[\d,]*\.\d{2}$/)).toBeVisible({
    timeout: 30_000,
  });
  await noSidewaysScroll(page);

  const deposit = page.getByRole("button", { name: "Deposit", exact: true });
  await deposit.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await deposit.click();
  const dialog = page.getByRole("dialog", { name: "Deposit" });
  const tiles = dialog.getByRole("group", { name: "Choose a network" });
  // The local stack runs a Solana validator, so the Solana tile is offered.
  const solanaTile = tiles.getByRole("button", { name: "Solana", exact: true });
  await expectPressable(solanaTile, "the Solana network");
  await solanaTile.click();
  await expect(dialog.getByText("USDC on Solana")).toBeVisible();
  await expect(dialog.getByText("USDC mint")).toBeVisible();
  await noSidewaysScroll(page);
  await dialog.getByRole("button", { name: "Back to networks" }).click();

  const baseTile = tiles.getByRole("button", { name: "Base", exact: true });
  await expectPressable(baseTile, "the Base network");
  await baseTile.click();
  // The method list, or the one method it collapses to: both name Base.
  await expect(dialog.getByText(/USDC on Base/).first()).toBeVisible();
  const back = dialog.getByRole("button", { name: "Back to networks" });
  await expectPressable(back, "Back to networks");
  await back.click();
  await expect(tiles).toBeVisible();
});
