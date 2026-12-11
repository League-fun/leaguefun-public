import { readFileSync } from "node:fs";
import type { ChainInfo, ClaimCards } from "@leaguefun/core";
import { expect, type Page, type TestInfo, test } from "@playwright/test";
import {
  API_URL,
  dialogLayer,
  dismissOnboarding,
  expectPressable,
  openLeagues,
  signInAsAnvil,
} from "./stack";

/**
 * Both chains, in a real browser at both widths (DECISIONS 2026-09-23 #14 to
 * #16).
 *
 * The journeys are real. A dedicated anvil account per project creates a
 * custom league on each chain through the create sheet's chain picker, then
 * drafts and joins it: `createLeagueV2` and `applyLeagueV2` on the local EVM
 * chain, the API's transactions signed by the account's Solana keypair on the
 * local validator. The league is private to its creator, so nothing another
 * spec reads moves.
 *
 * The claim list is the named exception: no league settles inside this suite,
 * so it is served here and the test measures the cards only. The money path
 * of a claim is the dual-chain suite's.
 */

interface DevLoginFile {
  accounts: { index: number; address: string; solana?: { address: string } }[];
}

const devLogin = JSON.parse(
  readFileSync(
    new URL("../../../../dev/.state/dev-login.json", import.meta.url),
    "utf8",
  ),
) as DevLoginFile;

/** A journey account per project, so the two widths never share a wallet. */
function accountFor(info: TestInfo, desktop: number, mobile: number) {
  const index = info.project.name === "mobile" ? mobile : desktop;
  const account = devLogin.accounts.find((entry) => entry.index === index);
  if (!account?.solana) {
    throw new Error(`dev-login.json has no Solana keypair for anvil #${index}`);
  }
  return { index, evm: account.address, solana: account.solana.address };
}

async function chains(page: Page): Promise<ChainInfo[]> {
  const response = await page.request.get(`${API_URL}/chains`);
  expect(response.ok(), "GET /chains").toBe(true);
  return (await response.json()) as ChainInfo[];
}

function chainOf(list: ChainInfo[], encoding: "evm" | "solana"): ChainInfo {
  const chain = list.find((entry) => entry.encoding === encoding);
  if (!chain) throw new Error(`the stack runs no ${encoding} chain`);
  return chain;
}

/** Create a custom league on `chain` and return its draft URL. */
async function createLeague(
  page: Page,
  chain: ChainInfo,
  name: string,
): Promise<string> {
  await openLeagues(page);
  await dismissOnboarding(page);
  await page.getByRole("button", { name: "Create League" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("textbox", { name: "League name" }).fill(name);
  const picker = sheet.getByRole("group", { name: "Chain" });
  const pill = picker.getByRole("button", { name: chain.name });
  await pill.scrollIntoViewIfNeeded();
  await expectPressable(pill, chain.name);
  await pill.click();
  await expect(pill).toHaveAttribute("aria-pressed", "true");
  const confirm = sheet.getByRole("button", { name: "Confirm and start" });
  await confirm.scrollIntoViewIfNeeded();
  await confirm.click();

  const done = page.getByRole("dialog", { name: "League created" });
  await expect(done).toBeVisible({ timeout: 150_000 });
  const code = (
    await done.getByRole("status", { name: "Entry code" }).textContent()
  )?.trim();
  const href = await done
    .getByRole("link", { name: "Draft your team" })
    .getAttribute("href");
  expect(code, "the created league's entry code").toMatch(/^[A-Z]{4}\d{2}$/);
  expect(href, "the created league's draft link").toMatch(
    /^\/leagues\/[^/]+\/draft$/,
  );
  return `${href}?code=${code}`;
}

/** Draft with the auto-pick, press Join, and wait for the flow to finish. */
async function joinFromDraft(page: Page, draftUrl: string): Promise<void> {
  await page.goto(draftUrl, { waitUntil: "domcontentloaded" });
  const autoPick = page.getByRole("button", {
    name: "Auto-pick the best performers of the last 24h",
  });
  await expect(autoPick).toBeEnabled({ timeout: 15_000 });
  await autoPick.click();
  const join = page.getByRole("button", { name: /^Join for / });
  await expectPressable(join, "Join for");
  await join.click();
  await expect(page.getByRole("dialog", { name: "You're in!" })).toBeVisible({
    timeout: 180_000,
  });
}

test.describe("both chains — join", () => {
  test("creates and joins a Base Merkle league", async ({ page }, info) => {
    test.setTimeout(300_000);
    const account = accountFor(info, 6, 7);
    await signInAsAnvil(page, new RegExp(`^anvil #${account.index} `));
    const base = chainOf(await chains(page), "evm");
    const url = await createLeague(page, base, `Base ${info.project.name}`);
    await joinFromDraft(page, url);
  });

  test("creates and joins a Solana league", async ({ page }, info) => {
    test.setTimeout(300_000);
    const account = accountFor(info, 4, 5);
    await signInAsAnvil(page, new RegExp(`^anvil #${account.index} `));
    const solana = chainOf(await chains(page), "solana");
    const url = await createLeague(page, solana, `Sol ${info.project.name}`);
    await joinFromDraft(page, url);
  });
});

/** A claim card for each chain, for the signed-in account's two wallets. */
function claimCards(
  list: ChainInfo[],
  wallets: { evm: string; solana: string },
): ClaimCards {
  const base = chainOf(list, "evm");
  const solana = chainOf(list, "solana");
  const hash = `0x${"ab".repeat(32)}`;
  return {
    cards: [
      {
        chain: base.key,
        chain_name: base.name,
        deployment_id: base.deployment_id,
        encoding: "evm",
        wallet: wallets.evm,
        total: "4000000",
        items: [
          {
            league_id: "00000000-0000-4000-8000-00000000c1a1",
            league_name: "Base Cup",
            kind: "prize",
            index: 0,
            amount: "4000000",
            proof: [hash],
            contract_league_id: "999999",
          },
        ],
      },
      {
        chain: solana.key,
        chain_name: solana.name,
        deployment_id: solana.deployment_id,
        encoding: "solana",
        wallet: wallets.solana,
        total: "7000000",
        items: [
          {
            league_id: "00000000-0000-4000-8000-00000000c1a2",
            league_name: "Solana Cup",
            kind: "prize",
            index: 0,
            amount: "7000000",
            proof: [],
            instruction: {
              program: solana.program ?? "",
              accounts: [
                { pubkey: wallets.solana, is_signer: true, is_writable: true },
              ],
              data: "AA==",
            },
          },
        ],
      },
    ],
  };
}

test.describe("both chains — claim", () => {
  test("one card per wallet per chain, each with a pressable claim", async ({
    page,
  }, info) => {
    const account = accountFor(info, 2, 3);
    await signInAsAnvil(page, new RegExp(`^anvil #${account.index} `));
    const list = await chains(page);
    const cards = claimCards(list, {
      evm: account.evm,
      solana: account.solana,
    });
    await page.route("**/users/self/claims", (route) =>
      route.fulfill({ json: cards }),
    );

    await page.goto("/rewards", { waitUntil: "domcontentloaded" });
    for (const card of cards.cards) {
      const section = page
        .locator("section")
        .filter({ hasText: card.chain_name })
        .filter({ has: page.getByRole("button", { name: "Claim all" }) });
      await expect(section).toContainText(card.chain_name);
      const claim = section.getByRole("button", { name: "Claim all" });
      await expectPressable(claim, `Claim all on ${card.chain_name}`);
    }
  });
});

test.describe("both chains — ?chain=", () => {
  test("a page the URL scopes shows that chain only, and keeps the scope", async ({
    page,
  }) => {
    const list = await chains(page);
    const solana = chainOf(list, "solana");

    await openLeagues(page);
    const filter = page.getByRole("group", { name: "Show leagues on" });
    await expect(filter).toBeVisible();
    // The label is the touch target; the checkbox inside it is not.
    for (const chain of list) {
      await expectPressable(
        filter.locator("label").filter({ hasText: chain.name }),
        chain.name,
      );
    }
    await expect(page.getByText("Local League").first()).toBeVisible();

    // A checked chain hides the other one; unchecking every chain shows both.
    const solanaBox = filter.getByRole("checkbox", { name: solana.name });
    await solanaBox.check();
    await expect(page.getByText("Local League")).toHaveCount(0);
    await solanaBox.uncheck();
    await expect(page.getByText("Local League").first()).toBeVisible();

    await page.goto(`/leagues?chain=${encodeURIComponent(solana.key)}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByRole("region", { name: "Upcoming leagues" }),
    ).toBeVisible();
    await expect(filter).toHaveCount(0);
    await expect(page.getByText("Local League")).toHaveCount(0);

    await page.getByRole("link", { name: "Leaderboard" }).first().click();
    await expect(page).toHaveURL(/\/leaderboard\?chain=/);
    expect(new URL(page.url()).searchParams.get("chain")).toBe(solana.key);
  });
});

/**
 * The balance card and the Solana withdraw dialog. Nothing is sent: the
 * dialog refuses an amount above the balance before the API is asked, so the
 * spec reads the account's balances and moves nothing.
 */
test.describe("both chains — balances", () => {
  test("one card shows both wallets, its Withdraw reaches Solana, and Solana's withdraw refuses too much and closes every way", async ({
    page,
  }, info) => {
    const account = accountFor(info, 2, 3);
    await signInAsAnvil(page, new RegExp(`^anvil #${account.index} `));
    await page.goto("/wallet", { waitUntil: "domcontentloaded" });

    for (const name of ["Deposit", "Withdraw"]) {
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toHaveCount(1);
      await button.scrollIntoViewIfNeeded();
      await expectPressable(button, name);
    }
    // The card's button comes before the dialog, whose submit shares the name.
    const withdraw = page
      .getByRole("button", { name: "Withdraw", exact: true })
      .first();

    const open = async () => {
      await withdraw.click();
      const dialog = page.getByRole("dialog", { name: "Withdraw" });
      await expect(dialog).toBeVisible();
      const solana = dialog.getByRole("radio", {
        name: /From your Solana wallet/,
      });
      await solana.check();
      // The hint waits for the balance read, so a hint means a balance.
      await expect(dialog.getByText(/^Available:/)).toBeVisible({
        timeout: 30_000,
      });
      return dialog;
    };

    let dialog = await open();
    const other = devLogin.accounts.find(
      (entry) => entry.index !== account.index && entry.solana,
    );
    await dialog
      .getByRole("textbox", { name: "Destination address" })
      .fill(other?.solana?.address ?? "");
    await dialog.getByRole("textbox", { name: "Amount" }).fill("1000000000");
    const submit = dialog.getByRole("button", { name: "Withdraw" });
    await expectPressable(submit, "Withdraw in the dialog");
    await submit.click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "That is more USDC than this wallet holds.",
    );

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);

    dialog = await open();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    dialog = await open();
    const scrim = dialogLayer(dialog)
      .getByRole("button", { name: "Close" })
      .first();
    const box = await scrim.boundingBox();
    if (box === null) throw new Error("the scrim has no box to click");
    await scrim.click({ position: { x: Math.round(box.width / 2), y: 8 } });
    await expect(dialog).toHaveCount(0);
  });
});
