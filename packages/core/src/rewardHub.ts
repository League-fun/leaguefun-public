/**
 * Reward Hub decisions (docs/DECISIONS.md, 2026-11-20). The API decides each
 * quest's state; this module decides what the page offers for it, and the
 * copy for a refused claim.
 */

import type { ApiErrorCode } from "./api/client.ts";
import type {
  InviteStatus,
  Quest,
  RewardHub,
  RewardHubInvite,
  XPHistoryRow,
} from "./api/types.ts";
import { formatMultiplier } from "./badges.ts";
import { formatLp, formatXp } from "./format.ts";
import { X_CHECK_UNAVAILABLE_COPY } from "./identity.ts";

/** The public invite to the League.fun Discord server. */
export const LEAGUEFUN_DISCORD_INVITE = "https://discord.gg/wChwkCryVJ";

/**
 * What the page offers for a quest.
 * - `verify`: the claim checks an X or Discord account first. `url` opens the
 *   account to follow or the server to join, when the quest has one.
 * - `open`: the repost quest waits for the player to open the post.
 * - `claim`: the player met the condition; a claim pays.
 * - `progress`: the condition is not met yet.
 * - `done`: every level is paid.
 * - `none`: this server cannot verify the quest, or the player is banned.
 */
export type QuestAction =
  | { kind: "verify"; account: "x" | "discord"; url: string | null }
  | { kind: "open"; url: string }
  | { kind: "claim" }
  | { kind: "progress"; progress: number; target: number }
  | { kind: "done" }
  | { kind: "none" };

/**
 * The key of one quest's "opened" mark. A new repost post is a new key, so
 * opening an older post does not unlock the claim for a newer one.
 */
export function questOpenKey(quest: Pick<Quest, "id" | "post_id">): string {
  return `${quest.id}:${quest.post_id ?? ""}`;
}

/**
 * A banned player is offered nothing to claim. `opened` holds the
 * `questOpenKey` of each post the player opened on this visit.
 */
export function questAction(
  quest: Quest,
  banned = false,
  opened: ReadonlySet<string> = new Set(),
): QuestAction {
  switch (quest.state) {
    case "completed":
      return { kind: "done" };
    case "unavailable":
      return { kind: "none" };
    case "locked":
      return {
        kind: "progress",
        progress: quest.progress,
        target: quest.target,
      };
  }
  if (banned) return { kind: "none" };
  if (quest.state === "claimable") {
    // The server marks the repost claimable once the follow is paid. The
    // founder pays the click, so the click is the condition: until the
    // player opens the post, there is nothing to claim (docs/DECISIONS.md,
    // 2026-11-24).
    if (
      quest.kind === "repost" &&
      quest.url !== "" &&
      !opened.has(questOpenKey(quest))
    ) {
      return { kind: "open", url: quest.url };
    }
    return { kind: "claim" };
  }
  if (quest.kind === "discord_join") {
    return {
      kind: "verify",
      account: "discord",
      url: quest.url === "" ? LEAGUEFUN_DISCORD_INVITE : quest.url,
    };
  }
  return {
    kind: "verify",
    account: "x",
    url: quest.url === "" ? null : quest.url,
  };
}

/**
 * The progress line of a locked quest: "4 of 6 wins". A quest with one
 * condition has no count to show.
 */
export function questProgressLabel(quest: Quest): string {
  if (quest.kind === "repost") return "Follow League.fun on X first";
  const counted = `${quest.progress} of ${quest.target}`;
  switch (quest.kind) {
    case "win_ladder":
      return `${counted} ${quest.target === 1 ? "win" : "wins"}`;
    case "win_streak":
      return `${counted} wins in a row`;
  }
  return quest.target > 1 ? counted : "Not done yet";
}

/**
 * The in-app page where the player works toward a quest, such as `/leagues`.
 * An operator sets the URL, so only a same-origin path counts.
 */
export function questLink(quest: Quest): string | null {
  // A browser reads a backslash as "/" and drops tabs and newlines, so a path
  // such as "/\host" leaves the site. validQuestURL in apps/api applies the same rule.
  return /^\/(?![/\\])[^\\\s\p{Cc}]*$/u.test(quest.url) ? quest.url : null;
}

/**
 * XP to two decimals, rounded down, as the API rounds the XP of a gate
 * refusal: a player with 99.999 XP is not shown "100.00" while the gate still
 * refuses them.
 */
export function formatXpDown(xp: number): string {
  if (!Number.isFinite(xp)) return formatXp(0);
  return formatXp(Math.floor(Math.round(xp * 10_000) / 100) / 100);
}

/** An XP reward: "50", "1,600", or "12.50" when it is not whole. */
export function formatXpReward(xp: number): string {
  return Number.isInteger(xp) ? xp.toLocaleString("en-US") : formatXp(xp);
}

/** The paid-league bar's place in its current block of leagues. */
export interface PaidLeagueBar {
  /** Leagues done in the current block, 0 to `per - 1`. */
  done: number;
  per: number;
  /** "2 of 5 paid leagues — next +50 XP". */
  label: string;
  /** The bar's accessible name. */
  name: string;
}

export function paidLeagueBar(
  bar: RewardHub["bar"],
  banned = false,
): PaidLeagueBar {
  const per = Math.max(bar.per, 1);
  const done = Math.min(Math.max(bar.completed - (bar.next_at - per), 0), per);
  // A banned player's milestones pay 0 XP, so the bar promises none.
  return {
    done,
    per,
    label: banned
      ? `${done} of ${per} paid leagues`
      : `${done} of ${per} paid leagues — next +${formatXpReward(bar.xp_per)} XP`,
    name: banned
      ? "Paid leagues played"
      : "Paid leagues toward the next XP reward",
  };
}

/** The quest counts of the page's header. */
export interface QuestSummary {
  total: number;
  done: number;
  /** Quests a claim pays now. A banned player has none. */
  ready: number;
}

export function questSummary(
  hub: Pick<RewardHub, "quests" | "banned">,
  opened: ReadonlySet<string> = new Set(),
): QuestSummary {
  let done = 0;
  let ready = 0;
  for (const quest of hub.quests) {
    const action = questAction(quest, hub.banned, opened);
    if (action.kind === "done") done += 1;
    if (action.kind === "claim") ready += 1;
  }
  return { total: hub.quests.length, done, ready };
}

/** The controls of one quest card. */
export interface QuestControls {
  /** The account to link before a claim can pass, or null. */
  link: "x" | "discord" | null;
  /** The external page to open: the account to follow, the server to join. */
  open: { url: string; label: string } | null;
  /** The claim button's label, or null when there is nothing to claim. */
  claim: string | null;
  /** The in-app page where the player works toward a locked quest. */
  go: string | null;
  /**
   * The claim waits until the player opens `open`. The repost quest pays the
   * click and checks no repost (docs/DECISIONS.md, 2026-11-21).
   */
  openFirst: boolean;
}

/** The labels of a verify quest, and the refusal that asks for a link. */
const VERIFY_CONTROLS = {
  x: { notLinked: "x_not_linked", open: "Open X", claim: "I followed" },
  discord: {
    notLinked: "discord_not_linked",
    open: "Open Discord",
    claim: "I joined",
  },
} as const satisfies Record<
  "x" | "discord",
  { notLinked: ApiErrorCode; open: string; claim: string }
>;

/**
 * `linked` is what the session knows about the player's X and Discord
 * accounts: null where this build cannot link them. `refusal` is the code of
 * the last refused claim of this quest.
 */
export function questControls(
  quest: Quest,
  action: QuestAction,
  linked: { x: boolean | null; discord: boolean | null },
  refusal: ApiErrorCode | null,
): QuestControls {
  const none: QuestControls = {
    link: null,
    open: null,
    claim: null,
    go: null,
    openFirst: false,
  };
  switch (action.kind) {
    case "open":
      return {
        ...none,
        open: { url: action.url, label: "Open post" },
        claim: "Claim",
        openFirst: true,
      };
    case "claim":
      if (quest.kind === "repost" && quest.url !== "") {
        return {
          ...none,
          open: { url: quest.url, label: "Open post" },
          claim: "Claim",
        };
      }
      return { ...none, claim: "Claim" };
    case "progress":
      return { ...none, go: questLink(quest) };
    case "done":
    case "none":
      return none;
  }
  const verify = VERIFY_CONTROLS[action.account];
  const unlinked =
    linked[action.account] === false || refusal === verify.notLinked;
  return {
    ...none,
    link: unlinked ? action.account : null,
    open: action.url ? { url: action.url, label: verify.open } : null,
    claim: verify.claim,
  };
}

/** The status chip of a quest card, or null when the card needs none. */
export function questStateLabel(
  quest: Quest,
  banned = false,
  opened: ReadonlySet<string> = new Set(),
): string | null {
  switch (quest.state) {
    case "completed":
      return "Completed";
    case "claimable":
      // A banned player has no claim control (XP_PAUSED_COPY).
      if (banned) return null;
      return questAction(quest, banned, opened).kind === "open"
        ? "Open the post first"
        : "Ready to claim";
    case "locked":
      return questProgressLabel(quest);
    case "unavailable":
      return quest.kind === "repost"
        ? "No post to repost yet"
        : "Not available now";
    case "available":
      return null;
  }
}

/** What a banned player sees (docs/DECISIONS.md, 2026-11-20, row 18). */
export const XP_PAUSED_COPY =
  "Your XP is paused. You can still play leagues and claim prizes, but you get no new XP.";

/** The copy for a refused claim. The X refusals name no account limit. */
export function questClaimMessage(code: ApiErrorCode | null): string {
  switch (code) {
    case "x_not_linked":
      return "Connect your X account, then try again.";
    case "x_not_following":
      return "We could not see the follow yet. Follow the account, then try again.";
    case "x_account_not_eligible":
      return "This X account cannot complete the quest.";
    case "x_check_unavailable":
      return X_CHECK_UNAVAILABLE_COPY;
    case "discord_not_linked":
      return "Link your Discord account, then try again.";
    case "discord_not_member":
      return "Join the League.fun Discord server, then try again.";
    case "discord_unavailable":
      return "We can't check Discord right now. Try again in a minute.";
    case "quest_unavailable":
      return "We can't check this quest right now. Try again in a minute.";
    case "quest_account_used":
      return "This X or Discord account already completed the quest for another League.fun player.";
    case "quest_claimed":
      return "You already claimed this quest.";
    case "quest_locked":
      return "You have not completed this quest yet.";
    case "xp_banned":
      return "Your account cannot get new XP.";
    case "quest_not_found":
      return "This quest is not available.";
    case "quest_post_replaced":
      return "A newer post replaced this one. Open the new post, then claim.";
    case "post_id_required":
      return "Refresh the page, then try again.";
    default:
      return "We could not check the quest. Try again.";
  }
}

/** The confirmation after a claim pays. */
export function questClaimedMessage(xp: number): string {
  // A ladder claim pays one level and the quest goes on, so the toast does
  // not say the quest is complete.
  return `You got ${formatXpReward(xp)} XP.`;
}

/** The one line for the XP from before the ledger (row 22). */
export const EARLIER_XP_LABEL = "XP before the Reward Hub";

/** One XP history row as the page shows it. */
export interface XpHistoryEntry {
  title: string;
  /** The league's LP and multiplier, or a quest's level. */
  detail: string | null;
}

export function xpHistoryEntry(row: XPHistoryRow): XpHistoryEntry {
  switch (row.source) {
    case "league": {
      const parts: string[] = [];
      if (row.lp !== null) parts.push(`${formatLp(row.lp)} LP`);
      if (row.multiplier !== null) parts.push(formatMultiplier(row.multiplier));
      return {
        title: row.league_name ?? "League result",
        detail: parts.length > 0 ? parts.join(" ") : null,
      };
    }
    case "quest":
      return {
        title: row.quest_title ?? "Quest",
        // A ladder level's key is its win count, so it reads as wins.
        detail:
          row.level !== null && row.level > 1 ? `${row.level} wins` : null,
      };
    case "bar":
      return { title: "Paid-league bar", detail: null };
    case "grant":
      return { title: "XP from League.fun", detail: null };
    case "invite":
      // The inviter's row names the friend's account; the friend's row is
      // the welcome bonus.
      return {
        title:
          row.ref_id === "welcome" ? "Invite welcome bonus" : "Invite reward",
        detail: null,
      };
  }
}

/** The label of an invited friend's status. A void reason is never shown. */
export function inviteStatusLabel(status: InviteStatus): string {
  switch (status) {
    case "joined":
      return "Joined";
    case "played":
      return "Played";
    case "rewarded":
      return "Rewarded";
    case "in_review":
      return "In review";
  }
}

/** The badge tone of an invited friend's status. */
export function inviteStatusTone(
  status: InviteStatus,
): "neutral" | "accent" | "success" | "warn" {
  switch (status) {
    case "joined":
      return "neutral";
    case "played":
      return "accent";
    case "rewarded":
      return "success";
    case "in_review":
      return "warn";
  }
}

/** The line that says what an invite pays, and when. */
export function inviteCopy(
  invite: Pick<RewardHubInvite, "inviter_xp" | "friend_xp">,
): string {
  return `You get +${formatXpReward(invite.inviter_xp)} XP when a friend finishes their first paid league. Your friend gets +${formatXpReward(invite.friend_xp)} XP after following League.fun on X.`;
}

/** The empty state of the invite list. */
export const INVITE_EMPTY_COPY =
  "No invited friends yet. Share your link: a friend who signs up with it shows here. Friends who signed up with a PRO referral code do not count here.";
