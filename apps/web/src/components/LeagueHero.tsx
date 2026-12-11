import {
  type LeagueSummary,
  leagueBadge,
  leagueCoverUrl,
  leagueGate,
  leagueTypeLabel,
} from "@leaguefun/core";
import { Badge, Title } from "@leaguefun/ui";
import { ChainBadge } from "./ChainBadge";
import { LeagueGateBadges } from "./LeagueGatePanel";

/**
 * The league page's hero: the same cover photo, pill and uppercase title the
 * player tapped on the leagues grid, and the same art a shared link unfurls
 * through `edge/ogHandler.ts`.
 *
 * Not `LeagueCardShell`. The card's cover is a fixed band behind a frosted
 * stats panel that overlaps it, and that overlap is what makes the shell a card
 * rather than a banner. Here the art is a banner in normal flow. What the two
 * do share is which pill to draw, through core's `leagueBadge`.
 *
 * The image carries the LCP hints unconditionally, unlike `LeagueCardShell`'s
 * opt-in `priority`: there fifteen covers compete below the fold, here there is
 * one and it is always the largest thing in the viewport.
 */
export function LeagueHero({
  summary,
  viewerJoined,
}: {
  summary: LeagueSummary;
  /**
   * The page's own `isAuthenticated && league.joined`, not the payload's raw
   * flag. Sign-out invalidates the leagues query rather than removing it, so
   * the previous session's `joined: true` stays renderable for a moment and
   * would paint a "Joined" pill over a "Pick your team" button.
   */
  viewerJoined: boolean;
}) {
  const { league } = summary;
  const badge = leagueBadge(summary, viewerJoined);
  const typeLabel = leagueTypeLabel(summary);
  const gate = leagueGate(league);

  return (
    <div className="relative overflow-hidden rounded-xl border border-line-strong bg-surface">
      {/* Decorative: the league's name is real text over it, so an alt would
          say it twice. */}
      <img
        src={leagueCoverUrl(league.id)}
        alt=""
        aria-hidden="true"
        loading="eager"
        fetchPriority="high"
        decoding="sync"
        data-slot="league-cover"
        className="absolute inset-0 h-full w-full object-cover object-center"
      />
      {/*
        A gradient scrim, where the card uses a flat `bg-bg-deep/25`. The card
        can be flat because a glass panel carries the contrast under its title.
        Here the pill and the name sit straight on the art, whose brightness
        runs from near-black to a sunlit desert, and a flat wash heavy enough
        for the bright covers dulls the photo everywhere.
      */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-linear-to-t from-bg-deep/90 via-bg-deep/45 to-bg-deep/10"
      />

      <div className="relative flex min-h-40 flex-col justify-end gap-3 p-5 sm:min-h-56 sm:p-8">
        <div className="flex flex-wrap gap-1.5">
          {/* The status pill can already name the kind ("Sponsored"). */}
          {badge?.label === typeLabel ? null : (
            <Badge tone="violet">{typeLabel}</Badge>
          )}
          <ChainBadge chain={league.chain} tone="scrim" />
          {badge ? (
            <Badge
              tone={badge.label === typeLabel ? "violet" : "solid"}
              dot={badge.dot}
            >
              {badge.label}
            </Badge>
          ) : null}
          {gate ? <LeagueGateBadges gate={gate} /> : null}
        </div>
        <Title as="h1" level="page" align="start">
          {league.name}
        </Title>
      </div>
    </div>
  );
}
