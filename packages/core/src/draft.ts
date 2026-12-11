import type {
  JoinLeagueRequest,
  League,
  SupportedCoin,
  User,
} from "./api/types.ts";
import { isCustomLeague, leaguePhase } from "./leagues.ts";

/**
 * Drafting a team: 1 captain + 4 players, and a bench of exactly 3 or none.
 * The captain scores double. Coins come from the league's own
 * `supported_coins`, and each coin may be used once.
 *
 * Every rule mirrors the backend's gate in `HandleJoinLeague`
 * (apps/api/api/handlers/leagues.go), so the CTA and the API cannot disagree
 * about whether a team is submittable.
 *
 * Only the player sets the captain. No role button, repair, or removal sets
 * the captain slot on the player's behalf, and an empty captain slot is a
 * legal state that `validateDraft` reports. The two paths that fill the slot
 * without a Captain press are the player's own whole-team actions: a tap in
 * `pickCoin` and an auto-pick in `autoDraft`. The rule lives in docs/DECISIONS.md
 * ("2026-09-06 — Owner: only the player sets the captain") and in
 * packages/core/CLAUDE.md ("Only the player sets the captain").
 */

/** Outfield players besides the captain. */
export const DRAFT_PLAYER_SLOTS = 4;

/** Captain + players: the starting five. */
export const DRAFT_STARTER_SLOTS = DRAFT_PLAYER_SLOTS + 1;

/**
 * All or nothing: a regime that allows a bench requires the whole bench. The
 * backend rejects 1 or 2 with "must provide exactly 3".
 */
export const DRAFT_RESERVE_SLOTS = 3;

/** Why the bench is closed. Null when reserves are in play. */
export type ReserveLockReason =
  /** Scheduled league, viewer is not PRO. PRO opens the bench. */
  | "needs_pro"
  /** Custom league created with super_subs off. Nothing the viewer can do. */
  | "league_disallows";

export interface ReservePolicy {
  /** True when the bench must be filled. Reserves are never optional. */
  allowed: boolean;
  /** Bench slots to render: 3 when allowed, 0 when locked. */
  slots: number;
  lockedReason: ReserveLockReason | null;
}

/**
 * Which reserve regime this league runs for this viewer. The backend's three
 * branches:
 *
 *   custom + super_subs=true   → every user must submit exactly 3 reserves.
 *   custom + super_subs=false  → no user may submit reserves, PRO included.
 *   scheduled (no entry code)  → PRO must submit exactly 3, non-PRO none.
 *
 * There is no partial bench. `super_subs` arrives as JSON null on scheduled
 * leagues, so the check is `=== true` and never reads null as "false,
 * therefore forbidden".
 */
export function reservePolicy(
  league: League,
  viewer: { isPro: boolean },
): ReservePolicy {
  if (isCustomLeague(league)) {
    return league.super_subs === true
      ? { allowed: true, slots: DRAFT_RESERVE_SLOTS, lockedReason: null }
      : { allowed: false, slots: 0, lockedReason: "league_disallows" };
  }
  return viewer.isPro
    ? { allowed: true, slots: DRAFT_RESERVE_SLOTS, lockedReason: null }
    : { allowed: false, slots: 0, lockedReason: "needs_pro" };
}

/**
 * PRO as the backend defines it (`badges.UserIsPro`): the claimed badge is
 * `pro`. An earned but unclaimed badge grants nothing, and paid PRO also lands
 * in `claimed_badge`.
 */
export function isProUser(user: User | null | undefined): boolean {
  return user?.claimed_badge === "pro";
}

/**
 * A coin as the draft screen needs it. `symbol` can be empty on the wire when
 * the CoinGecko symbol lookup failed, so `label` is the always-renderable
 * ticker.
 */
export interface DraftCoin {
  /** CoinGecko id — the key the API and the team payload use. */
  id: string;
  /** Uppercase ticker, or the id upper-cased when the API sent none. */
  label: string;
  /** Display name derived from the id. */
  name: string;
  /** Live USD price, when the market source resolved one. */
  price?: number;
  /** 24h change as a percent (-3.2 = down 3.2%). */
  change24h?: number;
  /**
   * The last 24 hourly closes, oldest first. Absent when the market source
   * resolved no price, empty when it resolved one with no history.
   */
  sparkline24h?: number[];
  /**
   * CoinGecko's logo URL, off `SupportedCoin.image`, absent when the API sent
   * none. Coin identity comes from our own API, so a rate-limited CoinGecko
   * cannot blank a logo.
   */
  image?: string;
}

/** Title-case a CoinGecko id for display: "avalanche-2" → "Avalanche 2". */
function nameFromId(id: string): string {
  return id
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * The league's coin pool, ready to render. Prices are optional and additive:
 * the market source is a third party, so a coin with no price still drafts.
 */
export function draftCoins(
  coins: readonly SupportedCoin[],
  prices?: Record<
    string,
    { usd: number; change24h?: number; sparkline24h?: number[] }
  >,
): DraftCoin[] {
  return coins.map((coin) => {
    const market = prices?.[coin.id];
    return {
      id: coin.id,
      label: (coin.symbol || coin.id).toUpperCase(),
      name: nameFromId(coin.id),
      ...(market
        ? {
            price: market.usd,
            // An absent 24h change stays absent, so `sortCoins` and
            // `autoDraft` leave the coin out instead of ranking it as a 0%
            // mover.
            ...(market.change24h !== undefined
              ? { change24h: market.change24h }
              : {}),
            sparkline24h: market.sparkline24h ?? [],
          }
        : {}),
      // Omitted rather than empty-stringed, so `coin.image` is falsy in one
      // way only.
      ...(coin.image ? { image: coin.image } : {}),
    };
  });
}

/** Substring match over ticker, name and id. Empty query returns everything. */
export function filterCoins(
  coins: readonly DraftCoin[],
  query: string,
): DraftCoin[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...coins];
  return coins.filter(
    (coin) =>
      coin.label.toLowerCase().includes(needle) ||
      coin.name.toLowerCase().includes(needle) ||
      coin.id.toLowerCase().includes(needle),
  );
}

export type DraftCoinSort = "default" | "symbol" | "gainers" | "losers";

/**
 * `default` keeps the league's own `supported_coins` order. Every pool the
 * product builds comes from CoinGecko's top list, so that order is market-cap
 * rank as the league was built, which is the label the draft screen shows. A
 * pool posted straight to the API with `mode: "manual"` keeps whatever order
 * it was sent in. Coins with no price sort last under the price-based orders
 * rather than counting as 0% movers.
 */
export function sortCoins(
  coins: readonly DraftCoin[],
  sort: DraftCoinSort,
): DraftCoin[] {
  const list = [...coins];
  switch (sort) {
    case "symbol":
      return list.sort((a, b) => a.label.localeCompare(b.label));
    case "gainers":
      return list.sort(byChange(-1));
    case "losers":
      return list.sort(byChange(1));
    default:
      return list;
  }
}

function byChange(direction: 1 | -1) {
  return (a: DraftCoin, b: DraftCoin): number => {
    const left = a.change24h;
    const right = b.change24h;
    if (left === undefined && right === undefined) return 0;
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return (left - right) * direction;
  };
}

/**
 * The team under construction. `captain` is held apart from `players` rather
 * than being `players[0]`: a positional captain means every reorder silently
 * re-captains the team. `players` and `reserves` are in pick order.
 */
export interface DraftState {
  captain: string | null;
  players: string[];
  reserves: string[];
  /**
   * The coins on this team that run Down (short). Everything else is Up.
   *
   * A SET, not a per-slot flag, because the direction belongs to the coin and
   * not to the slot: a swap moves a coin between the bench and the starters
   * and must not change what it bets on. The wire name is `short_coins` and
   * the same rule holds there.
   *
   * INVARIANT: `shortCoins ⊆ draftCoinIds(state)`. Every function in this file
   * that removes a coin from the team removes it from here too, so a direction
   * can never outlive the pick it belongs to.
   */
  shortCoins: string[];
}

export function emptyDraft(): DraftState {
  return { captain: null, players: [], reserves: [], shortCoins: [] };
}

/** Which way a coin bets. "up" is the default and the whole of today's game. */
export type CoinDirection = "up" | "down";

/** The direction of one coin. An unpicked coin reads as Up. */
export function directionOf(state: DraftState, coinId: string): CoinDirection {
  return state.shortCoins.includes(coinId) ? "down" : "up";
}

/**
 * Set one coin's direction.
 *
 * A coin that is not on the team is a no-op: a direction with no pick behind
 * it would break the `shortCoins ⊆ draftCoinIds` invariant, and the UI only
 * offers the control on a picked coin anyway. Setting the direction a coin
 * already has returns the SAME object, so a caller can rely on identity to
 * skip a re-render.
 */
export function setDirection(
  state: DraftState,
  coinId: string,
  direction: CoinDirection,
): DraftState {
  if (!isPicked(state, coinId)) return state;
  const isDown = state.shortCoins.includes(coinId);
  if (isDown === (direction === "down")) return state;
  return {
    ...state,
    shortCoins:
      direction === "down"
        ? [...state.shortCoins, coinId]
        : state.shortCoins.filter((id) => id !== coinId),
  };
}

/**
 * `shortCoins` narrowed to the coins actually on `team`.
 *
 * The state functions keep the invariant on their own; this is what makes it
 * hold at every boundary that BUILDS a state rather than editing one —
 * `reconcileDraft` after a league shrinks, and `toJoinTeam` on the way to the
 * wire, where an id the backend does not see on the team is a 400.
 */
function keepShortCoinsOnTeam(
  shortCoins: readonly string[],
  team: readonly string[],
): string[] {
  const onTeam = new Set(team);
  return shortCoins.filter((id) => onTeam.has(id));
}

/** Every coin currently on the team, in slot order. */
export function draftCoinIds(state: DraftState): string[] {
  return [
    ...(state.captain ? [state.captain] : []),
    ...state.players,
    ...state.reserves,
  ];
}

/**
 * Whether a pick is worth asking about before it is thrown away — the
 * predicate behind the draft screen's "Exit and save your team?" guard.
 */
export function hasDraftProgress(state: DraftState): boolean {
  return draftCoinIds(state).length > 0;
}

export type DraftSlotKind = "captain" | "player" | "reserve";

export interface DraftSlot {
  kind: DraftSlotKind;
  /** 0-based position within its kind. The captain slot is always index 0. */
  index: number;
  coinId: string | null;
  /** A reserve slot the current regime forbids. Rendered, but not fillable. */
  locked: boolean;
}

/**
 * The slot grid the UI renders. Locked reserve slots are still returned so the
 * bench can be shown with a reason: a missing row teaches the player nothing
 * about PRO.
 */
export function draftSlots(
  state: DraftState,
  policy: ReservePolicy,
): DraftSlot[] {
  const slots: DraftSlot[] = [
    { kind: "captain", index: 0, coinId: state.captain, locked: false },
  ];
  for (let index = 0; index < DRAFT_PLAYER_SLOTS; index += 1) {
    slots.push({
      kind: "player",
      index,
      coinId: state.players[index] ?? null,
      locked: false,
    });
  }
  const benchSlots = policy.allowed ? policy.slots : DRAFT_RESERVE_SLOTS;
  for (let index = 0; index < benchSlots; index += 1) {
    slots.push({
      kind: "reserve",
      index,
      coinId: policy.allowed ? (state.reserves[index] ?? null) : null,
      locked: !policy.allowed,
    });
  }
  return slots;
}

/** Which slot kind a coin currently occupies, or null when it is unpicked. */
export function slotOf(
  state: DraftState,
  coinId: string,
): DraftSlotKind | null {
  if (state.captain === coinId) return "captain";
  if (state.players.includes(coinId)) return "player";
  if (state.reserves.includes(coinId)) return "reserve";
  return null;
}

export function isPicked(state: DraftState, coinId: string): boolean {
  return slotOf(state, coinId) !== null;
}

/** True when there is nowhere left to put another coin. */
export function isDraftFull(state: DraftState, policy: ReservePolicy): boolean {
  const startersFull =
    state.captain !== null && state.players.length >= DRAFT_PLAYER_SLOTS;
  if (!startersFull) return false;
  return !policy.allowed || state.reserves.length >= policy.slots;
}

/**
 * Add a coin to the first open slot: captain, then players, then the bench.
 * A tap carries no role, so the slot order is the rule, and the captain slot
 * comes first because the captain scores double. Filling the captain slot
 * whenever it is open keeps `isDraftFull` true exactly when a pick has
 * nowhere to go, and it returns a removed captain to the captain slot.
 *
 * It is not a general undo: while the captain slot is open, a starter that is
 * toggled off comes back as the captain, because the captain slot is the
 * first open one.
 *
 * A coin already on the team, or a full team, returns the same state object,
 * so callers can rely on identity to skip a re-render.
 */
export function pickCoin(
  state: DraftState,
  coinId: string,
  policy: ReservePolicy,
): DraftState {
  if (coinId.length === 0 || isPicked(state, coinId)) return state;
  if (state.captain === null) return { ...state, captain: coinId };
  if (state.players.length < DRAFT_PLAYER_SLOTS) {
    return { ...state, players: [...state.players, coinId] };
  }
  if (policy.allowed && state.reserves.length < policy.slots) {
    return { ...state, reserves: [...state.reserves, coinId] };
  }
  return state;
}

/**
 * Remove a coin from wherever it sits. Removing the captain leaves the captain
 * slot empty.
 */
export function removeCoin(state: DraftState, coinId: string): DraftState {
  const kind = slotOf(state, coinId);
  if (kind === null) return state;
  // The coin leaves the team, so its direction leaves with it.
  const shortCoins = state.shortCoins.filter((id) => id !== coinId);
  if (kind === "captain") return { ...state, captain: null, shortCoins };
  if (kind === "player") {
    return {
      ...state,
      players: state.players.filter((id) => id !== coinId),
      shortCoins,
    };
  }
  return {
    ...state,
    reserves: state.reserves.filter((id) => id !== coinId),
    shortCoins,
  };
}

/** Pick if unpicked, remove if picked. What tapping a coin tile does. */
export function toggleCoin(
  state: DraftState,
  coinId: string,
  policy: ReservePolicy,
): DraftState {
  return isPicked(state, coinId)
    ? removeCoin(state, coinId)
    : pickCoin(state, coinId, policy);
}

/**
 * Set a coin already on the team as captain. A starter swaps with the current
 * captain, so the five stay five. A reserve is promoted and the outgoing
 * captain takes its bench place: refusing that would force a remove-then-re-add
 * that loses pick order. An unpicked coin is a no-op.
 *
 * With no captain to swap with, the coin vacates its slot and nothing takes
 * its place: `players` and `reserves` never hold a null, because every write
 * path counts their length. A reserve promoted this way leaves the bench one
 * short, which `validateDraft` reports as `missing_reserves`.
 */
export function setCaptain(state: DraftState, coinId: string): DraftState {
  const kind = slotOf(state, coinId);
  if (kind === null || kind === "captain") return state;
  const previous = state.captain;
  if (kind === "player") {
    return {
      ...state,
      captain: coinId,
      players: handOverSlot(state.players, coinId, previous),
    };
  }
  return {
    ...state,
    captain: coinId,
    reserves: handOverSlot(state.reserves, coinId, previous),
  };
}

/**
 * Give the outgoing captain the promoted coin's slot. With no outgoing
 * captain the slot goes away rather than holding a null, because every write
 * path counts the array's length against the slot limit.
 */
function handOverSlot(
  slots: readonly string[],
  promoted: string,
  outgoing: string | null,
): string[] {
  return outgoing === null
    ? slots.filter((id) => id !== promoted)
    : slots.map((id) => (id === promoted ? outgoing : id));
}

/** Which end of the 24h table to draft from. */
export type AutoDraftBy = "best" | "worst";

/**
 * Fill a whole team from the 24h leaderboard — the draft screen's "Best 24h"
 * and "Worst 24h" buttons. Slot order is `pickCoin`'s on an empty roster: the
 * most extreme mover takes the captain slot, because the captain scores
 * double. The button is the player's, so the captain is still the player's
 * choice.
 *
 * A coin with no `change24h` is not ranked at all. "The market source did not
 * answer" and "the coin did not move" are different facts, which `sortCoins`
 * also refuses to conflate. Fewer ranked coins than slots fills what exists;
 * none ranked returns an empty draft rather than an arbitrary five.
 *
 * Both buttons leave every coin Up. Auto-pick ranks the 24h table and nothing
 * else, and guessing the direction from the same number would turn one click
 * into a bet the player never made. So a "worst" team is a bet on a bounce —
 * five coins that already fell, backed to rise — and a player who wants them
 * Down sets that on each row.
 *
 * Ties break on `label` so the same numbers give the same team. `sort` is
 * stable, but the input order is the caller's view of the pool, which may be
 * filtered or re-sorted.
 */
export function autoDraft(
  coins: readonly DraftCoin[],
  policy: ReservePolicy,
  by: AutoDraftBy,
): DraftState {
  const direction = by === "best" ? -1 : 1;
  const ranked = coins
    .filter((coin) => coin.change24h !== undefined)
    .sort((a, b) => {
      const delta =
        ((a.change24h as number) - (b.change24h as number)) * direction;
      return delta !== 0 ? delta : a.label.localeCompare(b.label);
    })
    .map((coin) => coin.id);

  if (ranked.length === 0) return emptyDraft();

  const benchSlots = policy.allowed ? policy.slots : 0;
  return {
    captain: ranked[0] ?? null,
    players: ranked.slice(1, 1 + DRAFT_PLAYER_SLOTS),
    reserves: ranked.slice(
      1 + DRAFT_PLAYER_SLOTS,
      1 + DRAFT_PLAYER_SLOTS + benchSlots,
    ),
    // Every coin Up — see the note above on why the ranking does not decide it.
    shortCoins: [],
  };
}

/** The three things a coin can be. Mirrors `DraftSlotKind`. */
export type DraftRole = DraftSlotKind;

/**
 * What clicking a role button on a coin does, in one place so the buttons and
 * the slots cannot drift apart.
 *
 *  - The role the coin already has → removes it from the team. On the captain
 *    that empties the captain slot.
 *  - `captain` on any other coin → a coin already on the team goes through
 *    `setCaptain`; a fresh coin replaces the captain, who leaves the team.
 *    The button is about the captain slot only, on a partial roster as much
 *    as on a complete five, so it does not also re-file the coin it
 *    displaces: one click, one role changed (docs/DECISIONS.md,
 *    "2026-09-06 — Owner: only the player sets the captain").
 *  - `player` / `reserve` on the current captain → nothing. The Captain button
 *    is the one that empties the captain slot; these two would do it as a side
 *    effect of a click about a different role.
 *  - Otherwise → move or add when the target has an open slot. A full target
 *    is a no-op, never a silent eviction: with `player` there is no way to
 *    guess which of the four makes way.
 *
 * A coin that MOVES keeps its direction; a coin that LEAVES the team loses it.
 * The direction belongs to the coin and not to the slot, so a promotion off
 * the bench must not silently flip what the coin bets on.
 */
export function assignRole(
  state: DraftState,
  coinId: string,
  role: DraftRole,
  policy: ReservePolicy,
): DraftState {
  if (coinId.length === 0) return state;
  const current = slotOf(state, coinId);
  if (current === role) return removeCoin(state, coinId);

  if (role === "captain") {
    if (current !== null) return setCaptain(state, coinId);
    // The outgoing captain leaves the team, so its direction leaves with it,
    // the same as `removeCoin`.
    return {
      ...state,
      captain: coinId,
      shortCoins: state.shortCoins.filter((id) => id !== state.captain),
    };
  }

  if (current === "captain") return state;

  // A MOVE, not a removal: the coin lands in another slot on the same team, so
  // it keeps its direction. `removeCoin` drops it on the way through, and
  // `state.shortCoins` puts it back — nothing else left the team here (the
  // captain branch returned above), so the original set is still a valid one.
  const detached = current === null ? state : removeCoin(state, coinId);
  const shortCoins = state.shortCoins;
  if (role === "player") {
    if (detached.players.length >= DRAFT_PLAYER_SLOTS) return state;
    return { ...detached, players: [...detached.players, coinId], shortCoins };
  }
  if (!policy.allowed || detached.reserves.length >= policy.slots) return state;
  return { ...detached, reserves: [...detached.reserves, coinId], shortCoins };
}

/** One role button's state, derived rather than re-decided in the component. */
export interface DraftRoleOption {
  role: DraftRole;
  /** The coin currently holds this role — render it filled. */
  selected: boolean;
  /** Clicking would change something. */
  enabled: boolean;
  /**
   * Set when the role is closed off for a reason worth saying. The UI keeps
   * the button pressable and answers with an explanation, because a bare
   * disabled control teaches the player nothing about PRO.
   */
  lockedReason: ReserveLockReason | null;
}

export function draftRoleOptions(
  state: DraftState,
  coinId: string,
  policy: ReservePolicy,
): DraftRoleOption[] {
  const current = slotOf(state, coinId);
  const isCaptain = current === "captain";
  return [
    {
      role: "captain",
      selected: isCaptain,
      // Always actionable: it swaps, promotes, replaces or clears.
      enabled: true,
      lockedReason: null,
    },
    {
      role: "player",
      selected: current === "player",
      enabled:
        current === "player" ||
        (!isCaptain && state.players.length < DRAFT_PLAYER_SLOTS),
      lockedReason: null,
    },
    {
      role: "reserve",
      selected: current === "reserve",
      enabled:
        policy.allowed &&
        (current === "reserve" ||
          (!isCaptain &&
            current !== "player" &&
            state.reserves.length < policy.slots)),
      lockedReason: policy.allowed ? null : policy.lockedReason,
    },
  ];
}

/**
 * Drop any coin the league does not support and any reserve the regime
 * forbids. Called when the league or the viewer's PRO status resolves after a
 * draft was restored: a bench drafted as PRO must not be submitted once PRO is
 * gone, and the backend would reject it.
 *
 * It only drops. A dropped captain leaves the captain slot empty, and an empty
 * slot stays empty.
 */
export function reconcileDraft(
  state: DraftState,
  league: League,
  policy: ReservePolicy,
): DraftState {
  const supported = new Set(league.supported_coins.map((coin) => coin.id));
  const keep = (id: string) => supported.has(id);
  const players = state.players.filter(keep);
  const reserves = policy.allowed ? state.reserves.filter(keep) : [];
  const captain =
    state.captain !== null && supported.has(state.captain)
      ? state.captain
      : null;
  // Coins that just left the team take their direction with them.
  const shortCoins = keepShortCoinsOnTeam(state.shortCoins, [
    ...(captain === null ? [] : [captain]),
    ...players,
    ...reserves,
  ]);
  if (
    captain === state.captain &&
    players.length === state.players.length &&
    reserves.length === state.reserves.length &&
    shortCoins.length === state.shortCoins.length
  ) {
    return state;
  }
  return { captain, players, reserves, shortCoins };
}

export type DraftIssueCode =
  /** The league doesn't offer enough coins to field a legal team. */
  | "pool_too_small"
  /** Enrollment isn't open (upcoming, running, or finished). */
  | "league_closed"
  /** This account already has a team in this league. */
  | "already_joined"
  /** No captain chosen. */
  | "no_captain"
  /** Fewer than four players alongside the captain. */
  | "missing_players"
  /** The regime demands a full bench and it isn't full. */
  | "missing_reserves"
  /** Reserves are present under a regime that forbids them. */
  | "reserves_not_allowed"
  /** A coin appears twice across captain/players/reserves. */
  | "duplicate_coin"
  /** A drafted coin isn't in the league's pool. */
  | "unsupported_coin";

export interface DraftIssue {
  code: DraftIssueCode;
  /** Player-facing sentence. The UI renders this; it does not re-word it. */
  message: string;
}

export interface DraftValidation {
  /** The roster itself is legal — every required slot filled, no conflicts. */
  isComplete: boolean;
  /** Complete AND this league still accepts a join from this viewer. */
  canJoin: boolean;
  /** Most-blocking first. Empty exactly when `canJoin` is true. */
  issues: DraftIssue[];
  /** Starter slots filled, for the "3 of 5" progress line. */
  startersFilled: number;
  startersRequired: number;
  reservesFilled: number;
  reservesRequired: number;
}

export interface DraftContext {
  league: League;
  policy: ReservePolicy;
  nowMs: number;
}

/**
 * Everything wrong with this draft, most-blocking first. League problems come
 * before roster problems: the UI shows `issues[0]` as the reason the CTA is
 * unavailable, and "pick 4 more players" sends a player to do work that cannot
 * help when the league is closed, already joined, or too small to field a team.
 *
 * `isComplete` ignores the league: it answers whether the roster is legal,
 * which is what the slot counters and the panel render.
 */
export function validateDraft(
  state: DraftState,
  context: DraftContext,
): DraftValidation {
  const { league, policy, nowMs } = context;
  const issues: DraftIssue[] = [];
  const rosterIssues: DraftIssue[] = [];

  const picked = draftCoinIds(state);
  const supported = new Set(league.supported_coins.map((coin) => coin.id));

  // League-level: nothing the player drafts can fix these.
  const poolNeeded = DRAFT_STARTER_SLOTS + (policy.allowed ? policy.slots : 0);
  if (league.supported_coins.length < poolNeeded) {
    issues.push({
      code: "pool_too_small",
      message: `This league only lists ${league.supported_coins.length} coins — not enough to field a team.`,
    });
  }
  if (league.joined) {
    issues.push({
      code: "already_joined",
      message: "You're already in this league.",
    });
  } else if (leaguePhase(league, nowMs) !== "enrolling") {
    issues.push({
      code: "league_closed",
      message: "Enrollment isn't open for this league.",
    });
  }

  if (state.captain === null) {
    rosterIssues.push({
      code: "no_captain",
      message: "Pick a captain — they score double.",
    });
  }
  if (state.players.length < DRAFT_PLAYER_SLOTS) {
    const remaining = DRAFT_PLAYER_SLOTS - state.players.length;
    rosterIssues.push({
      code: "missing_players",
      message: `Pick ${remaining} more ${remaining === 1 ? "player" : "players"}.`,
    });
  }
  if (policy.allowed && state.reserves.length !== policy.slots) {
    const remaining = policy.slots - state.reserves.length;
    rosterIssues.push({
      code: "missing_reserves",
      message:
        remaining > 0
          ? `Fill all ${policy.slots} reserve slots — this league needs a full bench.`
          : `This league takes exactly ${policy.slots} reserves.`,
    });
  }
  if (!policy.allowed && state.reserves.length > 0) {
    rosterIssues.push({
      code: "reserves_not_allowed",
      message:
        policy.lockedReason === "needs_pro"
          ? "Reserves are a PRO feature on scheduled leagues."
          : "This league doesn't allow reserves.",
    });
  }
  if (new Set(picked).size !== picked.length) {
    rosterIssues.push({
      code: "duplicate_coin",
      message: "Each coin can only be used once.",
    });
  }
  if (picked.some((id) => !supported.has(id))) {
    rosterIssues.push({
      code: "unsupported_coin",
      message: "One of your coins isn't in this league's pool.",
    });
  }

  const isComplete = rosterIssues.length === 0;
  issues.push(...rosterIssues);

  return {
    isComplete,
    canJoin: issues.length === 0,
    issues,
    startersFilled: (state.captain === null ? 0 : 1) + state.players.length,
    startersRequired: DRAFT_STARTER_SLOTS,
    reservesFilled: state.reserves.length,
    reservesRequired: policy.allowed ? policy.slots : 0,
  };
}

/**
 * The join payload, or null when the draft is not submittable. Null rather
 * than a partial team: this is the single conversion from draft state to the
 * request body, so an incomplete team cannot reach `createJoinFlow`.
 * `reserves` is omitted, not sent empty, when the regime forbids a bench —
 * the wire shape the backend expects.
 *
 * `short_coins` is omitted the same way when every coin is Up, so a team with
 * no Down coin sends the body it sent before directions existed. It is also
 * intersected with the team actually being sent: a bench the regime forbids is
 * dropped above, and an id the backend cannot see on the team is a 400.
 */
export function toJoinTeam(
  state: DraftState,
  context: DraftContext,
): Omit<JoinLeagueRequest, "wallet_address"> | null {
  if (!validateDraft(state, context).canJoin) return null;
  const team: Omit<JoinLeagueRequest, "wallet_address"> = {
    captain: state.captain as string,
    players: [...state.players],
  };
  if (context.policy.allowed && state.reserves.length > 0) {
    team.reserves = [...state.reserves];
  }
  const shortCoins = keepShortCoinsOnTeam(state.shortCoins, [
    team.captain,
    ...team.players,
    ...(team.reserves ?? []),
  ]);
  if (shortCoins.length > 0) {
    team.short_coins = shortCoins;
  }
  if (context.league.entry_code !== null) {
    team.entry_code = context.league.entry_code;
  }
  return team;
}
