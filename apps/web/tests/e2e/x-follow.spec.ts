import { expect, type Page, test } from "@playwright/test";
import {
  devPost,
  dismissOnboarding,
  expectPressable,
  freeLeagueId,
  noSidewaysScroll,
  signInAsAnvil,
} from "./stack";

/**
 * The X follow notice on a free public league's draft, at both widths.
 *
 * The spec answers `GET /leagues/:id/x-follow` itself. Both projects sign in
 * as the same account, and the dev gate keeps one answer per account, so
 * setting it through the dev seam would race the other project. The server
 * side is the Deno suite's `x_follow_test.ts`.
 */

/**
 * The account this spec signs in as. A free public league needs 100 XP
 * (docs/DECISIONS.md, 2026-11-20, row 1), and the dev seam sets XP. So the
 * spec keeps off #1 and #8, whose XP `xp-gate.spec.ts` reads, sets and
 * restores.
 */
const ACCOUNT = 2;
const FREE_LEAGUE_MIN_XP = 100;

type Status =
  | "pass"
  | "x_not_linked"
  | "x_not_following"
  | "x_account_not_eligible"
  | "x_check_unavailable";

/**
 * Answers every `x-follow` read with `status()`, and records each read's
 * `recheck` flag so a test can see that "I followed" asked X again.
 */
async function answerXFollow(
  page: Page,
  status: () => Status,
): Promise<boolean[]> {
  const rechecks: boolean[] = [];
  await page.route(
    (url) => url.pathname.endsWith("/x-follow"),
    async (route) => {
      const request = route.request();
      const cors = {
        "access-control-allow-origin": request.headers().origin ?? "*",
        "access-control-allow-headers":
          request.headers()["access-control-request-headers"] ??
          "authorization, content-type",
        "access-control-allow-methods": "GET, OPTIONS",
      };
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      rechecks.push(new URL(request.url()).searchParams.get("recheck") === "1");
      await route.fulfill({
        headers: cors,
        json: { status: status(), handle: "Leaguedotfun" },
      });
    },
  );
  return rechecks;
}

/**
 * The in-flow spacer is at least as tall as the fixed footer, so the page's
 * last row can scroll clear of it in every gate state.
 */
async function expectSpacerClearsFooter(page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const [spacer, footer] = await Promise.all([
        page.locator('[data-slot="draft-footer-spacer"]').boundingBox(),
        page.locator('[data-slot="draft-footer"]').boundingBox(),
      ]);
      return (spacer?.height ?? 0) - (footer?.height ?? Infinity);
    })
    .toBeGreaterThanOrEqual(0);
}

async function openFreeDraft(page: Page): Promise<void> {
  const id = await freeLeagueId(page);
  await signInAsAnvil(page, new RegExp(`^anvil #${ACCOUNT}\\b`));
  expect(
    await devPost(page, ACCOUNT, "/dev/user/xp", { xp: FREE_LEAGUE_MIN_XP }),
  ).toBe(true);
  await page.goto(`/leagues/${id}/draft`, { waitUntil: "domcontentloaded" });
  await dismissOnboarding(page);
  await expect(
    page.getByRole("searchbox", { name: /search coins/i }),
  ).toBeVisible();
}

test.describe("draft — the X follow notice", () => {
  test("a player who does not follow gets a follow link, and I followed lets them in", async ({
    page,
  }) => {
    // A sign-in, an XP write and a cold draft load come before the recheck.
    // On a loaded host the first project spent 20 s before the recheck left.
    test.slow();
    let status: Status = "x_not_following";
    const rechecks = await answerXFollow(page, () => status);
    await openFreeDraft(page);

    const notice = page.getByTestId("x-follow-notice");
    await expect(notice).toContainText("Follow @Leaguedotfun on X");
    const follow = notice.getByRole("link", { name: "Follow @Leaguedotfun" });
    await expect(follow).toHaveAttribute(
      "href",
      "https://x.com/intent/follow?screen_name=Leaguedotfun",
    );
    await expect(follow).toHaveAttribute("target", "_blank");
    await expectPressable(follow, "the follow link");
    const followed = notice.getByRole("button", { name: "I followed" });
    await expectPressable(followed, "I followed");

    const footer = page.locator('[data-slot="draft-footer"]');
    const cta = footer.getByRole("link", {
      name: "Follow @Leaguedotfun on X to join",
    });
    await expect(cta).toHaveAttribute("target", "_blank");
    await expectPressable(cta, "the footer's follow link");
    await noSidewaysScroll(page);

    expect(rechecks, "the page's first ask is not a recheck").not.toContain(
      true,
    );
    status = "pass";
    await followed.click();
    await expect(notice).toHaveCount(0);
    // "I followed" must ask X again, not reuse the refusal the page showed.
    expect(rechecks.at(-1)).toBe(true);
    await expect(cta).toHaveCount(0);
  });

  test("an ineligible X account sees the rule with no number, and can ask again", async ({
    page,
  }) => {
    let status: Status = "x_account_not_eligible";
    const rechecks = await answerXFollow(page, () => status);
    await openFreeDraft(page);

    // The refusal sits next to the button that answers it.
    const footer = page.locator('[data-slot="draft-footer"]');
    const note = footer.locator('[data-slot="draft-gate-note"]');
    await expect(note).toContainText("active, established X account");
    await expect(note).not.toContainText(/\d/);
    await expect(page.getByTestId("x-follow-notice")).toHaveCount(0);

    const again = footer.getByRole("button", {
      name: "Check my X account again",
    });
    await expectPressable(again, "the footer's check again button");
    await noSidewaysScroll(page);

    // A press that changes nothing still shows a reply.
    await again.click();
    await expect(note).toContainText("Checked at");
    expect(rechecks.at(-1)).toBe(true);
    // The reply makes the bar taller; the page must still scroll clear of it.
    await expectSpacerClearsFooter(page);
    await expectPressable(again, "the button after a press");

    status = "pass";
    await again.click();
    await expect(note).toHaveCount(0);
  });

  test("a check with no answer asks the player to try again", async ({
    page,
  }) => {
    let status: Status = "x_check_unavailable";
    const rechecks = await answerXFollow(page, () => status);
    await openFreeDraft(page);

    const footer = page.locator('[data-slot="draft-footer"]');
    const note = footer.locator('[data-slot="draft-gate-note"]');
    await expect(note).toContainText("Try again in a minute");
    const again = footer.getByRole("button", {
      name: "Check my X account again",
    });
    await expectPressable(again, "the footer's check again button");
    await noSidewaysScroll(page);

    status = "pass";
    await again.click();
    await expect(note).toHaveCount(0);
    expect(rechecks.at(-1)).toBe(true);
  });

  test("a player with no X account is told to connect one", async ({
    page,
  }) => {
    await answerXFollow(page, () => "x_not_linked");
    await openFreeDraft(page);

    const notice = page.getByTestId("x-follow-notice");
    // The local stack signs in without Privy, so it cannot link X; the
    // notice then says where to do it.
    await expect(notice).toContainText(/connect your X account/i);
    await expect(
      page.locator('[data-slot="draft-footer"]').getByRole("button", {
        name: "Connect X to join",
      }),
    ).toBeDisabled();
    await noSidewaysScroll(page);
  });
});

test("keeps a mini app's link request through the sign-in redirect", async ({
  page,
}) => {
  await page.goto("/profile?lf_link=twitter&lf_fid=42");

  await expect(page).toHaveURL(/\/login$/);
  expect(
    await page.evaluate(() =>
      window.sessionStorage.getItem("leaguefun.oauthLinkRequest.v1"),
    ),
  ).toBe('{"provider":"twitter","fid":42}');
  await noSidewaysScroll(page);
});
