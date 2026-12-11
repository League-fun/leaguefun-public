import { describe, expect, it } from "vitest";
import type { DiscordGate, JoinRefusal } from "./api/types.ts";
import {
  gateAction,
  gatedLeagueAccess,
  type LeagueGate,
  leagueGate,
  xpGateLabel,
} from "./eligibility.ts";

const discord: DiscordGate = {
  guildName: "Degen DAO",
  roleNames: ["Trader", "Builder"],
  inviteUrl: "https://discord.gg/degen",
};
const gate: LeagueGate = { discord, minXp: 100 };

describe("gateAction", () => {
  const cases: [JoinRefusal, ReturnType<typeof gateAction>][] = [
    [
      "entry_code_invalid",
      { kind: "blocked", message: "Invalid or missing entry code." },
    ],
    ["discord_not_linked", { kind: "link_discord" }],
    [
      "discord_not_member",
      { kind: "join_server", url: "https://discord.gg/degen" },
    ],
    [
      "discord_missing_role",
      { kind: "need_role", roles: ["Trader", "Builder"] },
    ],
    [
      "discord_account_too_new",
      {
        kind: "blocked",
        message: "Your Discord account is too new for this league.",
      },
    ],
    [
      "discord_already_entered",
      {
        kind: "blocked",
        message: "This Discord account already entered this league.",
      },
    ],
    ["discord_unavailable", { kind: "retry" }],
    ["xp_too_low", { kind: "need_xp", minXp: 100, xp: null, rewardHub: false }],
  ];

  for (const [refusal, expected] of cases) {
    it(refusal, () => {
      expect(gateAction(refusal, gate)).toEqual(expected);
    });
  }

  it("blocks a missing invite without inventing a URL", () => {
    expect(
      gateAction("discord_not_member", {
        ...gate,
        discord: { ...discord, inviteUrl: null },
      }),
    ).toEqual({
      kind: "blocked",
      message: "Join the Degen DAO Discord to enter.",
    });
  });
});

describe("gateAction without a Discord gate", () => {
  const xpOnly: LeagueGate = { discord: null, minXp: 250 };

  it("asks for the league's XP", () => {
    expect(gateAction("xp_too_low", xpOnly)).toEqual({
      kind: "need_xp",
      minXp: 250,
      xp: null,
      rewardHub: false,
    });
  });

  it("sends a free public league's player to the Reward Hub", () => {
    expect(
      gateAction("xp_too_low", { ...xpOnly, freePublic: true }, 40),
    ).toMatchObject({ kind: "need_xp", rewardHub: true });
  });

  it("carries the player's XP when the check reported it", () => {
    expect(gateAction("xp_too_low", xpOnly, 40)).toEqual({
      kind: "need_xp",
      minXp: 250,
      xp: 40,
      rewardHub: false,
    });
    expect(gateAction("xp_too_low", xpOnly, Number.NaN)).toEqual({
      kind: "need_xp",
      minXp: 250,
      xp: null,
      rewardHub: false,
    });
  });

  it("names no server and no roles it does not have", () => {
    expect(gateAction("discord_not_member", xpOnly)).toEqual({
      kind: "blocked",
      message: "Join the community Discord to enter.",
    });
    expect(gateAction("discord_missing_role", xpOnly)).toEqual({
      kind: "need_role",
      roles: [],
    });
  });
});

describe("leagueGate", () => {
  it("is null for a league with no gate", () => {
    expect(leagueGate({ discordGate: null, min_xp: 0 })).toBeNull();
    expect(leagueGate({})).toBeNull();
  });

  it("treats a negative or non-finite minimum as no XP gate", () => {
    expect(leagueGate({ discordGate: null, min_xp: -5 })).toBeNull();
    expect(leagueGate({ discordGate: null, min_xp: Number.NaN })).toBeNull();
  });

  it("gates an XP-only league", () => {
    expect(leagueGate({ discordGate: null, min_xp: 100 })).toEqual({
      discord: null,
      minXp: 100,
      freePublic: false,
    });
  });

  it("marks a free league with no entry code as free public", () => {
    const free = { discordGate: null, min_xp: 100, entry_fee: 0 };
    expect(leagueGate({ ...free, entry_code: null })?.freePublic).toBe(true);
    expect(leagueGate({ ...free, entry_code: "CODE" })?.freePublic).toBe(false);
    expect(leagueGate({ ...free, entry_fee: 500 })?.freePublic).toBe(false);
  });

  it("carries both gates", () => {
    expect(leagueGate({ discordGate: discord, min_xp: 100 })).toEqual({
      discord,
      minXp: 100,
      freePublic: false,
    });
  });

  it("gates a Discord-only league with no XP minimum", () => {
    expect(leagueGate({ discordGate: discord })).toEqual({
      discord,
      minXp: 0,
      freePublic: false,
    });
  });
});

describe("xpGateLabel", () => {
  it("groups thousands", () => {
    expect(xpGateLabel(100)).toBe("100+ XP");
    expect(xpGateLabel(1500)).toBe("1,500+ XP");
  });
});

describe("gatedLeagueAccess", () => {
  it("requires sign-in before checking a gated league", () => {
    expect(gatedLeagueAccess(false, undefined)).toEqual({ kind: "sign_in" });
  });

  it("requires an eligibility check after sign-in", () => {
    expect(gatedLeagueAccess(true, undefined)).toEqual({
      kind: "check_eligibility",
    });
  });

  it("opens the action only after an eligible response", () => {
    expect(gatedLeagueAccess(true, true)).toEqual({ kind: "open" });
  });
});
