import {
  type AutoDraftBy,
  assignRole,
  atomicFromCents,
  autoDraft,
  type CoinDirection,
  chainUnavailableReason,
  coinMarketQuery,
  type DraftCoin,
  type DraftCoinSort,
  type DraftRole,
  type DraftState,
  directionOf,
  draftCoins,
  draftRoleOptions,
  draftSlots,
  emptyDraft,
  filterCoins,
  formatUsdc,
  formatUsdcAmount,
  gatedLeagueAccess,
  hasDraftProgress as hasCoreDraftProgress,
  initialRebuildWatch,
  isFreeEntry,
  isProUser,
  type League,
  leagueByCodeQuery,
  leagueEligibilityQuery,
  leagueGate,
  leagueQuery,
  normalizeEntryCode,
  observeDraftChange,
  parseAtomicOr0,
  prizeShapeDescription,
  proPriceQuery,
  type RebuildWatch,
  type ReserveLockReason,
  type ReservePolicy,
  recheckXFollowMutation,
  reconcileDraft,
  removeCoin,
  reservePolicy,
  selfQuery,
  setDirection,
  sortCoins,
  summarizeLeague,
  toJoinTeam,
  validateDraft,
  type XFollowBlock,
  xFollowBlock,
  xFollowQuery,
  xFollowUrl,
  xRecheckReply,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  cx,
  EmptyState,
  ErrorState,
  glassSurface,
  Input,
  Modal,
  Select,
  Skeleton,
  Title,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { BuyProModal } from "../components/BuyProModal";
import { DraftCoinRow } from "../components/DraftCoinRow";
import { DraftTeamPanel } from "../components/DraftTeamPanel";
import { SearchIcon } from "../components/icons";
import { JoinChain } from "../components/JoinChain";
import { JoinSheet } from "../components/JoinSheet";
import { LeagueGatePanel } from "../components/LeagueGatePanel";
import { RoleGlyph } from "../components/RoleGlyph";
import { SignInCta } from "../components/SignInCta";
import { XFollowNotice } from "../components/XFollowNotice";
import { useChainWallet } from "../hooks/useChainWallet";
import { useFinishableFundJoin, useJoinFlow } from "../hooks/useJoinFlow";
import { useOverlayLinkState } from "../hooks/useLeagueOverlay";
import { useNow } from "../hooks/useNow";
import { useReserveHeight } from "../hooks/useReserveHeight";
import { useUnsavedDraftGuard } from "../hooks/useUnsavedDraftGuard";
import type { XLink } from "../host/AuthProvider";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { reportRebuildSignal } from "../lib/draftMetrics";

/**
 * Build your team — the draft screen.
 *
 * ONE markup at every width, compacted with breakpoints: a 320px "your team"
 * panel beside a scrolling coin picker on desktop, stacked on a phone. A
 * second markup tree behind a width check is two things that can drift apart.
 *
 * Every rule lives in `@leaguefun/core`'s `draft.ts`: what a role button does,
 * how many reserves this league takes, whether the team is submittable. This
 * file renders and hands the finished lineup to `useJoinFlow`.
 */

const SORTS: readonly { value: DraftCoinSort; label: string }[] = [
  { value: "default", label: "Market Cap" },
  { value: "symbol", label: "A–Z" },
  { value: "gainers", label: "Top gainers" },
  { value: "losers", label: "Top losers" },
];

/**
 * The two auto-pick buttons. On an empty team they build one. On a team with a
 * pick they only sort the list, so a player can browse the 24h movers without
 * losing the team (docs/DECISIONS.md, 2026-09-24). The `title` and the
 * `aria-label` say which of the two a click does.
 *
 * "Worst" is a real strategy on a league scored by portfolio movement, and it
 * is how a player sees the bottom of a 200-coin pool without scrolling it.
 *
 * Neither button sets a direction: both build an all-Up team, and the `title`
 * says so. Ranking the 24h table is one decision, betting on the direction is
 * another, so a "Worst 24h" team is five coins that already fell, backed to
 * bounce — not five short positions the player never asked for. Turning any of
 * them Down is one tap on the row that appears under each pick.
 */
const AUTO_PICKS: readonly {
  by: AutoDraftBy;
  label: string;
  ariaLabel: string;
  title: string;
  /** The words for a team that already has a pick: the click only sorts. */
  browseAriaLabel: string;
  browseTitle: string;
}[] = [
  {
    by: "best",
    label: "Best 24h",
    ariaLabel: "Auto-pick the best performers of the last 24h, all Up",
    title: "Build a team from the biggest 24h gainers, every coin Up",
    browseAriaLabel: "Sort the coins by the best performers of the last 24h",
    browseTitle:
      "Your team has picks, so this sorts the list by 24h gainers and keeps your team. Remove your picks to auto-pick a team.",
  },
  {
    by: "worst",
    label: "Worst 24h",
    ariaLabel: "Auto-pick the worst performers of the last 24h, all Up",
    title:
      "Build a team from the biggest 24h losers, every coin Up. Set a coin to Down on its own row.",
    browseAriaLabel: "Sort the coins by the worst performers of the last 24h",
    browseTitle:
      "Your team has picks, so this sorts the list by 24h losers and keeps your team. Remove your picks to auto-pick a team.",
  },
];

/**
 * The legend's order is the roster's: captain, starters, then the bench. The
 * words are `DraftCoinRow`'s own labels, so the key and the buttons cannot
 * name a role differently.
 */
const ROLE_LEGEND: readonly { role: DraftRole; label: string }[] = [
  { role: "captain", label: "Captain" },
  { role: "player", label: "Starter" },
  { role: "reserve", label: "Super Sub" },
];

/** Why auto-pick is unavailable. Prices are the whole input, so there is none. */
const AUTO_PICK_UNAVAILABLE =
  "Waiting for live prices — auto-pick needs 24h performance to rank the coins";

/**
 * The route shell: load the league, or explain why it cannot be drafted.
 *
 * The draft itself lives in `DraftScreen`, which takes a definite `League`, so
 * its hooks never thread `undefined` through a derivation.
 *
 * `?code=` is the join-by-code entry. A custom league's detail endpoint 404s
 * for outsiders — knowledge of the code IS the access gate — so a league
 * reached with a code loads through `/leagues/by-code/:code`. That response
 * redacts `entry_code`, so the typed code is stitched back onto the league
 * here; `toJoinTeam` then attaches it to the join payload, which is what
 * passes the backend's entry-code check.
 */
export function DraftPage() {
  const { id = "" } = useParams();
  const { host, isAuthenticated } = useAuth();
  const [searchParams] = useSearchParams();
  const code = normalizeEntryCode(searchParams.get("code") ?? "");

  // Two declared queries, one enabled — the keys differ, so a single
  // conditional options object would fight useQuery's typing for nothing.
  const byId = useQuery({
    ...leagueQuery(apiClient, id),
    enabled: code === null,
  });
  const byCode = useQuery({
    ...leagueByCodeQuery(apiClient, code ?? ""),
    enabled: code !== null,
  });
  const league = code !== null ? byCode : byId;
  const gate = league.data ? leagueGate(league.data) : null;
  const eligibility = useQuery({
    ...leagueEligibilityQuery(apiClient, league.data?.id ?? id),
    enabled: isAuthenticated && gate !== null,
  });

  if (league.isPending) return <DraftSkeleton />;

  if (league.isError) {
    return (
      <ErrorState
        message={`Couldn't load this league: ${league.error.message}`}
        onRetry={() => void league.refetch()}
      />
    );
  }

  if (code !== null && league.data.id !== id) {
    // The code resolves, but to a different league than the URL claims —
    // a stale link. Refusing beats silently drafting into the wrong league.
    return (
      <ErrorState message="This invite code doesn't match this league. Ask the creator for a fresh invite." />
    );
  }

  const resolved: League =
    code !== null ? { ...league.data, entry_code: code } : league.data;

  if (gate) {
    const access = gatedLeagueAccess(
      isAuthenticated,
      eligibility.data?.eligible,
    );
    if (access.kind === "sign_in") {
      return (
        <div className="mx-auto w-full max-w-md p-4">
          <SignInCta variant="primary" size="lg" fullWidth>
            Sign in to check eligibility
          </SignInCta>
        </div>
      );
    }
    if (eligibility.isPending) return <DraftSkeleton />;
    if (access.kind === "check_eligibility") {
      return (
        <div className="mx-auto w-full max-w-md p-4">
          <LeagueGatePanel
            gate={gate}
            refusal={eligibility.data?.refusal ?? "discord_unavailable"}
            xp={eligibility.data?.xp}
            onLinkDiscord={() => host.linkDiscord?.() ?? Promise.resolve()}
            onRetry={() => eligibility.refetch()}
          />
        </div>
      );
    }
  }

  return <DraftScreen league={resolved} />;
}

function DraftScreen({ league }: { league: League }) {
  const nowMs = useNow();
  const { isAuthenticated, ready, host, x } = useAuth();
  const join = useJoinFlow();
  const offChain = chainUnavailableReason(league, host.kind);
  const payer = useChainWallet(league.chain);

  const self = useQuery(selfQuery(apiClient, isAuthenticated));
  // Asked only for a free public league, the one kind the gate covers. A
  // failed check does not block: the join enforces it.
  const xFollow = useQuery(
    xFollowQuery(
      apiClient,
      league.id,
      x?.handle ?? null,
      ready &&
        isAuthenticated &&
        isFreeEntry(league.entry_fee) &&
        !league.entry_code,
    ),
  );
  const followBlock = xFollowBlock(xFollow.data);
  const queryClient = useQueryClient();
  const recheck = useMutation(
    recheckXFollowMutation(
      apiClient,
      league.id,
      x?.handle ?? null,
      queryClient,
    ),
  );
  const [followOpened, setFollowOpened] = useState(false);
  const followGate =
    followBlock && !offChain
      ? followGateFor(followBlock, x, {
          opened: followOpened,
          onOpen: () => setFollowOpened(true),
          checking: recheck.isPending,
          onRecheck: () => recheck.mutate(),
        })
      : null;
  // Both "I followed" buttons and "Check my X account again" run this check.
  const gateReply = followGate
    ? xRecheckReply({
        failed: recheck.isError,
        checkedAt: recheck.isSuccess ? recheck.submittedAt : null,
      })
    : null;
  const coinIds = useMemo(
    () => league.supported_coins.map((coin) => coin.id),
    [league],
  );
  const market = useQuery(coinMarketQuery(apiClient, coinIds));

  const [rawDraft, setRawDraft] = useState<DraftState>(emptyDraft);
  const rawDraftRef = useRef<DraftState>(rawDraft);
  const rebuildWatchRef = useRef<RebuildWatch>(initialRebuildWatch);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<DraftCoinSort>("default");
  const [lockOpen, setLockOpen] = useState(false);
  const [buyProOpen, setBuyProOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const policy = useMemo(
    () => reservePolicy(league, { isPro: isProUser(self.data) }),
    [league, self.data],
  );

  /**
   * Reconciled during render, not repaired in an effect. PRO status arrives
   * after the first paint, and a bench drafted as PRO must not survive PRO
   * going away — the backend rejects it. Deriving here leaves no frame in
   * which the team on screen and the team that would be submitted disagree.
   */
  const draft = useMemo(
    () => reconcileDraft(rawDraft, league, policy),
    [rawDraft, league, policy],
  );

  // A filled slot makes leaving a decision, until the join goes through.
  // `rawDraft` never clears, so `step === "done"` disarms the guard. Without
  // it, every exit from a finished join opens "Leave the draft?", and
  // `JoinSheet`'s exit cannot navigate — see `useUnsavedDraftGuard`.
  const hasPicks = hasCoreDraftProgress(draft);
  const hasDraftProgress = hasPicks && join.state?.step !== "done";
  const exitGuard = useUnsavedDraftGuard(hasDraftProgress);

  const coins = useMemo(
    () => draftCoins(league.supported_coins, market.data),
    [league, market.data],
  );
  const coinsById = useMemo(
    () => new Map(coins.map((coin) => [coin.id, coin])),
    [coins],
  );
  const visible = useMemo(
    () => sortCoins(filterCoins(coins, search), sort),
    [coins, search, sort],
  );
  const slots = useMemo(() => draftSlots(draft, policy), [draft, policy]);
  const validation = useMemo(
    () => validateDraft(draft, { league, policy, nowMs }),
    [draft, league, policy, nowMs],
  );

  /**
   * The one writer of `rawDraft`. It feeds each change to the rebuild
   * detector, and that is a side effect, so it runs here in the event handler
   * and not inside a `setState` updater, which React may run twice.
   */
  const commitDraft = useCallback(
    (update: (current: DraftState) => DraftState) => {
      const previous = rawDraftRef.current;
      const next = update(previous);
      if (next === previous) return;
      rawDraftRef.current = next;
      setRawDraft(next);
      const seen = observeDraftChange(rebuildWatchRef.current, previous, next);
      rebuildWatchRef.current = seen.watch;
      if (seen.signal) reportRebuildSignal(seen.signal);
    },
    [],
  );

  const handleRole = useCallback(
    (coinId: string, role: DraftRole) =>
      commitDraft((current) => assignRole(current, coinId, role, policy)),
    [commitDraft, policy],
  );
  const handleRemove = useCallback(
    (coinId: string) => commitDraft((current) => removeCoin(current, coinId)),
    [commitDraft],
  );
  const handleLocked = useCallback(() => setLockOpen(true), []);
  /**
   * Up or Down for one coin. The rule is core's `setDirection`, which is a
   * no-op on an unpicked coin — the sub-row only renders on a picked one, so
   * the two agree, and the state cannot hold a direction for a coin that is
   * not on the team.
   */
  const handleDirection = useCallback(
    (coinId: string, direction: CoinDirection) =>
      commitDraft((current) => setDirection(current, coinId, direction)),
    [commitDraft],
  );

  /**
   * "Best 24h" / "Worst 24h" — a whole team in one click, on an empty team.
   *
   * On a team with a pick the click only sorts: players use the buttons to
   * look at the movers, and a click must not discard their team. A merge is
   * not an option either: it would produce a team that is neither the
   * player's nor the top movers'.
   *
   * It writes `rawDraft`, so the render-time `reconcileDraft` still gets the
   * last word — an auto-picked bench under a viewer who is not PRO is dropped
   * exactly as a hand-picked one would be.
   *
   * It also sets the list `sort` to the matching `gainers`/`losers` order —
   * `autoDraft` ranks by the same `byChange` direction, so the five coins it
   * just picked land at the top of the visible list instead of wherever the
   * previous sort scattered them.
   */
  const handleAutoPick = useCallback(
    (by: AutoDraftBy) => {
      if (!hasPicks) {
        commitDraft(() => autoDraft(coins, policy, by));
      }
      setSort(by === "best" ? "gainers" : "losers");
    },
    [commitDraft, coins, policy, hasPicks],
  );

  const handleJoin = useCallback(() => {
    const team = toJoinTeam(draft, { league, policy, nowMs });
    // Belt and braces: the CTA is already disabled without a submittable team,
    // but this is the only path to a wallet prompt, so it re-checks.
    if (!team) return;
    setSheetOpen(true);
    void join.start({
      leagueId: league.id,
      chain: league.chain,
      team,
      expectedFee: atomicFromCents(league.entry_fee),
    });
  }, [draft, league, policy, nowMs, join]);

  const closeSheet = useCallback(() => {
    // A join the gate refused shows the gate again: the notice above, or the
    // reason in the footer.
    if (
      join.error?.kind === "x_not_linked" ||
      join.error?.kind === "x_not_following" ||
      join.error?.kind === "x_account_not_eligible" ||
      join.error?.kind === "x_check_unavailable"
    ) {
      void xFollow.refetch();
    }
    setSheetOpen(false);
    join.reset();
  }, [join, xFollow]);

  const unfinished = useFinishableFundJoin(
    league.id,
    league.entry_code,
    atomicFromCents(league.entry_fee),
  );
  const finishPayment = useCallback(() => {
    const input = unfinished.input;
    if (!input) return;
    unfinished.hide();
    setSheetOpen(true);
    void join.start(input);
  }, [unfinished, join]);

  const summary = summarizeLeague(league, nowMs);

  if (league.supported_coins.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        <DraftHeader league={league} summaryLabel="Coin pool pending" />
        <EmptyState
          title="This league has no coins yet"
          description="A league needs its coin pool before anyone can draft a team. Check back shortly."
          action={
            <Link to="/leagues" className={buttonClasses({ variant: "ghost" })}>
              Back to leagues
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <DraftHeader
        league={league}
        summaryLabel={
          summary.isFree
            ? "Free entry"
            : `${formatUsdcAmount(summary.entryFee)} entry`
        }
      />

      {/* A refusal with a reason has no remedy here; the footer shows it. */}
      {followBlock && !followBlock.reason && !offChain ? (
        <XFollowNotice
          block={followBlock}
          x={x}
          checking={recheck.isPending}
          onRecheck={() => recheck.mutate()}
        />
      ) : null}

      {unfinished.input && !sheetOpen && !offChain ? (
        <UnfinishedPayment
          onFinish={finishPayment}
          onDismiss={unfinished.dismiss}
        />
      ) : null}

      {/*
        On desktop the team panel stays put and the coin list scrolls inside
        its own column. An own-scroll column needs no cooperation from an
        ancestor at all; sticky would also work here, since `index.css` sets
        `overflow-x: clip` on html and body and `clip`, unlike `hidden`,
        creates no scroll container.

        On a phone the whole page scrolls: a 400px pinned panel would cover the
        list it exists to help you fill.
      */}
      <div className="flex flex-col gap-4 lg:h-[calc(100dvh-var(--lf-header-h)-9.5rem)] lg:flex-row lg:items-start">
        <DraftTeamPanel
          coinsById={coinsById}
          slots={slots}
          validation={validation}
          policy={policy}
          onRemove={handleRemove}
          onExplainLock={handleLocked}
          directionOfCoin={(coinId) => directionOf(draft, coinId)}
          className="lg:w-[320px] lg:shrink-0"
        />

        {/*
          No `overflow-hidden` on this column: the nested scroll comes from
          `min-h-0 flex-1 overflow-y-auto` on the coin-list wrapper below, and
          clipping here cuts the top and right sides off the sort select's
          focus ring, because the control sits flush against both edges.
        */}
        <div className="flex min-w-0 flex-1 flex-col gap-3 lg:h-full">
          {/*
            Below `lg` this column has no scroll of its own, so a plain in-flow
            toolbar leaves with the page and a 200-coin list is searched by
            scrolling back up. `lg:static` is a no-op at `lg`, where the column
            already scrolls itself.

            The offset is a VARIABLE, not the app header's 85px: a routed page
            sits under the fixed header, while the overlay's scrollport starts
            below its own close-button row. A hardcoded header height leaves a
            visible gap at tablet widths, since the overlay is active from
            768px and `lg:static` only switches off at 1024px. `Overlay` sets
            the variable to 0; `index.css` defaults it to the header height.
          */}
          <div
            className={cx(
              "sticky top-(--lf-sticky-top) z-10 -mx-1 px-1 py-2",
              glassSurface.shell,
              "lg:static lg:mx-0 lg:bg-none lg:px-0 lg:py-0 lg:shadow-none lg:backdrop-filter-none",
            )}
          >
            <DraftToolbar
              search={search}
              onSearch={setSearch}
              sort={sort}
              onSort={setSort}
              // Ready means "there is a 24h table to rank". A price map with
              // no 24h figures would enable a button whose whole input is
              // missing.
              autoPickReady={coins.some((coin) => coin.change24h !== undefined)}
              keepsTeam={hasPicks}
              onAutoPick={handleAutoPick}
            />
          </div>

          {market.isError ? (
            // Prices are decoration. Say so and get out of the way.
            <p className="text-xs text-text-muted">
              Live prices are unavailable right now — drafting still works.
            </p>
          ) : null}

          {/* Only the list scrolls: the control you reach for after coin 80
              is the search box. */}
          <div
            data-slot="draft-coin-scroll"
            className="lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:pr-1"
          >
            {visible.length === 0 ? (
              <EmptyState
                title={`No coins match "${search}"`}
                description="Try a ticker (BTC) or a coin name."
                action={
                  <Button variant="ghost" onClick={() => setSearch("")}>
                    Clear search
                  </Button>
                }
              />
            ) : (
              <CoinList
                coins={visible}
                draft={draft}
                policy={policy}
                onRole={handleRole}
                onLocked={handleLocked}
                onDirection={handleDirection}
              />
            )}
          </div>
        </div>
      </div>

      <DraftFooter
        blocker={validation.issues[0]?.message ?? null}
        canJoin={validation.canJoin && !followBlock}
        followGate={followGate}
        gateReply={gateReply}
        offChain={offChain}
        isAuthenticated={isAuthenticated}
        busy={join.busy}
        chain={
          <JoinChain
            name={league.chain_name || payer.name}
            encoding={payer.encoding}
            address={payer.address}
            free={summary.isFree}
            className="justify-center text-xs"
          />
        }
        joinLabel={
          summary.isFree
            ? "Join for free"
            : `Join for $${formatUsdc(summary.entryFee)}`
        }
        onJoin={handleJoin}
      />

      <ReserveLockModal
        open={lockOpen}
        onClose={() => setLockOpen(false)}
        reason={policy.lockedReason}
        onGoPro={() => {
          setLockOpen(false);
          setBuyProOpen(true);
        }}
      />

      {/*
        The SAME purchase the profile card and the referral page sell. Buying
        here rather than routing to /profile matters because the draft is
        component state: leaving the page throws away the team the player just
        built, and the bench is why they clicked. On success `selfQuery`
        invalidates, `reservePolicy` recomputes, and the locked slots open.
      */}
      <BuyProModal open={buyProOpen} onClose={() => setBuyProOpen(false)} />

      <JoinSheet
        open={sheetOpen}
        onClose={closeSheet}
        summary={summary}
        state={join.state}
        error={join.error}
        onRetry={() => void join.retry()}
        payingFromWallet={join.payingFromWallet}
        onPayFromWallet={(from, amount) =>
          void join.payFromWallet(from, amount)
        }
      />

      <ExitDraftModal
        open={exitGuard.pending !== null}
        onKeepBuilding={exitGuard.dismiss}
        onExit={() => {
          // Both `pending` kinds expose `run()`: a link click replays the
          // SAME anchor, so react-router's own handler runs with its state —
          // see `useUnsavedDraftGuard` for why this is not `navigate(href)`.
          const pending = exitGuard.pending;
          exitGuard.dismiss();
          pending?.run();
        }}
      />
    </div>
  );
}

/**
 * A guard, not a save prompt. `rawDraft` is `DraftScreen`'s own `useState`
 * with no persistence anywhere in this app, so the copy says the picks are
 * gone rather than promising they are saved for later.
 */
function ExitDraftModal({
  open,
  onKeepBuilding,
  onExit,
}: {
  open: boolean;
  onKeepBuilding: () => void;
  onExit: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onKeepBuilding}
      title="Leave the draft?"
      footer={
        <div className="flex w-full flex-col gap-3 sm:flex-row">
          <Button fullWidth onClick={onExit}>
            Exit
          </Button>
          <Button variant="ghost" fullWidth onClick={onKeepBuilding}>
            Keep Building
          </Button>
        </div>
      }
    >
      <p className="text-sm text-text-secondary">
        Your picks aren't saved — leaving now means starting your team over.
        Remember: to compete in the league, you must have a team built!
      </p>
    </Modal>
  );
}

/**
 * Search, sort, and the two auto-pick buttons.
 *
 * Its own component for two reasons: it keeps `DraftScreen` under the
 * complexity gate, and search and sort are the part of this screen that does
 * NOT scroll.
 *
 * The auto-pick buttons sit under search and sort at every width. Above `sm`
 * the field and the select already fill the row, and at 320px four controls on
 * one line is how a row starts scrolling sideways. They are also the louder
 * control, so their own line stops them reading as a third sort order.
 */
function DraftToolbar({
  search,
  onSearch,
  sort,
  onSort,
  autoPickReady,
  keepsTeam,
  onAutoPick,
}: {
  search: string;
  onSearch: (value: string) => void;
  sort: DraftCoinSort;
  onSort: (value: DraftCoinSort) => void;
  /** False while the market source has not answered — see `AUTO_PICKS`. */
  autoPickReady: boolean;
  /** The team has a pick, so the buttons sort and do not auto-pick. */
  keepsTeam: boolean;
  onAutoPick: (by: AutoDraftBy) => void;
}) {
  return (
    <div className="flex flex-col gap-2 sm:gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
        <div className="min-w-0 flex-1">
          <Input
            label="Search coins"
            hideLabel
            type="search"
            value={search}
            onChange={(event) => onSearch(event.target.value)}
            placeholder="Search by name or ticker"
            leading={<SearchIcon className="size-[18px]" strokeWidth={1.75} />}
          />
        </div>
        <div className="sm:w-44">
          <Select
            label="Sort coins"
            hideLabel
            options={SORTS.map((entry) => ({
              value: entry.value,
              label: entry.label,
            }))}
            value={sort}
            onChange={(event) => onSort(event.target.value as DraftCoinSort)}
          />
        </div>
      </div>

      {/* The phone's key to the icon-only role buttons. It lives in the
          sticky toolbar so it is on screen beside every row of a 200-coin
          list; from `sm` the buttons spell the role out and the key goes. */}
      <ul
        aria-label="Role icons"
        data-slot="role-legend"
        className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary sm:hidden"
      >
        {ROLE_LEGEND.map((entry) => (
          <li key={entry.role} className="inline-flex items-center gap-1.5">
            <RoleGlyph role={entry.role} className="size-3.5" />
            {entry.label}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-text-muted">
          {keepsTeam ? "Sort by:" : "Auto-pick:"}
        </span>
        {AUTO_PICKS.map((entry) => (
          <Button
            key={entry.by}
            variant="ghost"
            size="md"
            disabled={!autoPickReady}
            // The reason IS the tooltip, both ways: what the button will do to
            // the current picks, or why it cannot.
            title={
              !autoPickReady
                ? AUTO_PICK_UNAVAILABLE
                : keepsTeam
                  ? entry.browseTitle
                  : entry.title
            }
            aria-label={keepsTeam ? entry.browseAriaLabel : entry.ariaLabel}
            onClick={() => onAutoPick(entry.by)}
          >
            {entry.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/**
 * The coin list, memoized. The screen holds a 1s clock (the enrollment
 * countdown feeds validation), so it re-renders every second. A league can
 * list 200 coins and none of them shows the clock, so `memo` skips the whole
 * subtree on a tick.
 */
const CoinList = memo(function CoinList({
  coins,
  draft,
  policy,
  onRole,
  onLocked,
  onDirection,
}: {
  coins: readonly DraftCoin[];
  draft: DraftState;
  policy: ReservePolicy;
  onRole: (coinId: string, role: DraftRole) => void;
  onLocked: (coinId: string, role: DraftRole) => void;
  onDirection: (coinId: string, direction: CoinDirection) => void;
}) {
  return (
    <ul className="flex flex-col gap-2 sm:gap-3">
      {coins.map((coin) => (
        <DraftCoinRow
          key={coin.id}
          coin={coin}
          options={draftRoleOptions(draft, coin.id, policy)}
          onRole={onRole}
          onLocked={onLocked}
          direction={directionOf(draft, coin.id)}
          onDirection={onDirection}
        />
      ))}
    </ul>
  );
});

/**
 * A reload stopped a join that paid from the brought wallet. The signed
 * transfer can still land, or already did, so the join must run again.
 */
function UnfinishedPayment({
  onFinish,
  onDismiss,
}: {
  onFinish: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-md bg-warn/10 p-3 sm:flex-row sm:items-center"
    >
      <p className="flex-1 text-sm text-text-secondary">
        You signed a payment from your wallet for this league. Finish it to
        join.
      </p>
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        <Button variant="ghost" onClick={onDismiss}>
          Not now
        </Button>
        <Button onClick={onFinish}>Finish paying from your wallet</Button>
      </div>
    </div>
  );
}

function DraftHeader({
  league,
  summaryLabel,
}: {
  league: League;
  summaryLabel: string;
}) {
  // Stays in the layer this screen was opened in — see useLeagueOverlay.
  const overlayState = useOverlayLinkState();

  return (
    <header
      className={cx(
        "flex flex-col gap-2 rounded-lg border border-line p-3 sm:gap-3 sm:p-6",
        glassSurface.modal,
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Title as="h1" level="section">
          Build your team
        </Title>
        <span className="min-w-0 truncate text-base text-text-secondary sm:text-xl">
          {league.name}
        </span>
      </div>
      {/* The pool size is not a rule of the game, so no badge states it — docs/DECISIONS.md, 2026-09-06. */}
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="accent">{summaryLabel}</Badge>
        <Link
          to={`/leagues/${league.id}`}
          state={overlayState}
          className="ml-auto inline-flex min-h-11 items-center rounded-sm text-sm text-text-secondary underline underline-offset-2 hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          League details
        </Link>
      </div>
      {/* An entry code opens this screen directly, and a private league's
          detail page returns 404 to an outsider. So this is the one place a
          player reads the split before paying. */}
      <p data-slot="draft-prize-shape" className="text-xs text-text-secondary">
        {prizeShapeDescription(league)}
      </p>
    </header>
  );
}

/**
 * The CTA, and the reason it is unavailable when it is. A disabled button with
 * no words says nothing, so the blocking issue BECOMES the label — the same
 * treatment the league card gives "Not open yet".
 *
 * `fixed`, not sticky: this bar sits above the mobile tab bar and stays put
 * whether or not its own column scrolls, which is a viewport relationship
 * rather than a scrollport one. Inside the desktop `Overlay` it pins to the
 * panel instead, because `contain: paint` there makes the panel the containing
 * block.
 */
function DraftFooter({
  blocker,
  canJoin,
  followGate,
  gateReply,
  offChain,
  isAuthenticated,
  busy,
  chain,
  joinLabel,
  onJoin,
}: {
  blocker: string | null;
  canJoin: boolean;
  /** The X follow gate's next step; replaces the join button. */
  followGate: FollowGate | null;
  /** The reply to the last press of a gate button. */
  gateReply: string | null;
  /** Why this surface cannot play the league's chain; replaces the CTA. */
  offChain: string | null;
  isAuthenticated: boolean;
  busy: boolean;
  /** The chain and the paying wallet, shown once the team can join. */
  chain: React.ReactNode;
  joinLabel: string;
  onJoin: () => void;
}) {
  const reason = followGate?.kind === "recheck" ? followGate.reason : null;
  const gateNote = reason || gateReply;
  const { spacerRef, targetRef } = useReserveHeight();
  return (
    <>
      {/* Reserve the bar's height so the last coin row is never trapped
          underneath it. The bar's height changes with its text, so the hook
          measures it; the class is the height without a ResizeObserver. */}
      <div
        ref={spacerRef}
        aria-hidden="true"
        data-slot="draft-footer-spacer"
        className="h-[104px] shrink-0"
      />

      <div
        ref={targetRef}
        data-slot="draft-footer"
        className={cx(
          "fixed inset-x-0 z-30 border-t border-line",
          glassSurface.shell,
          "bottom-[calc(var(--lf-tabbar-height)+var(--lf-safe-bottom))]",
        )}
      >
        <div className="mx-auto flex max-w-[1240px] flex-col items-center gap-2 px-3 py-3 sm:px-4 md:px-6">
          {blocker && !offChain ? (
            <p
              data-slot="draft-blocker"
              className="text-center text-xs text-text-muted"
            >
              {blocker}
            </p>
          ) : null}

          {gateNote ? (
            <div
              role="status"
              data-slot="draft-gate-note"
              className="flex max-w-[500px] flex-col gap-1 text-center"
            >
              {reason ? (
                <>
                  <p className="text-sm font-semibold text-text">
                    {reason.title}
                  </p>
                  <p className="text-sm text-text-secondary">{reason.body}</p>
                </>
              ) : null}
              {gateReply ? (
                <p className="text-xs text-text-secondary">{gateReply}</p>
              ) : null}
            </div>
          ) : null}

          {canJoin && isAuthenticated && !offChain ? chain : null}

          {/* A 500px centered pill, allowed to shrink on a phone. */}
          <div className="w-full max-w-[500px]">
            {offChain ? (
              <p className="text-center text-sm font-bold text-text-muted">
                {offChain}
              </p>
            ) : isAuthenticated && followGate ? (
              <FollowGateButton gate={followGate} />
            ) : isAuthenticated ? (
              <Button
                size="lg"
                fullWidth
                loading={busy}
                disabled={!canJoin}
                onClick={onJoin}
              >
                {canJoin ? joinLabel : (blocker ?? "Pick your team")}
              </Button>
            ) : (
              <SignInCta variant="primary" size="lg" fullWidth>
                Sign in to join
              </SignInCta>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * The footer's step through the X follow gate. Each step is an action, never a
 * disabled button: connect X, follow on X, then confirm the follow.
 */
type FollowGate =
  | { kind: "connect"; label: string; onClick: (() => void) | null }
  | { kind: "follow"; label: string; href: string; onOpen: () => void }
  | {
      kind: "recheck";
      label: string;
      checking: boolean;
      onClick: () => void;
      /** Why the gate refuses, where no notice above says it. */
      reason: { title: string; body: string } | null;
    };

function followGateFor(
  block: XFollowBlock,
  x: XLink | null,
  follow: {
    opened: boolean;
    onOpen: () => void;
    checking: boolean;
    onRecheck: () => void;
  },
): FollowGate {
  if (block.status === "x_not_linked") {
    // A tab, so the team drafted on this page survives the OAuth redirect.
    return {
      kind: "connect",
      label: block.cta,
      onClick: x?.linkInNewTab ?? null,
    };
  }
  // No remedy exists on this page, and the join button is never disabled for
  // the gate (docs/DECISIONS.md, 2026-11-03), so it asks again.
  if (
    block.status === "x_account_not_eligible" ||
    block.status === "x_check_unavailable"
  ) {
    return {
      kind: "recheck",
      label: block.cta,
      checking: follow.checking,
      onClick: follow.onRecheck,
      reason: block.reason,
    };
  }
  if (follow.opened) {
    return {
      kind: "recheck",
      label: "I followed",
      checking: follow.checking,
      onClick: follow.onRecheck,
      reason: null,
    };
  }
  return {
    kind: "follow",
    label: block.cta,
    href: xFollowUrl(block.handle),
    onOpen: follow.onOpen,
  };
}

function FollowGateButton({ gate }: { gate: FollowGate }) {
  if (gate.kind === "follow") {
    return (
      <a
        href={gate.href}
        target="_blank"
        rel="noreferrer"
        onClick={gate.onOpen}
        className={buttonClasses({ size: "lg", fullWidth: true })}
      >
        {gate.label}
      </a>
    );
  }
  if (gate.kind === "recheck") {
    return (
      <Button
        size="lg"
        fullWidth
        loading={gate.checking}
        onClick={gate.onClick}
      >
        {gate.label}
      </Button>
    );
  }
  // A build with no Privy cannot link X, and the notice above says so.
  return (
    <Button
      size="lg"
      fullWidth
      disabled={!gate.onClick}
      onClick={gate.onClick ?? undefined}
    >
      {gate.label}
    </Button>
  );
}

/**
 * Why the bench is locked. The rule is to EXPLAIN, not merely disable.
 *
 * The PRO price comes from the contract via `/pro/price` rather than a
 * hardcoded number, so two surfaces cannot quote two different prices.
 */
function ReserveLockModal({
  open,
  onClose,
  reason,
  onGoPro,
}: {
  open: boolean;
  onClose: () => void;
  reason: ReserveLockReason | null;
  onGoPro: () => void;
}) {
  // Only asked for while the modal is open — this is a contract read the
  // draft screen otherwise has no use for.
  const price = useQuery({ ...proPriceQuery(apiClient), enabled: open });
  const priceLabel = price.data
    ? formatUsdcAmount(parseAtomicOr0(price.data.price))
    : null;

  if (reason === "league_disallows") {
    return (
      <Modal
        open={open}
        onClose={onClose}
        title="This league runs without Super Sub"
        footer={
          <Button fullWidth onClick={onClose}>
            Got it
          </Button>
        }
      >
        <p className="text-sm text-text-secondary">
          Super Sub is switched off here — whoever created this league turned it
          off when they set it up. Everyone fields a captain and four players,
          and nobody gets a bench. PRO doesn't change it.
        </p>
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Super Sub is a PRO feature"
      footer={
        <div className="flex gap-2">
          <Button variant="ghost" fullWidth onClick={onClose}>
            Not now
          </Button>
          <Button fullWidth onClick={onGoPro}>
            Get PRO
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-text-secondary">
          A Super Sub can be swapped in mid-league, and you keep the gains the
          coin already made. On scheduled leagues that needs the PRO badge.
        </p>
        <div className="flex items-start gap-2 rounded-md bg-surface-bright p-3">
          <Badge tone="pro">PRO</Badge>
          <p className="min-w-0 text-sm text-text-secondary">
            Buy it once{priceLabel ? ` for ${priceLabel}` : ""}, or earn it with
            a 16-wave league streak.
          </p>
        </div>
        <p className="text-xs text-text-muted">
          Without PRO you draft a captain and four players — a complete team
          that competes for the full prize pool.
        </p>
      </div>
    </Modal>
  );
}

function DraftSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-busy="true">
      <Skeleton className="h-28" shape="lg" />
      <div className="flex flex-col gap-4 lg:flex-row">
        <Skeleton className="h-[420px] lg:w-[320px] lg:shrink-0" shape="lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <Skeleton className="h-11" shape="md" />
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <Card key={index} padding="sm">
              <div className="flex items-center gap-4">
                <Skeleton className="size-12" shape="full" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className="h-4 w-16" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <Skeleton className="h-10 w-40" shape="full" />
              </div>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}
