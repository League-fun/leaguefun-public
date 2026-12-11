import type { BadgeTier, Notification, NotificationType } from "./api/types.ts";
import { formatPercentChange, formatUsdcAmount } from "./format.ts";
import { parseAtomicOr0 } from "./money.ts";

/**
 * Notification domain logic. Components render; this decides.
 *
 * `Notification.payload` arrives as `unknown`: it is `json.RawMessage` on the
 * wire, discriminated by `type` (apps/api/pkg/notifications). Every accessor
 * narrows defensively, so a malformed or future payload degrades to generic
 * copy rather than crashing a panel render.
 */

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const MAX_PUSH_NAME_CHARS = 32;

/**
 * Makes a player-chosen name safe in another player's notification.
 * `pushName` in apps/api pkg/push applies the same rule: control and
 * bidirectional-format characters become spaces, and a long name is cut.
 */
function formatPushName(name: string): string {
  const chars = Array.from(
    name
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
      .trim()
      .split(/\s+/)
      .join(" "),
  );
  return chars.length > MAX_PUSH_NAME_CHARS
    ? `${chars.slice(0, MAX_PUSH_NAME_CHARS - 1).join("")}…`
    : chars.join("");
}

/** `xpAwardedBody` in apps/api pkg/push writes the same copy. */
function xpAwardedMessage(payload: Record<string, unknown>): string {
  const leagues = num(payload.leagues);
  const quest = str(payload.quest);
  if (payload.source === "bar" && leagues !== null) {
    return `You completed ${leagues} paid leagues.`;
  }
  if (payload.source === "quest" && quest !== null) {
    return `Quest complete: ${quest}.`;
  }
  if (payload.source === "grant") return "League.fun sent you XP.";
  if (payload.source === "invite") {
    const friend = str(payload.friend);
    return friend !== null
      ? `${formatPushName(friend)} played their first paid league.`
      : "Welcome bonus for joining with an invite.";
  }
  return "Open the Reward Hub to see your XP.";
}

const TIER_LABELS: Record<BadgeTier, string> = {
  rookie: "Rookie",
  expert: "Expert",
  master: "Master",
  pro: "PRO",
};

function tierOf(payload: unknown): BadgeTier | null {
  const tier = str(asRecord(payload).tier);
  return tier !== null && tier in TIER_LABELS ? (tier as BadgeTier) : null;
}

export interface NotificationContent {
  title: string;
  message: string;
}

/** The card's words, derived from type and payload. */
export function describeNotification(n: Notification): NotificationContent {
  const payload = asRecord(n.payload);
  switch (n.type) {
    case "league_completed": {
      const name = str(payload.league_name) ?? "Your league";
      const payout = parseAtomicOr0(str(payload.payout_usdt) ?? "0");
      const rank = num(payload.final_rank);
      const total = num(payload.total_participants);
      const placement =
        rank !== null && total !== null
          ? `You placed ${rank} of ${total}. `
          : "";
      return {
        title: `${name} has finished!`,
        message:
          payout > 0n
            ? `${placement}You won ${formatUsdcAmount(payout)} — claim it on the league page.`
            : `${placement}See the final standings on the league page.`,
      };
    }
    case "referral_signup": {
      const username = str(payload.referee_username) ?? "Someone";
      return {
        title: `${username} used your referral code!`,
        message: "Track their activity on the Referrals page.",
      };
    }
    case "badge_promotion": {
      const tier = tierOf(n.payload);
      return {
        title: "You've been promoted!",
        message: tier
          ? `You are a ${TIER_LABELS[tier]} now! Check your profile.`
          : "You reached a new badge tier! Check your profile.",
      };
    }
    case "badges_lost":
      return {
        title: "You lost your badges",
        message:
          "Your streak was broken — start a new one in your next league.",
      };
    case "xp_awarded": {
      const xp = num(payload.xp);
      return {
        title: xp !== null ? `You earned ${xp} XP` : "You earned XP",
        message: xpAwardedMessage(payload),
      };
    }
    case "league_published": {
      const name = str(payload.league_name) ?? "A new league";
      return {
        title: `${name} is open`,
        message: "Draft your team and join before enrollment closes.",
      };
    }
    case "streak_at_risk": {
      const streak = num(payload.streak);
      return {
        title:
          streak !== null && streak > 1
            ? `Your ${streak}-league streak is about to end`
            : "Your streak is about to end",
        message:
          "Enrollment closes within the hour — join a league to keep it going.",
      };
    }
    case "match_won":
    case "match_lost":
      return describeMatchResult(n.type, payload);
    default:
      // A future notification type must still render, not crash the panel.
      return { title: "Notification", message: "" };
  }
}

/**
 * The two match-result types share a payload, so they share their copy. A draw
 * arrives as `match_lost`, because the server has only the two types, but must
 * not say "lost": the standings credit both sides 0.5.
 */
function describeMatchResult(
  type: "match_won" | "match_lost",
  payload: Record<string, unknown>,
): NotificationContent {
  // Capitalized: every caller below places `league` at the START of a
  // sentence, straight after a period — "...to +9.0%. Your league." A
  // lowercase fallback there is a punctuation error, not a style choice.
  const league = str(payload.league_name) ?? "Your league";
  const round = num(payload.round_number);
  const roundLabel = round !== null ? `Round ${round}` : "Your round";
  const opponent = str(payload.opponent_username) ?? "your opponent";
  const score = num(payload.score);
  const opponentScore = num(payload.opponent_score);
  const automaticWin = payload.automatic_win === true;

  if (automaticWin || opponentScore === null) {
    return {
      title: `${roundLabel} won`,
      message: `You had no opponent this round — the points are yours. ${league}.`,
    };
  }
  if (score !== null && score === opponentScore) {
    return {
      title: `${roundLabel} drawn`,
      message: `You and ${opponent} tied on ${formatScore(score)}. ${league}.`,
    };
  }
  const scoreline =
    score !== null
      ? type === "match_won"
        ? `${formatScore(score)} to ${formatScore(opponentScore)}`
        : `${formatScore(opponentScore)} to ${formatScore(score)}`
      : null;

  return type === "match_won"
    ? {
        title: `${roundLabel} won`,
        message: scoreline
          ? `You beat ${opponent}, ${scoreline}. ${league}.`
          : `You beat ${opponent}. ${league}.`,
      }
    : {
        title: `${roundLabel} lost`,
        message: scoreline
          ? `${opponent} beat you, ${scoreline}. ${league}.`
          : `${opponent} beat you. ${league}.`,
      };
}

/** `score`/`opponent_score` are fractions of portfolio movement, like `Match.score` (see matches.ts's `scoreToPercent`). */
function formatScore(value: number): string {
  return formatPercentChange(value * 100);
}

/**
 * `/leagues/:id` from any payload carrying a `league_id`, falling back to the
 * league list. A payload from a newer server, or one whose league is gone,
 * must route somewhere real rather than to `/leagues/undefined`.
 */
function leagueRoute(payload: unknown): string {
  const leagueId = str(asRecord(payload).league_id);
  return leagueId ? `/leagues/${leagueId}` : "/leagues";
}

/**
 * Where tapping the card goes. The mapping is data so the panel and a future
 * push handler cannot disagree.
 */
export function notificationTarget(n: Notification): string {
  switch (n.type) {
    case "league_completed": {
      // The league page carries both halves this notification is about: the
      // final standing, and the claim button through the winners reveal.
      // `?reveal=1` opens the reveal on arrival, and it is shareable,
      // reloadable and back-button-safe. It is the same url the completed
      // league card links to, so there is one way in.
      const route = leagueRoute(n.payload);
      return route === "/leagues" ? route : `${route}?reveal=1`;
    }
    case "league_published":
      return leagueRoute(n.payload);
    // The list, not a league: a wave mints one league per fee tier, so picking
    // one would be picking a price for the player.
    case "streak_at_risk":
      return "/leagues";
    case "match_won":
    case "match_lost":
      // The league view puts match history below the fold on a phone.
      return `${leagueRoute(n.payload)}#match-history`;
    case "referral_signup":
      return "/referral";
    case "badge_promotion":
    case "badges_lost":
      return "/profile";
    case "xp_awarded":
      return "/reward-hub";
    default:
      return "/leagues";
  }
}

/** What the card's leading icon should be. The tier rides along for badges. */
export type NotificationIcon =
  | { kind: "trophy" }
  | { kind: "new-league" }
  /** A streak about to lapse — urgency, not the loss `streak-lost` reports. */
  | { kind: "streak-at-risk" }
  /** `won` drives the colour, so a loss never renders in the win palette. */
  | { kind: "match"; won: boolean }
  | { kind: "referral"; username: string | null }
  | { kind: "badge"; tier: BadgeTier | null }
  | { kind: "streak-lost" }
  | { kind: "bell" };

export function notificationIcon(n: Notification): NotificationIcon {
  switch (n.type) {
    case "league_completed":
      return { kind: "trophy" };
    case "league_published":
      return { kind: "new-league" };
    case "streak_at_risk":
      return { kind: "streak-at-risk" };
    case "match_won":
      return { kind: "match", won: true };
    case "match_lost":
      return { kind: "match", won: false };
    case "referral_signup":
      return {
        kind: "referral",
        username: str(asRecord(n.payload).referee_username),
      };
    case "badge_promotion":
      return { kind: "badge", tier: tierOf(n.payload) };
    case "badges_lost":
      return { kind: "streak-lost" };
    default:
      return { kind: "bell" };
  }
}

/* --------------------------------- lists ---------------------------------- */

export interface SplitNotifications {
  /** `read_at === null`, original order preserved. */
  unread: Notification[];
  /** Already read — v1's "Past" section. */
  read: Notification[];
}

export function splitNotifications(
  list: readonly Notification[],
): SplitNotifications {
  return {
    unread: list.filter((n) => n.read_at === null),
    read: list.filter((n) => n.read_at !== null),
  };
}

export function unreadNotificationCount(
  list: readonly Notification[] | undefined,
): number {
  return list?.filter((n) => n.read_at === null).length ?? 0;
}

/* ------------------------------ preferences ------------------------------- */

/**
 * The words for one switch on the notification settings screen.
 *
 * Keyed by type, but looked up through `notificationTypeLabel` so an unknown
 * type — one a newer server knows about and this build does not — still
 * renders a usable row instead of disappearing. The server sends the list of
 * types; this only supplies their descriptions, which is the split that lets a
 * new notification type ship without a coordinated frontend release.
 */
export interface NotificationTypeLabel {
  title: string;
  description: string;
}

const NOTIFICATION_TYPE_LABELS: Record<
  NotificationType,
  NotificationTypeLabel
> = {
  league_published: {
    title: "New leagues",
    description: "When a new league is joinable.",
  },
  streak_at_risk: {
    title: "Streak reminders",
    description:
      "An hour before enrollment closes, if sitting out would end your streak.",
  },
  match_won: {
    title: "Matches you win",
    description: "When you take a round off your opponent.",
  },
  match_lost: {
    title: "Matches you lose",
    description: "When a round doesn't go your way.",
  },
  league_completed: {
    title: "League results",
    description: "Final standings, and your prize when you win one.",
  },
  referral_signup: {
    title: "Referral signups",
    description: "When someone joins with your referral code.",
  },
  badge_promotion: {
    title: "Badge promotions",
    description: "When your streak earns you a new tier.",
  },
  badges_lost: {
    title: "Streak lost",
    description: "When a broken streak costs you your badges.",
  },
  xp_awarded: {
    title: "XP rewards",
    description: "When the paid-league bar, a quest or an invite pays you XP.",
  },
};

export function notificationTypeLabel(
  type: NotificationType,
): NotificationTypeLabel {
  return (
    NOTIFICATION_TYPE_LABELS[type] ?? {
      // Turn "some_new_type" into "Some new type" rather than dropping the row.
      title: type.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()),
      description: "",
    }
  );
}
