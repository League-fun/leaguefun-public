import {
  atomicFromCents,
  balanceText,
  claimCardsQuery,
  DISPLAY_LOCALE,
  formatMonthYear,
  formatUsdc,
  formatWinRate,
  formatXp,
  leaguePhase,
  leaguesPlayed,
  leaguesQuery,
  miniAppOnlyClaimable,
  parseAtomicOr0,
  selfRewardsQuery,
  tierDisplayName,
  type User,
  unclaimedPrizeStatus,
  type WalletBalanceStatus,
  walletClaimablesQuery,
} from "@leaguefun/core";
import {
  Avatar,
  Button,
  buttonClasses,
  Card,
  cx,
  DataStat,
  glassSurface,
  RankGem,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import { Link } from "react-router";
import { useClaimWallets } from "../hooks/useClaimWallets";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useLeagueWalletBalances } from "../hooks/useLeagueWalletBalances";
import { useShrinkToFitText } from "../hooks/useShrinkToFitText";
import { apiClient } from "../lib/api";
import {
  chainConfigured,
  gatewayAddress,
  publicClient,
  ZERO_ADDRESS,
} from "../lib/chain";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";
import { DepositModal } from "./DepositPanel";
import {
  DepositIcon,
  EyeIcon,
  EyeOffIcon,
  PencilIcon,
  WithdrawIcon,
} from "./icons";
import { LeagueWalletList } from "./LeagueWalletList";
import { WithdrawModal } from "./WithdrawModal";
import { ChainSplitNote } from "./walletParts";

/**
 * The top of the profile (Figma 1055:656): who you are, what your money is
 * doing, and the five career stats — one panel, three cards.
 *
 * The page owns `EditProfileModal` and passes `onEdit`: it holds the profile
 * the modal edits and the open state, and mounts one modal for the page.
 */
export interface ProfileSummaryProps {
  profile: User;
  did: string | null;
  walletAddress: `0x${string}` | null;
  /** The page's clock, shared with the sections below it. */
  nowMs: number;
  onEdit: () => void;
}

export function ProfileSummary({
  profile,
  did,
  walletAddress,
  nowMs,
  onEdit,
}: ProfileSummaryProps) {
  return (
    <div
      className={cx("rounded-lg border border-line-strong", glassSurface.shell)}
    >
      <div className="p-5 sm:p-[30px]">
        <IdentityCard profile={profile} onEdit={onEdit} />
      </div>
      <div className="flex flex-col gap-5 px-5 pb-5 sm:px-[30px] sm:pb-[30px]">
        {/* Side by side from `md`. At `sm` the balance card gets ~290px,
            where a seven-digit balance pushes Hide under the figure and
            Deposit and Withdraw onto two rows. */}
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <BalanceCard walletAddress={walletAddress} />
          <PortfolioCard did={did} nowMs={nowMs} />
        </div>
        <StatsCard profile={profile} />
      </div>
    </div>
  );
}

/**
 * Identity (Figma 1055:657). No wallet address here: a wallet is a session
 * attribute, and the balance card lists both.
 */
function IdentityCard({
  profile,
  onEdit,
}: {
  profile: User;
  onEdit: () => void;
}) {
  // The gem takes width from the name without changing the row's width.
  const { ref: nameRef, sizeClass } = useShrinkToFitText<HTMLHeadingElement>(
    profile.username,
    profile.claimed_badge ?? undefined,
  );

  return (
    <Card padding="md">
      <div className="flex flex-wrap items-center gap-4 sm:gap-5">
        <Avatar
          size="xl"
          pfpIndex={profile.pfp_index}
          imageUrl={resolvePlayerMascotUrl(profile.pfp_index)}
          username={profile.username}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {/* Hand-authored rather than `<Title level="…">`: `useShrinkToFitText`
                needs a ref and a size that changes after mount, neither of
                which Title exposes. It steps this down through a ladder of
                Tailwind text sizes before `truncate` has to fall back to an
                ellipsis, so a long username on a narrow card shows as much
                of itself as fits on one line instead of clipping at a fixed
                24px. */}
            <h1
              ref={nameRef}
              className={cx(
                "min-w-0 truncate font-display font-semibold uppercase leading-display text-text",
                sizeClass,
              )}
            >
              {profile.username}
            </h1>
            {/* The gem names the tier the player holds (Figma 1055:1008). */}
            {profile.claimed_badge ? (
              <>
                <RankGem
                  tier={profile.claimed_badge}
                  size={24}
                  className="shrink-0"
                />
                <span className="sr-only">
                  {tierDisplayName(profile.claimed_badge)} badge
                </span>
              </>
            ) : null}
          </div>
          {profile.status ? (
            <p className="mt-1 truncate text-xl text-text">{profile.status}</p>
          ) : null}
          <p className="mt-1 text-base text-text-secondary">
            Member since {formatMonthYear(profile.created_at, DISPLAY_LOCALE)}
          </p>
        </div>
        <div className="w-full sm:w-auto">
          <Button variant="ghost" size="md" fullWidth onClick={onEdit}>
            <PencilIcon />
            Edit profile
          </Button>
        </div>
      </div>
    </Card>
  );
}

/**
 * The two states of the balance's Hide control, as pairs.
 *
 * The name and the glyph are read off ONE record so they cannot be changed
 * apart. The glyph draws the ACTION, and the label comes first: Figma 1055:677
 * sets "Hide" beside a crossed-out eye (docs/DECISIONS.md, 2026-09-07).
 */
const HIDE_CONTROL = { label: "Hide", Glyph: EyeOffIcon } as const;
const SHOW_CONTROL = { label: "Show", Glyph: EyeIcon } as const;

/** Privy has not produced a wallet yet; the wallet screen says the same. */
const NO_WALLET_HINT = "Your wallet is still being set up.";

/**
 * The balance and the two money CTAs (Figma 1055:672). The figure is the
 * total of both League.fun wallets, and each wallet follows with its own.
 * It is the page's one balance card, for every chain (owner,
 * docs/DECISIONS.md 2026-10-15).
 */
function BalanceCard({
  walletAddress,
}: {
  walletAddress: `0x${string}` | null;
}) {
  // Scoped to the balance figure, and named for it: the control reads "Hide
  // balance". The panel's other money — unclaimed rewards, total volume —
  // carries labels of its own, so widening this needs a new name and a Figma
  // frame rather than a bigger `hidden`.
  const [hidden, setHidden] = useState(false);
  const [depositOpen, setDepositOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const copyAddress = useCopyAddress(walletAddress);
  // The decisions are core's, shared with the wallet screen. Nothing to read
  // and a failed read both stay words.
  const {
    wallets,
    total: status,
    baseBalance,
    mixed,
  } = useLeagueWalletBalances(walletAddress);
  // A changing name, not a pressed state: "Show, pressed" says two things at
  // once.
  const control = hidden ? SHOW_CONTROL : HIDE_CONTROL;

  return (
    <Card padding="md">
      <div className="flex flex-col gap-4">
        <p className="text-xl text-text">Your balance</p>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <BalanceFigure status={status} hidden={hidden} />
          <button
            type="button"
            aria-label={`${control.label} balance`}
            onClick={() => setHidden((current) => !current)}
            className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm font-medium text-text-secondary hover:bg-surface-bright hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {control.label}
            <control.Glyph />
          </button>
        </div>
        <ChainSplitNote show={mixed} />
        <LeagueWalletList wallets={wallets} hidden={hidden} />
        {/* Both flows open here rather than on /wallet: the balance the
            player just read is the thing they are acting on, and a route
            change loses it. `DialogPortal` lifts each dialog out of this
            glass Card, which would otherwise be its containing block.

            The pair sits side by side where both labels fit and stacks
            where they do not — an icon plus "Withdraw" needs ~136px, which
            half a card is not on a phone. */}
        <div className="flex flex-wrap gap-3">
          <div className="min-w-[8.5rem] flex-1">
            {/* Enabled without chain addresses: depositing needs the
                address and no chain read. */}
            <Button
              size="lg"
              fullWidth
              onClick={() => setDepositOpen(true)}
              disabled={walletAddress === null}
              title={walletAddress === null ? NO_WALLET_HINT : undefined}
            >
              <DepositIcon />
              Deposit
            </Button>
          </div>
          <div className="min-w-[8.5rem] flex-1">
            <Button
              variant="ghost"
              size="lg"
              fullWidth
              onClick={() => setWithdrawOpen(true)}
              disabled={!chainConfigured || walletAddress === null}
              title={
                !chainConfigured
                  ? "On-chain addresses aren't configured in this build."
                  : walletAddress === null
                    ? NO_WALLET_HINT
                    : undefined
              }
            >
              <WithdrawIcon />
              Withdraw
            </Button>
          </div>
        </div>
        {/* The one door to /wallet, and it has to be here: the header's
            account menu is hidden below 640px, so a menu entry would leave
            the page unreachable on a phone. Every other link to it was a
            flow that should not have been leaving (docs/DECISIONS.md,
            2026-09-08), and the page still holds what no dialog does — the
            full address, the chain's own ledger, and lifetime winnings. */}
        <Link
          to="/wallet"
          className="inline-flex min-h-11 items-center self-start text-sm font-semibold text-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          Wallet and transaction history
        </Link>
      </div>
      {walletAddress !== null ? (
        <>
          <DepositModal
            open={depositOpen}
            onClose={() => setDepositOpen(false)}
            walletAddress={walletAddress}
            onCopy={copyAddress}
          />
          <WithdrawModal
            open={withdrawOpen}
            onClose={() => setWithdrawOpen(false)}
            balance={baseBalance}
          />
        </>
      ) : null}
    </Card>
  );
}

/**
 * The total. Core's `balanceText` words every kind. A build with no chain
 * addresses gets a sentence, which the display size would set at 40px.
 */
function BalanceFigure({
  status,
  hidden,
}: {
  status: WalletBalanceStatus;
  hidden: boolean;
}): ReactElement {
  if (status.kind === "unconfigured") {
    return (
      <p className="text-sm text-text-muted">
        On-chain addresses aren't configured in this build.
      </p>
    );
  }
  return <BalanceLine>{balanceText(status, { hidden })}</BalanceLine>;
}

/** The display-size line the balance figure occupies (Figma 1055:672). */
function BalanceLine({ children }: { children: ReactNode }) {
  return (
    <p className="text-4xl font-medium tabular-nums text-text lg:text-5xl">
      {children}
    </p>
  );
}

/**
 * "Active teams" and "Unclaimed rewards" (Figma 1055:687).
 *
 * Unclaimed rewards reads the chain first and falls back to summing the API's
 * unclaimed rows. The button links into `/rewards` rather than claiming here:
 * `Gateway.claim()` drains the caller's whole accumulator in one transaction,
 * so the claim UI has exactly one implementation.
 *
 * The label is constant and the link stays live in every state, including a
 * zero and an unreadable amount (docs/DECISIONS.md, 2026-09-07).
 */
function PortfolioCard({ did, nowMs }: { did: string | null; nowMs: number }) {
  const leagues = useQuery(leaguesQuery(apiClient));
  const rewards = useQuery(selfRewardsQuery(apiClient, did !== null));
  // The rewards page's wallet set: "Unclaimed rewards" is the account's total,
  // including a prize on a wallet that only the mini app can claim.
  const { wallets: players, miniAppRecorded } = useClaimWallets();
  const chainClaimable = useQuery(
    walletClaimablesQuery(
      publicClient,
      { gatewayAddress: gatewayAddress ?? ZERO_ADDRESS, players },
      chainConfigured && players.length > 0,
    ),
  );

  // Merkle prizes and refunds on every chain; the legacy half is the chain
  // read above, which knows nothing of them.
  const claims = useQuery(claimCardsQuery(apiClient, did !== null));
  const merkleOwed = (claims.data?.cards ?? []).reduce(
    (sum, card) => sum + parseAtomicOr0(card.total),
    0n,
  );

  const activeTeams = (leagues.data ?? []).filter(
    (league) => league.joined && leaguePhase(league, nowMs) !== "completed",
  ).length;

  // The loading, error and ready decision lives in core, shared with the
  // rewards page. It must not collapse to `unclaimedPrizeAmount` over raw
  // `.data`: an undefined fallback cannot tell loading from errored from
  // disabled, and a failed fetch would render "$0.00", which reads as nothing
  // to claim.
  const usesChain = chainConfigured && players.length > 0;
  const statusFromSources = unclaimedPrizeStatus({
    chainInUse: usesChain,
    chainPending:
      chainClaimable.isPending && chainClaimable.fetchStatus !== "idle",
    chainError: chainClaimable.isError,
    chainAmount: chainClaimable.data?.total,
    rewardsPending: rewards.isPending && rewards.fetchStatus !== "idle",
    rewardsError: rewards.isError,
    rewards: rewards.data,
  });
  const claimableStatus =
    (chainClaimable.isError || players.length === 0) &&
    statusFromSources.kind === "ready" &&
    statusFromSources.amount === 0n
      ? { kind: "unavailable" as const }
      : statusFromSources;
  // Only the chain read splits the total by wallet, so the fallback total
  // carries no hint.
  const miniAppOnly = miniAppOnlyClaimable(
    chainClaimable.data?.perWallet ?? [],
    miniAppRecorded,
  );

  return (
    <Card padding="md">
      <div className="flex flex-col gap-4">
        <p className="text-xl text-text">Portfolio summary</p>
        {/* A failed list must not read as "0": that is a player with no
            teams, which this is not. */}
        <SummaryRow
          label="Active teams"
          value={
            leagues.isPending
              ? "…"
              : leagues.isError
                ? "unavailable"
                : activeTeams
          }
        />
        <SummaryRow
          label="Unclaimed rewards"
          value={
            claimableStatus.kind === "loading"
              ? "…"
              : claimableStatus.kind === "unavailable"
                ? "unavailable"
                : `$${formatUsdc(
                    claimableStatus.amount +
                      (chainClaimable.data !== undefined ? merkleOwed : 0n),
                  )}`
          }
        />
        {miniAppOnly > 0n ? (
          <p className="text-xs text-text-muted">
            ${formatUsdc(miniAppOnly)} of this can be claimed only in the
            League.fun mini app.
          </p>
        ) : null}
        <div className="flex justify-center">
          <Link
            to="/rewards"
            className={cx(
              buttonClasses({
                variant: "primary",
                size: "lg",
                fullWidth: true,
              }),
              "sm:w-[300px]",
            )}
          >
            Claim rewards
          </Link>
        </div>
      </div>
    </Card>
  );
}

function SummaryRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-base text-text-secondary">{label}</span>
      <span className="text-xl font-medium tabular-nums text-text">
        {value}
      </span>
    </div>
  );
}

/** The five career stats (Figma 1055:699). */
function StatsCard({ profile }: { profile: User }) {
  return (
    <Card padding="md">
      <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 lg:grid-cols-5">
        {/* This stat stays XP. No career-LP figure exists in the backend and
            none is wanted (docs/DECISIONS.md #61). */}
        <DataStat label="Total points (XP)" value={formatXp(profile.xp)} />
        <DataStat
          label="Leagues played"
          value={leaguesPlayed(profile.leagues_won, profile.leagues_lost)}
        />
        <DataStat
          label="Total volume"
          value={`$${formatUsdc(atomicFromCents(profile.total_volume))}`}
        />
        <DataStat label="Your current rank" value={`#${profile.global_rank}`} />
        <DataStat
          label="Win rate"
          value={formatWinRate(profile.win_rate)}
          hint={`${profile.leagues_won}W · ${profile.leagues_lost}L`}
        />
      </div>
    </Card>
  );
}
