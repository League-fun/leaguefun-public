import {
  formatCountdown,
  formatUsdc,
  formatUsdcRounded,
  type LandingLeagues,
  type LeagueSummary,
  landingLeagues,
  leagueBadge,
  leagueCoverUrl,
  leagueGate,
  leaguePhaseBadge,
  publicLeaguesQuery,
} from "@leaguefun/core";
import { Badge, cx, glassSurface, Skeleton } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useNow } from "../hooks/useNow";
import { apiClient } from "../lib/api";
import { ChainBadge } from "./ChainBadge";
import { CoinAvatar } from "./CoinAvatar";
import { LeagueGateBadges } from "./LeagueGatePanel";

/**
 * The live leagues on the marketing home (docs/DECISIONS.md, 2026-11-20).
 *
 * The page reads the anonymous list for every visitor, signed in or not: a
 * pitch does not need `joined`, and the anonymous answer is cacheable. Core's
 * `landingLeagues` picks what to show. When the list is empty or fails, each
 * piece here renders nothing and the static pitch stands alone.
 */
export interface LandingLeaguesState extends LandingLeagues {
  pending: boolean;
  nowMs: number;
}

const EMPTY: LandingLeagues = { featured: null, cards: [] };

export function useLandingLeagues(): LandingLeaguesState {
  // The countdowns print days and hours, so a minute is the finest tick they
  // can show.
  const nowMs = useNow(60_000);
  const leagues = useQuery(publicLeaguesQuery(apiClient, true));
  const picked = leagues.data ? landingLeagues(leagues.data, nowMs) : EMPTY;
  return { ...picked, pending: leagues.isPending, nowMs };
}

function entryLabel(summary: LeagueSummary): string {
  return summary.isFree ? "Free" : `$${formatUsdc(summary.entryFee)}`;
}

/** A landing card always names the state, so an ordinary league says its phase. */
function LeaguePills({ summary }: { summary: LeagueSummary }) {
  const badge = leagueBadge(summary, false) ?? leaguePhaseBadge(summary.phase);
  const gate = leagueGate(summary.league);
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <Badge tone={badge.tone} dot={badge.dot}>
        {badge.label}
      </Badge>
      <ChainBadge chain={summary.league.chain} force />
      {gate ? <LeagueGateBadges gate={gate} /> : null}
    </span>
  );
}

/** The one-line "Open now" strip under the hero CTA. */
export function OpenNowPill({
  summary,
  nowMs,
}: {
  summary: LeagueSummary;
  nowMs: number;
}) {
  const facts = [
    `${formatUsdcRounded(summary.prizePool)} prize pool`,
    summary.isFree ? "free entry" : `$${formatUsdc(summary.entryFee)} entry`,
    summary.countdown
      ? `starts in ${formatCountdown(summary.countdown.iso, nowMs)}`
      : null,
  ].filter(Boolean);
  return (
    <Link
      to={`/leagues/${summary.league.id}`}
      className="inline-flex min-h-11 max-w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line bg-bg-deep/60 px-4 py-2 text-sm text-text transition-colors hover:border-line-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <span className="inline-flex items-center gap-2 font-semibold text-accent">
        <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
        Open now
      </span>
      <span>
        {summary.league.name} · {facts.join(" · ")}
      </span>
    </Link>
  );
}

const TEAM_CHIP_COINS = [
  { coinId: "bitcoin", label: "BTC" },
  { coinId: "ethereum", label: "ETH" },
  { coinId: "solana", label: "SOL" },
  { coinId: "dogecoin", label: "DOGE" },
  { coinId: "hyperliquid", label: "HYPE" },
] as const;

/** Decorative: an example of a drafted team, not this visitor's team. */
function TeamLockedChip({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cx(
        "flex items-center gap-3 rounded-md bg-text px-4 py-2.5 text-text-inverse shadow-card",
        className,
      )}
    >
      <span className="flex -space-x-2">
        {TEAM_CHIP_COINS.map((coin) => (
          <CoinAvatar
            key={coin.coinId}
            coinId={coin.coinId}
            label={coin.label}
            size="lineup"
          />
        ))}
      </span>
      <span className="flex flex-col text-xs leading-tight">
        <span className="font-bold">Team locked in</span>
        <span>BTC captain · 2× points</span>
      </span>
    </div>
  );
}

function HeroCard({
  summary,
  nowMs,
}: {
  summary: LeagueSummary;
  nowMs: number;
}) {
  const { league } = summary;
  return (
    <Link
      to={`/leagues/${league.id}/draft`}
      className={cx(
        "group relative block overflow-hidden rounded-lg border border-line-strong shadow-card transition-transform duration-200 hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent lg:-rotate-3",
        glassSurface.modal,
      )}
    >
      <div className="relative h-36 sm:h-44">
        <img
          src={leagueCoverUrl(league.id)}
          alt=""
          width={1200}
          height={800}
          className="absolute inset-0 size-full object-cover"
        />
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-linear-to-t from-bg-deep via-bg-deep/30 to-transparent"
        />
        <div className="absolute inset-x-3 top-3">
          <LeaguePills summary={summary} />
        </div>
      </div>
      <div className="flex flex-col gap-4 p-5 pt-3">
        <h2 className="font-display text-xl font-bold uppercase leading-display text-text">
          {league.name}
        </h2>
        <div className="flex items-baseline justify-between gap-3 border-b border-line pb-3">
          <span className="text-sm text-text-secondary">Total prize</span>
          <span className="font-display text-2xl font-bold text-accent tabular-nums">
            {formatUsdcRounded(summary.prizePool)}
          </span>
        </div>
        <dl className="grid grid-cols-3 gap-2 text-sm">
          <HeroStat label="Players" value={league.participant_count} />
          <HeroStat
            label="Starts in"
            value={
              summary.countdown
                ? formatCountdown(summary.countdown.iso, nowMs)
                : "—"
            }
          />
          <HeroStat label="Entry" value={entryLabel(summary)} accent />
        </dl>
        <span className="flex min-h-11 items-center justify-center rounded-full bg-accent text-sm font-bold text-text-inverse transition-colors group-hover:bg-accent-bright">
          Pick your team
        </span>
      </div>
    </Link>
  );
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
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-text-secondary">{label}</dt>
      <dd
        className={cx(
          "font-bold tabular-nums",
          accent ? "text-accent" : "text-text",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * The hero's card stack: the featured league in front, the next card's cover
 * behind it. The back card is art only, and the grid below links that league.
 */
export function HeroLeagueStack({ state }: { state: LandingLeaguesState }) {
  const { featured, cards, pending, nowMs } = state;
  if (pending) {
    return (
      <div className="mx-auto w-full max-w-sm">
        <Skeleton className="h-[26rem] w-full" shape="lg" />
      </div>
    );
  }
  if (!featured) return null;
  const behind = cards.find((card) => card !== featured);
  return (
    <div className="relative mx-auto w-full max-w-sm pb-10">
      {behind ? (
        <div
          aria-hidden="true"
          className="absolute -right-16 -top-8 hidden h-72 w-64 rotate-6 overflow-hidden rounded-lg border border-line opacity-80 lg:block"
        >
          <img
            src={leagueCoverUrl(behind.league.id)}
            alt=""
            loading="lazy"
            width={1200}
            height={800}
            className="size-full object-cover"
          />
          <div className="absolute inset-0 bg-linear-to-t from-bg-deep via-bg-deep/40 to-transparent" />
        </div>
      ) : null}
      <HeroCard summary={featured} nowMs={nowMs} />
      <TeamLockedChip className="absolute -bottom-1 right-0 sm:-right-6" />
    </div>
  );
}

function CompactCard({ summary }: { summary: LeagueSummary }) {
  const { league } = summary;
  return (
    <li>
      <Link
        to={`/leagues/${league.id}`}
        className={cx(
          "group flex h-full flex-col overflow-hidden rounded-lg border border-line transition-[translate,border-color] duration-200 hover:-translate-y-0.5 hover:border-line-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
          glassSurface.card,
        )}
      >
        <div className="relative h-36">
          <img
            src={leagueCoverUrl(league.id)}
            alt=""
            loading="lazy"
            width={1200}
            height={800}
            className="absolute inset-0 size-full object-cover"
          />
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-linear-to-t from-bg-deep via-bg-deep/30 to-transparent"
          />
          <div className="absolute inset-x-3 top-3">
            <LeaguePills summary={summary} />
          </div>
          <h3 className="absolute inset-x-3 bottom-2 truncate font-display text-sm font-bold uppercase text-text">
            {league.name}
          </h3>
        </div>
        <dl className="flex items-end justify-between gap-3 px-4 py-3">
          <div className="flex flex-col">
            <dt className="text-xs text-text-secondary">Prize pool</dt>
            <dd className="font-display text-lg font-bold text-text tabular-nums">
              {formatUsdcRounded(summary.prizePool)}
            </dd>
          </div>
          <div className="flex flex-col items-end">
            <dt className="text-xs text-text-secondary">Entry</dt>
            <dd
              className={cx(
                "text-sm font-bold tabular-nums",
                summary.isFree ? "text-accent" : "text-text",
              )}
            >
              {entryLabel(summary)}
            </dd>
          </div>
        </dl>
      </Link>
    </li>
  );
}

const GRID = "grid gap-4 sm:grid-cols-2 lg:grid-cols-4";

/** The "Pick your league" row. Empty renders nothing: the heading's link stays. */
export function LandingLeagueGrid({ state }: { state: LandingLeaguesState }) {
  if (state.pending) {
    return (
      <div className={GRID}>
        {["a", "b", "c", "d"].map((key) => (
          <Skeleton key={key} className="h-52 w-full" shape="lg" />
        ))}
      </div>
    );
  }
  if (state.cards.length === 0) return null;
  return (
    <ul className={GRID}>
      {state.cards.map((summary) => (
        <CompactCard key={summary.league.id} summary={summary} />
      ))}
    </ul>
  );
}
