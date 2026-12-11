import type { Quest, RewardHub, XPHistoryPage } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscordLink, XLink } from "../host/AuthProvider";
import { authSession } from "../test/authSession";
import { RewardHubPage } from "./RewardHubPage";

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

function quest(overrides: Partial<Quest>): Quest {
  return {
    id: "x_follow",
    kind: "x_follow",
    title: "Follow League.fun on X",
    description: "Follow @Leaguedotfun on X.",
    url: "https://x.com/Leaguedotfun",
    xp: 100,
    state: "available",
    level: 0,
    progress: 0,
    target: 1,
    post_id: null,
    ...overrides,
  };
}

function hub(overrides: Partial<RewardHub> = {}): RewardHub {
  return {
    xp: 42.4567,
    gate_xp: 100,
    banned: false,
    bar: { completed: 7, per: 5, xp_per: 50, next_at: 10 },
    quests: [
      quest({}),
      quest({
        id: "discord_join",
        kind: "discord_join",
        title: "Join the League.fun Discord",
        url: "",
        xp: 15,
      }),
      quest({
        id: "win",
        kind: "win_ladder",
        title: "Win paid leagues",
        url: "/leagues",
        xp: 300,
        state: "locked",
        level: 1,
        progress: 4,
        target: 6,
      }),
      quest({
        id: "profile",
        kind: "profile",
        title: "Make your profile yours",
        url: "/profile",
        xp: 15,
        state: "claimable",
      }),
      quest({
        id: "finish_first",
        kind: "finish_first",
        title: "Finish first",
        xp: 200,
        state: "completed",
      }),
    ],
    invite: {
      code: "QW34ER",
      inviter_xp: 100,
      friend_xp: 25,
      friends: [],
      friends_count: 0,
    },
    ...overrides,
  };
}

const EMPTY_HISTORY: XPHistoryPage = {
  rows: [],
  earlier_xp: 0,
  next_cursor: null,
};

interface Reply {
  status: number;
  body: unknown;
}

/** Answers each request from `routes`, keyed by "METHOD /path". */
/** The request bodies the last `stubApi` saw, as "METHOD /path body". */
let bodies: string[] = [];

function stubApi(routes: Record<string, Reply | ((url: URL) => Reply)>) {
  const calls: string[] = [];
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: { method?: string; body?: unknown }) => {
      const url = new URL(input);
      const key = `${init?.method ?? "GET"} ${url.pathname}`;
      calls.push(`${key}${url.search}`);
      if (init?.body !== undefined) bodies.push(`${key} ${String(init.body)}`);
      const route = routes[key];
      const reply =
        typeof route === "function"
          ? route(url)
          : (route ?? { status: 404, body: { error: `no stub for ${key}` } });
      return Promise.resolve({
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        json: () => Promise.resolve(reply.body),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

function ok(body: unknown): Reply {
  return { status: 200, body };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter>
          <RewardHubPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

function xLink(overrides: Partial<XLink> = {}): XLink {
  return {
    linked: true,
    handle: "player",
    link: vi.fn(),
    linkInNewTab: vi.fn(),
    error: null,
    ...overrides,
  };
}

function discordLink(overrides: Partial<DiscordLink> = {}): DiscordLink {
  return {
    linked: true,
    username: "player",
    link: vi.fn(),
    error: null,
    ...overrides,
  };
}

async function card(id: string): Promise<HTMLElement> {
  return screen.findByTestId(`quest-${id}`);
}

beforeEach(() => {
  authSession.reset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RewardHubPage — signed out", () => {
  it("pitches the XP and offers sign-in, with no personal read", () => {
    authSession.reset({ isAuthenticated: false });
    const calls = stubApi({});
    renderPage();

    expect(screen.getByRole("heading", { name: "Reward Hub" })).toBeTruthy();
    expect(screen.getByText("Sign in to get XP")).toBeTruthy();
    // A build with no Privy app signs in on /login (SignInCta).
    expect(
      screen.getByRole("link", { name: "Sign in" }).getAttribute("href"),
    ).toBe("/login");
    expect(calls).toEqual([]);
  });
});

describe("RewardHubPage — the header", () => {
  it("shows the XP rounded down, the bar to 100 XP and the paid-league bar", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    expect((await screen.findByTestId("reward-hub-xp")).textContent).toBe(
      "42.45",
    );
    // Free leagues are being retired (docs/DECISIONS.md, 2026-11-23), so the
    // page shows no bar toward their XP and does not name them.
    expect(
      screen.queryByRole("progressbar", { name: /free leagues/i }),
    ).toBeNull();
    expect(screen.queryByText(/free league/i)).toBeNull();
    expect(screen.getByText("2 of 5 paid leagues — next +50 XP")).toBeTruthy();
  });

  it("counts the quests done, the quests to claim and the friends", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(
        hub({
          quests: [
            quest({ id: "a", state: "completed" }),
            quest({ id: "b", state: "claimable" }),
            quest({ id: "c", state: "claimable" }),
          ],
          // The list stops at 200 rows; the number counts every friend.
          invite: {
            code: "QW34ER",
            inviter_xp: 100,
            friend_xp: 25,
            friends: [],
            friends_count: 512,
          },
        }),
      ),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    await screen.findByTestId("reward-hub-xp");
    const stat = (label: string) =>
      screen.getByText(label).nextElementSibling?.textContent;
    expect(stat("Quests done")).toBe("1/3");
    expect(stat("To claim")).toBe("2");
    expect(stat("Invited")).toBe("512");
    expect(screen.getByText("2 to claim")).toBeTruthy();
  });

  it("draws the paid-league bar as one step per league", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const bar = await screen.findByRole("progressbar", {
      name: "Paid leagues toward the next XP reward",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("2");
    expect(bar.getAttribute("aria-valuemax")).toBe("5");
    expect(bar.children).toHaveLength(5);
  });

  it("keeps one continuous bar for a block of more than 10 leagues", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(
        hub({ bar: { completed: 3, per: 12, xp_per: 50, next_at: 12 } }),
      ),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const bar = await screen.findByRole("progressbar", {
      name: "Paid leagues toward the next XP reward",
    });
    expect(bar.getAttribute("aria-valuemax")).toBe("12");
    expect(bar.children).toHaveLength(1);
  });

  it("shows no free-league bar where the box runs no X check", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub({ gate_xp: 0 })),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    await screen.findByTestId("reward-hub-xp");
    expect(screen.queryByText(/follow @Leaguedotfun/)).toBeNull();
    expect(screen.getByText("2 of 5 paid leagues — next +50 XP")).toBeTruthy();
  });
});

describe("RewardHubPage — quests", () => {
  it("renders one card per quest, in the server's order", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    await card("x_follow");
    const titles = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(titles).toEqual([
      "Follow League.fun on X",
      "Join the League.fun Discord",
      "Win paid leagues",
      "Make your profile yours",
      "Finish first",
    ]);
  });

  it("shows no refusal on a card the refetch shows completed", async () => {
    authSession.x = xLink();
    let claimed = false;
    stubApi({
      "GET /users/self/reward-hub": () =>
        ok(
          hub({
            quests: [quest({ state: claimed ? "completed" : "available" })],
          }),
        ),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/x_follow/claim": () => {
        claimed = true;
        return { status: 409, body: { error: "quest_claimed" } };
      },
    });
    renderPage();

    const follow = await card("x_follow");
    fireEvent.click(within(follow).getByRole("button", { name: "I followed" }));
    expect(await within(follow).findByText("Completed")).toBeTruthy();
    expect(within(follow).queryByRole("alert")).toBeNull();
  });

  it("opens X and claims the follow with I followed", async () => {
    authSession.x = xLink();
    const calls = stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/x_follow/claim": ok({
        quest_id: "x_follow",
        xp: 100,
      }),
    });
    renderPage();

    const follow = await card("x_follow");
    const open = within(follow).getByRole("link", { name: "Open X" });
    expect(open.getAttribute("href")).toBe("https://x.com/Leaguedotfun");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(
      within(follow).queryByRole("button", { name: "Connect X" }),
    ).toBeNull();

    const before = calls.filter((c) => c.endsWith("/reward-hub")).length;
    fireEvent.click(within(follow).getByRole("button", { name: "I followed" }));

    expect(await screen.findByText("You got 100 XP.")).toBeTruthy();
    expect(calls).toContain("POST /users/self/quests/x_follow/claim");
    // The claim refetches the hub and the history.
    await waitFor(() =>
      expect(
        calls.filter((c) => c.endsWith("/reward-hub")).length,
      ).toBeGreaterThan(before),
    );
    expect(
      calls.filter((c) => c.startsWith("GET /users/self/xp-history")).length,
    ).toBeGreaterThan(1);
  });

  it.each([
    [
      "x_not_following",
      "We could not see the follow yet. Follow the account, then try again.",
    ],
    ["x_account_not_eligible", "This X account cannot complete the quest."],
    [
      "x_check_unavailable",
      "We can't check your X account right now. Try again in a minute.",
    ],
  ])("shows the copy for a %s refusal", async (code, message) => {
    authSession.x = xLink();
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/x_follow/claim": {
        status: 403,
        body: { error: code },
      },
    });
    renderPage();

    const follow = await card("x_follow");
    fireEvent.click(within(follow).getByRole("button", { name: "I followed" }));

    expect((await within(follow).findByRole("alert")).textContent).toBe(
      message,
    );
    expect(within(follow).getByRole("alert").textContent).not.toMatch(/\d/);
  });

  it("offers the X link flow when the claim says X is not linked", async () => {
    const x = xLink({ linked: false, handle: null });
    authSession.x = x;
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/x_follow/claim": {
        status: 403,
        body: { error: "x_not_linked" },
      },
    });
    renderPage();

    const follow = await card("x_follow");
    // The session already knows X is not linked.
    fireEvent.click(within(follow).getByRole("button", { name: "Connect X" }));
    expect(x.linkInNewTab).toHaveBeenCalledOnce();

    fireEvent.click(within(follow).getByRole("button", { name: "I followed" }));
    expect((await within(follow).findByRole("alert")).textContent).toBe(
      "Connect your X account, then try again.",
    );
  });

  it("shows why an X link failed", async () => {
    authSession.x = xLink({
      linked: false,
      handle: null,
      error: "That X account is linked to another player.",
    });
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const follow = await card("x_follow");
    const error = within(follow).getByText(
      "That X account is linked to another player.",
    );
    const buttons = within(follow).getByRole("button", {
      name: "Connect X",
    }).parentElement;
    expect(buttons?.contains(error)).toBe(false);
    expect(error.className).toContain("col-span-full");
  });

  it("says where to link X on a build that cannot link it", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/x_follow/claim": {
        status: 403,
        body: { error: "x_not_linked" },
      },
    });
    renderPage();

    const follow = await card("x_follow");
    fireEvent.click(within(follow).getByRole("button", { name: "I followed" }));

    expect(
      await within(follow).findByText(
        "Open League.fun in a browser to connect your X account.",
      ),
    ).toBeTruthy();
  });

  it("links Discord, opens the server and claims with I joined", async () => {
    const discord = discordLink({ linked: false, username: null });
    authSession.discord = discord;
    const calls = stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/discord_join/claim": ok({
        quest_id: "discord_join",
        xp: 15,
      }),
    });
    renderPage();

    const join = await card("discord_join");
    fireEvent.click(within(join).getByRole("button", { name: "Link Discord" }));
    expect(discord.link).toHaveBeenCalledOnce();
    expect(
      within(join)
        .getByRole("link", { name: "Open Discord" })
        .getAttribute("href"),
    ).toBe("https://discord.gg/wChwkCryVJ");

    fireEvent.click(within(join).getByRole("button", { name: "I joined" }));
    expect(await screen.findByText("You got 15 XP.")).toBeTruthy();
    expect(calls).toContain("POST /users/self/quests/discord_join/claim");
  });

  it("shows a locked quest's progress and where to work on it", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const win = await card("win");
    expect(within(win).getByText("4 of 6 wins")).toBeTruthy();
    expect(within(win).getByText("+300 XP")).toBeTruthy();
    expect(within(win).queryByRole("button")).toBeNull();
    expect(
      within(win).getByRole("link", { name: "Start" }).getAttribute("href"),
    ).toBe("/leagues");
  });

  it("claims an auto quest whose condition is met", async () => {
    const calls = stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/profile/claim": ok({
        quest_id: "profile",
        xp: 15,
      }),
    });
    renderPage();

    const profile = await card("profile");
    expect(within(profile).getByText("Ready to claim")).toBeTruthy();
    fireEvent.click(within(profile).getByRole("button", { name: "Claim" }));

    expect(await screen.findByText("You got 15 XP.")).toBeTruthy();
    expect(calls).toContain("POST /users/self/quests/profile/claim");
  });

  it("marks a completed quest and offers nothing to press", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const done = await card("finish_first");
    expect(within(done).getByText("Completed")).toBeTruthy();
    expect(within(done).queryByRole("button")).toBeNull();
    expect(within(done).queryByRole("link")).toBeNull();
  });

  it("shows a banned player that XP is paused, with no claim buttons", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub({ banned: true })),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    expect(
      await screen.findByText(
        "Your XP is paused. You can still play leagues and claim prizes, but you get no new XP.",
      ),
    ).toBeTruthy();
    for (const id of ["x_follow", "discord_join", "profile"]) {
      expect(within(await card(id)).queryByRole("button")).toBeNull();
    }
    // No card or bar promises XP the ban withholds.
    expect(screen.queryByText("Ready to claim")).toBeNull();
    expect(screen.queryByText(/next \+50 XP/)).toBeNull();
    expect(screen.queryByText("+15 XP")).toBeNull();
  });

  it("labels a quest this server cannot verify", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(
        hub({ quests: [quest({ state: "unavailable" })] }),
      ),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const follow = await card("x_follow");
    expect(within(follow).getByText("Not available now")).toBeTruthy();
    expect(within(follow).queryByRole("button")).toBeNull();
  });
});

describe("RewardHubPage — XP history", () => {
  it("lists each row by its source and ends with the earlier XP", async () => {
    const calls = stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": (url) =>
        url.searchParams.get("cursor") === "next"
          ? ok({
              rows: [
                {
                  id: "r4",
                  source: "grant",
                  ref_id: "g1",
                  xp: 5,
                  created_at: "2026-11-17T10:00:00Z",
                  league_name: null,
                  lp: null,
                  multiplier: null,
                  quest_title: null,
                  level: null,
                },
              ],
              earlier_xp: 12.5,
              next_cursor: null,
            })
          : ok({
              rows: [
                {
                  id: "r1",
                  source: "league",
                  ref_id: "l1",
                  xp: 12,
                  created_at: "2026-11-20T10:00:00Z",
                  league_name: "Daily Blitz",
                  lp: 8,
                  multiplier: 1.5,
                  quest_title: null,
                  level: null,
                },
                {
                  id: "r2",
                  source: "quest",
                  ref_id: "x_follow:1",
                  xp: 100,
                  created_at: "2026-11-19T10:00:00Z",
                  league_name: null,
                  lp: null,
                  multiplier: null,
                  quest_title: "Follow League.fun on X",
                  level: 1,
                },
                {
                  id: "r3",
                  source: "bar",
                  ref_id: "5",
                  xp: 49.996,
                  created_at: "2026-11-18T10:00:00Z",
                  league_name: null,
                  lp: null,
                  multiplier: null,
                  quest_title: null,
                  level: null,
                },
              ],
              earlier_xp: 12.5,
              next_cursor: "next",
            }),
    });
    renderPage();

    expect(await screen.findByText("Daily Blitz")).toBeTruthy();
    expect(screen.getByText(/\+8\.00 LP ×1\.5/)).toBeTruthy();
    expect(screen.getByText("+12.00 XP")).toBeTruthy();
    expect(screen.getByText("Paid-league bar")).toBeTruthy();
    // Rows round down, as the balance and the XP gate do.
    expect(screen.getByText("+49.99 XP")).toBeTruthy();
    // The earlier XP is the oldest line, so it waits for the last page.
    expect(screen.queryByText("XP before the Reward Hub")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    expect(await screen.findByText("XP from League.fun")).toBeTruthy();
    expect(screen.getByText("XP before the Reward Hub")).toBeTruthy();
    expect(screen.getByText("+12.50 XP")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(calls).toContain("GET /users/self/xp-history?cursor=next");
  });

  it("says so when the player has no XP yet", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    expect(await screen.findByText("No XP yet")).toBeTruthy();
  });
});

const POST_URL = "https://x.com/Leaguedotfun/status/1891234567890123456";

function repostQuest(overrides: Partial<Quest> = {}): Quest {
  return quest({
    id: "repost",
    kind: "repost",
    title: "Repost the latest League.fun post",
    url: POST_URL,
    xp: 25,
    state: "claimable",
    post_id: "1891234567890123456",
    ...overrides,
  });
}

describe("RewardHubPage — the repost quest", () => {
  it("opens the post, then claims with the post ID as a string", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub({ quests: [repostQuest()] })),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/repost/claim": ok({
        quest_id: "repost",
        xp: 25,
      }),
    });
    renderPage();

    const repost = await card("repost");
    const claim = within(repost).getByRole("button", { name: "Claim" });
    const toClaim = () =>
      screen.getByText("To claim").nextElementSibling?.textContent;
    // The founder pays the click, so the claim waits for the open, and
    // nothing counts as ready to claim before it.
    expect((claim as HTMLButtonElement).disabled).toBe(true);
    expect(toClaim()).toBe("0");
    expect(screen.queryByText("1 to claim")).toBeNull();
    expect(within(repost).getByText("Open the post first")).toBeTruthy();
    expect(within(repost).queryByText("Ready to claim")).toBeNull();
    const open = within(repost).getByRole("link", { name: "Open post" });
    expect(open.getAttribute("href")).toBe(POST_URL);
    expect(open.getAttribute("target")).toBe("_blank");
    fireEvent.click(open);
    expect((claim as HTMLButtonElement).disabled).toBe(false);
    expect(toClaim()).toBe("1");
    expect(screen.getByText("1 to claim")).toBeTruthy();
    expect(within(repost).getByText("Ready to claim")).toBeTruthy();
    fireEvent.click(claim);

    expect(await screen.findByText("You got 25 XP.")).toBeTruthy();
    expect(bodies).toContain(
      'POST /users/self/quests/repost/claim {"post_id":"1891234567890123456"}',
    );
  });

  it("says when a newer post replaced the one the player saw", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(hub({ quests: [repostQuest()] })),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
      "POST /users/self/quests/repost/claim": {
        status: 409,
        body: { error: "quest_post_replaced" },
      },
    });
    renderPage();

    const repost = await card("repost");
    fireEvent.click(within(repost).getByRole("link", { name: "Open post" }));
    fireEvent.click(within(repost).getByRole("button", { name: "Claim" }));

    expect((await within(repost).findByRole("alert")).textContent).toBe(
      "A newer post replaced this one. Open the new post, then claim.",
    );
  });

  it("asks for the League.fun follow while it is locked", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(
        hub({ quests: [repostQuest({ state: "locked" })] }),
      ),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const repost = await card("repost");
    expect(
      within(repost).getByText("Follow League.fun on X first"),
    ).toBeTruthy();
    expect(within(repost).queryByRole("button")).toBeNull();
  });
});

describe("RewardHubPage — invites", () => {
  it("shows the code, what it pays, and each friend's status", async () => {
    stubApi({
      "GET /users/self/reward-hub": ok(
        hub({
          invite: {
            code: "QW34ER",
            inviter_xp: 100,
            friend_xp: 25,
            friends: [
              {
                username: "fede",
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
        }),
      ),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const invite = await screen.findByTestId("reward-hub-invite");
    expect(
      (within(invite).getByLabelText("Your invite code") as HTMLInputElement)
        .value,
    ).toBe("QW34ER");
    expect(within(invite).getByText(/You get \+100 XP/)).toBeTruthy();
    const friends = within(invite).getByRole("list", {
      name: "Invited friends",
    });
    const rows = within(friends).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Rewarded"),
      expect.stringContaining("In review"),
      expect.stringContaining("Played"),
      expect.stringContaining("Joined"),
    ]);
  });

  it("copies the code, and copies the invite link where the browser cannot share", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText },
      share: undefined,
    });
    stubApi({
      "GET /users/self/reward-hub": ok(hub()),
      "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    });
    renderPage();

    const invite = await screen.findByTestId("reward-hub-invite");
    expect(within(invite).getByText(/No invited friends yet/)).toBeTruthy();
    fireEvent.click(within(invite).getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("QW34ER"));
    fireEvent.click(within(invite).getByRole("button", { name: "Share link" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/join?invite=QW34ER`,
      ),
    );
  });
});

describe("RewardHubPage — PRO code", () => {
  const routes = (badge: string | null) => ({
    "GET /users/self/reward-hub": ok(hub()),
    "GET /users/self/xp-history": ok(EMPTY_HISTORY),
    "GET /users/self": ok({ username: "player", claimed_badge: badge }),
  });

  it("redeems a code under the invite panel and keeps the congrats state", async () => {
    stubApi({
      ...routes(null),
      "POST /pro/redeem": ok({
        code: "PRO-ABCDE-12345",
        claimed_badge: "pro",
        referral_code: "ABCD2345",
      }),
    });
    renderPage();

    const field = await screen.findByLabelText("PRO code");
    fireEvent.change(field, { target: { value: "pro-abcde-12345" } });
    fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));

    expect(await screen.findByText("You are now PRO!")).toBeTruthy();
    expect(bodies).toContain('POST /pro/redeem {"code":"PRO-ABCDE-12345"}');
  });

  it("is hidden from a player who holds PRO", async () => {
    const calls = stubApi(routes("pro"));
    renderPage();

    await screen.findByTestId("reward-hub-invite");
    await waitFor(() => expect(calls).toContain("GET /users/self"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByLabelText("PRO code")).toBeNull();
  });
});
