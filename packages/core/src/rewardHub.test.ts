import { describe, expect, it } from "vitest";
import type { Quest, XPHistoryRow } from "./api/types.ts";
import {
  formatXpDown,
  formatXpReward,
  INVITE_EMPTY_COPY,
  inviteCopy,
  inviteStatusLabel,
  inviteStatusTone,
  LEAGUEFUN_DISCORD_INVITE,
  paidLeagueBar,
  questAction,
  questClaimedMessage,
  questClaimMessage,
  questControls,
  questLink,
  questOpenKey,
  questProgressLabel,
  questStateLabel,
  questSummary,
  xpHistoryEntry,
} from "./rewardHub.ts";

function quest(overrides: Partial<Quest>): Quest {
  return {
    id: "x_follow",
    kind: "x_follow",
    title: "Follow League.fun on X",
    description: "",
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

describe("questAction", () => {
  it("maps each state to what the page offers", () => {
    expect(questAction(quest({}))).toEqual({
      kind: "verify",
      account: "x",
      url: "https://x.com/Leaguedotfun",
    });
    expect(questAction(quest({ url: "" }))).toEqual({
      kind: "verify",
      account: "x",
      url: null,
    });
    expect(questAction(quest({ state: "claimable" }))).toEqual({
      kind: "claim",
    });
    expect(
      questAction(quest({ state: "locked", progress: 3, target: 6 })),
    ).toEqual({ kind: "progress", progress: 3, target: 6 });
    expect(questAction(quest({ state: "completed" }))).toEqual({
      kind: "done",
    });
    expect(questAction(quest({ state: "unavailable" }))).toEqual({
      kind: "none",
    });
  });

  it("offers a banned player nothing to claim", () => {
    expect(questAction(quest({ state: "claimable" }), true)).toEqual({
      kind: "none",
    });
    expect(questAction(quest({}), true)).toEqual({ kind: "none" });
    expect(questAction(quest({ state: "completed" }), true)).toEqual({
      kind: "done",
    });
  });
});

describe("questAction for the Discord quest", () => {
  it("verifies the Discord account and opens the League.fun server", () => {
    const discord = quest({
      id: "discord_join",
      kind: "discord_join",
      url: "",
    });
    expect(questAction(discord)).toEqual({
      kind: "verify",
      account: "discord",
      url: LEAGUEFUN_DISCORD_INVITE,
    });
    expect(
      questAction({ ...discord, url: "https://discord.gg/other" }),
    ).toMatchObject({ url: "https://discord.gg/other" });
  });
});

describe("questProgressLabel", () => {
  it("counts wins for the win quests", () => {
    expect(
      questProgressLabel(
        quest({ kind: "win_ladder", state: "locked", progress: 4, target: 6 }),
      ),
    ).toBe("4 of 6 wins");
    expect(
      questProgressLabel(
        quest({ kind: "win_streak", state: "locked", progress: 1, target: 3 }),
      ),
    ).toBe("1 of 3 wins in a row");
    expect(
      questProgressLabel(
        quest({ kind: "win_ladder", state: "locked", progress: 0, target: 1 }),
      ),
    ).toBe("0 of 1 win");
  });

  it("shows no count for a quest with one condition", () => {
    expect(
      questProgressLabel(quest({ kind: "profile", state: "locked" })),
    ).toBe("Not done yet");
  });
});

describe("questLink", () => {
  it("keeps only a same-origin path", () => {
    expect(questLink(quest({ url: "/profile" }))).toBe("/profile");
    expect(questLink(quest({ url: "https://x.com/Leaguedotfun" }))).toBeNull();
    expect(questLink(quest({ url: "//evil.example" }))).toBeNull();
    expect(questLink(quest({ url: "" }))).toBeNull();
    expect(questLink(quest({ url: "/\\evil.example" }))).toBeNull();
    expect(questLink(quest({ url: "/\t/evil.example" }))).toBeNull();
    expect(questLink(quest({ url: "/leagues?tab=free" }))).toBe(
      "/leagues?tab=free",
    );
  });
});

describe("formatXpDown", () => {
  it("rounds down to two decimals, as the gate refusal does", () => {
    expect(formatXpDown(99.999)).toBe("99.99");
    expect(formatXpDown(1234.5)).toBe("1,234.50");
    expect(formatXpDown(0.07)).toBe("0.07");
    expect(formatXpDown(Number.NaN)).toBe("0.00");
  });
});

describe("formatXpReward", () => {
  it("drops the decimals of a whole reward", () => {
    expect(formatXpReward(50)).toBe("50");
    expect(formatXpReward(1600)).toBe("1,600");
    expect(formatXpReward(12.5)).toBe("12.50");
  });
});

describe("paidLeagueBar", () => {
  it("promises no XP to a banned player", () => {
    expect(
      paidLeagueBar({ completed: 7, per: 5, xp_per: 50, next_at: 10 }, true)
        .label,
    ).toBe("2 of 5 paid leagues");
    expect(
      paidLeagueBar({ completed: 7, per: 5, xp_per: 50, next_at: 10 }, true)
        .name,
    ).toBe("Paid leagues played");
  });

  it("counts the leagues of the current block", () => {
    expect(
      paidLeagueBar({ completed: 7, per: 5, xp_per: 50, next_at: 10 }),
    ).toEqual({
      done: 2,
      per: 5,
      label: "2 of 5 paid leagues — next +50 XP",
      name: "Paid leagues toward the next XP reward",
    });
    expect(
      paidLeagueBar({ completed: 0, per: 5, xp_per: 50, next_at: 5 }).done,
    ).toBe(0);
  });
});

describe("questClaimMessage", () => {
  it("names no X account limit", () => {
    const message = questClaimMessage("x_account_not_eligible");
    expect(message).not.toMatch(/\d/);
  });

  it("says the used account is the X or Discord account, not the player's", () => {
    expect(questClaimMessage("quest_account_used")).toBe(
      "This X or Discord account already completed the quest for another League.fun player.",
    );
  });

  it("asks for a retry in a minute when a check has no answer", () => {
    for (const code of [
      "x_check_unavailable",
      "discord_unavailable",
      "quest_unavailable",
    ] as const) {
      expect(questClaimMessage(code)).toMatch(/Try again in a minute\.$/);
    }
  });

  it("falls back to a retry for an unknown code", () => {
    expect(questClaimMessage(null)).toBe(
      "We could not check the quest. Try again.",
    );
  });
});

describe("questControls", () => {
  const linked = { x: true, discord: true };

  it("opens X and claims with I followed", () => {
    const follow = quest({});
    expect(questControls(follow, questAction(follow), linked, null)).toEqual({
      link: null,
      open: { url: "https://x.com/Leaguedotfun", label: "Open X" },
      claim: "I followed",
      go: null,
      openFirst: false,
    });
  });

  it("offers the X link when X is not linked or the claim said so", () => {
    const follow = quest({});
    const action = questAction(follow);
    expect(
      questControls(follow, action, { ...linked, x: false }, null).link,
    ).toBe("x");
    expect(
      questControls(follow, action, { x: null, discord: null }, "x_not_linked")
        .link,
    ).toBe("x");
    expect(questControls(follow, action, linked, "x_not_following").link).toBe(
      null,
    );
  });

  it("links Discord, opens the server and claims with I joined", () => {
    const discord = quest({
      id: "discord_join",
      kind: "discord_join",
      url: "",
    });
    expect(
      questControls(
        discord,
        questAction(discord),
        { ...linked, discord: false },
        null,
      ),
    ).toEqual({
      link: "discord",
      open: { url: LEAGUEFUN_DISCORD_INVITE, label: "Open Discord" },
      claim: "I joined",
      go: null,
      openFirst: false,
    });
    expect(
      questControls(discord, questAction(discord), linked, "discord_not_linked")
        .link,
    ).toBe("discord");
  });

  it("claims a met condition, and points a locked quest at its page", () => {
    const ready = quest({
      kind: "profile",
      state: "claimable",
      url: "/profile",
    });
    expect(questControls(ready, questAction(ready), linked, null).claim).toBe(
      "Claim",
    );
    const locked = { ...ready, state: "locked" as const };
    expect(questControls(locked, questAction(locked), linked, null)).toEqual({
      link: null,
      open: null,
      claim: null,
      go: "/profile",
      openFirst: false,
    });
  });

  it("offers a banned player nothing", () => {
    const follow = quest({});
    expect(
      questControls(follow, questAction(follow, true), linked, null),
    ).toEqual({
      link: null,
      open: null,
      claim: null,
      go: null,
      openFirst: false,
    });
  });
});

describe("questStateLabel", () => {
  it("shows no claim promise to a banned player", () => {
    expect(questStateLabel(quest({ state: "claimable" }), true)).toBeNull();
    expect(questStateLabel(quest({ state: "completed" }), true)).toBe(
      "Completed",
    );
  });

  it("labels each state", () => {
    expect(questStateLabel(quest({ state: "completed" }))).toBe("Completed");
    expect(questStateLabel(quest({ state: "claimable" }))).toBe(
      "Ready to claim",
    );
    expect(questStateLabel(quest({ state: "unavailable" }))).toBe(
      "Not available now",
    );
    expect(
      questStateLabel(
        quest({ kind: "win_ladder", state: "locked", progress: 4, target: 6 }),
      ),
    ).toBe("4 of 6 wins");
    expect(questStateLabel(quest({}))).toBeNull();
  });
});

describe("questClaimedMessage", () => {
  it("names the XP the claim paid", () => {
    expect(questClaimedMessage(100)).toBe("You got 100 XP.");
  });
});

function row(overrides: Partial<XPHistoryRow>): XPHistoryRow {
  return {
    id: "r1",
    source: "league",
    ref_id: "l1",
    xp: 12,
    created_at: "2026-11-20T10:00:00Z",
    league_name: null,
    lp: null,
    multiplier: null,
    quest_title: null,
    level: null,
    ...overrides,
  };
}

describe("xpHistoryEntry", () => {
  it("shows a league's name, LP and multiplier", () => {
    expect(
      xpHistoryEntry(
        row({ league_name: "Daily Blitz", lp: 8, multiplier: 1.5 }),
      ),
    ).toEqual({ title: "Daily Blitz", detail: "+8.00 LP ×1.5" });
    expect(xpHistoryEntry(row({}))).toEqual({
      title: "League result",
      detail: null,
    });
  });

  it("shows a quest's title and a ladder level's win count", () => {
    // The ledger keys a ladder level on its win count, not its position.
    expect(
      xpHistoryEntry(
        row({ source: "quest", quest_title: "Win paid leagues", level: 6 }),
      ),
    ).toEqual({ title: "Win paid leagues", detail: "6 wins" });
    expect(
      xpHistoryEntry(row({ source: "quest", quest_title: "Follow", level: 1 })),
    ).toEqual({ title: "Follow", detail: null });
  });

  it("names the bar and a grant", () => {
    expect(xpHistoryEntry(row({ source: "bar" })).title).toBe(
      "Paid-league bar",
    );
    expect(xpHistoryEntry(row({ source: "grant" })).title).toBe(
      "XP from League.fun",
    );
  });
});

describe("the repost quest", () => {
  const post = "https://x.com/Leaguedotfun/status/1891234567890123456";
  const repost = (overrides: Partial<Quest>) =>
    quest({
      id: "repost",
      kind: "repost",
      xp: 25,
      url: post,
      post_id: "1891234567890123456",
      ...overrides,
    });
  const linked = { x: true, discord: true };

  it("opens the post first, then claims", () => {
    const q = repost({ state: "claimable" });
    expect(questAction(q)).toEqual({ kind: "open", url: post });
    expect(questStateLabel(q)).toBe("Open the post first");
    expect(questControls(q, questAction(q), linked, null)).toEqual({
      link: null,
      open: { url: post, label: "Open post" },
      claim: "Claim",
      go: null,
      openFirst: true,
    });

    const opened = new Set([questOpenKey(q)]);
    expect(questAction(q, false, opened)).toEqual({ kind: "claim" });
    expect(questStateLabel(q, false, opened)).toBe("Ready to claim");
    expect(
      questControls(q, questAction(q, false, opened), linked, null),
    ).toEqual({
      link: null,
      open: { url: post, label: "Open post" },
      claim: "Claim",
      go: null,
      openFirst: false,
    });
  });

  it("asks for the open again when a newer post replaces the opened one", () => {
    const opened = new Set([questOpenKey(repost({ state: "claimable" }))]);
    const newer = repost({
      state: "claimable",
      post_id: "1891234567890123999",
    });
    expect(questAction(newer, false, opened).kind).toBe("open");
  });

  it("claims at once when the post has no link to open", () => {
    expect(questAction(repost({ state: "claimable", url: "" }))).toEqual({
      kind: "claim",
    });
  });

  it("asks for the League.fun follow while it is locked", () => {
    const q = repost({ state: "locked" });
    expect(questStateLabel(q)).toBe("Follow League.fun on X first");
    expect(questControls(q, questAction(q), linked, null).claim).toBeNull();
  });

  it("says when there is no post", () => {
    expect(questStateLabel(repost({ state: "unavailable", url: "" }))).toBe(
      "No post to repost yet",
    );
  });

  it("explains a replaced post", () => {
    expect(questClaimMessage("quest_post_replaced")).toBe(
      "A newer post replaced this one. Open the new post, then claim.",
    );
    expect(questClaimMessage("post_id_required")).toMatch(/Refresh/);
  });
});

describe("invites", () => {
  it("labels each status and names no void reason", () => {
    expect(inviteStatusLabel("joined")).toBe("Joined");
    expect(inviteStatusLabel("played")).toBe("Played");
    expect(inviteStatusLabel("rewarded")).toBe("Rewarded");
    expect(inviteStatusLabel("in_review")).toBe("In review");
    expect(inviteStatusTone("rewarded")).toBe("success");
    expect(inviteStatusTone("in_review")).toBe("warn");
  });

  it("says what an invite pays", () => {
    expect(inviteCopy({ inviter_xp: 100, friend_xp: 25 })).toBe(
      "You get +100 XP when a friend finishes their first paid league. Your friend gets +25 XP after following League.fun on X.",
    );
    expect(INVITE_EMPTY_COPY).toMatch(/Share your link/);
  });

  it("titles the two invite history rows", () => {
    const row = (ref_id: string): XPHistoryRow => ({
      id: ref_id,
      source: "invite",
      ref_id,
      xp: 25,
      created_at: "2026-11-21T00:00:00Z",
      league_name: null,
      lp: null,
      multiplier: null,
      quest_title: null,
      level: null,
    });
    expect(xpHistoryEntry(row("welcome")).title).toBe("Invite welcome bonus");
    expect(xpHistoryEntry(row("did:privy:friend")).title).toBe("Invite reward");
  });
});

describe("questSummary", () => {
  const quests = [
    quest({ id: "a", state: "completed" }),
    quest({ id: "b", state: "claimable" }),
    quest({ id: "c", state: "claimable" }),
    quest({ id: "d", state: "locked" }),
    quest({ id: "e" }),
  ];

  it("counts the paid quests and the quests a claim pays now", () => {
    expect(questSummary({ quests, banned: false })).toEqual({
      total: 5,
      done: 1,
      ready: 2,
    });
  });

  it("shows a banned player nothing to claim", () => {
    expect(questSummary({ quests, banned: true })).toEqual({
      total: 5,
      done: 1,
      ready: 0,
    });
  });

  it("counts the repost only after the player opens the post", () => {
    const repost = quest({
      id: "repost",
      kind: "repost",
      state: "claimable",
      url: "https://x.com/Leaguedotfun/status/1",
      post_id: "1",
    });
    const hub = { quests: [repost], banned: false };
    expect(questSummary(hub).ready).toBe(0);
    expect(questSummary(hub, new Set([questOpenKey(repost)])).ready).toBe(1);
    expect(
      questSummary({ ...hub, banned: true }, new Set([questOpenKey(repost)]))
        .ready,
    ).toBe(0);
  });
});
