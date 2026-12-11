import {
  buildSharePnLCard,
  DISPLAY_LOCALE,
  type DraftCoin,
  draftCoins,
  formatLp,
  formatMonthYear,
  formatUsdc,
  groupLeagues,
  isXpOnlyLeague,
  type League,
  type LeagueLeaderboardEntry,
  leagueCoverUrl,
  leagueLeaderboardQuery,
  leaguesQuery,
  parseAtomicOr0,
  type SharePnLCard,
  summarizeLeague,
} from "@leaguefun/core";
import {
  Button,
  cx,
  DataStat,
  EmptyState,
  ErrorState,
  glassSurface,
  Input,
  Pagination,
  Skeleton,
  Title,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useMemo,
  useState,
} from "react";
import { Link } from "react-router";
import { useInView } from "../hooks/useInView";
import { apiClient } from "../lib/api";
import { PAST_LEAGUES_ID, PROFILE_ORIGIN_STATE } from "../lib/leagueOrigin";
import type { PnlCardViewer } from "../lib/pnlCard";
import { CoinAvatar } from "./CoinAvatar";
import { SearchIcon, ShareIcon } from "./icons";
import { RankBadge } from "./RankBadge";
import { SharePnLModal } from "./SharePnLModal";

/**
 * "Past leagues" on the profile — the finished leagues this player joined, one
 * card each, newest first (Figma 1055:792).
 *
 * Only completed leagues appear. A running or upcoming league belongs to the
 * "Active teams" count and to `/leagues`; a history section that also lists
 * them says the same thing twice and in two different places.
 */
export interface PastLeaguesProps {
  did: string | null;
  viewer: PnlCardViewer;
  /** The page's clock; a league moves here once its end has passed. */
  nowMs: number;
}

/** Figma draws five cards over a pager. */
const PAGE_SIZE = 5;

/** The one rule the filter and the stored page both read the typed text by. */
function searchNeedle(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Captain plus four starters. Reserves are not part of this row. Named keys
 * rather than a count, so an empty slot has a stable identity across renders.
 */
const TEAM_SLOT_KEYS = [
  "captain",
  "starter-1",
  "starter-2",
  "starter-3",
  "starter-4",
] as const;

export function PastLeagues({ did, viewer, nowMs }: PastLeaguesProps) {
  const leagues = useQuery(leaguesQuery(apiClient));
  const [search, setSearch] = useState("");
  // Deferred: filtering by the typed value mounts a new page of cards, each
  // with a read, on every keystroke. The field itself stays immediate.
  const deferredSearch = useDeferredValue(search);
  // The page carries the needle it was chosen under, because the needle is
  // what the list is filtered on: a page that counted another list must not
  // be restored. Adding a space or changing case leaves the needle alone, so
  // the reader keeps the page.
  const [chosen, setChosen] = useState({ needle: "", page: 1 });
  // One share modal for the whole list, not one per card. Holding the built
  // card in state keeps its reference stable while the modal is up.
  const [shareCard, setShareCard] = useState<SharePnLCard | null>(null);

  // The dashboard's own Completed group: joined and finished, newest first.
  // One rule for both surfaces (invariant 6).
  const completed = useMemo(
    () =>
      groupLeagues(leagues.data ?? [], nowMs).completed.map(
        (summary) => summary.league,
      ),
    [leagues.data, nowMs],
  );

  if (leagues.isPending) {
    return (
      <PastLeaguesSection>
        <div className="flex flex-col gap-4" aria-busy="true">
          {[0, 1].map((index) => (
            <Skeleton key={index} className="h-60" shape="lg" />
          ))}
        </div>
      </PastLeaguesSection>
    );
  }
  if (leagues.isError) {
    return (
      <PastLeaguesSection>
        <ErrorState
          message={`Couldn't load your leagues: ${leagues.error.message}`}
          onRetry={() => void leagues.refetch()}
        />
      </PastLeaguesSection>
    );
  }
  if (completed.length === 0) {
    return (
      <PastLeaguesSection>
        <EmptyState
          title="No finished leagues yet"
          description="Play a league to the end and it shows up here."
        />
      </PastLeaguesSection>
    );
  }

  const needle = searchNeedle(deferredSearch);
  const matches = needle
    ? completed.filter((league) => league.name.toLowerCase().includes(needle))
    : completed;
  const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  // Derived, never stored: a search that shortens the list must not leave the
  // page number pointing past the end, and a stored page belongs only to the
  // needle it was chosen under. The needles differ while the deferred value
  // catches up with the field, and page 1 is where a new search starts.
  const current =
    chosen.needle === needle ? Math.min(chosen.page, pageCount) : 1;
  const visible = matches.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  return (
    <PastLeaguesSection>
      <Input
        label="Search by league name"
        hideLabel
        placeholder="Search by League name"
        type="search"
        value={search}
        leading={<SearchIcon className="size-[18px]" strokeWidth={1.75} />}
        onChange={(event) => {
          const value = event.target.value;
          setSearch(value);
          // A new needle counts a different list, so the page it had cannot
          // survive it. Same needle, same page.
          setChosen((previous) =>
            previous.needle === searchNeedle(value)
              ? previous
              : { needle: searchNeedle(value), page: 1 },
          );
        }}
      />

      {visible.length === 0 ? (
        <p className="text-base text-text-secondary">
          No league matches that name.
        </p>
      ) : (
        <ul className="flex flex-col gap-4">
          {visible.map((league) => (
            <li key={league.id}>
              <PastLeagueCard
                league={league}
                did={did}
                onShare={setShareCard}
              />
            </li>
          ))}
        </ul>
      )}

      <Pagination
        page={current}
        pageCount={pageCount}
        onPageChange={(page) => setChosen({ needle, page })}
        label="Past leagues pages"
      />

      <SharePnLModal
        open={shareCard !== null}
        onClose={() => setShareCard(null)}
        card={shareCard}
        viewer={viewer}
      />
    </PastLeaguesSection>
  );
}

/** The heading sits outside any card, so every state draws it. */
function PastLeaguesSection({ children }: { children: ReactNode }) {
  return (
    <section
      id={PAST_LEAGUES_ID}
      className="flex scroll-mt-[calc(var(--lf-header-h)+var(--lf-safe-top)+1rem)] flex-col gap-4"
    >
      <Title as="h2" level="section">
        Past leagues
      </Title>
      {children}
    </section>
  );
}

/**
 * One finished league: cover art, the name over it, the rank plate, and the
 * glass panel carrying the team, the two figures and Share.
 *
 * The whole card opens the league, not the name alone. One link carries it:
 * the name's, stretched over the card by a pseudo-element, so a screen reader
 * still hears one link named after the league. Everything the link covers is
 * `pointer-events-none` and the buttons over it are `pointer-events-auto`,
 * because the glass panel's `backdrop-filter` makes it a stacking context —
 * Share cannot be lifted above the stretched layer by z-index from inside
 * one. The cost is that the card's text is no longer selectable.
 *
 * One read per card, the standings, whose row for the viewer carries the
 * rank, the LP, the payout and the lineup — the same row the share card is
 * built from. The fan-out is bounded by the page size: only the five cards on
 * the current page mount, and the query's stale time keeps paging back and
 * forth from reading a board again.
 */
function PastLeagueCard({
  league,
  did,
  onShare,
}: {
  league: League;
  did: string | null;
  onShare: (card: SharePnLCard) => void;
}) {
  // The read is paid for a card that reaches the screen, not for a page turn:
  // a board is every participant's row, and the profile needs one of them
  // (#194 is the bounded read). Gated on the DID too: without one there is
  // no row to find. `select` keeps only that row out of the payload.
  const { ref: articleRef, inView } = useInView();
  // Hoisted: the query caches a `select` result only while the function's
  // identity holds, so an inline arrow re-scans the whole board on every
  // render — and this list ticks every minute and on every keystroke.
  const selectRow = useCallback(
    (rows: LeagueLeaderboardEntry[]) =>
      rows.find((row) => row.id === did) ?? null,
    [did],
  );
  const board = useQuery({
    ...leagueLeaderboardQuery(apiClient, league.id),
    enabled: did !== null && inView,
    select: selectRow,
  });
  // TanStack Query leaves a disabled query at `pending`, so `isPending` alone
  // would hold the placeholders forever. A card waiting for the screen is
  // loading; a card with no DID has settled on "no row".
  const boardLoading =
    (did !== null && !inView) ||
    (board.isPending && board.fetchStatus !== "idle");

  const entry = board.data ?? null;
  const shareCard = useMemo(
    () => buildSharePnLCard({ league, entry }),
    [league, entry],
  );
  const coinsById = useMemo(
    () =>
      new Map(
        draftCoins(league.supported_coins).map((coin) => [coin.id, coin]),
      ),
    [league.supported_coins],
  );

  return (
    <article
      ref={articleRef}
      className="relative overflow-hidden rounded-lg border border-card-edge bg-card-surface transition-colors hover:border-line-strong"
    >
      {/*
        A real <img> rather than a background image: `src` takes a runtime URL
        with no inline style (invariant 3), and lazy loading and async decoding
        come free. Decorative, so the name beside it carries the meaning.
      */}
      <img
        src={leagueCoverUrl(league.id)}
        alt=""
        aria-hidden="true"
        loading="lazy"
        decoding="async"
        data-slot="league-cover"
        className="absolute top-0 left-0 h-32 w-full object-cover object-center opacity-60 sm:h-full sm:w-1/2 sm:left-1/2"
      />
      {/* Cover art varies wildly in brightness, and the text sits on top of it
          in both layouts — beside it at sm and up, under a top band on a
          phone — so each layout needs the scrim running its own way. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-linear-to-b from-bg/70 via-bg/90 to-bg sm:bg-linear-to-r sm:from-bg sm:via-bg/80 sm:to-transparent"
      />

      {/* The stretched layer's frame: `inset-0` resolves against the nearest
          positioned ancestor, and this box is the card's full height and
          width. The name's own box is not. */}
      <div className="relative">
        <div className="pointer-events-none flex items-start gap-3 px-5 pt-10 pb-5">
          <div className="min-w-0 flex-1">
            <Title as="h3" level="card">
              {/* The focus ring is drawn on the stretched layer, so the
                  keyboard gets the target the pointer gets. The offset is
                  negative because the card clips its overflow. */}
              <Link
                to={`/leagues/${league.id}`}
                state={PROFILE_ORIGIN_STATE}
                className="pointer-events-auto after:absolute after:inset-0 after:rounded-lg after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
              >
                {league.name}
              </Link>
            </Title>
            <p className="text-base text-text-secondary">
              {formatMonthYear(league.end_time, DISPLAY_LOCALE)} |{" "}
              {league.participant_count} Players
            </p>
          </div>
          {/* No plate on a failed read: the panel below says so, and an
              unranked "—" would say "not on this board" instead. */}
          {board.isError ? null : (
            <RankBadge
              rank={entry?.rank ?? 0}
              unranked={entry === null}
              loading={boardLoading}
            />
          )}
        </div>

        {/* `relative` keeps the panel over the stretched layer, so a control
            in it is hit before the link. The rule is written once here rather
            than on each control: a button takes its own clicks, and every
            other pixel of the panel falls through to the league. */}
        <div
          className={cx(
            "pointer-events-none relative m-0 rounded-lg border border-line px-5 pt-5 pb-[30px]",
            "[&_button]:pointer-events-auto",
            glassSurface.modal,
          )}
        >
          {board.isError ? (
            // Its own state, not the placeholders: five empty slots and three
            // dashes are what "not on this board" looks like.
            <ErrorState
              message="Couldn't load this league's result."
              onRetry={() => void board.refetch()}
            />
          ) : (
            <PastLeagueFigures
              league={league}
              entry={entry}
              coinsById={coinsById}
              loading={boardLoading}
              shareCard={shareCard}
              onShare={onShare}
            />
          )}
        </div>
      </div>
    </article>
  );
}

/**
 * The glass row: team, the two figures, Share. Four columns from `lg`; at
 * `sm` a 40px figure does not fit a quarter of the row, so two columns.
 */
function PastLeagueFigures({
  league,
  entry,
  coinsById,
  loading,
  shareCard,
  onShare,
}: {
  league: League;
  entry: LeagueLeaderboardEntry | null;
  coinsById: ReadonlyMap<string, DraftCoin>;
  loading: boolean;
  shareCard: SharePnLCard | null;
  onShare: (card: SharePnLCard) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] lg:items-center">
      <div className="flex min-w-0 flex-col gap-2.5">
        <span className="text-xl font-light text-text">Your team</span>
        <TeamSlots
          roster={entry ? [entry.captain, ...entry.players] : []}
          coinsById={coinsById}
          loading={loading}
        />
      </div>
      <DataStat
        label="League points earned"
        value={entry ? `${formatLp(entry.lp)} LP` : "—"}
        loading={loading}
      />
      {/* An XP-only league paid no money: "$0.00" reads as a league worth
          nothing (docs/DECISIONS.md, 2026-11-27). The phase does not matter
          here, so any time serves. */}
      {isXpOnlyLeague(summarizeLeague(league, 0)) ? (
        <DataStat label="Prize" value="XP" loading={loading} />
      ) : (
        <DataStat
          label="Total prize"
          // Sub-cent digits are cut, as on every payout: the figure is what the
          // claim pays (docs/DECISIONS.md, 2026-10-20).
          value={
            entry
              ? `$${formatUsdc(parseAtomicOr0(entry.expected_payout_usdt))}`
              : "—"
          }
          loading={loading}
        />
      )}
      {/* No standings row means there is nothing to draw a card from, so
              the button is absent rather than disabled. Named per league:
              five cards are five "Share" buttons to a screen reader
              otherwise. */}
      {shareCard ? (
        <Button
          variant="ghost"
          size="md"
          aria-label={`Share ${league.name}`}
          onClick={() => onShare(shareCard)}
        >
          <ShareIcon />
          Share
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The five roster circles, captain first. `CoinAvatar` is decorative, so each
 * filled slot carries its ticker as text for a screen reader.
 */
function TeamSlots({
  roster,
  coinsById,
  loading,
}: {
  /** Captain first, then the starters, as the standings row carries them. */
  roster: readonly string[];
  coinsById: ReadonlyMap<string, DraftCoin>;
  loading: boolean;
}) {
  if (loading) {
    return (
      <div className="flex items-center gap-2" aria-busy="true">
        {TEAM_SLOT_KEYS.map((key) => (
          <Skeleton key={key} className="size-11" shape="full" />
        ))}
      </div>
    );
  }

  return (
    <ul className="flex items-center gap-2">
      {TEAM_SLOT_KEYS.map((key, index) => {
        const coinId = roster[index] ?? null;
        return (
          <li key={key} className="flex">
            {coinId ? (
              <TeamSlot
                coinId={coinId}
                coin={coinsById.get(coinId)}
                captain={index === 0}
              />
            ) : (
              <span className="inline-flex size-11 shrink-0 rounded-full border border-dashed border-line sm:size-12">
                <span className="sr-only">Empty slot</span>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TeamSlot({
  coinId,
  coin,
  captain,
}: {
  coinId: string;
  coin: DraftCoin | undefined;
  captain: boolean;
}) {
  const label = coin?.label ?? coinId.slice(0, 4).toUpperCase();
  return (
    <>
      <CoinAvatar
        coinId={coinId}
        label={label}
        imageUrl={coin?.image}
        size="slot"
        // Ringed rather than badged: at 44px there is no room for a "C".
        className={cx(captain && "ring-2 ring-accent")}
      />
      <span className="sr-only">
        {captain ? `Captain ${label}` : `Player ${label}`}
      </span>
    </>
  );
}
