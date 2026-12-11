import {
  type LeagueLeaderboardEntry,
  type Match,
  type MatchEnemy,
  shortCoinsOf,
} from "./api/types.ts";
import { parseAtomicOr0 } from "./money.ts";

/**
 * Round-by-round match derivation for the joined-league screen.
 *
 * The API has no match-history endpoint: `GET /leagues/:id/teams/me` returns
 * the participant's whole schedule, past and future, inside
 * `TeamParticipation.matches`, in DB order. `/leagues/:id/matches/next`
 * answers a different question: who you play next, with the opponent's
 * `pfp_index` attached.
 *
 * The rules live here as pure functions, because each is a product decision:
 *
 *  - Round numbers come from the chronological order of the full schedule, so
 *    round 3 stays round 3 when the display list hides rounds 4 and 5.
 *  - `upcomingLimit` reveals one future round, so the schedule is not a
 *    spoiler.
 *  - Pending covers two facts: a round in the future, and a past round the
 *    scheduler has not scored yet. Neither may count as a loss, which is what
 *    a naive `score > enemy.score` on nulls does.
 *  - A bye (`enemy === null`) is a win, and the backend awards the points.
 *
 * Scores are fractions of portfolio movement: 0.042 means +4.2%, which is why
 * the card prints `score * 100`.
 */

/** What a resolved round did for the viewer. */
export type MatchOutcome = "win" | "loss" | "draw" | "pending";

/** One side of a match card: the viewer's row, or their opponent's. */
export interface MatchSide {
  /**
   * Privy DID. `null` for the viewer's own side: the team payload never names
   * the player it belongs to, it is implicitly "you".
   */
  id: string | null;
  /** Display name. The viewer's own falls back to "You". */
  username: string;
  /**
   * Profile-icon index for the avatar, or null when unknown. The viewer's own
   * is null unless the caller supplies it.
   */
  pfpIndex: number | null;
  captain: string;
  /** Starters, captain excluded. The captain leads the rendered lineup. */
  players: string[];
  /**
   * The coins on this side that ran Down, off the match row's own set, which
   * is written and rewritten with the captain and players beside it. Ask with
   * `isShort`.
   */
  shortCoins: string[];
  /** The scored portfolio move as a fraction, or null while unresolved. */
  score: number | null;
  /** `score` as a signed percent, or null while unresolved. */
  changePercent: number | null;
  /** True on the winning side of a resolved match. Never true on a draw. */
  winner: boolean;
}

/** A round, resolved into everything the match card renders. */
export interface MatchRound {
  /** 1-based, counted over the full chronological schedule. */
  round: number;
  /** ISO timestamp of the round, straight from the API. */
  time: string;
  /** Milliseconds since epoch, or `Number.NaN` when `time` is unparseable. */
  timeMs: number;
  outcome: MatchOutcome;
  /** Convenience for `outcome === "pending"`, the label the card keys off. */
  pending: boolean;
  /** True when the round is still in the future (not merely unscored). */
  upcoming: boolean;
  /** No opponent was paired this round: an automatic win. */
  bye: boolean;
  you: MatchSide;
  /** null on a bye. */
  opponent: MatchSide | null;
  /** League points earned, or null while unresolved. */
  points: number | null;
}

/** Wins/losses over the rounds a player has actually had scored. */
export interface MatchRecord {
  wins: number;
  losses: number;
  draws: number;
  /** Resolved rounds only: a pending round is not a result yet. */
  played: number;
  /** 0..1, or null when nothing has been scored. */
  winRate: number | null;
}

export interface MatchRoundsOptions {
  /** "now", for deciding which rounds are in the future. */
  nowMs: number;
  /** The viewer's display name. Defaults to "You". */
  username?: string;
  /** The viewer's own profile-icon index, for their side of the card. */
  pfpIndex?: number | null;
  /**
   * How many not-yet-played rounds to reveal. One keeps the rest of the
   * schedule hidden; `Infinity` shows all of it.
   */
  upcomingLimit?: number;
}

/** The viewer's label when no username is known. */
export const VIEWER_LABEL = "You";

/** Parse a match timestamp, tolerating the empty values the DB allows. */
export function matchTimeMs(time: string | null | undefined): number {
  if (typeof time !== "string" || time.length === 0) return Number.NaN;
  return new Date(time).getTime();
}

/**
 * A fractional score as the signed percent the card prints: 0.042 becomes 4.2.
 * Non-finite input and null stay null, because a "0.0%" over missing data
 * reads as a real number.
 */
export function scoreToPercent(
  score: number | null | undefined,
): number | null {
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  return score * 100;
}

/**
 * Has this round been scored? A round is resolved once the viewer's score
 * exists, and the opponent's too when there was one. A bye needs only the
 * viewer's own score.
 */
export function isMatchResolved(match: Match): boolean {
  if (scoreToPercent(match.score) === null) return false;
  if (match.enemy === null) return true;
  return scoreToPercent(match.enemy.score) !== null;
}

/** Is this round still in the future? Unparseable times are treated as past. */
export function isMatchUpcoming(match: Match, nowMs: number): boolean {
  const ms = matchTimeMs(match.time);
  if (Number.isNaN(ms)) return false;
  return ms > nowMs;
}

/**
 * What the round did for the viewer.
 *
 * Order matters: a future round is pending whatever the scores say, because
 * the backend seeds them at 0, and an unresolved past round is pending rather
 * than a 0-0 draw.
 */
export function matchOutcome(match: Match, nowMs: number): MatchOutcome {
  if (isMatchUpcoming(match, nowMs)) return "pending";
  if (!isMatchResolved(match)) return "pending";
  // A bye: nobody to lose to.
  if (match.enemy === null) return "win";
  const mine = match.score as number;
  const theirs = match.enemy.score as number;
  if (mine > theirs) return "win";
  if (mine < theirs) return "loss";
  return "draw";
}

function viewerSide(
  match: Match,
  username: string,
  pfpIndex: number | null,
  resolved: boolean,
): MatchSide {
  return {
    id: null,
    username,
    pfpIndex,
    captain: match.captain,
    players: [...match.players],
    shortCoins: [...shortCoinsOf(match)],
    score: resolved ? match.score : null,
    changePercent: resolved ? scoreToPercent(match.score) : null,
    winner: false,
  };
}

function enemySide(enemy: MatchEnemy, resolved: boolean): MatchSide {
  return {
    id: enemy.id,
    username: enemy.username,
    pfpIndex: enemy.pfp_index,
    captain: enemy.captain,
    players: [...enemy.players],
    shortCoins: [...shortCoinsOf(enemy)],
    score: resolved ? enemy.score : null,
    changePercent: resolved ? scoreToPercent(enemy.score) : null,
    winner: false,
  };
}

/**
 * Resolve one round into its card. `round` is supplied by the caller because
 * numbering is a property of the whole schedule, not of a single row.
 */
export function resolveMatchRound(
  match: Match,
  round: number,
  options: MatchRoundsOptions,
): MatchRound {
  const username = options.username?.trim() || VIEWER_LABEL;
  const outcome = matchOutcome(match, options.nowMs);
  const resolved = outcome !== "pending";

  const you = viewerSide(match, username, options.pfpIndex ?? null, resolved);
  const opponent =
    match.enemy === null ? null : enemySide(match.enemy, resolved);

  you.winner = outcome === "win";
  if (opponent) opponent.winner = outcome === "loss";

  return {
    round,
    time: match.time,
    timeMs: matchTimeMs(match.time),
    outcome,
    pending: outcome === "pending",
    upcoming: isMatchUpcoming(match, options.nowMs),
    bye: match.enemy === null,
    you,
    opponent,
    points: resolved ? match.points : null,
  };
}

/**
 * The match list a card stack renders, in display order.
 *
 * Chronological ascending assigns the round numbers. The returned order is the
 * next unplayed round first, so the thing about to happen is at the top of a
 * phone screen, then played rounds newest to oldest. Rounds beyond
 * `upcomingLimit` are dropped, because the whole future schedule spoils
 * pairings players discover a round at a time.
 */
export function buildMatchRounds(
  matches: readonly Match[],
  options: MatchRoundsOptions,
): MatchRound[] {
  const limit = options.upcomingLimit ?? 1;
  // An undated row needs a defined sort position: a comparator that returns
  // NaN leaves the order to the engine, so the same data renders differently
  // in two browsers.
  //
  // It sorts last chronologically, which puts it first once the played rounds
  // are reversed below. An undated round is a data bug, and the end of the
  // display list is where a bug is easiest to miss. Sorting it earliest would
  // also assert it was round 1.
  //
  // Compared, not subtracted: two undated rows make `Infinity - Infinity` NaN.
  const sortKey = (time: string) => {
    const ms = matchTimeMs(time);
    return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
  };
  const chronological = [...matches].sort((a, b) => {
    const left = sortKey(a.time);
    const right = sortKey(b.time);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });

  const rounds = chronological.map((match, index) =>
    resolveMatchRound(match, index + 1, options),
  );

  const upcoming = rounds.filter((round) => round.upcoming);
  const past = rounds.filter((round) => !round.upcoming);

  return [...upcoming.slice(0, Math.max(0, limit)), ...past.reverse()];
}

/**
 * The win-loss record. Counts resolved rounds only, so a player mid-league is
 * not shown a loss for a round the scheduler has not scored yet.
 */
export function matchRecord(rounds: readonly MatchRound[]): MatchRecord {
  let wins = 0;
  let losses = 0;
  let draws = 0;
  for (const round of rounds) {
    if (round.outcome === "win") wins += 1;
    else if (round.outcome === "loss") losses += 1;
    else if (round.outcome === "draw") draws += 1;
  }
  const played = wins + losses + draws;
  return {
    wins,
    losses,
    draws,
    played,
    winRate: played === 0 ? null : wins / played,
  };
}

/**
 * The viewer's own standings row. Identity is the DID, never the wallet or the
 * username: both can collide or change between rounds.
 */
export function findOwnEntry(
  entries: readonly LeagueLeaderboardEntry[] | null | undefined,
  did: string | null | undefined,
): LeagueLeaderboardEntry | null {
  if (!entries || !did) return null;
  return entries.find((entry) => entry.id === did) ?? null;
}

/**
 * Where the viewer stands in a running league, and what that position pays if
 * the league ended now.
 *
 * Both numbers come off the same standings row, so a card cannot print a rank
 * from one moment and a payout from another. `GET /leagues` carries neither
 * field, so the board is the only source.
 *
 * `fieldSize` is the length of the board the rank was taken from, not
 * `league.participant_count`: the backend computes the two with different
 * queries (`ListByLeague` and `CountBulkByLeagues`), and "#3 of 8" must stay
 * internally consistent when they disagree.
 *
 * Null when there is no row for this player: a signed-out visitor, a board
 * that failed to load, or a join whose participation row has not landed.
 */
export interface LeagueStanding {
  /** Competition rank, 1-indexed. Ties share a rank (see CompetitionRanks). */
  rank: number;
  /** How many players are on the board this rank was taken from. */
  fieldSize: number;
  /** Atomic USDC this rank would pay if the league ended now. */
  expectedPayout: bigint;
}

export function leagueStanding(
  entries: readonly LeagueLeaderboardEntry[] | null | undefined,
  did: string | null | undefined,
): LeagueStanding | null {
  if (!entries) return null;
  const own = findOwnEntry(entries, did);
  if (!own) return null;
  return {
    rank: own.rank,
    fieldSize: entries.length,
    expectedPayout: parseAtomicOr0(own.expected_payout_usdt),
  };
}

/**
 * Case-insensitive standings search. An empty query returns the list itself,
 * not a filtered copy, so a non-searching render does no work.
 */
export function filterLeaderboard(
  entries: readonly LeagueLeaderboardEntry[],
  query: string,
): readonly LeagueLeaderboardEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return entries;
  return entries.filter((entry) =>
    entry.username.toLowerCase().includes(needle),
  );
}

/**
 * The lineup as it is rendered: captain first, then the starters.
 *
 * Every surface that draws a team needs the same order and the same cap, so
 * the spread and the limit live here rather than at each call site.
 */
export function lineupCoinIds(
  side: { captain: string; players: readonly string[] },
  limit = 5,
): string[] {
  return [side.captain, ...side.players].filter(Boolean).slice(0, limit);
}

/**
 * Does this side run `coinId` Down? One membership test for the five surfaces
 * that draw a lineup, for the same reason `lineupCoinIds` exists.
 */
export function isShort(
  side: { shortCoins: readonly string[] } | null | undefined,
  coinId: string,
): boolean {
  return side?.shortCoins.includes(coinId) ?? false;
}
