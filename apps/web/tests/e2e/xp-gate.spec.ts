import { formatXp } from "@leaguefun/core";
import { expect, type Frame, type Page, test } from "@playwright/test";
import {
  adminKey,
  createOneOffLeague,
  devPost,
  noSidewaysScroll,
  signInAsAnvil,
} from "./stack";

/**
 * The signed-in player's lifetime XP, read from the app's own /users/self
 * after the reload. A response from the page before it carries the XP of that
 * moment, and the reload can discard its body, so only a response that comes
 * after the reload commits counts.
 */
async function currentXp(page: Page): Promise<number> {
  let committed = false;
  const onNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) committed = true;
  };
  page.on("framenavigated", onNavigated);
  try {
    const self = page.waitForResponse(
      (response) =>
        committed &&
        new URL(response.url()).pathname === "/users/self" &&
        response.ok(),
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    return ((await (await self).json()) as { xp: number }).xp;
  } finally {
    page.off("framenavigated", onNavigated);
  }
}

test("an XP-gated league opens its draft only above the minimum", async ({
  page,
  request,
}, info) => {
  test.setTimeout(90_000);
  const project = info.project.name;
  const account = project === "mobile" ? 8 : 1;

  await signInAsAnvil(page, new RegExp(`^anvil #${account}\\b`));
  const originalXp = await currentXp(page);
  // Above the account's XP, so the first visit is refused whatever earlier
  // suites have paid this account.
  const minXp = Math.floor(originalXp) + 1000;
  const league = await createOneOffLeague(
    request,
    adminKey(),
    `Browser XP ${project} ${Date.now()}`,
    { min_xp: minXp, unlisted: true },
  );

  try {
    await page.goto(`/leagues/${league.id}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByRole("heading", { name: league.name }),
    ).toBeVisible();
    const label = `${minXp.toLocaleString("en-US")}`;
    const displayXp = Math.floor(Math.round(originalXp * 10_000) / 100) / 100;
    const have = formatXp(displayXp);
    await expect(page.getByText(`${label}+ XP`)).toBeVisible();
    await expect(
      page.getByText(
        `You need ${label} XP to enter this league. You have ${have}. Play public leagues to earn XP.`,
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Pick your team" }),
    ).toHaveCount(0);

    if (project === "mobile") {
      await page.setViewportSize({ width: 320, height: 844 });
      await noSidewaysScroll(page);
    }

    await page.goto(`/leagues/${league.id}/draft`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByText(`You need ${label} XP to enter this league.`, {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Build your team" }),
    ).toHaveCount(0);

    expect(await devPost(page, account, "/dev/user/xp", { xp: minXp })).toBe(
      true,
    );
    await page.goto(`/leagues/${league.id}`, {
      waitUntil: "domcontentloaded",
    });
    const pick = page.getByRole("link", { name: "Pick your team" });
    await expect(pick).toBeVisible();
    await pick.click();
    await expect(
      page.getByRole("heading", { name: "Build your team" }),
    ).toBeVisible();
  } finally {
    await devPost(page, account, "/dev/user/xp", { xp: originalXp });
  }
});
