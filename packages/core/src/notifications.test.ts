import { describe, expect, it } from "vitest";
import type { Notification } from "./api/types.ts";
import {
  describeNotification,
  notificationIcon,
  notificationTarget,
  notificationTypeLabel,
  splitNotifications,
  unreadNotificationCount,
} from "./notifications.ts";

/**
 * The panel's words and routes, decided in core. The interesting property is
 * DEFENSIVENESS: `payload` is unknown on the wire, and a malformed or future
 * payload must degrade to generic copy — never crash the panel of every user
 * a bad notification was sent to.
 */

function notification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: "n1",
    type: "league_completed",
    payload: {
      league_id: "l1",
      league_name: "Degen Summer",
      final_rank: 2,
      total_participants: 10,
      payout_usdt: "40000000",
      lp_earned: 12.5,
    },
    created_at: "2026-08-01T12:00:00Z",
    read_at: null,
    ...overrides,
  };
}

describe("describeNotification", () => {
  it("names the league, the placement, and the formatted payout for a win", () => {
    const content = describeNotification(notification());
    expect(content.title).toBe("Degen Summer has finished!");
    expect(content.message).toContain("You placed 2 of 10.");
    expect(content.message).toContain("40.00 USDC");
    // The league page, not /rewards: it shows the final standing AND the
    // claim button, so it answers both halves of "how did I do?".
    expect(content.message).toContain("league page");
  });

  it("does not promise a prize to a non-winner", () => {
    const content = describeNotification(
      notification({
        payload: {
          league_id: "l1",
          league_name: "Degen Summer",
          final_rank: 9,
          total_participants: 10,
          payout_usdt: "0",
        },
      }),
    );
    expect(content.message).not.toContain("won");
    expect(content.message).toContain("You placed 9 of 10.");
  });

  it("renders a referral signup with the referee's name", () => {
    const content = describeNotification(
      notification({
        type: "referral_signup",
        payload: {
          referee_user_id: "did:privy:friend",
          referee_username: "satoshi_jr",
          amount_earned_usdt: "0",
        },
      }),
    );
    expect(content.title).toBe("satoshi_jr used your referral code!");
  });

  it("labels a badge promotion with the tier", () => {
    const content = describeNotification(
      notification({ type: "badge_promotion", payload: { tier: "master" } }),
    );
    expect(content.title).toBe("You've been promoted!");
    expect(content.message).toContain("Master");
  });

  it("describes badges_lost, whose payload is empty by design", () => {
    const content = describeNotification(
      notification({ type: "badges_lost", payload: {} }),
    );
    expect(content.title).toBe("You lost your badges");
  });

  it("describes a paid-league bar reward with the league count", () => {
    const content = describeNotification(
      notification({
        type: "xp_awarded",
        payload: { source: "bar", xp: 50, leagues: 10 },
      }),
    );
    expect(content.title).toBe("You earned 50 XP");
    expect(content.message).toBe("You completed 10 paid leagues.");
    expect(notificationTarget(notification({ type: "xp_awarded" }))).toBe(
      "/reward-hub",
    );
  });

  it("describes a quest and a grant as apps/api pkg/push does", () => {
    const quest = describeNotification(
      notification({
        type: "xp_awarded",
        payload: { source: "quest", xp: 100, quest: "Follow League.fun on X" },
      }),
    );
    expect(quest.message).toBe("Quest complete: Follow League.fun on X.");
    const grant = describeNotification(
      notification({
        type: "xp_awarded",
        payload: { source: "grant", xp: 25 },
      }),
    );
    expect(grant.title).toBe("You earned 25 XP");
    expect(grant.message).toBe("League.fun sent you XP.");
  });

  it("describes both invite rewards as apps/api pkg/push does", () => {
    const inviter = describeNotification(
      notification({
        type: "xp_awarded",
        payload: { source: "invite", xp: 100, friend: "Fede" },
      }),
    );
    expect(inviter.message).toBe("Fede played their first paid league.");
    const friend = describeNotification(
      notification({
        type: "xp_awarded",
        payload: { source: "invite", xp: 25 },
      }),
    );
    expect(friend.message).toBe("Welcome bonus for joining with an invite.");
  });

  it("bounds the friend's name as apps/api pkg/push does", () => {
    const cases: [string, string][] = [
      [
        "Prize unclaimed.\nVerify at evil.example",
        "Prize unclaimed. Verify at evil… played their first paid league.",
      ],
      ["Fede\u202e", "Fede played their first paid league."],
      ["A".repeat(4000), `${"A".repeat(31)}… played their first paid league.`],
    ];
    for (const [name, message] of cases) {
      const inviter = describeNotification(
        notification({
          type: "xp_awarded",
          payload: { source: "invite", xp: 100, friend: name },
        }),
      );
      expect(inviter.message).toBe(message);
    }
  });

  it("degrades to generic copy on a malformed payload instead of crashing", () => {
    for (const payload of [null, undefined, 42, "junk", []]) {
      const content = describeNotification(
        notification({ type: "league_completed", payload }),
      );
      expect(content.title).toBe("Your league has finished!");
    }
    expect(
      describeNotification(
        notification({ type: "badge_promotion", payload: { tier: "wizard" } }),
      ).message,
    ).toContain("new badge tier");
  });

  it("renders SOMETHING for a notification type this build has never seen", () => {
    const content = describeNotification(
      notification({
        type: "server_maintenance" as Notification["type"],
        payload: {},
      }),
    );
    expect(content.title).toBe("Notification");
  });
});

describe("notificationTarget", () => {
  // Winner and non-winner alike land on the LEAGUE page with the winners
  // reveal open. It carries both things a finished-league notification is
  // about — the final standing and, for a winner, the claim button — whereas
  // /rewards shows the payout without ever saying what the league did.
  it("sends a finished league to its reveal, win or lose", () => {
    expect(notificationTarget(notification())).toBe("/leagues/l1?reveal=1");
    expect(
      notificationTarget(
        notification({
          payload: { league_id: "l9", league_name: "x", payout_usdt: "0" },
        }),
      ),
    ).toBe("/leagues/l9?reveal=1");
  });

  // A payload with no league id cannot open a reveal, so it must not pretend
  // to: `/leagues?reveal=1` would put a query param on the dashboard that
  // nothing there reads.
  it("degrades to the dashboard, WITHOUT the reveal param, when the id is missing", () => {
    expect(notificationTarget(notification({ payload: {} }))).toBe("/leagues");
    expect(notificationTarget(notification({ payload: null }))).toBe(
      "/leagues",
    );
  });

  it("routes referrals, badges, and unknown types somewhere sensible", () => {
    expect(notificationTarget(notification({ type: "referral_signup" }))).toBe(
      "/referral",
    );
    expect(notificationTarget(notification({ type: "badge_promotion" }))).toBe(
      "/profile",
    );
    expect(notificationTarget(notification({ type: "badges_lost" }))).toBe(
      "/profile",
    );
    expect(
      notificationTarget(
        notification({ type: "future_type" as Notification["type"] }),
      ),
    ).toBe("/leagues");
  });
});

describe("notificationIcon", () => {
  it("maps each type to its glyph, carrying the badge tier along", () => {
    expect(notificationIcon(notification())).toEqual({ kind: "trophy" });
    expect(
      notificationIcon(
        notification({
          type: "referral_signup",
          payload: { referee_username: "satoshi_jr" },
        }),
      ),
    ).toEqual({ kind: "referral", username: "satoshi_jr" });
    expect(
      notificationIcon(
        notification({ type: "badge_promotion", payload: { tier: "pro" } }),
      ),
    ).toEqual({ kind: "badge", tier: "pro" });
    expect(
      notificationIcon(notification({ type: "badges_lost", payload: {} })),
    ).toEqual({ kind: "streak-lost" });
  });

  it("falls back to the bell for unknown types", () => {
    expect(
      notificationIcon(
        notification({ type: "future_type" as Notification["type"] }),
      ),
    ).toEqual({ kind: "bell" });
  });
});

describe("splitNotifications / unreadNotificationCount", () => {
  const list = [
    notification({ id: "a", read_at: null }),
    notification({ id: "b", read_at: "2026-08-01T13:00:00Z" }),
    notification({ id: "c", read_at: null }),
  ];

  it("splits unread from read, preserving order", () => {
    const split = splitNotifications(list);
    expect(split.unread.map((n) => n.id)).toEqual(["a", "c"]);
    expect(split.read.map((n) => n.id)).toEqual(["b"]);
  });

  it("counts unread and tolerates an absent list", () => {
    expect(unreadNotificationCount(list)).toBe(2);
    expect(unreadNotificationCount(undefined)).toBe(0);
    expect(unreadNotificationCount([])).toBe(0);
  });
});

/**
 * The three types this feature added. The match pair is where the interesting
 * property lives: the SERVER decides won-vs-lost (matchResultType, mirroring
 * matchPoints), and the copy here must never contradict it — including for a
 * draw, which arrives as `match_lost` because there is no third type.
 */

function matchNotification(
  type: "match_won" | "match_lost",
  payload: Record<string, unknown>,
): Notification {
  return notification({
    type,
    payload: {
      league_id: "l1",
      league_name: "Degen Summer",
      round_number: 3,
      opponent_username: "satoshi",
      automatic_win: false,
      ...payload,
    },
  });
}

describe("match result notifications", () => {
  // The sentences themselves live in notifications.matchCopy.json, asserted by
  // notifications.matchCopy.test.ts — the push dispatcher renders the same file
  // and must produce the same words. What stays here is what the panel alone
  // does with a payload the server never sends.

  it("degrades rather than crashing on a malformed match payload", () => {
    for (const payload of [null, undefined, 42, "junk", []]) {
      const content = describeNotification(
        notification({ type: "match_won", payload }),
      );
      expect(content.title).toBe("Your round won");
      expect(content.message.length).toBeGreaterThan(0);
    }
  });

  it("opens the match history rather than the top of the league page", () => {
    expect(
      notificationTarget(matchNotification("match_won", { score: 1 })),
    ).toBe("/leagues/l1#match-history");
  });

  it("colours the icon by outcome", () => {
    expect(notificationIcon(matchNotification("match_won", {}))).toEqual({
      kind: "match",
      won: true,
    });
    expect(notificationIcon(matchNotification("match_lost", {}))).toEqual({
      kind: "match",
      won: false,
    });
  });
});

describe("league_published notifications", () => {
  function published(payload: Record<string, unknown> = {}): Notification {
    return notification({
      type: "league_published",
      payload: {
        league_id: "l7",
        league_name: "Moonshot League",
        entry_fee: 20,
        ...payload,
      },
    });
  }

  it("names the league and points at it", () => {
    expect(describeNotification(published()).title).toBe(
      "Moonshot League is open",
    );
    expect(notificationTarget(published())).toBe("/leagues/l7");
  });

  // Fixed copy regardless of entry fee — matches the push/Telegram copy for (owner, 2026-09-03).
  // the same event.
  it("says the same thing whether or not the league is free to enter", () => {
    expect(describeNotification(published()).message).toBe(
      "Draft your team and join before enrollment closes.",
    );
    expect(describeNotification(published({ entry_fee: 0 })).message).toBe(
      "Draft your team and join before enrollment closes.",
    );
  });

  // A payload from a newer server, or one whose league has been deleted, must
  // route somewhere real rather than to "/leagues/undefined".
  it("falls back to the league list when the id is missing", () => {
    expect(notificationTarget(published({ league_id: undefined }))).toBe(
      "/leagues",
    );
  });
});

describe("streak_at_risk notifications", () => {
  function atRisk(payload: Record<string, unknown> = {}): Notification {
    return notification({
      type: "streak_at_risk",
      payload: { wave_id: "w1", streak: 4, ...payload },
    });
  }

  it("leads with what is about to be lost", () => {
    const content = describeNotification(atRisk());
    expect(content.title).toBe("Your 4-league streak is about to end");
    expect(content.message).toContain("within the hour");
  });

  // "your 1-league streak" reads like a bug. A first streak is just "your
  // streak".
  it("does not say 1-league streak", () => {
    expect(describeNotification(atRisk({ streak: 1 })).title).toBe(
      "Your streak is about to end",
    );
  });

  it("still says something useful with no streak count", () => {
    for (const payload of [null, undefined, 42, "junk", []]) {
      const content = describeNotification(
        notification({ type: "streak_at_risk", payload }),
      );
      expect(content.title).toBe("Your streak is about to end");
      expect(content.message.length).toBeGreaterThan(0);
    }
  });

  /**
   * The dashboard, not a league. A wave mints one league per fee tier, so
   * deep-linking would pick a price on the player's behalf — and this
   * notification is about the wave, not any one of its leagues.
   */
  it("opens the dashboard, where the whole wave is", () => {
    expect(notificationTarget(atRisk())).toBe("/leagues");
  });

  // Distinct from `streak-lost`: this one is still savable, and the icon is
  // the difference between "act now" and "too late".
  it("has its own icon, not the streak-lost one", () => {
    expect(notificationIcon(atRisk())).toEqual({ kind: "streak-at-risk" });
    expect(
      notificationIcon(notification({ type: "badges_lost", payload: {} })),
    ).toEqual({ kind: "streak-lost" });
  });
});

describe("notificationTypeLabel", () => {
  it("labels every type the settings screen can be sent", () => {
    const types: Notification["type"][] = [
      "league_published",
      "streak_at_risk",
      "match_won",
      "match_lost",
      "league_completed",
      "referral_signup",
      "badge_promotion",
      "badges_lost",
    ];
    for (const type of types) {
      const label = notificationTypeLabel(type);
      expect(label.title.length).toBeGreaterThan(0);
      expect(label.description.length).toBeGreaterThan(0);
    }
  });

  // The server owns the list of types, so a newer server can send one this
  // build has never heard of. Its switch must still render — dropping the row
  // would leave a preference the user cannot see or change.
  it("humanises a type this build has never seen", () => {
    const label = notificationTypeLabel(
      "server_maintenance" as Notification["type"],
    );
    expect(label.title).toBe("Server maintenance");
  });
});
