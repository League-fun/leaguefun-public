import { expect, type Page, test } from "@playwright/test";
import { toFunctionSelector } from "viem";
import {
  devPost,
  dismissOnboarding,
  joinLink,
  openDraft,
  openLeagues,
  signInAsAnvil,
} from "./stack";

/**
 * Accounts that existed before the one wallet model: where an old prize or
 * referral balance shows, and whether this surface can claim it
 * (docs/plans/2026-10-12-one-wallet-model.md, section 1.7).
 *
 * `POST /dev/user/wallet` sets `users.wallet_address`, the wallet an older
 * build recorded. The Gateway reads are answered here, because a prize needs
 * a settled league. The API suite moves the real money
 * (`referral_test.ts`, "an old balance on the recorded wallet").
 *
 * Each test owns one anvil account that no other spec signs in as (#4, #6,
 * #7), and puts the recorded wallet back at the end.
 */

const BROUGHT_WALLET_KEY = "leaguefun.dev-brought-wallet.v1";
const GET_CLAIMABLE = toFunctionSelector("getClaimable(address)");
const REFERRAL_CLAIMABLE = toFunctionSelector("referralClaimable(address)");
/** No account holds this key, as for a wallet only the mini app can sign. */
const FARCASTER_WALLET = "0x000000000000000000000000000000000000f00d";

/** Answer one Gateway read per address. An address not in `amounts` holds 0. */
async function answerGatewayReads(
  page: Page,
  selector: `0x${string}`,
  amounts: Record<string, bigint>,
): Promise<void> {
  const byAddress = new Map(
    Object.entries(amounts).map(([address, amount]) => [
      address.toLowerCase().slice(2).padStart(64, "0"),
      amount,
    ]),
  );
  await page.route(
    () => true,
    (route) => {
      const request = route.request();
      if (request.method() !== "POST") return route.fallback();
      let body: { id?: number; method?: string; params?: [{ data?: string }] };
      try {
        body = request.postDataJSON();
      } catch {
        return route.fallback();
      }
      const data = body?.params?.[0]?.data;
      if (body?.method !== "eth_call" || !data?.startsWith(selector)) {
        return route.fallback();
      }
      const amount = byAddress.get(data.slice(10).toLowerCase()) ?? 0n;
      return route.fulfill({
        json: {
          jsonrpc: "2.0",
          id: body.id,
          result: `0x${amount.toString(16).padStart(64, "0")}`,
        },
      });
    },
  );
}

async function addressOf(page: Page, index: number): Promise<string> {
  return page.evaluate(
    async ({ modulePath, index }) => {
      const login = (await import(/* @vite-ignore */ modulePath)) as {
        devAccounts: () => { index: number; address: string }[];
      };
      const account = login.devAccounts().find((a) => a.index === index);
      if (!account) throw new Error(`no anvil #${index}`);
      return account.address;
    },
    { modulePath: "/src/host/devLogin.ts", index },
  );
}

/** Sign in as `index` with `recorded` as the account's recorded wallet. */
async function signInWithRecordedWallet(
  page: Page,
  index: number,
  recorded: (page: Page) => Promise<string>,
): Promise<{ restore: () => Promise<void> }> {
  await signInAsAnvil(page, new RegExp(`^anvil #${index}\\b`));
  const wallet = await recorded(page);
  expect(
    await devPost(page, index, "/dev/user/wallet", { wallet_address: wallet }),
  ).toBe(true);
  const own = await addressOf(page, index);
  return {
    restore: async () => {
      await devPost(page, index, "/dev/user/wallet", { wallet_address: own });
    },
  };
}

test.describe("existing players", () => {
  // Sign-in, the dev seam and the claim page are three page loads.
  test.slow();
  // The subject is account data, not layout. Both projects run at once, and
  // one would change the recorded wallet under the other.
  test.skip(({ isMobile }) => isMobile, "the desktop project covers it");

  test("a MetaMask-first account claims its old prize from MetaMask", async ({
    page,
  }) => {
    // The recorded wallet is the brought wallet, linked and connected.
    await page.addInitScript(([key]) => window.localStorage.setItem(key, "5"), [
      BROUGHT_WALLET_KEY,
    ] as const);
    const account = await signInWithRecordedWallet(page, 6, (p) =>
      addressOf(p, 5),
    );
    try {
      const metamask = await addressOf(page, 5);
      await answerGatewayReads(page, GET_CLAIMABLE, {
        [metamask]: 7_000_000n,
      });
      await page.goto("/rewards", { waitUntil: "domcontentloaded" });

      await expect(page.getByText("7.00 USDC")).toBeVisible();
      await expect(
        page.getByText("a linked external wallet on your account", {
          exact: false,
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Claim from this wallet" }),
      ).toBeEnabled();
      await expect(page.getByText(/League\.fun mini app/)).toHaveCount(0);
    } finally {
      await account.restore();
    }
  });

  test("a Farcaster-first account on the web is sent to the mini app for its old prize", async ({
    page,
  }) => {
    const account = await signInWithRecordedWallet(
      page,
      4,
      async () => FARCASTER_WALLET,
    );
    try {
      await answerGatewayReads(page, GET_CLAIMABLE, {
        [FARCASTER_WALLET]: 3_000_000n,
      });
      await page.goto("/rewards", { waitUntil: "domcontentloaded" });

      await expect(page.getByText("3.00 USDC")).toBeVisible();
      await expect(
        page.getByText("the wallet this account joined with in the mini app", {
          exact: false,
        }),
      ).toBeVisible();
      await expect(
        page.getByText("Claim this in the League.fun mini app."),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Claim from this wallet" }),
      ).toHaveCount(0);
    } finally {
      await account.restore();
    }
  });

  test("a referrer sees the old balance and the League.fun wallet balance apart", async ({
    page,
  }) => {
    await page.addInitScript(([key]) => window.localStorage.setItem(key, "3"), [
      BROUGHT_WALLET_KEY,
    ] as const);
    const account = await signInWithRecordedWallet(page, 7, (p) =>
      addressOf(p, 3),
    );
    try {
      expect(await devPost(page, 7, "/dev/user/become_pro")).toBe(true);
      const old = await addressOf(page, 3);
      const leagueFun = await addressOf(page, 7);
      await answerGatewayReads(page, REFERRAL_CLAIMABLE, {
        [old]: 1_500_000n,
        [leagueFun]: 250_000n,
      });
      await page.goto("/referral", { waitUntil: "domcontentloaded" });

      const short = (address: string) =>
        `${address.slice(0, 6)}…${address.slice(-4)}`;
      for (const [address, amount] of [
        [old, "1.50 USDC"],
        [leagueFun, "0.25 USDC"],
      ] as const) {
        const card = page
          .getByText(`Claim from ${short(address)}`, { exact: false })
          .locator("xpath=..");
        await expect(card).toContainText(amount);
        await expect(card.getByRole("button", { name: "Claim" })).toBeEnabled();
      }
    } finally {
      await account.restore();
    }
  });
});

test.describe("a mini app entry pending for the Farcaster wallet", () => {
  // Sign-in, the leagues page and the draft are three page loads.
  test.slow();

  test("stops before any send and says why", async ({ page }) => {
    await signInAsAnvil(page);
    await openLeagues(page);
    await dismissOnboarding(page);
    const href = await joinLink(page).getAttribute("href");
    const leagueId = href?.match(/^\/leagues\/([^/]+)\/draft$/)?.[1];
    expect(leagueId, `the join link's href was ${href}`).toBeTruthy();

    // The backend replays the voucher it issued to the Farcaster wallet.
    await page.route(`**/leagues/${leagueId}/join`, (route) =>
      route.request().method() !== "POST"
        ? route.fallback()
        : route.fulfill({
            json: {
              voucher: {
                caller: FARCASTER_WALLET,
                leagueId: "1",
                functionSelector: "0x00000000",
                nonce: "1",
                deadline: Math.floor(Date.now() / 1000) + 3600,
                expectedValue: "5000000",
                initialPrizepool: "0",
                referrer: "0x0000000000000000000000000000000000000000",
                referralBps: "0",
                digest: `0x${"00".repeat(32)}`,
                signature: `0x${"00".repeat(65)}`,
              },
            },
          }),
    );

    await openDraft(page);
    const autoPick = page.getByRole("button", {
      name: "Auto-pick the best performers of the last 24h",
    });
    await expect(autoPick).toBeEnabled({ timeout: 15_000 });
    await autoPick.click();
    await page.getByRole("button", { name: /^Join for / }).click();

    await expect(
      page.getByText("An earlier entry is still pending"),
    ).toBeVisible();
    await expect(page.getByText(/No entry fee was paid/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(
      0,
    );
  });
});
