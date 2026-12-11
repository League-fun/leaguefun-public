import { type APIRequestContext, expect, test } from "@playwright/test";
import {
  adminKey,
  checked,
  createOneOffLeague,
  devPost,
  dismissOnboarding,
  noSidewaysScroll,
  openLeagues,
  signInAsAnvil,
} from "./stack";

const GUILD_ID = "12345678901234567";
const ROLE_ID = "22345678901234567";
const CHANNEL_ID = "32345678901234567";
const BOT_ID = "92345678901234567";
const FAKE_DISCORD_URL =
  process.env.LF_E2E_FAKE_DISCORD_URL ?? "http://127.0.0.1:8090";
const DISCORD_IDS = {
  desktop: "661720242585600000",
  mobile: "665344121241600000",
} as const;
async function putGuild(request: APIRequestContext): Promise<void> {
  await checked(
    await request.put(`${FAKE_DISCORD_URL}/_control/guilds/${GUILD_ID}`, {
      data: {
        name: "League Club",
        roles: [
          {
            id: GUILD_ID,
            name: "@everyone",
            managed: false,
            permissions: "19457",
          },
          { id: ROLE_ID, name: "Member", managed: false, permissions: "0" },
        ],
        channels: [
          {
            id: CHANNEL_ID,
            name: "league",
            type: 0,
            permission_overwrites: [],
          },
        ],
        bot_member: { user_id: BOT_ID, roles: [] },
        members: Object.values(DISCORD_IDS).map((user_id) => ({
          user_id,
          roles: [ROLE_ID],
        })),
      },
    }),
  );
}

async function createLeague(request: APIRequestContext, project: string) {
  const name = `Browser Discord ${project}`;
  return createOneOffLeague(request, adminKey(), name, {
    discord_gate: {
      guild_id: GUILD_ID,
      role_ids: [ROLE_ID],
      channel_id: CHANNEL_ID,
    },
    unlisted: true,
  });
}

test("a Discord-gated unlisted league opens only by URL", async ({
  page,
  request,
}, info) => {
  test.setTimeout(90_000);
  const project = info.project.name as keyof typeof DISCORD_IDS;
  const account = project === "mobile" ? 8 : 1;
  await putGuild(request);
  const league = await createLeague(request, project);

  await page.goto(`/leagues/${league.id}`, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByText("Sign in to check eligibility", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Pick your team" })).toHaveCount(
    0,
  );

  await page.goto(`/leagues/${league.id}/draft`, {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.getByText("Sign in to check eligibility", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Build your team" }),
  ).toHaveCount(0);

  await signInAsAnvil(page, new RegExp(`^anvil #${account}\\b`));
  expect(
    await devPost(page, account, "/dev/user/discord", {
      discord_user_id: "",
    }),
  ).toBe(true);
  await openLeagues(page);
  await dismissOnboarding(page);
  await expect(page.getByText(/Local League/).first()).toBeVisible();
  await expect(page.getByText(league.name, { exact: true })).toHaveCount(0);

  await page.goto(`/leagues/${league.id}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByRole("heading", { name: league.name })).toBeVisible();
  await expect(page.getByText("Members of League Club")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Link Discord" }),
  ).toBeVisible();

  if (project === "mobile") {
    await page.setViewportSize({ width: 320, height: 844 });
    await noSidewaysScroll(page);
  }

  expect(
    await devPost(page, account, "/dev/user/discord", {
      discord_user_id: DISCORD_IDS[project],
    }),
  ).toBe(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("link", { name: "Pick your team" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Link Discord" })).toHaveCount(
    0,
  );
});
