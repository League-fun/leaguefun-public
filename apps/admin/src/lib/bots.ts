/**
 * Bot players (docs/DECISIONS.md, 2026-12-03). The panel sets how many bots a
 * competition holds. The API plans each join, and the scheduler writes it.
 */

/** The counts the form offers as one click. */
export const BOT_PRESETS = [10, 20, 50, 100] as const;

/** The largest bot count a schedule or competition can hold. */
export const MAX_BOTS = 500;

/**
 * Why a bot count cannot be sent, or null when it can. `max` is the API's
 * limit, from the `max_bots` it answers.
 */
export function botCountIssue(raw: string, max: number): string | null {
  if (raw.trim() === "") return "Enter a number of bots.";
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 0 || count > max) {
    return `Enter a number of bots from 0 to ${max}.`;
  }
  return null;
}

/**
 * Why a schedule cannot carry this bot count, or null when it can. Matches
 * the API's XP-only and Discord rules (docs/DECISIONS.md, 2026-12-04).
 */
export function scheduleBotProblem(input: {
  botCount: number;
  entryFeeCents: number;
  sponsorAmountCents: number;
  discordGated: boolean;
}): string | null {
  const count = input.botCount;
  if (!Number.isInteger(count) || count < 0 || count > MAX_BOTS) {
    return `Enter a number of bots from 0 to ${MAX_BOTS}.`;
  }
  if (count === 0) return null;
  if (input.entryFeeCents > 0 || input.sponsorAmountCents > 0) {
    return "Bots go only into XP-only leagues: entry fee and sponsor seed must be 0.";
  }
  if (input.discordGated) {
    return "Bots cannot join a Discord-gated league.";
  }
  return null;
}

/**
 * The sentence for each refusal code the API returns: the
 * `bots.Refusal*` codes and the endpoint's own codes. An unknown code is
 * shown as it is. `TestPanelNamesEveryBotCode` in apps/api holds the keys
 * equal to the API's codes.
 */
const BOT_REFUSALS: Record<string, string> = {
  not_xp_only:
    "Bots go only into XP-only leagues: free, public, with no sponsor and an empty prize pool.",
  not_live: "The league is not on chain yet. Try again when it is confirmed.",
  hidden: "The league is hidden. Show it before you add bots.",
  cancelled: "The league is cancelled.",
  discord_gated: "The league needs a Discord role, and a bot cannot hold one.",
  enrollment_closed:
    "Enrollment has closed. A bot can only join while enrollment is open.",
  enrollment_closing:
    "Enrollment closes in less than 2 minutes, too soon for a bot to join.",
  too_few_coins:
    "The league has fewer than 5 coins, so a bot cannot pick a team.",
  league_started:
    "The league has started. Joined bots are in matches and stay; only bots that have not joined yet can go.",
  game_mode_not_built: "Bots are not built for this game mode yet.",
  no_free_name: "No free bot name was found. Try a smaller number.",
  bots_changed:
    "The bots changed after the page showed them, for example a bot joined or another operator saved. Load the page again and save again.",
};

/** The operator's sentence for a refusal code. */
export function botRefusalText(code: string): string {
  return BOT_REFUSALS[code] ?? code;
}

/** What a save does, in one line, for the confirmation step. */
export function botChangeSummary(
  current: number,
  target: number,
  canRemoveJoined: boolean,
  joined: number,
): string {
  if (target === current) return "The bot count stays the same.";
  if (target > current) {
    return `Adds ${target - current} bots. They join at spread-out times before enrollment closes.`;
  }
  const remove = current - target;
  const planned = current - joined;
  if (remove > planned && !canRemoveJoined) {
    return `Removes ${remove} bots, but only ${planned} have not joined yet. The save will be refused.`;
  }
  return `Removes ${remove} bots. Bots that have not joined go first.`;
}
