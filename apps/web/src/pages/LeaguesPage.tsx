import {
  featuredLeague,
  formatCountdown,
  formatUsdc,
  formatUsdcRounded,
  groupLeagues,
  isXpOnlyLeague,
  type LeagueGroups,
  type LeagueSummary,
  leagueCoverUrl,
  leaguePrize,
  leaguesQuery,
  leagueTypeLabel,
  publicLeaguesQuery,
  type Reward,
  selfRewardsQuery,
  shownLeagues,
  unclaimedPrizeLeagueIds,
  visibleCompletedLeagues,
} from "@leaguefun/core";
import {
  Badge,
  cx,
  EmptyState,
  ErrorState,
  LeagueCover,
  SectionHeader,
  Skeleton,
  Title,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Suspense, useCallback, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ChainBadge } from "../components/ChainBadge";
import { ChainFilter } from "../components/ChainFilter";
import { CustomLeagueSheet } from "../components/CustomLeagueSheet";
import { HexButton, HexCta } from "../components/HexCta";
import { ClockIcon, LiveIcon, LockIcon, TrophyIcon } from "../components/icons";
import {
  CompletedLeagueRow,
  LeagueCard,
  LiveLeagueCard,
} from "../components/LeagueCard";
import { NewLeagueNotifyCta } from "../components/NewLeagueNotifyCta";
import { FirstRunOnboarding } from "../components/OnboardingCarousel";
import { useChainScope } from "../hooks/useChains";
import { useCreateLeague } from "../hooks/useCreateLeague";
import { useJoinByCode } from "../hooks/useJoinByCode";
import { useOverlayLinkState } from "../hooks/useLeagueOverlay";
import { useNow } from "../hooks/useNow";
import { useRevealJoinedLeague } from "../hooks/useRevealJoinedLeague";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { lazyPage } from "../lib/lazyPage";

/**
 * Lazy: the claim hooks and the celebration canvas are off first paint. The
 * reveal loads on the first `?reveal=` (`AppRoutes.tsx` has the budget).
 */
const DashboardReveal = lazyPage(() =>
  import("../components/DashboardReveal").then((m) => ({
    default: m.DashboardReveal,
  })),
);

/**
 * The Leagues dashboard — the app's home.
 *
 * Grouping lives in `@leaguefun/core`'s `groupLeagues` and the join sequence in
 * `createJoinFlow`; this component renders. A hero promotes one open league
 * (`featuredLeague`). Under it every category is a stacked, always-visible
 * section, and the pill row holds scroll-to anchors, not filters.
 *
 * A join CTA is a plain link to `/leagues/:id/draft`. This page never starts
 * a join: the player drafts first and pays second, so the only click that
 * spends money sits under their own finished lineup. Do not invert that
 * order; see `docs/DECISIONS.md` #61 B4.
 */

type SectionAnchor = "all" | "active" | "completed" | "custom" | "upcoming";

/**
 * The pill row, in the order of the stacked sections. Upcoming leads because
 * it is the one category a player can still act on. See `docs/DECISIONS.md`.
 */
const SECTION_NAV: readonly {
  id: SectionAnchor;
  label: string;
  targetId: string;
}[] = [
  { id: "all", label: "All leagues", targetId: "leagues-top" },
  { id: "upcoming", label: "Upcoming", targetId: "leagues-upcoming" },
  { id: "active", label: "Live", targetId: "leagues-active" },
  { id: "custom", label: "Private", targetId: "leagues-custom" },
  { id: "completed", label: "Completed", targetId: "leagues-completed" },
];

function sectionCount(groups: LeagueGroups, id: SectionAnchor): number {
  if (id !== "all") return groups[id].length;
  return (
    groups.upcoming.length +
    groups.active.length +
    groups.custom.length +
    groups.completed.length
  );
}

export function LeaguesPage() {
  const [customOpen, setCustomOpen] = useState(false);
  const [searchParams] = useSearchParams();
  // Latched for the page view: once a reveal opened, `DashboardReveal` stays
  // mounted so a closed sheet keeps its claim's in-flight state.
  const revealMounted = useRef(false);
  if (searchParams.has("reveal")) revealMounted.current = true;
  const [activeAnchor, setActiveAnchor] = useState<SectionAnchor>("all");
  const { isAuthenticated, ready } = useAuth();

  // A restoring session waits over a second for its token. The anonymous list
  // draws the page meanwhile, and the viewer's list replaces it.
  const publicLeagues = useQuery(publicLeaguesQuery(apiClient, !ready));
  const leagues = useQuery({
    ...leaguesQuery(apiClient),
    placeholderData: publicLeagues.data,
  });
  const viewerPending = leagues.isPlaceholderData;
  // Every chain together, with a filter; a page the URL fixes to one chain
  // shows that chain and no filter (DECISIONS 2026-09-23 #15; 2026-10-14,
  // all leagues #1).
  const scope = useChainScope();
  // Page state on purpose, not the URL: a reload can only widen the list.
  const [chainFilter, setChainFilter] = useState<string[]>([]);
  const shown = shownLeagues(
    leagues.data ?? [],
    { fixed: scope.fixed, checked: chainFilter },
    scope.chains,
  );
  /**
   * A revealed league leaves the list unless it still owes this player money.
   * `league.revealed` comes with the list; the reward list is read here, and
   * core's `visibleCompletedLeagues` applies the rule. `null` means the reward
   * list is unknown, which hides nothing.
   */
  // `select` rather than deriving in the body: `useNow` re-renders this page on
  // every tick, and a module-level function keeps a stable identity, so the Set
  // is rebuilt when the reward list changes and not once a second.
  const rewards = useQuery({
    ...selfRewardsQuery(apiClient, isAuthenticated),
    select: unclaimedPrizeLeagueIds,
  });
  const unclaimedIds = rewards.data ?? null;
  // The same cache entry, unselected: each completed card reads its own row.
  const rewardRows = useQuery(selfRewardsQuery(apiClient, isAuthenticated));
  /**
   * The completed leagues this page view has shown. A card records the
   * reveal when its final position paints, and the cache write that follows
   * must not take the card off the screen the player is reading. Core's
   * `visibleCompletedLeagues` keeps them; a new visit starts empty.
   */
  const shownCompleted = useRef(new Set<string>()).current;
  // Pending is not unknown: a fetch in flight holds the completed section on a
  // skeleton, so the list never flashes unfiltered. Failed and disabled stay
  // unknown and hide nothing. `fetchStatus` tells them apart: a disabled
  // query is pending with an idle fetch.
  const rewardsPending = rewards.isPending && rewards.fetchStatus !== "idle";
  // One clock for every countdown on the page.
  const nowMs = useNow();
  // The create flow lives here, not in the sheet: closing the sheet must not
  // kill an in-flight on-chain creation.
  const create = useCreateLeague();
  useRevealJoinedLeague(leagues.isSuccess && !viewerPending);

  const jumpToSection = useCallback(
    (anchor: SectionAnchor, targetId: string) => {
      setActiveAnchor(anchor);
      const target = document.getElementById(targetId);
      if (!target) return;
      // `scrollIntoView({ block: "start" })` would park the heading under the
      // fixed header. Measure the header instead of hardcoding its height.
      const header = document.querySelector("header");
      const headerOffset = (header?.getBoundingClientRect().height ?? 85) + 28;
      const top =
        target.getBoundingClientRect().top + window.scrollY - headerOffset;
      window.scrollTo({ top: Math.max(top, 0), behavior: "smooth" });
    },
    [],
  );

  const groups = leagues.data
    ? rewardsPending || viewerPending
      ? { ...groupLeagues(shown, nowMs), completed: [] }
      : withVisibleCompleted(
          groupLeagues(shown, nowMs),
          unclaimedIds,
          shownCompleted,
        )
    : null;
  for (const summary of groups?.completed ?? []) {
    shownCompleted.add(summary.league.id);
  }
  const featured = groups ? featuredLeague(groups) : null;

  return (
    <div className="flex flex-col gap-8 sm:gap-10">
      {/*
        The first-run carousel (docs/DECISIONS.md #61 A1) opens over this page
        rather than owning a route:
        a URL is linkable and re-enterable, which would let a once-per-account
        screen appear twice. It decides for itself whether it is due.
      */}
      <FirstRunOnboarding />
      {/* The winners reveal over the grid. Its own boundary: the chunk loads
          on the first `?reveal=` and must not suspend the page. */}
      {revealMounted.current ? (
        <Suspense fallback={null}>
          <DashboardReveal />
        </Suspense>
      ) : null}
      <CustomLeagueSheet
        open={customOpen}
        onClose={() => setCustomOpen(false)}
        create={create}
      />

      {/* Anchor target for "All leagues". */}
      <div id="leagues-top" className="flex flex-col gap-6">
        {/* The hero names a league, not the page, so the page keeps a
            heading of its own for a screen reader. */}
        <h1 className="sr-only">Leagues</h1>
        {featured ? (
          <FeaturedLeague
            summary={featured}
            nowMs={nowMs}
            viewerPending={viewerPending}
          />
        ) : null}

        {/*
          The section pills on the left and the chain filter on the right.
          The pills stay on one row at every width: a scrollable overflow is
          the fallback for a narrow viewport, and the row starts at the left
          edge, so the first pill is always reachable. The filter wraps under
          them when both do not fit.
        */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <nav
            aria-label="Jump to a league section"
            className={cx(
              "flex w-full flex-nowrap gap-2 overflow-x-auto pb-0.5 lg:w-auto",
              "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              // Below `lg` the row scrolls. The fade says so, and the padding
              // lets the last pill scroll clear of it.
              "pr-8 [mask-image:linear-gradient(to_right,black_calc(100%-2rem),transparent)] lg:pr-0 lg:[mask-image:none]",
            )}
          >
            {SECTION_NAV.map((entry) => {
              const selected = activeAnchor === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  onClick={() => jumpToSection(entry.id, entry.targetId)}
                  className={cx(
                    "inline-flex min-h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-4 text-sm font-bold transition-colors",
                    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
                    selected
                      ? "bg-accent text-text-inverse shadow-tile"
                      : "border border-line-strong bg-panel-glass text-text hover:border-text",
                  )}
                >
                  {entry.label}
                  {groups ? (
                    <span
                      data-slot="section-count"
                      className={cx(
                        "text-xs font-medium tabular-nums",
                        selected ? "text-text-inverse/70" : "text-text-muted",
                      )}
                    >
                      {sectionCount(groups, entry.id)}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
          {!scope.fixed && scope.multi ? (
            <ChainFilter
              label="Show leagues on"
              choices={scope.choices}
              value={chainFilter}
              onChange={setChainFilter}
            />
          ) : null}
        </div>
      </div>

      {leagues.isPending ? (
        <LeaguesSkeleton />
      ) : leagues.isError || !groups ? (
        <ErrorState
          message={`Couldn't load leagues: ${leagues.error?.message ?? "unknown error"}`}
          onRetry={() => void leagues.refetch()}
        />
      ) : (
        <LeagueSections
          groups={groups}
          hasFeatured={featured !== null}
          completedPending={rewardsPending || viewerPending}
          rewards={rewardRows.data ?? null}
          viewerPending={viewerPending}
          nowMs={nowMs}
          onCreateLeague={() => setCustomOpen(true)}
        />
      )}
    </div>
  );
}

/** Applies the completed-league hide rule before anything renders, so the LCP
 * section below is picked from the sections a player actually sees. */
function withVisibleCompleted(
  groups: LeagueGroups,
  unclaimedIds: ReadonlySet<string> | null,
  keep: ReadonlySet<string>,
): LeagueGroups {
  return {
    ...groups,
    completed: visibleCompletedLeagues(groups.completed, unclaimedIds, keep),
  };
}

/**
 * The hero: one open league, with its numbers and the way in.
 *
 * Its cover is the page's Largest Contentful Paint image, so it takes the
 * priority hints and no card does.
 */
function FeaturedLeague({
  summary,
  nowMs,
  viewerPending,
}: {
  summary: LeagueSummary;
  nowMs: number;
  /** The list is the anonymous one: the action waits, like a card's. */
  viewerPending: boolean;
}) {
  const { league, countdown } = summary;
  const overlayState = useOverlayLinkState();
  const prize = leaguePrize(summary, "Total prize", formatUsdcRounded);

  return (
    <section
      aria-label="Featured league"
      className="relative overflow-hidden rounded-xl border border-line-strong bg-surface shadow-hero"
    >
      {/* The cover drifts. The section clips it, so no edge shows. */}
      <LeagueCover
        url={leagueCoverUrl(league.id)}
        priority
        className="absolute inset-0 size-full animate-(--lf-anim-drift)"
      />
      {/* Two scrims: one holds the copy on the left, one the stats at the
          bottom. A single flat wash heavy enough for both dulls the photo. */}
      {/* Below `sm` the copy spans the cover, so the wash does too. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-linear-to-r from-bg-deep/90 via-bg-deep/70 to-bg-deep/35 sm:from-bg-deep/85 sm:via-bg-deep/45 sm:to-transparent"
      />
      <div
        aria-hidden="true"
        className="absolute inset-x-0 bottom-0 h-2/3 bg-linear-to-t from-bg-deep/80 to-transparent"
      />

      <div className="relative flex min-h-80 flex-col justify-end gap-6 p-5 sm:min-h-[26rem] sm:p-10 xl:flex-row xl:items-end xl:justify-between">
        <div className="min-w-0 max-w-xl">
          <div className="mb-3 flex flex-wrap gap-1.5">
            <Badge tone="violet">{leagueTypeLabel(summary)}</Badge>
            <ChainBadge chain={league.chain} tone="scrim" />
            {summary.isFree ? <Badge tone="solid">Free entry</Badge> : null}
          </div>
          <Title
            as="h2"
            level="hero"
            align="start"
            className="text-[clamp(28px,6vw,52px)] font-bold leading-none [text-shadow:var(--lf-text-shadow-hero)]"
          >
            <Link
              to={`/leagues/${league.id}`}
              className="inline-block rounded-sm py-2 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent"
            >
              {league.name}
            </Link>
          </Title>
          <p className="mt-3 max-w-md text-pretty text-base text-text-secondary sm:text-lg">
            {heroPitch(summary, prize.value)}
          </p>
          {viewerPending ? (
            <Skeleton className="mt-6 h-[54px] w-60 sm:w-72" shape="full" />
          ) : (
            <HexCta
              to={`/leagues/${league.id}/draft`}
              state={overlayState}
              className="mt-6"
            >
              Pick your team
            </HexCta>
          )}
        </div>

        <dl className="grid shrink-0 grid-cols-3 divide-x sm:max-w-xl xl:max-w-none divide-line rounded-lg border border-line bg-bg-deep/45 shadow-glass-liquid">
          <HeroStat label={prize.label} value={prize.value} accent />
          <HeroStat
            label={countdown ? countdown.label : "Status"}
            value={
              countdown ? formatCountdown(countdown.iso, nowMs) : "Finished"
            }
          />
          <HeroStat label="Players" value={league.participant_count} />
        </dl>
      </div>
    </section>
  );
}

/** The featured league's one-line pitch, under its name. */
function heroPitch(summary: LeagueSummary, prize: string): string {
  if (isXpOnlyLeague(summary)) {
    return "No entry fee. Each league point you score is 1 XP. Draft before kick-off.";
  }
  return summary.isFree
    ? `No entry fee, ${prize} in USDC up for grabs. Draft before kick-off.`
    : `$${formatUsdc(summary.entryFee)} entry, ${prize} in the pool. Draft before kick-off.`;
}

function HeroStat({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: string | number;
  accent?: boolean;
}) {
  return (
    <div className="min-w-0 px-2.5 py-3 sm:px-6 sm:py-4">
      <dt className="whitespace-nowrap text-xs text-text-secondary sm:text-sm">
        {label}
      </dt>
      <dd
        className={cx(
          "mt-0.5 whitespace-nowrap font-display text-[clamp(12px,4vw,18px)] font-bold tabular-nums sm:text-2xl md:text-3xl",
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

function LeagueSections({
  groups,
  hasFeatured,
  completedPending,
  rewards,
  viewerPending,
  nowMs,
  onCreateLeague,
}: {
  groups: LeagueGroups;
  hasFeatured: boolean;
  completedPending: boolean;
  /** The account's reward list, or null while it is unknown. */
  rewards: readonly Reward[] | null;
  /** The list is the anonymous one, so no card knows if it was joined. */
  viewerPending: boolean;
  nowMs: number;
  onCreateLeague: () => void;
}) {
  /**
   * Which section holds the page's Largest Contentful Paint image when no
   * hero is drawn: the first card of the first non-empty group. Its cover is
   * the only image that is fetched eagerly.
   *
   * Keep this order the same as the JSX below; `LeaguesPage.test.tsx` fails if
   * they diverge.
   */
  const lcpSection: "active" | "completed" | "custom" | "upcoming" | null =
    hasFeatured
      ? null
      : groups.upcoming.length > 0
        ? "upcoming"
        : groups.active.length > 0
          ? "active"
          : groups.custom.length > 0
            ? "custom"
            : groups.completed.length > 0
              ? "completed"
              : null;

  return (
    <div className="flex flex-col gap-10 sm:gap-12">
      {/*
        No sign-in banner. The header's Sign in button is the one affordance,
        and the join CTAs gate themselves.
      */}
      <section id="leagues-upcoming" aria-label="Upcoming leagues">
        <SectionHeader
          className="mb-5"
          icon={<ClockIcon />}
          title="Upcoming"
          chip={
            groups.upcoming.some((summary) => summary.canJoin)
              ? "Open for entries"
              : undefined
          }
          subtitle="Pick your team before kick-off"
        />
        {groups.upcoming.length > 0 ? (
          <LeagueGrid
            summaries={groups.upcoming}
            nowMs={nowMs}
            priorityFirst={lcpSection === "upcoming"}
            viewerPending={viewerPending}
          />
        ) : (
          <EmptyState
            title="No leagues open right now"
            description="New leagues open on a fixed cadence — check back shortly."
            action={<NewLeagueNotifyCta />}
          />
        )}
      </section>

      {/* A panel around the section: a running league is watched, not
          entered, so the section reads as one board. */}
      <section
        id="leagues-active"
        aria-label="Active leagues"
        className="rounded-xl border border-accent/20 bg-panel-glass bg-glass-liquid-league p-4 shadow-live backdrop-blur-glass backdrop-saturate-(--lf-glass-saturate) sm:p-7"
      >
        <SectionHeader
          className="mb-5"
          icon={<LiveIcon />}
          tone="live"
          title="Live now"
          subtitle="Enrollment closed · follow the table"
        />
        {groups.active.length > 0 ? (
          <ul
            className={cx(
              "grid grid-cols-1 gap-4",
              // One running league takes the board's whole width.
              groups.active.length > 1 && "lg:grid-cols-2",
              STAGGER,
            )}
          >
            {groups.active.map((summary, index) => (
              <LiveLeagueCard
                key={summary.league.id}
                summary={summary}
                nowMs={nowMs}
                viewerPending={viewerPending}
                priority={lcpSection === "active" && index === 0}
              />
            ))}
          </ul>
        ) : (
          <EmptyState
            title="No leagues in progress"
            description="Check back once a live league is running."
          />
        )}
      </section>

      <section id="leagues-custom" aria-label="Custom leagues">
        <SectionHeader
          className="mb-5"
          icon={<LockIcon />}
          tone="violet"
          title="Private leagues"
          subtitle="Your fee, your code, your friends"
        />
        <PrivateLeagueEntry
          hasLeagues={groups.custom.length > 0}
          onCreateLeague={onCreateLeague}
        />
        {groups.custom.length > 0 ? (
          <div className="mt-6">
            <LeagueGrid
              summaries={groups.custom}
              nowMs={nowMs}
              priorityFirst={lcpSection === "custom"}
              viewerPending={viewerPending}
            />
          </div>
        ) : null}
      </section>

      {/* Last, because a finished league is history. The section keeps what
          still needs an action — unrevealed, or owed — so a player who joined
          one can reveal their winnings. */}
      {completedPending || groups.completed.length > 0 ? (
        <section
          id="leagues-completed"
          aria-label="Completed leagues"
          aria-busy={completedPending || undefined}
        >
          <SectionHeader
            className="mb-5"
            icon={<TrophyIcon />}
            tone="neutral"
            title="Completed"
            subtitle="Check results and claim winnings"
          />
          {completedPending ? (
            <Skeleton className="h-20" shape="lg" />
          ) : (
            <ul className={cx("flex flex-col gap-2.5", STAGGER)}>
              {groups.completed.map((summary, index) => (
                <CompletedLeagueRow
                  key={summary.league.id}
                  summary={summary}
                  nowMs={nowMs}
                  rewards={rewards}
                  priority={lcpSection === "completed" && index === 0}
                />
              ))}
            </ul>
          )}
        </section>
      ) : (
        // The Completed pill still needs a target when the section is empty.
        <div id="leagues-completed" />
      )}
    </div>
  );
}

/**
 * A list's items rise in one after another. The delays live on the list, as
 * complete class literals, because a per-item delay would need an inline
 * style. The recipe fills backwards, so a settled card carries no transform.
 */
const STAGGER = cx(
  "[&>li]:animate-(--lf-anim-rise-in)",
  "[&>li:nth-child(2)]:[animation-delay:70ms]",
  "[&>li:nth-child(3)]:[animation-delay:140ms]",
  "[&>li:nth-child(n+4)]:[animation-delay:210ms]",
);

/**
 * The grid the card sections share.
 *
 * Two columns from `sm`, not from `md`. Between 640px and 767px one column
 * stretches a card to the full 600px column, and the cover across that width
 * reads as a banner rather than a card.
 */
function LeagueGrid({
  summaries,
  nowMs,
  priorityFirst = false,
  viewerPending,
}: {
  summaries: LeagueSummary[];
  nowMs: number;
  /** True only for the topmost section; see `LeagueSections`. */
  priorityFirst?: boolean;
  viewerPending: boolean;
}) {
  return (
    <ul
      className={cx(
        "grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3",
        STAGGER,
      )}
    >
      {summaries.map((summary, index) => (
        <LeagueCard
          key={summary.league.id}
          summary={summary}
          nowMs={nowMs}
          priority={priorityFirst && index === 0}
          viewerPending={viewerPending}
        />
      ))}
    </ul>
  );
}

/**
 * The two ways into a private league, side by side: create one, or enter a
 * code. The create sheet holds the whole creation flow; the code form looks
 * the league up in place and goes to its draft.
 */
function PrivateLeagueEntry({
  hasLeagues,
  onCreateLeague,
}: {
  hasLeagues: boolean;
  onCreateLeague: () => void;
}) {
  const { isAuthenticated } = useAuth();
  const join = useJoinByCode();

  return (
    <div className="grid grid-cols-1 overflow-hidden rounded-xl border border-line-strong shadow-hero lg:grid-cols-[1.3fr_1fr]">
      <div className="relative flex min-h-56 min-w-0 flex-col justify-end p-5 sm:p-7">
        <img
          src="/cover/12.webp"
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
          className="absolute inset-0 size-full object-cover object-center"
        />
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-linear-to-r from-panel-violet/95 via-panel-violet/60 to-panel-violet/10"
        />
        <div className="relative max-w-md">
          <Title as="h3" level="section" className="text-xl sm:text-2xl">
            Create your own league
          </Title>
          <p className="mt-1.5 text-text-secondary">
            Set the entry fee, invite your mates with a code, and play for the
            pot.
          </p>
          <HexButton
            onClick={onCreateLeague}
            size="md"
            halo={false}
            className="mt-5"
          >
            Create league
          </HexButton>
        </div>
      </div>

      <form
        className="flex min-w-0 flex-col justify-center gap-3 bg-panel-violet/75 bg-glass-liquid-league p-5 backdrop-blur-glass backdrop-saturate-(--lf-glass-saturate) sm:p-7"
        onSubmit={(event) => {
          event.preventDefault();
          // The lookup needs an account. The sheet holds the sign-in prompt.
          if (!isAuthenticated) onCreateLeague();
          else void join.submit();
        }}
      >
        <div>
          <Title as="h3" level="panel">
            Got an invite code?
          </Title>
          <p className="mt-1 text-sm text-text-secondary">
            Enter it to join a friend's league.
          </p>
        </div>
        <div className="flex h-[50px] overflow-hidden rounded-sm border border-line-strong bg-surface focus-within:border-text">
          <label className="flex min-w-0 flex-1 items-center gap-3 pl-4">
            <span className="text-sm text-text-muted">Code</span>
            <input
              value={join.code}
              onChange={(event) => join.setCode(event.target.value)}
              placeholder="e.g. ABCD12"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={6}
              aria-invalid={join.error ? true : undefined}
              aria-describedby="invite-code-status"
              className="h-full min-w-0 flex-1 bg-transparent text-base text-text outline-none placeholder:text-text-muted"
            />
          </label>
          <button
            type="submit"
            disabled={join.busy}
            className="min-w-20 bg-violet px-5 font-bold text-text transition-[background-color,box-shadow] hover:bg-brand hover:shadow-glow focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
          >
            Join
          </button>
        </div>
        <p
          id="invite-code-status"
          role={join.error ? "alert" : undefined}
          className={cx(
            "min-h-5 text-sm",
            join.error ? "text-danger" : "text-text-muted",
          )}
        >
          {join.error ??
            (hasLeagues ? "" : "You're not in any private leagues yet.")}
          {join.joinedLeagueId ? (
            <>
              {" "}
              <Link
                to={`/leagues/${join.joinedLeagueId}`}
                className="font-semibold text-text underline"
              >
                View your league
              </Link>
            </>
          ) : null}
        </p>
      </form>
    </div>
  );
}

function LeaguesSkeleton() {
  return (
    <div className="flex flex-col gap-10" aria-busy="true">
      <Skeleton className="h-80 sm:h-[26rem]" shape="lg" />
      {/* The same column rule as `LeagueGrid`, so the placeholders stand
          where the cards land. */}
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-96" shape="lg" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {[0, 1].map((index) => (
          <Skeleton key={index} className="h-48" shape="lg" />
        ))}
      </div>
    </div>
  );
}
