import {
  type BadgeTier,
  badgeTierForMultiplier,
  displayIdentity,
  formatRank,
  formatWinRate,
  formatXp,
  globalLeaderboardInfiniteQuery,
  hasGlobalRank,
  type LeaderboardEntry,
  leaguesPlayed,
  mergeLeaderboardPages,
  rankMovement,
  searchLeaderboard,
  selfQuery,
  type User,
} from "@leaguefun/core";
import {
  Avatar,
  Button,
  Card,
  cx,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  RankGem,
  SectionHeader,
  Skeleton,
  Title,
} from "@leaguefun/ui";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { PodiumIcon, SearchIcon } from "../components/icons";
import { RankBadge } from "../components/RankBadge";
import { RankDelta } from "../components/RankDelta";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";

/**
 * The global XP leaderboard: a title, a 2nd/1st/3rd podium, a pinned "your
 * global rank" line, a search field, and a five-column table.
 *
 * Paginated: an infinite query of 50 rows a page (the API's own default) with
 * a "Load more" control. Fetching the whole table before rendering anything is
 * not an option — every zero-XP account is ranked, so that cost grows with
 * sign-ups rather than with engagement. Page merging and exhaustion rules live
 * in core (`mergeLeaderboardPages` / `nextLeaderboardOffset`).
 *
 * Search is CLIENT-SIDE over the loaded rows, because the endpoint has no
 * search parameter. It matches username, X handle and DID through core's
 * `searchLeaderboard`; the footer says how many rows were searched, and
 * "Load more" stays available to widen it. Searching hides the podium: three
 * giant cards for whoever matches reads as a claim about rank.
 *
 * A row carries `username`, `pfp_index` and `x_handle` (docs/DECISIONS.md
 * #61 B3), and `badge_bonus` is
 * the multiplier the backend computed FROM the player's tier, which core's
 * `badgeTierForMultiplier` reads back out. Never fan out to `GET /users/:id`
 * for a name or a gem that is already on the row.
 */
export function LeaderboardPage() {
  const { did, isAuthenticated } = useAuth();
  const leaderboard = useInfiniteQuery(
    globalLeaderboardInfiniteQuery(apiClient, { pageSize: 50 }),
  );
  const self = useQuery(selfQuery(apiClient, isAuthenticated));
  const [query, setQuery] = useState("");

  const merged = mergeLeaderboardPages(leaderboard.data?.pages ?? []);
  const entries = merged.entries;
  const searching = query.trim().length > 0;
  const visible = searchLeaderboard(entries, query);

  // Three ranked players or no podium: a lone #1 in a three-slot podium is
  // not a podium. Never during a search either.
  //
  // The podium does NOT remove those three from the table. They appear in both
  // places, and the table is where their gold, silver and bronze plates live.
  const hasPodium = !searching && visible.length >= 3;

  // The pinned line depends on the VIEWER'S PROFILE and nothing else — not on
  // which pages have loaded, not on the search, not on whether the viewer is
  // in `entries`. See core's `hasGlobalRank`.
  const profile = self.data;
  const pinned =
    isAuthenticated && profile && hasGlobalRank(profile) ? (
      <SelfRank profile={profile} />
    ) : null;

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        as="h1"
        icon={<PodiumIcon />}
        title="Leaderboard"
        subtitle="See your current standing among all League.fun players."
      />

      {leaderboard.isPending ? (
        <Card padding="sm">
          <div className="flex flex-col gap-2" aria-busy="true">
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <Skeleton key={index} className="h-14" shape="md" />
            ))}
          </div>
        </Card>
      ) : leaderboard.isError ? (
        <>
          {/* Independent reads: a board that failed to load says nothing
              about the viewer's own rank, which has arrived and is still worth
              showing. */}
          {pinned}
          <ErrorState
            message={`Couldn't load the leaderboard: ${leaderboard.error.message}`}
            onRetry={() => void leaderboard.refetch()}
          />
        </>
      ) : entries.length === 0 ? (
        <EmptyState
          title="No players ranked yet"
          description="Play a league to put yourself on the board."
        />
      ) : (
        <>
          {hasPodium && (
            <Podium
              entries={
                visible.slice(0, 3) as [
                  LeaderboardEntry,
                  LeaderboardEntry,
                  LeaderboardEntry,
                ]
              }
              did={did}
            />
          )}

          {pinned}

          <Input
            label="Search players"
            hideLabel
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by username"
            leading={<SearchIcon className="size-[18px]" strokeWidth={1.75} />}
          />

          <BoardCard
            rows={visible}
            matchCount={visible.length}
            searching={searching}
            query={query}
            loadedCount={entries.length}
            total={merged.total}
            did={did}
            hasNextPage={leaderboard.hasNextPage}
            isFetchingNextPage={leaderboard.isFetchingNextPage}
            onLoadMore={() => void leaderboard.fetchNextPage()}
          />
        </>
      )}
    </div>
  );
}

/**
 * "Your global rank" — the heading and the one pinned line under it.
 *
 * Built from `/users/self`, not from a leaderboard row, so it can show a rank
 * far outside the loaded pages. The API derives that rank from the SAME
 * `(xp DESC, privy_user_id ASC)` order the board is listed in, so the pinned
 * number and the viewer's own table row cannot disagree. The tier gem comes
 * from `claimed_badge` directly: the profile states the tier, so there is
 * nothing to infer.
 *
 * WHETHER it renders is core's `hasGlobalRank` and only that — never the
 * leaderboard query, whose pagination and search would otherwise be able to
 * take this line away.
 *
 * The four figures are labelled rather than aligned to the table's columns:
 * the table scrolls horizontally below 700px, so a pinned row could only line
 * up with them at some widths.
 */
function SelfRank({ profile }: { profile: User }) {
  return (
    <section className="flex flex-col gap-3">
      <Title as="h2" level="section">
        Your global rank
      </Title>
      {/* A pill, not the table's panel — production draws this line as a
          rounded-full bar so it reads as a pinned summary rather than as a
          first table row that lost its header. Only from `sm` up: below that
          the row wraps onto two lines and a full radius on a two-line box
          bites into the content. */}
      <Card padding="sm" className="sm:rounded-full sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <PlayerIdentity
            rank={profile.global_rank}
            unranked={profile.global_rank <= 0}
            rankChange={profile.rank_change}
            username={profile.username}
            pfpIndex={profile.pfp_index}
            name="You"
            tier={profile.claimed_badge}
          />
          <PlayerStats
            xp={profile.xp}
            winRate={profile.win_rate}
            won={profile.leagues_won}
            lost={profile.leagues_lost}
          />
        </div>
      </Card>
    </section>
  );
}

/**
 * The pinned row's four figures, each under its own label. A `dl` because that
 * is what these are, and it gives a screen reader the pairing for free.
 */
function PlayerStats({
  xp,
  winRate,
  won,
  lost,
}: {
  xp: number;
  winRate: number | null;
  won: number;
  lost: number;
}) {
  return (
    <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2 text-sm">
      <div className="flex flex-col">
        <dt className="text-xs uppercase tracking-wide text-text-muted">
          Total XP
        </dt>
        <dd className="font-display font-bold text-accent tabular-nums">
          {formatXp(xp)}
        </dd>
      </div>
      <div className="flex flex-col">
        <dt className="text-xs uppercase tracking-wide text-text-muted">
          Win rate
        </dt>
        <dd className={cx("tabular-nums", winRateClass(winRate))}>
          {formatWinRate(winRate)}
        </dd>
      </div>
      <div className="flex flex-col">
        <dt className="text-xs uppercase tracking-wide text-text-muted">
          Leagues
        </dt>
        <dd className="text-text-secondary tabular-nums">
          {leaguesPlayed(won, lost)}
        </dd>
      </div>
      <div className="flex flex-col">
        <dt className="text-xs uppercase tracking-wide text-text-muted">
          Wins
        </dt>
        <dd className="text-text-secondary tabular-nums">{won}</dd>
      </div>
    </dl>
  );
}

/**
 * The table half of the loaded board: every ranked row — #1 included — the
 * no-match state, the "Load more" control and the count footer.
 *
 * Split from the page so each function stays readable: the page owns the
 * query, the search state and the podium; this owns what the loaded rows look
 * like.
 *
 * `padding="none"`, so the rows reach the panel's edges. With the card's own
 * `p-4` in the way each row's separator stops 16px short on both sides, and
 * the rows read as a stack of loose bars rather than as a table inside a
 * panel. The footer and the "Load more" control put that padding back locally,
 * because they are not rows.
 *
 * `DataTable` owns the pairing that matters on a phone: a min-width AND its
 * own `overflow-x-auto` box, so five real columns scroll inside the card
 * instead of pushing the page sideways at 320px. The browser suite asserts it.
 */
function BoardCard({
  rows,
  matchCount,
  searching,
  query,
  loadedCount,
  total,
  did,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: {
  /** Every visible row, ranks #1–#3 included — the podium is a duplicate. */
  rows: readonly LeaderboardEntry[];
  /** How many loaded rows the search matched. */
  matchCount: number;
  searching: boolean;
  query: string;
  loadedCount: number;
  total: number;
  did: string | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
}) {
  return (
    <Card padding="none" className="overflow-hidden">
      {searching && matchCount === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-text-muted">
          No players match “{query.trim()}” among the {loadedCount} loaded so
          far.
        </p>
      ) : (
        <DataTable
          label="Global leaderboard"
          columns={boardColumns(did)}
          rows={rows}
          rowKey={(entry) => entry.privy_user_id}
          // 600px: the five columns fit the `sm` column with no sideways
          // scroll, where 700px scrolled the last two off the card between
          // 640px and 767px.
          minWidth="sm"
          // Roomy enough for a 76px rank plate beside an avatar, and a
          // hover fill so the eye can carry a name across to the four numbers
          // on the far side.
          headerCase="sentence"
          density="roomy"
          hoverable
          rowClassName={(entry) =>
            entry.privy_user_id === did && "bg-accent-soft"
          }
        />
      )}

      {hasNextPage && (
        <div className="border-t border-line px-4 pt-4">
          <Button
            variant="ghost"
            fullWidth
            loading={isFetchingNextPage}
            onClick={onLoadMore}
          >
            {/* During a search the next page might hold the player being
                looked for — the search only sees loaded rows, so the button
                doubles as "widen the search". */}
            {searching ? "Load more to widen the search" : "Load more"}
          </Button>
        </div>
      )}

      <p className="px-4 py-3 text-xs text-text-muted">
        {searching
          ? `${matchCount} of ${loadedCount} loaded players match`
          : `Showing ${loadedCount} of ${total} ranked players · ${formatRank(1)} place takes the biggest cut.`}
      </p>
    </Card>
  );
}

/**
 * The five columns. A `DataTableColumn` list rather than hand-written `<td>`s,
 * which is what keeps a header and its cells aligned the same way. `did` rides
 * in as a parameter rather than from a hook, so this stays a plain function
 * that a test can call.
 */
function boardColumns(did: string | null): DataTableColumn<LeaderboardEntry>[] {
  return [
    {
      key: "player",
      header: "Ranking & User name",
      cell: (entry) => (
        <PlayerIdentity
          rank={entry.rank}
          rankChange={entry.rank_change}
          username={entry.username}
          pfpIndex={entry.pfp_index}
          name={
            entry.privy_user_id === did ? "You" : displayIdentity(entry).label
          }
          tier={badgeTierForMultiplier(entry.badge_bonus)}
        />
      ),
    },
    {
      key: "xp",
      header: "Total XP",
      align: "right",
      nowrap: true,
      cell: (entry) => (
        <span className="font-display font-bold text-accent tabular-nums">
          {formatXp(entry.xp)}
        </span>
      ),
    },
    {
      key: "win-rate",
      header: "Win rate",
      align: "right",
      nowrap: true,
      cell: (entry) => (
        <span className={cx("tabular-nums", winRateClass(entry.win_rate))}>
          {formatWinRate(entry.win_rate)}
        </span>
      ),
    },
    {
      key: "leagues",
      header: "Leagues",
      align: "right",
      cell: (entry) => (
        <span className="text-text-secondary tabular-nums">
          {leaguesPlayed(entry.leagues_won, entry.leagues_lost)}
        </span>
      ),
    },
    {
      key: "wins",
      header: "Wins",
      align: "right",
      cell: (entry) => (
        <span className="text-text-secondary tabular-nums">
          {entry.leagues_won}
        </span>
      ),
    },
  ];
}

/**
 * Rank plate, avatar, name and tier gem — the left-hand cell of every row on
 * this page, and of the pinned line above the table. One component for both,
 * because they are the same object at two sizes.
 */
function PlayerIdentity({
  rank,
  unranked,
  rankChange,
  username,
  pfpIndex,
  name,
  tier,
}: {
  rank: number;
  /** No ranking yet — the plate prints an em dash instead of "#0". */
  unranked?: boolean;
  rankChange: number | null;
  username: string;
  pfpIndex: number;
  name: string;
  tier: BadgeTier | null;
}) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <RankBadge rank={rank} unranked={unranked} />
      <Avatar
        size="sm"
        username={username}
        pfpIndex={pfpIndex}
        imageUrl={resolvePlayerMascotUrl(pfpIndex)}
      />
      <span className="flex min-w-0 flex-col">
        <PlayerName name={name} />
        <RankDelta movement={rankMovement(rankChange)} />
      </span>
      {tier ? <RankGem tier={tier} size={22} className="shrink-0" /> : null}
    </span>
  );
}

/**
 * A row's display name, ellipsized with the full text on hover. `title` keeps
 * a 56-character name readable after the ellipsis takes it, without letting it
 * push the XP figure off a narrow row.
 *
 * Core's `displayIdentity` receives the WHOLE row, so `privy_user_id` rides
 * along and a username that is itself a DID falls back to a per-player
 * shortened DID instead of painting the same literal on every anonymous row.
 */
function PlayerName({ name }: { name: string }) {
  return (
    <span
      className="block max-w-full truncate text-sm font-semibold text-text"
      title={name}
    >
      {name}
    </span>
  );
}

/**
 * A strong win rate is called out in the success color, an even one in the
 * warning color, and everything else is plain. A board where every cell
 * shouted would say nothing.
 *
 * `win_rate` is a FRACTION on this API (null when no leagues have been
 * played), so the thresholds are 0.6 and 0.5, not 60 and 50.
 */
function winRateClass(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "text-text-muted";
  if (rate >= 0.6) return "font-semibold text-success";
  if (rate >= 0.5) return "font-semibold text-warn";
  return "text-text-secondary";
}

/**
 * Per-place ground, elevation and avatar size. A static record rather than
 * branches at the call site: Tailwind cannot see a class built by
 * interpolating a variable (see packages/ui/CLAUDE.md).
 *
 * The grounds are `@leaguefun/tokens`' podium gradients — the only gold,
 * silver and bronze in the product. `order` puts the leader in the MIDDLE
 * while leaving it first in the DOM, so a screen reader reads 1st, 2nd, 3rd
 * and the eye sees the podium's 2/1/3.
 */
const PODIUM_PLACES = {
  1: {
    ground: "bg-podium-gold",
    box: "order-2 py-8 sm:py-10",
    rankText: "text-3xl sm:text-4xl",
    avatar: "lg",
  },
  2: {
    ground: "bg-podium-silver",
    box: "order-1 py-6 sm:py-7",
    rankText: "text-2xl sm:text-3xl",
    avatar: "md",
  },
  3: {
    ground: "bg-podium-bronze",
    box: "order-3 py-5 sm:py-6",
    rankText: "text-2xl sm:text-3xl",
    avatar: "md",
  },
} as const;

type PodiumPlace = keyof typeof PODIUM_PLACES;

/**
 * The top-3 podium: 2nd / 1st / 3rd left to right, the leader centered, taller
 * and gold-lit.
 *
 * Plain elements rather than `Card`. `Card` hardcodes `bg-glass-card-deep`,
 * and a second `bg-*` utility on the same element resolves by STYLESHEET order
 * rather than class-list order (the trap `Sheet` and `Badge` both document),
 * so a podium card built on `Card` would paint whichever ground Tailwind
 * emitted last. They also skip the backdrop blur: a backdrop-filter ancestor
 * is the containing block for any `fixed` descendant, which is what once put a
 * dialog off screen.
 */
function Podium({
  entries,
  did,
}: {
  entries: [LeaderboardEntry, LeaderboardEntry, LeaderboardEntry];
  did: string | null;
}) {
  return (
    <ol className="grid grid-cols-3 items-end gap-2 sm:gap-4">
      {entries.map((entry, index) => (
        <PodiumCard
          key={entry.privy_user_id}
          entry={entry}
          // The PLACE is the card's slot, which decides tint and height;
          // `entry.rank` is what the card PRINTS. They agree in practice, but
          // they are not the same fact.
          place={(index + 1) as PodiumPlace}
          isSelf={entry.privy_user_id === did}
        />
      ))}
    </ol>
  );
}

function PodiumCard({
  entry,
  place,
  isSelf,
}: {
  entry: LeaderboardEntry;
  place: PodiumPlace;
  isSelf: boolean;
}) {
  const style = PODIUM_PLACES[place];
  const name = isSelf ? "You" : displayIdentity(entry).label;

  return (
    <li
      className={cx(
        // `min-w-0` is load-bearing: a grid item's default `min-width: auto`
        // refuses to shrink below its content, so a seven-figure XP in a 96px
        // column at 320px would widen the grid and take the whole page
        // sideways. The browser suite asserts that never happens.
        "flex min-w-0 list-none flex-col items-center gap-2 rounded-lg border border-line px-2 text-center shadow-glass-hairline sm:px-4",
        style.ground,
        style.box,
        isSelf && "ring-1 ring-accent",
      )}
    >
      {/* Numeral and avatar SIDE BY SIDE: the numeral is the card's hero
          and the avatar reads as its companion. Stacking them makes three tall
          thin columns to scroll past before the table. `flex-col` below `sm`
          because at 320px a 4xl numeral beside a 64px avatar cannot fit in a
          third of the viewport. */}
      <span className="flex min-w-0 flex-col items-center gap-1.5 sm:flex-row sm:gap-3">
        <span className="flex items-center gap-1.5">
          {/* The degree mark, not an ordinal. The table below uses the rank
              plate instead. */}
          <span
            className={cx(
              "font-display font-semibold tabular-nums text-text",
              style.rankText,
            )}
          >
            {entry.rank}°
          </span>
          <RankDelta movement={rankMovement(entry.rank_change)} />
        </span>
        <Avatar
          size={style.avatar}
          username={entry.username}
          pfpIndex={entry.pfp_index}
          imageUrl={resolvePlayerMascotUrl(entry.pfp_index)}
        />
      </span>
      <span
        className="max-w-full truncate text-sm font-semibold text-text"
        title={name}
      >
        {name}
      </span>
      <span className="max-w-full truncate font-display text-sm font-bold text-accent tabular-nums">
        {formatXp(entry.xp)} XP
      </span>
    </li>
  );
}
