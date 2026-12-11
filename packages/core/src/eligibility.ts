import type { ApiErrorCode } from "./api/client.ts";
import type { DiscordGate, JoinRefusal, League } from "./api/types.ts";
import { formatMinXp } from "./format.ts";
import { isFreeEntry } from "./money.ts";

/** The entry requirements of a league that the API checks before a join. */
export interface LeagueGate {
  discord: DiscordGate | null;
  /** Lifetime XP the player needs; 0 is no XP requirement. */
  minXp: number;
  /**
   * A free league with no entry code. Its XP gate is the one the Reward Hub
   * quests fill (docs/DECISIONS.md, 2026-11-20, row 1).
   */
  freePublic?: boolean;
}

export type GateAction =
  | { kind: "link_discord" }
  | { kind: "join_server"; url: string }
  | { kind: "need_role"; roles: string[] }
  /** `rewardHub`: the Reward Hub quests can earn the XP this gate needs. */
  | { kind: "need_xp"; minXp: number; xp: number | null; rewardHub: boolean }
  | { kind: "blocked"; message: string }
  | { kind: "retry" };

export type GatedLeagueAccess =
  | { kind: "sign_in" }
  | { kind: "check_eligibility" }
  | { kind: "open" };

/** A league's minimum XP; a missing, negative, or non-finite value is no gate. */
export function minXpOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/** The league's gate, or null when any signed-in player can try to join. */
export function leagueGate(
  league: Pick<League, "discordGate" | "min_xp"> &
    Partial<Pick<League, "entry_fee" | "entry_code">>,
): LeagueGate | null {
  const discord = league.discordGate ?? null;
  const minXp = minXpOf(league.min_xp);
  if (discord === null && minXp === 0) return null;
  const freePublic =
    league.entry_fee !== undefined &&
    isFreeEntry(league.entry_fee) &&
    !league.entry_code;
  return { discord, minXp, freePublic };
}

/** The badge text for an XP requirement, for example "100+ XP". */
export function xpGateLabel(minXp: number): string {
  return `${formatMinXp(minXp)}+ XP`;
}

export function gatedLeagueAccess(
  authenticated: boolean,
  eligible: boolean | undefined,
): GatedLeagueAccess {
  if (!authenticated) return { kind: "sign_in" };
  if (eligible === true) return { kind: "open" };
  return { kind: "check_eligibility" };
}

// A refusal missing from API_ERROR_CODES reaches the join flow as a null code.
const JOIN_REFUSALS: readonly (JoinRefusal & ApiErrorCode)[] = [
  "entry_code_invalid",
  "discord_not_linked",
  "discord_not_member",
  "discord_missing_role",
  "discord_account_too_new",
  "discord_already_entered",
  "discord_unavailable",
  "xp_too_low",
];

export function isJoinRefusal(value: unknown): value is JoinRefusal {
  return (
    typeof value === "string" &&
    (JOIN_REFUSALS as readonly string[]).includes(value)
  );
}

/** `xp` is the player's XP from the eligibility check, or null before it answers. */
export function gateAction(
  refusal: JoinRefusal,
  gate: LeagueGate,
  xp: number | null = null,
): GateAction {
  switch (refusal) {
    case "entry_code_invalid":
      return { kind: "blocked", message: "Invalid or missing entry code." };
    case "xp_too_low":
      return {
        kind: "need_xp",
        minXp: gate.minXp,
        xp: typeof xp === "number" && Number.isFinite(xp) ? xp : null,
        rewardHub: gate.freePublic === true,
      };
    case "discord_not_linked":
      return { kind: "link_discord" };
    case "discord_not_member":
      return gate.discord?.inviteUrl
        ? { kind: "join_server", url: gate.discord.inviteUrl }
        : {
            kind: "blocked",
            message: `Join the ${gate.discord?.guildName ?? "community"} Discord to enter.`,
          };
    case "discord_missing_role":
      return { kind: "need_role", roles: [...(gate.discord?.roleNames ?? [])] };
    case "discord_account_too_new":
      return {
        kind: "blocked",
        message: "Your Discord account is too new for this league.",
      };
    case "discord_already_entered":
      return {
        kind: "blocked",
        message: "This Discord account already entered this league.",
      };
    case "discord_unavailable":
      return { kind: "retry" };
  }
}
