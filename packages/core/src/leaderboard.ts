import type { GlobalLeaderboard, LeaderboardEntry, User } from "./api/types.ts";

/**
 * Global-leaderboard pagination and search, kept out of the page so the page
 * only renders.
 *
 * `GET /leaderboard` paginates with `limit`/`offset` and has no search
 * parameter, so the model is: fetch pages incrementally
 * (`globalLeaderboardInfiniteQuery`), merge them with `mergeLeaderboardPages`,
 * and search client-side over what is loaded. Loading every page up front
 * would cost a start-up that grows with sign-ups, because the board ranks
 * zero-XP accounts too.
 */

/**
 * The `getNextPageParam` decision: the offset of the next page, or null when
 * the table is exhausted. Two stop conditions, both needed:
 *
 *  - A short page ends the walk whatever `total` claims. `total` is re-counted
 *    per request, so a board that shrinks between pages could otherwise
 *    promise an offset the API answers with zero rows forever.
 *  - `loaded >= total` ends it when the last page came back full, so a board
 *    sized at an exact multiple of the page size costs no empty request.
 */
export function nextLeaderboardOffset(
  lastPage: GlobalLeaderboard,
  lastOffset: number,
  pageSize: number,
): number | null {
  if (lastPage.entries.length < pageSize) return null;
  const loaded = lastOffset + lastPage.entries.length;
  if (loaded >= lastPage.total) return null;
  return loaded;
}

export interface MergedLeaderboard {
  entries: LeaderboardEntry[];
  /** The server's count of ranked players, from the freshest page. */
  total: number;
}

/**
 * Flattens fetched pages into one list, deduplicated by DID with the first
 * occurrence winning. Offset pagination over a moving board can serve the same
 * player on two pages, which would render twice and break React's keying by
 * `privy_user_id`. The mirror case, a player who climbed between requests and
 * was skipped, cannot be detected client-side and heals on refetch.
 *
 * `total` comes from the last page because it is the freshest count.
 */
export function mergeLeaderboardPages(
  pages: readonly GlobalLeaderboard[],
): MergedLeaderboard {
  const last = pages.at(-1);
  if (!last) return { entries: [], total: 0 };
  const seen = new Set<string>();
  const entries: LeaderboardEntry[] = [];
  for (const page of pages) {
    for (const entry of page.entries) {
      if (seen.has(entry.privy_user_id)) continue;
      seen.add(entry.privy_user_id);
      entries.push(entry);
    }
  }
  return { entries, total: last.total };
}

/**
 * Whether the pinned "your global rank" line has a rank to state.
 *
 * The viewer's own profile is the only input. The board pins the line for
 * everyone, ranks #1-#3 included, so whether the viewer appears in `entries`,
 * how many pages are loaded and whether a search filters them do not enter the
 * decision.
 *
 * `/users/self` is the source: every profile carries its own `global_rank`,
 * derived per request, and the API orders that and the leaderboard by
 * `(xp DESC, privy_user_id ASC)`, so the pinned rank and the viewer's table
 * row cannot disagree.
 *
 * `xp > 0` is the second arm because a board that went back to ranking only
 * scorers would leave a player with XP and no rank. Rank `<= 0` renders as an
 * em dash rather than vanishing.
 */
export function hasGlobalRank(
  profile: Pick<User, "global_rank" | "xp"> | null | undefined,
): boolean {
  if (!profile) return false;
  return profile.global_rank > 0 || profile.xp > 0;
}

/**
 * Case-insensitive search over loaded rows: username, X handle (with or
 * without its "@") and the DID. Both names match on purpose, because
 * `displayIdentity` shows the handle when one is linked and a player known by
 * username must stay findable.
 *
 * An empty query returns the input untouched, not a filtered copy, so a
 * non-searching render does no work. `filterLeaderboard` in matches.ts holds
 * the same contract for the per-league standings row type.
 */
export function searchLeaderboard(
  entries: readonly LeaderboardEntry[],
  query: string,
): readonly LeaderboardEntry[] {
  const needle = query.trim().replace(/^@/, "").toLowerCase();
  if (needle.length === 0) return entries;
  return entries.filter(
    (entry) =>
      entry.username.toLowerCase().includes(needle) ||
      (entry.x_handle?.toLowerCase().includes(needle) ?? false) ||
      entry.privy_user_id.toLowerCase().includes(needle),
  );
}
