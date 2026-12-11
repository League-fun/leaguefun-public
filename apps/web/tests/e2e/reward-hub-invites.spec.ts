import { expect, test } from "@playwright/test";
import {
  dismissOnboarding,
  expectPressable,
  noSidewaysScroll,
  signInAsAnvil,
} from "./stack";

/**
 * The invite list and the repost quest at both widths (docs/DECISIONS.md,
 * 2026-11-21). The spec answers the Reward Hub read and the repost claim
 * itself, so it pays nothing and needs no post from X. The 1280 and 390
 * projects share no state through these answers.
 */
const ACCOUNT = { desktop: 3, mobile: 5 } as const;
const POST = "https://x.com/Leaguedotfun/status/1891234567890123456";

function hub() {
  return {
    xp: 140,
    gate_xp: 100,
    banned: false,
    bar: { completed: 2, per: 5, xp_per: 50, next_at: 5 },
    quests: [
      {
        id: "repost",
        kind: "repost",
        title: "Repost the latest League.fun post",
        description:
          "Open the latest League.fun post on X and repost it. Each new post is a new quest.",
        url: POST,
        xp: 25,
        state: "claimable",
        level: 0,
        progress: 1,
        target: 1,
        post_id: "1891234567890123456",
      },
    ],
    invite: {
      code: "QW34ER",
      inviter_xp: 100,
      friend_xp: 25,
      friends: [
        // A long name must not push the status off a 320px screen.
        {
          username: "a_very_long_username_for_a_friend",
          joined_at: "2026-11-20T10:00:00Z",
          status: "rewarded",
        },
        {
          username: "gino",
          joined_at: "2026-11-19T10:00:00Z",
          status: "in_review",
        },
        {
          username: "lia",
          joined_at: "2026-11-18T10:00:00Z",
          status: "played",
        },
        {
          username: "ugo",
          joined_at: "2026-11-17T10:00:00Z",
          status: "joined",
        },
      ],
      friends_count: 4,
    },
  };
}

test("the invite list and the repost quest: open the post, then claim", async ({
  page,
  context,
}, info) => {
  const mobile = info.project.name === "mobile";
  await signInAsAnvil(
    page,
    new RegExp(`^anvil #${mobile ? ACCOUNT.mobile : ACCOUNT.desktop}\\b`),
  );

  let claimBody: unknown = null;
  await page.route("**/users/self/reward-hub", (route) =>
    route.fulfill({ json: hub() }),
  );
  await page.route("**/users/self/quests/repost/claim", (route) => {
    claimBody = route.request().postDataJSON();
    return route.fulfill({ json: { quest_id: "repost", xp: 25 } });
  });
  // The post opens in a second tab. It must not reach x.com from the suite.
  await context.route("https://x.com/**", (route) =>
    route.fulfill({ status: 200, body: "" }),
  );

  await page.goto("/reward-hub", { waitUntil: "domcontentloaded" });
  await dismissOnboarding(page);
  await expect(page.getByRole("heading", { name: "Reward Hub" })).toBeVisible();

  const invite = page.getByTestId("reward-hub-invite");
  await expect(invite.getByLabel("Your invite code")).toHaveValue("QW34ER");
  await expect(invite.getByText(/You get \+100 XP/)).toBeVisible();
  const friends = invite.getByRole("list", { name: "Invited friends" });
  for (const label of ["Rewarded", "In review", "Played", "Joined"]) {
    await expect(friends.getByText(label, { exact: true })).toBeVisible();
  }
  for (const name of ["Copy code", "Share link"]) {
    const control = invite.getByRole("button", { name });
    await control.scrollIntoViewIfNeeded();
    await expectPressable(control, name);
  }

  const repost = page.getByTestId("quest-repost");
  await repost.scrollIntoViewIfNeeded();
  const claim = repost.getByRole("button", { name: "Claim" });
  await expect(claim).toBeDisabled();
  const open = repost.getByRole("link", { name: "Open post" });
  await expect(open).toHaveAttribute("href", POST);
  await expect(open).toHaveAttribute("target", "_blank");
  await expectPressable(open, "Open post");
  await noSidewaysScroll(page);

  const popup = context.waitForEvent("page");
  await open.click();
  await (await popup).close();
  await expect(claim).toBeEnabled();
  await expectPressable(claim, "Claim");
  await claim.click();
  await expect(page.getByText("You got 25 XP.")).toBeVisible();
  expect(claimBody).toEqual({ post_id: "1891234567890123456" });

  if (mobile) {
    await page.setViewportSize({ width: 320, height: 844 });
    await noSidewaysScroll(page);
    const badge = await friends
      .getByText("Rewarded", { exact: true })
      .boundingBox();
    expect(badge, "the Rewarded badge has no box").not.toBeNull();
    expect((badge?.x ?? 0) + (badge?.width ?? 0)).toBeLessThanOrEqual(320);
  }
});
