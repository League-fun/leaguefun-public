import {
  buildMatchRounds,
  chainUnavailableReason,
  coinMarketQuery,
  type DraftCoin,
  displayIdentity,
  draftCoins,
  editAvailability,
  filterLeaderboard,
  findOwnEntry,
  formatCountdown,
  formatDateTime,
  formatLp,
  formatMatchDay,
  formatPercentChange,
  formatUsdc,
  formatUsdcAmount,
  formatUsdcCompact,
  formatWinRate,
  isShort,
  type League,
  type LeagueLeaderboardEntry,
  type LeagueSummary,
  leagueGate,
  leagueLeaderboardQuery,
  leaguePrize,
  leagueQuery,
  leagueRewardQuery,
  leagueUnavailableReason,
  lineupCoinIds,
  type MatchRound,
  type MatchSide,
  matchRecord,
  type NextMatch,
  nextMatchQuery,
  parseAtomicOr0,
  prizeShapeDescription,
  type RewardState,
  revealLeagueMutation,
  shortCoinsOf,
  summarizeLeague,
  swapAvailability,
  teamQuery,
  tierDisplayName,
} from "@leaguefun/core";
import {
  Avatar,
  Badge,
  Button,
  buttonClasses,
  Card,
  cx,
  EmptyState,
  ErrorState,
  Input,
  ListRow,
  ListRowHeader,
  RankGem,
  Skeleton,
  StatTile,
  TabPanel,
  Tabs,
  Title,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { CoinAvatar } from "../components/CoinAvatar";
import { LeagueEligibilityAction } from "../components/LeagueGatePanel";
import { LeagueHero } from "../components/LeagueHero";
import { LeagueRevealSheet } from "../components/LeagueRevealSheet";
import { RankBadge } from "../components/RankBadge";
import { StandingColumns } from "../components/StandingColumns";
import { TeamEditor } from "../components/TeamEditor";
import type { TeamQueryLike } from "../components/TeamPitch";
import { useNow } from "../hooks/useNow";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { leagueBackFrom } from "../lib/leagueOrigin";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";

/**
 * A single league: the sidebar a player reads their standing off, and the
 * three tabs beside it — Team, Leaderboard, Matches.
 *
 * The tabs render only for a participant. Team and Matches answer "how am I
 * doing", and a visitor has neither, so a visitor gets the public standings
 * and the draft CTA instead.
 *
 * Every derivation — round numbering, outcome, pending detection, the record,
 * percent formatting — lives in `@leaguefun/core`'s `matches.ts`. This file
 * renders.
 */
export function LeagueDetailPage() {
  const { id = "" } = useParams();
  const queryClient = useQueryClient();
  const league = useQuery(leagueQuery(apiClient, id, queryClient));

  if (league.isPending) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-7 w-2/3" />
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-16" shape="md" />
          ))}
        </div>
        <Skeleton className="h-40" shape="lg" />
        <Skeleton className="h-64" shape="lg" />
      </div>
    );
  }

  if (league.isError) {
    return (
      <ErrorState
        message={`Couldn't load this league: ${league.error.message}`}
        onRetry={() => void league.refetch()}
      />
    );
  }

  return <LeagueDetailScreen league={league.data} />;
}

type ManageTab = "team" | "leaderboard" | "matches";

function LeagueDetailScreen({ league }: { league: League }) {
  const nowMs = useNow();
  const { isAuthenticated, did, host } = useAuth();
  const summary = summarizeLeague(league, nowMs);

  // `joined` is viewer-dependent and only trustworthy for a signed-in viewer.
  const joined = isAuthenticated && league.joined;

  const team = useQuery({
    ...teamQuery(apiClient, league.id, "me"),
    enabled: joined,
  });
  const nextMatch = useQuery({
    ...nextMatchQuery(apiClient, league.id),
    enabled: joined && summary.phase === "active",
  });
  const leaderboard = useQuery(leagueLeaderboardQuery(apiClient, league.id));
  const completed = summary.phase === "completed";
  const cancelled = summary.phase === "cancelled";
  const reward = useQuery({
    ...leagueRewardQuery(apiClient, league.id),
    enabled: joined && completed,
  });

  const coinsById = useMemo(
    () =>
      new Map(
        draftCoins(league.supported_coins).map((coin) => [coin.id, coin]),
      ),
    [league],
  );

  /**
   * Prices for the whole pool, not just the roster: the same cache entry
   * serves this league's draft screen. Decoration — nothing waits on it.
   */
  const coinIds = useMemo(
    () => league.supported_coins.map((coin) => coin.id),
    [league],
  );
  const market = useQuery(coinMarketQuery(apiClient, coinIds));

  const [tab, setTab] = useState<ManageTab>("team");

  /**
   * The reveal's open state lives in the URL. `?reveal=1` is what a
   * `league_completed` notification and a finished league's card both link to
   * (core's `notificationTarget`), so it survives a reload, a share and Back.
   *
   * Opening PUSHES, so Back closes the sheet rather than leaving the league.
   * Closing REPLACES, so Back does not reopen what was just dismissed.
   */
  const [searchParams, setSearchParams] = useSearchParams();
  // Search-param changes build a new history entry. Without the state, the
  // back link would forget where the player came from.
  const { state: originState } = useLocation();
  const revealOpen = joined && completed && searchParams.get("reveal") === "1";
  const openReveal = useCallback(() => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("reveal", "1");
        return next;
      },
      { state: originState },
    );
  }, [setSearchParams, originState]);
  const closeReveal = useCallback(() => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("reveal");
        return next;
      },
      { replace: true, state: originState },
    );
  }, [setSearchParams, originState]);

  /**
   * A cancelled league has no winners: its notice is the result, so seeing it
   * counts as the reveal. `LeagueRevealSheet` records a finished league's
   * reveal when it opens. `isIdle` sends it once per visit; a failed write
   * retries on the next visit.
   */
  const queryClient = useQueryClient();
  const { mutate: recordReveal, isIdle: revealUnsent } = useMutation(
    revealLeagueMutation(apiClient, league.id, queryClient),
  );
  const cancelSeen = joined && cancelled;
  useEffect(() => {
    if (cancelSeen && !league.revealed && revealUnsent) recordReveal();
  }, [cancelSeen, league.revealed, revealUnsent, recordReveal]);

  const myEntry = findOwnEntry(leaderboard.data, did);
  /**
   * Whether Edit team opens, and whether the bench half can be used. Core's
   * `editAvailability` mirrors `HandleSwapTeam`'s own gates minus the bench —
   * a captain switch needs no reserves — so the button and the API cannot
   * disagree. `swapAvailability` still captions the bench line under the
   * pitch.
   */
  const swap = swapAvailability(joined ? team.data : null, league, nowMs);
  const edit = editAvailability(joined ? team.data : null, league, nowMs);

  /**
   * Round cards. The viewer's name and face come from their standings row: the
   * team payload never names the player it belongs to.
   */
  const rounds = useMemo(
    () =>
      buildMatchRounds(team.data?.matches ?? [], {
        nowMs,
        username: myEntry?.username,
        pfpIndex: myEntry?.pfp_index ?? null,
      }),
    [team.data, nowMs, myEntry],
  );
  const record = useMemo(() => matchRecord(rounds), [rounds]);

  /*
   * No count chip on Matches: `rounds.length` counts the rounds already
   * SCORED, so a live league would read "Matches 0" on the tab whose job is to
   * promise the next one.
   */
  const tabItems = [
    { value: "team" as const, label: "Team" },
    { value: "leaderboard" as const, label: "Leaderboard" },
    { value: "matches" as const, label: "Matches" },
  ];

  return (
    <div className="flex flex-col gap-4">
      {cancelled ? <CancelledNotice /> : null}
      {joined ? (
        /* Below `lg` the sidebar stacks above the tabs, which is this DOM's
           own order. */
        <div className="grid gap-4 lg:grid-cols-[280px_1fr] lg:items-start">
          <LeagueSidebar
            league={league}
            summary={summary}
            entry={myEntry}
            unranked={allTied(leaderboard.data)}
            standingsPending={leaderboard.isPending}
            nowMs={nowMs}
          >
            {completed ? (
              <RewardBanner
                prizeShape={prizeShapeDescription(league)}
                state={reward.data ?? null}
                pending={reward.isPending}
                error={reward.isError ? reward.error.message : null}
                onRetry={() => void reward.refetch()}
                onReveal={openReveal}
              />
            ) : null}
          </LeagueSidebar>

          <div className="flex min-w-0 flex-col gap-4">
            <Tabs
              items={tabItems}
              value={tab}
              onChange={setTab}
              label="League sections"
            />

            {/*
              The Team panel is always mounted, hidden rather than unmounted,
              because it holds an unsaved draft: a look at the leaderboard must
              not throw away a lineup the player has not confirmed yet. A
              hidden tabpanel is the WAI-ARIA tabs pattern, and `hidden` keeps
              the panel out of the accessibility tree as well as off screen.
              `active` is what the editor reads to tell a kept draft from a
              pitch a player can still reach.
            */}
            <div hidden={tab !== "team"}>
              <TabPanel value="team">
                <TeamEditor
                  leagueId={league.id}
                  query={team}
                  coinsById={coinsById}
                  market={market.data}
                  swap={swap}
                  edit={edit}
                  active={tab === "team"}
                />
              </TabPanel>
            </div>

            {tab === "leaderboard" ? (
              <TabPanel value="leaderboard">
                <LeaderboardTab
                  query={leaderboard}
                  summary={summary}
                  highlightId={did}
                  coinsById={coinsById}
                />
              </TabPanel>
            ) : null}

            {tab === "matches" ? (
              <TabPanel value="matches">
                <MatchesTab
                  team={team}
                  rounds={rounds}
                  record={record}
                  nextMatch={nextMatch}
                  showNextMatch={summary.phase === "active"}
                  leaderboard={leaderboard.data ?? null}
                  coinsById={coinsById}
                  nowMs={nowMs}
                />
              </TabPanel>
            ) : null}
          </div>
        </div>
      ) : (
        <VisitorView
          league={league}
          hostKind={host.kind}
          summary={summary}
          leaderboard={leaderboard}
          highlightId={did}
          coinsById={coinsById}
          nowMs={nowMs}
        />
      )}

      {/* Keyed: a notification can move this screen to another league
          without a remount, and each league starts with its own foil. */}
      <LeagueRevealSheet
        key={league.id}
        league={league}
        live={joined && completed}
        open={revealOpen}
        onClose={closeReveal}
      />
    </div>
  );
}

/**
 * What the completed league owes this player. The endpoint's three success
 * shapes (200 reward, 202 pending, 204 none) arrive as one RewardState, and
 * each gets its own sentence rather than a spinner that never ends.
 *
 * Every shape opens the SAME reveal: a player who won nothing still wants to
 * know where they finished and who took it.
 */
function RewardBanner({
  prizeShape,
  state,
  pending,
  error,
  onRetry,
  onReveal,
}: {
  prizeShape: string;
  state: RewardState | null;
  pending: boolean;
  error: string | null;
  onRetry: () => void;
  onReveal: () => void;
}) {
  if (pending) {
    // The card's own height, so the sidebar does not jump when the answer
    // arrives.
    return <Skeleton className="h-28" shape="lg" />;
  }
  if (error) {
    return (
      <ErrorState
        message={`Couldn't check your reward: ${error}`}
        onRetry={onRetry}
      />
    );
  }
  if (!state) return null;

  if (state.kind === "pending") {
    return (
      <RewardCard
        badge={<Badge tone="warn">Pending</Badge>}
        message="Prize distribution is in progress — winnings appear here shortly."
        action={<RevealButton onReveal={onReveal} />}
      />
    );
  }
  if (state.kind === "none") {
    return (
      <RewardCard
        badge={<Badge tone="neutral">No prize</Badge>}
        message={`This one didn't pay out. ${prizeShape}`}
        action={<RevealButton onReveal={onReveal} />}
      />
    );
  }

  const amount = parseAtomicOr0(state.reward.amount_usdt);
  return (
    <RewardCard
      badge={
        <Badge tone="success">{state.reward.claimed ? "Claimed" : "Won"}</Badge>
      }
      message={
        <>
          You won{" "}
          <span className="font-semibold text-accent tabular-nums">
            {formatUsdcAmount(amount)}
          </span>{" "}
          in this league.
        </>
      }
      action={
        <Button fullWidth onClick={onReveal}>
          {state.reward.claimed ? "Reveal winners" : "Claim rewards"}
        </Button>
      }
    />
  );
}

/**
 * The status pill beside its sentence, and the action on a full-width row of
 * its own underneath.
 *
 * The action must not be the sentence's flex sibling. `flex-1` is
 * `flex: 1 1 0%`, and a wrapping flex container decides what fits on a line
 * from each item's BASIS, so a basis of zero always fits and the row never
 * wraps — in the 280px sidebar that squeezes the sentence to about 60px.
 * `tests/e2e/league-sidebar.spec.ts` measures the geometry, because jsdom has
 * none.
 *
 * `md`, not `sm`, and full width: packages/ui's rule is that a 36px `sm`
 * control is only ever for something inside a row that is itself the target.
 */
function RewardCard({
  badge,
  message,
  action,
}: {
  badge: ReactNode;
  message: ReactNode;
  action: ReactNode;
}) {
  return (
    <Card padding="sm" className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        {badge}
        <p className="min-w-0 flex-1 text-sm text-text-secondary">{message}</p>
      </div>
      {action}
    </Card>
  );
}

function RevealButton({ onReveal }: { onReveal: () => void }) {
  return (
    <Button variant="ghost" fullWidth onClick={onReveal}>
      Reveal winners
    </Button>
  );
}

/**
 * Pre-scoring every LP is 0, so competition ranking hands everyone rank 1.
 * Both the sidebar and the standings show a dash rather than crowning an
 * arbitrary row, so the rule lives here rather than inside `LeaderboardPanel`.
 */
function allTied(entries: readonly LeagueLeaderboardEntry[] | undefined) {
  return (
    entries !== undefined &&
    entries.length > 0 &&
    entries.every((entry) => entry.lp === 0)
  );
}

/**
 * The way back, the league's name, the money, and the five facts a player
 * checks a league for.
 *
 * A `dl` rather than a tile grid: five display-font tiles in 280px is five
 * clipped numbers, and `dt`/`dd` keeps the label-value pairing for a screen
 * reader.
 *
 * `children` is the completed league's reward banner. It sits under the stats
 * so it never pushes the numbers off a phone's first screen.
 */
function LeagueSidebar({
  league,
  summary,
  entry,
  unranked,
  standingsPending,
  nowMs,
  children,
}: {
  league: League;
  summary: LeagueSummary;
  entry: LeagueLeaderboardEntry | null;
  unranked: boolean;
  standingsPending: boolean;
  nowMs: number;
  children?: ReactNode;
}) {
  const back = leagueBackFrom(useLocation().state);
  const payout = entry ? parseAtomicOr0(entry.expected_payout_usdt) : 0n;
  // "…" while the board is in flight, "—" once it has answered with no row,
  // or nothing ranked yet.
  const unknown = standingsPending && !entry ? "…" : "—";

  return (
    <div className="flex flex-col gap-6">
      {/*
        The way out. This page has no close affordance, so this link is the
        dismiss.

        `replace`, not a push: closing REPLACES throughout this app. A push
        would leave the league page one Back away, so a player who left it and
        pressed Back would land straight back on the screen they just
        dismissed.
      */}
      <Link
        replace
        to={back.to}
        className="inline-flex min-h-11 w-fit items-center gap-2 rounded-sm text-sm font-semibold text-text transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <BackArrow />
        {back.label}
      </Link>

      <Title as="h1" level="section">
        {league.name}
      </Title>

      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2 text-sm font-semibold text-text">
          <StarGlyph />
          Expected winnings
        </p>
        <p className="font-display text-3xl font-bold tabular-nums text-accent">
          {payout > 0n ? `$${formatUsdc(payout)}` : unknown}
        </p>
      </div>

      <div className="flex flex-col gap-3">
        <p className="flex items-center gap-2 text-sm font-semibold text-text">
          <StatsGlyph />
          Your current stats
        </p>
        <dl className="flex flex-col gap-2.5 text-sm">
          <StatRow
            label="Your current rank"
            value={entry && !unranked ? `#${entry.rank}` : unknown}
            /* The rank number alone does not say whether it pays. */
            tag={payout > 0n ? "Prize zone" : undefined}
          />
          {/* The unit is printed here, not inside `formatLp`: the matches
              list heads a column with it already. */}
          <StatRow
            label="League points"
            value={entry ? `${formatLp(entry.lp)} LP` : unknown}
          />
          <StatRow label="Total players" value={league.participant_count} />
          {/* `units: 3` buys the third magnitude: this is where a player
              decides whether there is still time to swap a reserve in, and
              "3d 4h" is the same string for fifty-nine minutes. */}
          <StatRow
            label={summary.countdown?.label ?? "Ended"}
            value={
              summary.countdown
                ? formatCountdown(summary.countdown.iso, nowMs, { units: 3 })
                : "—"
            }
          />
          <StatRow {...leaguePrize(summary, "Prize pool", formatUsdcCompact)} />
        </dl>
        <p className="text-xs text-text-muted">
          {prizeShapeDescription(league)}
        </p>
      </div>

      {children}
    </div>
  );
}

function StatRow({
  label,
  value,
  tag,
}: {
  label: string;
  value: ReactNode;
  tag?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      {/*
       * The label's colon is drawn with `::after` rather than written into the
       * string: it is typography, not content, so it stays out of the
       * accessible name and the label stays queryable by its own words.
       */}
      <dt className="min-w-0 truncate text-text-secondary after:content-[':']">
        {label}
      </dt>
      <dd className="flex shrink-0 items-baseline gap-1.5">
        {tag ? (
          <span className="text-xs font-medium text-accent">{tag}</span>
        ) : null}
        <span className="font-semibold tabular-nums text-text">{value}</span>
      </dd>
    </div>
  );
}

/**
 * What someone who has not joined sees: what the league costs, what it pays,
 * the way in, and the public standings.
 *
 * Deliberately NOT the sidebar layout. There is no "your rank" for a visitor,
 * so half of it would be dashes; the four tiles are the same summary the
 * league card carries, which is the surface the visitor arrived from.
 */
function VisitorView({
  league,
  hostKind,
  summary,
  leaderboard,
  highlightId,
  coinsById,
  nowMs,
}: {
  league: League;
  hostKind: string;
  summary: LeagueSummary;
  leaderboard: LeaderboardQueryLike;
  highlightId: string | null;
  coinsById: ReadonlyMap<string, DraftCoin>;
  nowMs: number;
}) {
  const offChain = chainUnavailableReason(league, hostKind);
  return (
    <>
      {/*
        The card's own hero, so a league looks like the card or the shared link
        the visitor arrived from. `leagueBadge` picks the one pill and the card
        asks it the same question (invariant 6) — never `summary.phase` printed
        raw, which greets a visitor with the word "enrolling".
      */}
      <LeagueHero summary={summary} viewerJoined={false} />

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatTile
          label="Entry"
          value={summary.isFree ? "Free" : formatUsdcCompact(summary.entryFee)}
        />
        <StatTile
          {...leaguePrize(summary, "Prize pool", formatUsdcCompact)}
          tone="accent"
        />
        <StatTile label="Players" value={league.participant_count} />
        <StatTile
          label={summary.countdown?.label ?? "Ended"}
          value={
            summary.countdown
              ? formatCountdown(summary.countdown.iso, nowMs)
              : "—"
          }
        />
      </div>

      <p className="text-sm text-text-secondary">
        {prizeShapeDescription(league)}
      </p>

      {summary.canJoin && !offChain ? (
        /* "Pick your team", the same words the league card uses, so a player
           arriving from a card presses the control they came for. The fee is
           not on the button because the `Entry` tile above already names it.
           See docs/DECISIONS.md. */
        <PickTeamAction league={league} />
      ) : (
        /*
          Why there is no button, and nothing else on the page says it:
          `leagueBadge` draws no pill for a paid league that has not started,
          and `countdownTarget` labels `upcoming` and `enrolling` the same way.

          Not a disabled button: nothing here unlocks by anything the player
          can do on this screen, so it takes no interactive role and no focus
          stop.
        */
        <p className="flex min-h-[50px] w-full items-center justify-center rounded-full border border-line bg-surface/40 px-4 text-center text-base font-bold text-text-muted">
          {offChain ?? leagueUnavailableReason(summary)}
        </p>
      )}

      <Card title="Standings" padding="sm">
        <LeaderboardPanel
          query={leaderboard}
          summary={summary}
          highlightId={highlightId}
          coinsById={coinsById}
        />
      </Card>
    </>
  );
}

type NextMatchQueryLike = {
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  data: NextMatch | null | undefined;
  refetch: () => unknown;
};

function MatchesTab({
  team,
  rounds,
  record,
  nextMatch,
  showNextMatch,
  leaderboard,
  coinsById,
  nowMs,
}: {
  team: TeamQueryLike;
  rounds: MatchRound[];
  record: ReturnType<typeof matchRecord>;
  nextMatch: NextMatchQueryLike;
  showNextMatch: boolean;
  leaderboard: LeagueLeaderboardEntry[] | null;
  coinsById: ReadonlyMap<string, DraftCoin>;
  /** Passed down, not re-derived: `useNow` schedules a timer per caller. */
  nowMs: number;
}) {
  return (
    <div className="flex flex-col gap-4">
      {record.played > 0 ? (
        // One bordered card divided by hairlines, not three tiles: `plain`
        // drops StatTile's own fill and radius so the card supplies both once.
        // See StatTile's doc comment for why a `className` override could not
        // be trusted to win here.
        <div className="grid grid-cols-3 divide-x divide-line rounded-lg border border-line">
          <StatTile label="Wins" value={record.wins} tone="accent" plain />
          <StatTile label="Losses" value={record.losses} plain />
          <StatTile
            label="Win rate"
            value={formatWinRate(record.winRate)}
            plain
          />
        </div>
      ) : null}

      {showNextMatch ? (
        <Card title="Next match" padding="sm">
          <NextMatchPanel
            query={nextMatch}
            leaderboard={leaderboard}
            coinsById={coinsById}
          />
        </Card>
      ) : null}

      {/* `#match-history` is where a match_won or match_lost notification
          lands (core's `notificationTarget`). Without the id the tap drops the
          player at the top of a page whose match list is below the fold. */}
      <Card
        id="match-history"
        title="Match history"
        padding="sm"
        className="scroll-mt-24"
      >
        <MatchHistory
          query={team}
          rounds={rounds}
          coinsById={coinsById}
          nowMs={nowMs}
        />
      </Card>
    </div>
  );
}

function NextMatchPanel({
  query,
  leaderboard,
  coinsById,
}: {
  query: NextMatchQueryLike;
  leaderboard: LeagueLeaderboardEntry[] | null;
  coinsById: ReadonlyMap<string, DraftCoin>;
}) {
  if (query.isPending) {
    return <Skeleton className="h-16" shape="md" aria-busy="true" />;
  }
  if (query.isError) {
    return (
      <ErrorState
        message={`Couldn't load your next match: ${query.error?.message ?? "unknown error"}`}
        onRetry={() => void query.refetch()}
      />
    );
  }
  // The endpoint 204s when no match is pending — a state, not a failure.
  if (!query.data) {
    return (
      <p className="text-sm text-text-muted">
        No match scheduled right now. Pairings appear before each round.
      </p>
    );
  }

  const match = query.data;
  const opponent = match.opponent;
  if (!opponent) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-text">
              You have a bye this round
            </p>
            <p className="text-xs text-text-muted">
              Round {match.round_number} · {formatDateTime(match.match_time)}
            </p>
          </div>
          <Badge tone="warn">Bye · auto-win</Badge>
        </div>
        <p className="text-xs text-text-muted">
          An odd number of players leaves one player unpaired each round. You
          get the win when the round is scored.
        </p>
      </div>
    );
  }
  // The next-match payload carries no username; borrow it from the public
  // leaderboard row when there is one.
  const opponentName =
    leaderboard?.find((entry) => entry.id === opponent.user_id)?.username ??
    "Opponent";
  const opponentShorts = new Set(shortCoinsOf(opponent));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar
            pfpIndex={opponent.pfp_index}
            imageUrl={resolvePlayerMascotUrl(opponent.pfp_index)}
            username={opponentName}
          />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-text">
              vs {opponentName}
            </p>
            <p className="text-xs text-text-muted">
              Round {match.round_number} · {formatDateTime(match.match_time)}
            </p>
          </div>
        </div>
        <Badge tone="accent">Upcoming</Badge>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <span className="mr-1 text-xs text-text-muted">Their lineup:</span>
        {lineupCoinIds(opponent).map((coinId) => (
          <CoinAvatar
            key={coinId}
            coinId={coinId}
            label={coinsById.get(coinId)?.label ?? coinId.slice(0, 4)}
            imageUrl={coinsById.get(coinId)?.image}
            size="matchCoin"
            // Off the opponent's own match row.
            direction={opponentShorts.has(coinId) ? "down" : "up"}
          />
        ))}
      </div>
    </div>
  );
}

function MatchHistory({
  query,
  rounds,
  coinsById,
  nowMs,
}: {
  query: TeamQueryLike;
  rounds: MatchRound[];
  coinsById: ReadonlyMap<string, DraftCoin>;
  nowMs: number;
}) {
  if (query.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1].map((index) => (
          <Skeleton key={index} className="h-14" shape="md" />
        ))}
      </div>
    );
  }
  if (query.isError || !query.data) {
    return (
      <ErrorState
        message={`Couldn't load your matches: ${query.error?.message ?? "unknown error"}`}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (rounds.length === 0) {
    return (
      <EmptyState
        title="No matches yet"
        description="Results land here after each round is scored."
      />
    );
  }

  return (
    <ol className="flex flex-col gap-4">
      {rounds.map((round) => (
        <MatchCard
          key={`${round.round}-${round.time}`}
          round={round}
          nowMs={nowMs}
          coinsById={coinsById}
        />
      ))}
    </ol>
  );
}

/**
 * One round: you on top, your opponent below, each with their face, their five
 * coins and their move, and a medal on whoever won.
 *
 * ONE markup that folds, not a phone version and a desktop version that can
 * drift apart. The three cells are grid items whose `order` and `col-span`
 * change at `sm`. Each cell carries the same `h-7 sm:h-9`, which is what keeps
 * a name, its coins and its percentage on one visual line however long the
 * name is.
 */
function MatchCard({
  round,
  nowMs,
  coinsById,
}: {
  round: MatchRound;
  nowMs: number;
  coinsById: ReadonlyMap<string, DraftCoin>;
}) {
  const won = round.outcome === "win";
  const lost = round.outcome === "loss";

  return (
    <li className="flex flex-col gap-2">
      <p className="text-sm font-semibold text-text">
        Round {round.round}
        <span className="ml-2 font-normal text-text-muted">
          {formatMatchDay(round.time, nowMs)}
        </span>
      </p>

      <div
        className={cx(
          "rounded-lg border px-3 py-3 sm:px-4",
          round.pending
            ? "border-line bg-surface-bright/40"
            : won
              ? "border-accent/40 bg-accent-soft"
              : lost
                ? "border-danger/30 bg-danger-soft"
                : "border-line bg-surface-bright/40",
        )}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <Badge
            tone={
              round.pending
                ? "neutral"
                : won
                  ? "success"
                  : lost
                    ? "danger"
                    : "neutral"
            }
          >
            {/* Two different pendings: a future round has not happened,
                while a past round with no score is waiting on the scheduler. A
                player looking for yesterday's result must be told it is late,
                not that it is "scheduled". */}
            {round.pending
              ? round.upcoming
                ? "Scheduled"
                : "Awaiting result"
              : won
                ? "Victory"
                : lost
                  ? "Defeat"
                  : "Draw"}
          </Badge>
          {round.bye ? <Badge tone="warn">Bye · auto-win</Badge> : null}
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto_4.5rem]">
          <div className="order-1 flex min-w-0 flex-col gap-2">
            <SideName side={round.you} />
            {round.opponent ? <SideName side={round.opponent} /> : <ByeName />}
          </div>

          <div className="order-3 col-span-2 flex flex-col gap-2 sm:order-2 sm:col-span-1">
            <SideLineup side={round.you} coinsById={coinsById} />
            {round.opponent ? (
              <SideLineup side={round.opponent} coinsById={coinsById} />
            ) : (
              <span className="flex h-7 items-center sm:h-9" />
            )}
          </div>

          {/* One stacked "Result / Pending" label on an unplayed round. The
              grid stretches this cell to the height the name column sets, so
              centering it needs no fixed pixel value. */}
          <div className="order-2 flex flex-col justify-center gap-2 text-right sm:order-3">
            {round.pending ? (
              <span className="flex flex-col items-end justify-center text-sm font-semibold leading-tight text-accent">
                <span>Result</span>
                <span>Pending</span>
              </span>
            ) : (
              <>
                <ChangeCell side={round.you} />
                {round.opponent ? (
                  <ChangeCell side={round.opponent} />
                ) : (
                  <span className="flex h-7 items-center justify-end text-sm text-text-muted sm:h-9">
                    —
                  </span>
                )}
              </>
            )}
          </div>
        </div>

        {round.points === null ? null : (
          <p className="mt-3 flex items-center gap-2 border-t border-line pt-2 text-sm text-text-secondary">
            <StarGlyph />
            League points earned
            <span className="ml-auto font-bold tabular-nums text-text">
              {formatLp(round.points)}
            </span>
          </p>
        )}
      </div>
    </li>
  );
}

function SideName({ side }: { side: MatchSide }) {
  return (
    <span
      className={cx(
        "flex h-7 min-w-0 items-center gap-2 text-sm sm:h-9",
        // The loser fades so the outcome reads at a glance down a long list.
        side.winner ? "font-semibold text-text" : "text-text-secondary",
      )}
    >
      {side.winner ? <WinnerMedal /> : null}
      <Avatar
        pfpIndex={side.pfpIndex ?? 0}
        imageUrl={resolvePlayerMascotUrl(side.pfpIndex)}
        username={side.username}
        size="sm"
      />
      <span className="truncate">{side.username}</span>
    </span>
  );
}

function ByeName() {
  return (
    <span className="flex h-7 items-center text-sm text-text-muted sm:h-9">
      No opponent
    </span>
  );
}

function SideLineup({
  side,
  coinsById,
}: {
  side: MatchSide;
  coinsById: ReadonlyMap<string, DraftCoin>;
}) {
  return (
    <span className="flex h-7 items-center gap-1 sm:h-9 sm:gap-1.5">
      {lineupCoinIds(side).map((coinId, index) => (
        <CoinAvatar
          key={coinId}
          coinId={coinId}
          label={
            coinsById.get(coinId)?.label ?? coinId.slice(0, 4).toUpperCase()
          }
          imageUrl={coinsById.get(coinId)?.image}
          size="matchCoin"
          // The direction is the corner badge and the captain keeps the ring:
          // two marks on two parts of the circle, so neither has to give way.
          direction={isShort(side, coinId) ? "down" : "up"}
          // Ringed rather than badged: at 26px there is no room for a "C".
          className={index === 0 ? "ring-2 ring-accent" : undefined}
        />
      ))}
    </span>
  );
}

function ChangeCell({ side }: { side: MatchSide }) {
  if (side.changePercent === null) {
    return (
      <span className="flex h-7 items-center justify-end text-sm text-text-muted sm:h-9">
        —
      </span>
    );
  }
  return (
    <span
      className={cx(
        "flex h-7 items-center justify-end text-sm font-semibold tabular-nums sm:h-9",
        side.changePercent >= 0 ? "text-accent" : "text-danger",
      )}
    >
      {formatPercentChange(side.changePercent)}
    </span>
  );
}

type LeaderboardQueryLike = {
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  data: LeagueLeaderboardEntry[] | undefined;
  refetch: () => unknown;
};

/**
 * The Leaderboard tab: a search box over the standings. The filter is
 * client-side because the endpoint has no pagination and returns every
 * participant, so the whole board is already in the cache.
 */
function LeaderboardTab({
  query,
  summary,
  highlightId,
  coinsById,
}: {
  query: LeaderboardQueryLike;
  summary: LeagueSummary;
  highlightId: string | null;
  coinsById: ReadonlyMap<string, DraftCoin>;
}) {
  const [search, setSearch] = useState("");
  const rows = query.data ?? [];
  const filtered = filterLeaderboard(rows, search);

  return (
    <Card
      title="Standings"
      padding="sm"
      action={
        rows.length > 0 ? (
          <span className="text-xs text-text-muted">
            Payouts shown per current rank
          </span>
        ) : undefined
      }
    >
      {rows.length > 0 ? (
        <div className="mb-3">
          <Input
            type="search"
            label="Search standings"
            hideLabel
            placeholder="Search by user name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      ) : null}

      {rows.length > 0 && filtered.length === 0 ? (
        <EmptyState
          title="No players match"
          description={`Nobody in this league is called "${search.trim()}".`}
        />
      ) : (
        <LeaderboardPanel
          query={query}
          rows={filtered}
          summary={summary}
          highlightId={highlightId}
          coinsById={coinsById}
        />
      )}
    </Card>
  );
}

function LeaderboardPanel({
  query,
  rows,
  summary,
  highlightId,
  coinsById,
}: {
  query: LeaderboardQueryLike;
  /** Pre-filtered rows; defaults to everything the query returned. */
  rows?: readonly LeagueLeaderboardEntry[];
  summary: LeagueSummary;
  highlightId: string | null;
  coinsById: ReadonlyMap<string, DraftCoin>;
}) {
  if (query.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} className="h-14" shape="md" />
        ))}
      </div>
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        message={`Couldn't load the standings: ${query.error?.message ?? "unknown error"}`}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const entries = rows ?? query.data ?? [];
  if (entries.length === 0) {
    return (
      <EmptyState
        title="No standings yet"
        description={
          summary.phase === "enrolling" || summary.phase === "upcoming"
            ? "Standings appear once the league starts and the first round is scored."
            : "Standings appear once the first round is scored."
        }
      />
    );
  }

  // Same rule the sidebar's rank row uses — see `allTied`.
  const unranked = allTied(entries);

  return (
    <>
      {/*
        `StandingColumns` is shared by the header and every row, so a label
        cannot drift off the column it names.
      */}
      <ListRowHeader
        title="Player"
        trailing={<StandingColumns lp="LP" payout="Payout" />}
      />
      <ol className="flex flex-col gap-1">
        {entries.map((entry) => {
          const payout = parseAtomicOr0(entry.expected_payout_usdt);
          const mine = highlightId !== null && entry.id === highlightId;
          return (
            <li key={entry.id}>
              <ListRow
                highlighted={mine}
                align="end"
                // Rich title (name, badge, coins) — RankGem's filter bleeds
                // past its 22px box, so this keeps the glow unclipped.
                titleOverflow="visible"
                leading={
                  <span className="flex items-center gap-2">
                    <RankBadge rank={entry.rank} unranked={unranked} />
                    <Avatar
                      pfpIndex={entry.pfp_index}
                      imageUrl={resolvePlayerMascotUrl(entry.pfp_index)}
                      username={entry.username}
                      size="sm"
                    />
                  </span>
                }
                title={
                  // min-w-0 on both the row and the name is load-bearing:
                  // without it a flex child defaults to min-width: auto and
                  // never shrinks, so the name's own `truncate` (below) stops
                  // ellipsizing and a long username instead pushes "(you)" /
                  // the badge / the coins off the row. This title also runs
                  // with `titleOverflow="visible"` on ListRow — see that
                  // prop's doc comment — because it is a rich row rather than
                  // plain text, and the badge's own glow needs it.
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {/* No `flex-1` here on purpose: this row's title has
                        room to spare now that coins moved inline (`sm` up),
                        and `flex-1` grows to fill it — shoving the badge and
                        coins away from the name it was supposed to sit next
                        to (owner screenshot, 2026-09-09). `min-w-0` still
                        does the real job: a flex item defaults to
                        `min-width: auto` and never shrinks below its content,
                        which is what `truncate` needs to fire under real
                        width pressure (a long name, `sm` down). Shrinking
                        without growing is `shrink` alone — the default a
                        flex item already has, spelled out here so the next
                        person doesn't reach for `flex-1` to get it back. */}
                    <span className="min-w-0 shrink truncate">
                      {/* Same rule as the global board (issue #61 B3): the X
                          handle when there is one, the username otherwise.
                          Through core, so the two surfaces cannot name the
                          same player differently — including the DID (this
                          row calls it `id`), so a v1 registration artifact
                          shortens to the same per-player identifier here as
                          on /leaderboard. */}
                      {
                        displayIdentity({
                          username: entry.username,
                          x_handle: entry.x_handle,
                          privy_user_id: entry.id,
                        }).label
                      }
                    </span>
                    {mine ? (
                      <span className="shrink-0 text-xs font-normal text-text-muted">
                        (you)
                      </span>
                    ) : null}
                    {/* Every claimed tier gets its gem, not only PRO: the
                        global board reads the same tiers the same way
                        (ProfileSummary does too), and a standings row that
                        names one tier out of four hides three players'
                        badges. Same 22px as the global leaderboard's own gem
                        (LeaderboardPage's PlayerIdentity) — one size for the
                        one icon, wherever it appears. The sr-only label
                        names the tier because the gem itself is aria-hidden —
                        a title is a tooltip, not a name, and touch never
                        sees it. */}
                    {entry.claimed_badge ? (
                      <span className="shrink-0">
                        <RankGem tier={entry.claimed_badge} size={22} />
                        <span className="sr-only">
                          {tierDisplayName(entry.claimed_badge)} badge
                        </span>
                      </span>
                    ) : null}
                    {/* Below `sm`, LP sits under the name, before the lineup
                        (docs/DECISIONS.md, 2026-09-10 #1); the labelled
                        column carries it from `sm` up instead — the two
                        copies must be exact complements, `sm:hidden` here
                        and `hidden sm:inline-block` on that column. */}
                    <span className="basis-full tabular-nums text-text-secondary sm:hidden">
                      {formatLp(entry.lp)} LP
                    </span>
                    {/* The coin lineup — inline with the name from `sm` up
                        (owner, 2026-09-09). `basis-full` forces it onto its
                        own wrapped line below `sm`, where a 320px row has no
                        room for it beside the rank plate, avatar, name and
                        badge. One mount, not two: a second copy behind
                        `sm:hidden` still fetches every image `display: none`
                        hides. */}
                    <span className="flex basis-full shrink-0 items-center gap-1 sm:basis-auto">
                      {lineupCoinIds(entry).map((coinId) => (
                        <CoinAvatar
                          key={coinId}
                          coinId={coinId}
                          label={
                            coinsById.get(coinId)?.label ??
                            coinId.slice(0, 4).toUpperCase()
                          }
                          imageUrl={coinsById.get(coinId)?.image}
                          size="lineup"
                          direction={
                            shortCoinsOf(entry).includes(coinId) ? "down" : "up"
                          }
                        />
                      ))}
                    </span>
                  </span>
                }
                trailing={
                  <span className="flex items-center gap-2">
                    <StandingColumns
                      lp={
                        <span className="tabular-nums">
                          {formatLp(entry.lp)} LP
                        </span>
                      }
                      payout={
                        payout > 0n ? (
                          <span className="font-semibold text-accent tabular-nums">
                            {`$${formatUsdc(payout)}`}
                          </span>
                        ) : (
                          <span className="text-text-muted">—</span>
                        )
                      }
                    />
                  </span>
                }
              />
            </li>
          );
        })}
      </ol>
    </>
  );
}

/**
 * The winner's marker on a match card. `currentColor` picks up the accent from
 * the name row it sits in.
 */
function WinnerMedal() {
  return (
    <svg
      viewBox="0 0 12 14"
      fill="currentColor"
      role="img"
      aria-label="Winner"
      className="size-3 shrink-0 text-accent"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4.039 0c.235 0 .466.062.669.18.203.118.372.288.488.492l.563.984.563-.984a1.34 1.34 0 0 1 1.157-.672h3.038a1 1 0 0 1 .868 1.496L9.132 5.441a4.667 4.667 0 1 1-6.746 0L.132 1.496A1 1 0 0 1 1 0h3.039ZM5.759 5.333a3.333 3.333 0 1 0 0 6.667 3.333 3.333 0 0 0 0-6.667Zm0 2a1.333 1.333 0 1 1 0 2.667 1.333 1.333 0 0 1 0-2.667Zm4.185-6h-2.465l-.952 1.667.707 1.238c.293.098.572.222.836.373l1.874-3.278Zm-5.905 0H1.574l1.874 3.278a4.667 4.667 0 0 1 2.117-.607L4.039 1.333Z"
      />
    </svg>
  );
}

function StarGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="currentColor"
      className="size-4 shrink-0 text-warn"
    >
      <path d="m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5L2.6 9.8l6.5-.9z" />
    </svg>
  );
}

/** The sidebar's "Your current stats" mark. */
function StatsGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="currentColor"
      className="size-4 shrink-0 text-text-secondary"
    >
      <path d="M4 13h3v7H4zm6.5-9h3v16h-3zM17 9h3v11h-3z" />
    </svg>
  );
}

/**
 * The back link's arrow. Decorative: the link's own text names it, so an
 * `aria-label` here would announce the words twice.
 */
function BackArrow() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4 shrink-0"
    >
      <path d="M19 12H5m0 0 7-7m-7 7 7 7" />
    </svg>
  );
}

/** A cancelled league's refund, claimed on Rewards (docs/DECISIONS.md, 2026-11-18). */
function CancelledNotice() {
  return (
    <Card padding="sm">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          This league was cancelled. Entries are refunded minus the 5% platform
          fee, and sponsorships in full. Claim yours on Rewards.
        </p>
        <Link to="/rewards" className={buttonClasses({ size: "md" })}>
          Go to Rewards
        </Link>
      </div>
    </Card>
  );
}

function PickTeamAction({ league }: { league: League }) {
  const action = (
    <Link
      to={`/leagues/${league.id}/draft`}
      className={buttonClasses({
        variant: "primary",
        size: "lg",
        fullWidth: true,
      })}
    >
      Pick your team
    </Link>
  );
  const gate = leagueGate(league);
  return gate ? (
    <LeagueEligibilityAction leagueId={league.id} gate={gate}>
      {action}
    </LeagueEligibilityAction>
  ) : (
    action
  );
}
