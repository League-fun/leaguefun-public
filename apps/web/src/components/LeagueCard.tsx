import {
  type CompletedPrize,
  completedPrize,
  formatCountdown,
  formatUsdc,
  formatUsdcRounded,
  isXpOnlyLeague,
  type LeagueStanding,
  type LeagueSummary,
  leagueCoverUrl,
  leagueGate,
  leagueLeaderboardQuery,
  leaguePrize,
  leagueStanding,
  leagueTypeLabel,
  leagueUnavailableReason,
  type Reward,
  revealLeagueMutation,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  buttonClasses,
  cx,
  LeagueCardShell,
  LeagueCover,
  leagueSurfaceClasses,
  Skeleton,
  Title,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import { useOverlayLinkState } from "../hooks/useLeagueOverlay";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { ChainBadge, ChainLabel } from "./ChainBadge";
import { HexCta } from "./HexCta";
import { LeagueGateBadges } from "./LeagueGatePanel";
import { SignInCta } from "./SignInCta";

/**
 * One league, in the three shapes the dashboard draws it:
 *
 *   `LeagueCard`          a league a player can still enter, and a private one
 *   `LiveLeagueCard`      a running league: cover beside the numbers
 *   `CompletedLeagueRow`  a finished league: one row
 *
 * Everything numeric arrives pre-computed on `LeagueSummary` from
 * `@leaguefun/core`. These components format and lay out.
 *
 * A joined league that is running or finished gets its standing
 * (`useStanding`), the one thing here that is not free. See there.
 */

export interface LeagueCardProps {
  summary: LeagueSummary;
  /** Ticks so countdowns move; passed in so every card shares one timer. */
  nowMs: number;
  /** Marks this card's cover as the page's LCP image. See `LeagueCover`. */
  priority?: boolean;
  /**
   * The list was read without the viewer, so `joined` is unknown. The action
   * waits rather than offer "Pick your team" on a league already joined.
   */
  viewerPending?: boolean;
}

function entryLabel(summary: LeagueSummary): string {
  return summary.isFree ? "Free" : `$${formatUsdc(summary.entryFee)}`;
}

/** The tags over a cover: the league's kind, its chain, gates, "Joined". */
function LeagueTags({ summary }: { summary: LeagueSummary }) {
  const gate = leagueGate(summary.league);
  return (
    <>
      <Badge tone="violet">{leagueTypeLabel(summary)}</Badge>
      <ChainBadge chain={summary.league.chain} tone="scrim" />
      {summary.phase === "cancelled" ? (
        <Badge tone="scrim">Cancelled</Badge>
      ) : null}
      {gate ? <LeagueGateBadges gate={gate} tone="scrim" /> : null}
      {summary.league.joined ? <Badge tone="solid">Joined</Badge> : null}
    </>
  );
}

export function LeagueCard({
  summary,
  nowMs,
  priority = false,
  viewerPending = false,
}: LeagueCardProps) {
  const { league, phase, countdown } = summary;
  const standing = useStanding(summary);

  return (
    <li data-league-id={league.id}>
      <LeagueCardShell
        coverUrl={leagueCoverUrl(league.id)}
        title={league.name}
        completed={phase === "completed"}
        priority={priority}
        tags={<LeagueTags summary={summary} />}
        corner={
          <Badge tone="scrim">
            {countdown
              ? `${countdown.label} ${formatCountdown(countdown.iso, nowMs)}`
              : "Finished"}
          </Badge>
        }
      >
        <dl className="flex flex-col gap-1.5 text-sm">
          <PrizeRow summary={summary} />
          <div className="flex items-center justify-between gap-3 text-text-secondary">
            <dt className="sr-only">Players</dt>
            <dd>
              {league.participant_count}{" "}
              {league.participant_count === 1 ? "player" : "players"} joined
            </dd>
            <div className="flex gap-1.5">
              <dt>Entry</dt>
              <dd
                className={cx(
                  "font-bold tabular-nums",
                  summary.isFree ? "text-accent" : "text-text",
                )}
              >
                {entryLabel(summary)}
              </dd>
            </div>
          </div>
          {standing.rows}
        </dl>

        {/* mt-auto pins the action to the card's bottom edge, so a shorter
            card's CTA lines up with a taller sibling's. */}
        <div className="mt-auto">
          {viewerPending ? (
            <Skeleton className="h-12 w-full" shape="full" />
          ) : (
            <LeagueAction summary={summary} />
          )}
        </div>
      </LeagueCardShell>
    </li>
  );
}

const prizeValueClasses =
  "font-display text-2xl font-bold text-accent tabular-nums [text-shadow:var(--lf-text-glow-accent)]";

/**
 * The number a player scans for first. An XP-only league names its XP prize,
 * because "$0" reads as a league that pays nothing.
 */
function PrizeRow({ summary }: { summary: LeagueSummary }) {
  const prize = leaguePrize(summary, "Total prize", formatUsdcRounded);
  const xpOnly = isXpOnlyLeague(summary);
  return (
    <div
      className={cx(
        "flex items-center justify-between",
        xpOnly ? "flex-wrap gap-x-3" : "gap-3",
      )}
    >
      <dt className="text-text-secondary">{prize.label}</dt>
      <dd className={prizeValueClasses}>{prize.value}</dd>
      {xpOnly ? (
        <dd className="w-full text-xs text-text-muted">
          Each league point you score is 1 XP.
        </dd>
      ) : null}
    </div>
  );
}

/** A label over its value: the live card's and the hero's number. */
function Stat({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: ReactNode;
  accent?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-text-muted">{label}</dt>
      <dd
        className={cx(
          "whitespace-nowrap font-display text-sm font-bold tabular-nums min-[380px]:text-base lg:text-sm xl:text-lg",
          accent
            ? "text-accent [text-shadow:var(--lf-text-glow-accent)]"
            : "text-text",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

/** The live tag. A ring leaves its dot, so "live" reads as happening now. */
function LiveTag() {
  return (
    <Badge tone="solid">
      <span aria-hidden="true" className="relative inline-flex size-1.5">
        <span className="absolute inset-0 animate-(--lf-anim-ping) rounded-full bg-current" />
        <span className="relative size-1.5 rounded-full bg-current" />
      </span>
      Live
    </Badge>
  );
}

/**
 * A running league. Enrollment is closed, so the card answers "how is it
 * going" and links to the table.
 */
export function LiveLeagueCard({
  summary,
  nowMs,
  priority = false,
}: LeagueCardProps) {
  const { league, countdown } = summary;
  const standing = useStanding(summary);
  const overlayState = useOverlayLinkState();

  return (
    <li data-league-id={league.id}>
      <article
        className={cx(
          "group/card flex h-full flex-col sm:flex-row",
          leagueSurfaceClasses,
          "shadow-card hover:shadow-card-hover",
        )}
      >
        <div className="relative h-36 shrink-0 overflow-hidden sm:h-auto sm:w-2/5">
          <LeagueCover
            url={leagueCoverUrl(league.id)}
            priority={priority}
            className="absolute inset-0 size-full transition-transform duration-700 ease-out group-hover/card:scale-105"
          />
          <div className="absolute top-3 left-3 flex flex-wrap gap-1.5">
            <LiveTag />
            {league.joined ? <Badge tone="scrim">Joined</Badge> : null}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
          <div>
            <p className="flex items-center gap-1.5 text-xs font-semibold text-text-secondary">
              <ChainLabel chain={league.chain} fallback={league.chain_name} />
              <span>Entry {entryLabel(summary)}</span>
            </p>
            <Title as="h3" level="panel" className="mt-1 line-clamp-2">
              {league.name}
            </Title>
          </div>
          <dl className="grid grid-cols-3 gap-x-3 gap-y-2">
            <Stat
              label={countdown ? countdown.label : "Status"}
              value={
                countdown ? formatCountdown(countdown.iso, nowMs) : "Finished"
              }
              accent
            />
            <Stat
              label="Prize"
              value={leaguePrize(summary, "Prize", formatUsdcRounded).value}
            />
            <Stat label="Players" value={league.participant_count} />
            {standing.stats}
          </dl>
          <div className="mt-auto">
            <Link
              to={`/leagues/${league.id}`}
              state={overlayState}
              className={buttonClasses({ variant: "accentOutline" })}
            >
              {league.joined ? "View your team" : "View leaderboard"}
              <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>
      </article>
    </li>
  );
}

/**
 * A finished league the player joined: where they finished, the final
 * standings one tap away, and the claim (`docs/DECISIONS.md`, 2026-12-01).
 *
 * View and Claim open the same winners reveal, in place over the grid
 * (`?reveal=<id>`, mounted by `LeaguesPage`). The reveal holds the final
 * standings and the one claim implementation, so there is no second
 * leaderboard surface and no second claim.
 *
 * The card counts as the reveal once the final position paints on screen, so
 * a lost league leaves the dashboard on the next visit with no click.
 */
export function CompletedLeagueRow({
  summary,
  priority = false,
  rewards,
}: LeagueCardProps & {
  /** The account's reward list, or null while it is unknown. */
  rewards: readonly Reward[] | null;
}) {
  const { league } = summary;
  const cancelled = summary.phase === "cancelled";
  const prize = leaguePrize(summary, "Prize pool", formatUsdcRounded);
  const { standing } = useStanding(summary);
  const rowRef = useRef<HTMLElement | null>(null);
  const revealSearch = useRevealSearch(league.id);
  const result = completedPrize(
    rewards,
    league.id,
    standing ? standing.expectedPayout : null,
  );
  useRecordCardReveal(rowRef, summary, standing !== null && isSettled(result));

  return (
    <li data-league-id={league.id}>
      <article
        ref={rowRef}
        className={cx(
          "flex flex-wrap items-center gap-x-4 gap-y-3 p-2.5 sm:flex-nowrap sm:pr-4",
          leagueSurfaceClasses,
          "shadow-card hover:shadow-card-hover",
        )}
      >
        <LeagueCover
          url={leagueCoverUrl(league.id)}
          priority={priority}
          className="h-16 w-28 shrink-0 rounded-sm"
        />
        <div className="min-w-0 flex-1 basis-40">
          <Title as="h3" level="panel" className="truncate text-base">
            {league.name}
          </Title>
          <p className="mt-1 flex flex-wrap items-center gap-1.5 text-sm text-text-muted">
            <ChainLabel chain={league.chain} fallback={league.chain_name} />
            <span>{cancelled ? "Cancelled" : "Finished"}</span>
            {league.joined ? <Badge tone="accent">You played</Badge> : null}
          </p>
        </div>
        {/* From `lg`, the stats and the actions take fixed widths, so every
            row puts its numbers and buttons at the same x whatever their
            text. Below `lg` the fixed widths do not fit beside the title. */}
        <dl className="flex shrink-0 gap-6 pl-1 sm:pl-0 lg:grid lg:grid-cols-[6rem_8rem]">
          {standing ? (
            <div>
              <dt className="text-xs text-text-muted">Final position</dt>
              <dd className="font-bold text-text tabular-nums">
                #{standing.rank}/{standing.fieldSize}
              </dd>
            </div>
          ) : (
            <div>
              <dt className="text-xs text-text-muted">{prize.label}</dt>
              <dd className="font-bold text-text tabular-nums">
                {prize.value}
              </dd>
            </div>
          )}
          {cancelled ? null : (
            <div>
              <dt className="text-xs text-text-muted">Result</dt>
              <dd className="font-bold text-text">
                {RESULT_LABEL[result.kind]}
              </dd>
            </div>
          )}
        </dl>
        {/* A cancelled league's refund is claimed on Rewards. */}
        {cancelled ? (
          <div className="ml-auto flex shrink-0 justify-end sm:ml-4 lg:w-52">
            <Link to="/rewards" className={buttonClasses({ variant: "soft" })}>
              Claim refund
            </Link>
          </div>
        ) : (
          <div className="ml-auto flex shrink-0 justify-end gap-2 sm:ml-4 lg:w-52">
            <Link
              to={{ search: revealSearch }}
              aria-label={`View final standings of ${league.name}`}
              className={buttonClasses({ variant: "outline" })}
            >
              View
            </Link>
            <div className="lg:w-28">
              <ClaimAction result={result} search={revealSearch} />
            </div>
          </div>
        )}
      </article>
    </li>
  );
}

/**
 * Each prize state's word on the card. The amount stays off the card: the
 * reveal's foil uncovers it.
 */
const RESULT_LABEL: Record<CompletedPrize["kind"], string> = {
  unknown: "—",
  owed: "Prize to claim",
  claimed: "Claimed",
  pending: "Paying out",
  none: "No prize",
};

/**
 * Whether the card states a settled result. A prize still paying out, or an
 * unknown reward list, is not one: recording the reveal then would retire a
 * winner's card before its reward row lands, and an unclaimed prize keeps
 * its card only once that row exists (2026-09-07 #2).
 */
function isSettled(result: CompletedPrize): boolean {
  return (
    result.kind === "none" ||
    result.kind === "owed" ||
    result.kind === "claimed"
  );
}

/**
 * The card's claim. Live while the prize is owed, or while the reward list is
 * unknown: the reveal then decides, and a failed read must not lock a winner
 * out. Every other state is a disabled button, and the "Result" beside it
 * says why.
 */
function ClaimAction({
  result,
  search,
}: {
  result: CompletedPrize;
  search: string;
}) {
  if (result.kind === "owed" || result.kind === "unknown") {
    return (
      <Link to={{ search }} className={buttonClasses({ fullWidth: true })}>
        Claim
      </Link>
    );
  }
  return (
    <Button disabled fullWidth>
      {result.kind === "claimed" ? "Claimed" : "Claim"}
    </Button>
  );
}

/**
 * The dashboard's search string with `reveal=<id>` set. It keeps every other
 * parameter, so opening the reveal does not drop the page's own state.
 */
function useRevealSearch(leagueId: string): string {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  params.set("reveal", leagueId);
  return `?${params.toString()}`;
}

/**
 * Records the reveal once the final position and a settled result have
 * painted, and the row is on screen. Completed is the last section, so a record on mount would retire
 * leagues the player never scrolled to.
 *
 * An unclaimed prize keeps its card whatever this records (core's
 * `visibleCompletedLeagues`).
 */
function useRecordCardReveal(
  ref: RefObject<HTMLElement | null>,
  summary: LeagueSummary,
  /** The position and a settled result are on the card. */
  painted: boolean,
) {
  const { league, phase } = summary;
  const queryClient = useQueryClient();
  const { mutate, isIdle } = useMutation(
    revealLeagueMutation(apiClient, league.id, queryClient),
  );
  const due = painted && phase === "completed" && !league.revealed && isIdle;

  // An IntersectionObserver is DOM lifecycle, not server state (invariant 4).
  useEffect(() => {
    const node = ref.current;
    if (!due || !node) return;
    if (typeof IntersectionObserver === "undefined") {
      mutate();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        mutate();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [due, ref, mutate]);
}

/**
 * Where you stand in a running league, and what that position pays now. On a
 * finished league, where you finished.
 *
 * These numbers cost one `GET /leagues/:id/leaderboard` per card: rank and
 * expected payout exist nowhere else, and the dashboard's own `GET /leagues`
 * carries neither. Each of the three conditions is load-bearing:
 *  - joined — the board has no row for a non-participant, and a visitor must
 *    not pay one request per card.
 *  - active or completed — before a league starts every LP is 0, so the
 *    backend ties everyone at rank #1. A cancelled league has no result.
 *  - a known DID — identity is the DID (invariant 1), and there is nothing to
 *    find in the response without one.
 *
 * The query key is `leagueLeaderboardQuery`'s, shared with league detail, so
 * reading a rank here warms the page opened next.
 *
 * It returns the numbers in both card shapes, because a hook cannot be called
 * behind the conditions above and a second component per shape would be two
 * copies of them.
 */
function useStanding(summary: LeagueSummary): {
  rows: ReactNode;
  stats: ReactNode;
  /** The player's row, once the board has answered with one. */
  standing: LeagueStanding | null;
} {
  const { did } = useAuth();
  const { league, phase } = summary;
  const finished = phase === "completed";
  const enabled =
    Boolean(did) && league.joined && (phase === "active" || finished);
  const board = useQuery({
    ...leagueLeaderboardQuery(apiClient, league.id),
    enabled,
  });
  const none = { rows: null, stats: null, standing: null };
  if (!enabled || !did) return none;

  // Placeholders keep the labels, and the card's height, while the board
  // loads. A card that grows under the player's cursor moves the action.
  const standing = leagueStanding(board.data, did);
  // No row for this player: the board failed to load, or the join is
  // confirmed on-chain but the participation row has not landed. A "—" would
  // state a rank we do not have.
  if (!board.isPending && !standing) return none;

  const position = standing ? (
    `#${standing.rank}/${standing.fieldSize}`
  ) : (
    <Skeleton className="h-4 w-12" />
  );
  // An XP-only league pays no money, so an "Expected win" would read $0.00.
  const paysMoney = !isXpOnlyLeague(summary);
  const expected = standing ? (
    `$${formatUsdc(standing.expectedPayout)}`
  ) : (
    <Skeleton className="h-4 w-12" />
  );

  return {
    standing,
    rows: (
      <>
        <div className="flex items-center justify-between gap-3 text-text-secondary">
          <dt>Your position</dt>
          <dd className="font-bold text-text tabular-nums">{position}</dd>
        </div>
        {paysMoney ? (
          <div className="flex items-center justify-between gap-3 text-text-secondary">
            <dt>Expected win</dt>
            <dd className="font-bold text-text tabular-nums">{expected}</dd>
          </div>
        ) : null}
      </>
    ),
    stats: (
      <>
        <Stat label="Your position" value={position} />
        {paysMoney ? <Stat label="Expected win" value={expected} /> : null}
      </>
    ),
  };
}

/**
 * The card's call to action. Every phase gets an explicit answer, and the
 * unavailable states say why rather than showing a wordless disabled button.
 *
 * Join is "Pick your team", a plain link to the draft (`docs/DECISIONS.md`,
 * owner 2026-09-03): joining is two clicks, and a link keeps middle-click and
 * open-in-new-tab working. `overlayState` keeps the draft drawn over the grid
 * at >=768px.
 *
 * The label is the same at every price. The card already says "Free", and
 * the draft screen's CTA is where the number belongs: on the click that
 * spends it.
 */
function LeagueAction({ summary }: { summary: LeagueSummary }) {
  const { league, phase } = summary;
  const overlayState = useOverlayLinkState();
  const { isAuthenticated } = useAuth();

  if (league.joined) {
    // A cancelled league's refund is claimed on Rewards.
    if (phase === "cancelled") {
      return (
        <Link
          to="/rewards"
          className={buttonClasses({ size: "lg", fullWidth: true })}
        >
          Claim refund
        </Link>
      );
    }
    if (phase === "completed") {
      return (
        <Link
          to={`/leagues/${league.id}?reveal=1`}
          state={overlayState}
          className={buttonClasses({ size: "lg", fullWidth: true })}
        >
          Reveal winners
        </Link>
      );
    }
    return (
      <Link
        to={`/leagues/${league.id}`}
        state={overlayState}
        className={buttonClasses({
          variant: "outline",
          size: "lg",
          fullWidth: true,
        })}
      >
        View your team
      </Link>
    );
  }

  if (summary.canJoin) {
    // The draft page checks eligibility. A check per card would spend the
    // per-user rate budget that POST /join shares.
    if (leagueGate(league) && !isAuthenticated) {
      return (
        <SignInCta fullWidth size="lg">
          Sign in to check eligibility
        </SignInCta>
      );
    }
    return (
      <HexCta
        to={`/leagues/${league.id}/draft`}
        state={overlayState}
        size="md"
        halo={false}
        fullWidth
      >
        Pick your team
      </HexCta>
    );
  }

  /**
   * Static copy, not a disabled button: nothing the player can do here turns
   * it into a live CTA. Not `role="status"` either, which is for text that
   * changes after mount.
   */
  return (
    <p className="flex min-h-12 w-full items-center justify-center rounded-full border border-line bg-bg-deep/40 text-sm font-bold text-text-muted">
      {leagueUnavailableReason(summary)}
    </p>
  );
}
