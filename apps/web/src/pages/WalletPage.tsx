import {
  balanceText,
  formatUsdcAmount,
  isSavedCardSession,
  lifetimeWinnings,
  selfRewardsQuery,
  type WalletBalanceStatus,
} from "@leaguefun/core";
import {
  Button,
  Card,
  SectionHeader,
  Skeleton,
  Spinner,
  StatTile,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactElement, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ChainLogo } from "../components/ChainLogo";
import { DepositModal } from "../components/DepositPanel";
import { FarcasterWalletCard } from "../components/FarcasterWalletCard";
import { WalletIcon } from "../components/icons";
import { LeagueWalletList } from "../components/LeagueWalletList";
import { RecoverFundsCard } from "../components/RecoverFundsCard";
import { WalletSetupRetry } from "../components/WalletSetupRetry";
import { WithdrawModal } from "../components/WithdrawModal";
import { ChainSplitNote } from "../components/walletParts";
import { useChainScope } from "../hooks/useChains";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useLeagueWalletBalances } from "../hooks/useLeagueWalletBalances";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { browserCardStore } from "../lib/cardStore";
import { chainConfigured } from "../lib/chain";

/**
 * The wallet screen: the balance of both League.fun wallets, deposit,
 * withdraw, the full addresses and lifetime winnings. The profile's balance
 * card mounts the same two dialogs, so this screen is where the addresses and
 * the ledger live, not where the flows live.
 *
 * No API serves a transaction list, so each wallet links to its explorer
 * page: the chain keeps the ledger.
 */
export function WalletPage() {
  const auth = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const returnSession = searchParams.get("onrampSession");
  // Only a purchase this browser saved reopens the panel on its own.
  // Memoized so discarding the purchase does not close the dialog under it.
  const { ready, isAuthenticated, did } = auth;
  const sessionWallet = auth.walletAddress;
  const sessionSolanaWallet = auth.solanaWalletAddress;
  const returnWallet = useMemo(() => {
    if (!ready || !isAuthenticated || did === null) return null;
    return (
      [sessionWallet, sessionSolanaWallet].find(
        (wallet) =>
          wallet &&
          isSavedCardSession(browserCardStore, { did, wallet }, returnSession),
      ) ?? null
    );
  }, [
    ready,
    isAuthenticated,
    did,
    sessionWallet,
    sessionSolanaWallet,
    returnSession,
  ]);
  const cardReturn = returnWallet !== null;
  const walletAddress = auth.walletAddress;
  const [depositOpen, setDepositOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);

  // The loading/error/ready decision is core's, shared with the profile's
  // balance card, so the two screens cannot print different things for one
  // wallet state.
  const {
    wallets,
    total: balanceStatus,
    baseBalance,
    mixed,
  } = useLeagueWalletBalances(walletAddress);
  // RequireAuth guards the route, so the viewer is signed in.
  const rewards = useQuery(selfRewardsQuery(apiClient, true));

  // While the Base wallet is set up, the Solana wallet can already move money.
  const solanaChain = useChainScope().choices.find(
    (chain) => chain.encoding === "solana",
  );
  const solanaAddress = auth.solanaWalletAddress ?? null;
  const solanaOnly =
    walletAddress === null &&
    solanaChain !== undefined &&
    solanaAddress !== null;
  const depositAddress = walletAddress ?? (solanaOnly ? solanaAddress : null);
  // A return opens on the purchase's own wallet, which may be the Solana one.
  const dialogAddress = returnWallet ?? depositAddress;
  const copyAddress = useCopyAddress(dialogAddress);

  return (
    <div className="flex flex-col gap-4">
      <SectionHeader
        as="h1"
        icon={<WalletIcon />}
        tone="violet"
        title="Wallet"
        subtitle="Your two League.fun wallets. League.fun never holds your USDC."
      />

      {/* One balance card for both wallets (owner, docs/DECISIONS.md
          2026-10-15). */}
      {walletAddress === null ? (
        <>
          <WalletPending canRetry={Boolean(auth.retryWalletSetup)} />
          {solanaOnly ? (
            <SolanaWalletActions
              onDeposit={() => setDepositOpen(true)}
              onWithdraw={() => setWithdrawOpen(true)}
            />
          ) : null}
        </>
      ) : (
        <>
          {/* balance and actions */}
          <Card padding="sm">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="text-xs text-text-muted uppercase tracking-wide">
                  USDC balance
                </p>
                <BalanceFigure status={balanceStatus} />
                <ChainSplitNote show={mixed} />
              </div>
              <div className="flex shrink-0 gap-2">
                <Button size="lg" onClick={() => setDepositOpen(true)}>
                  Deposit
                </Button>
                <Button
                  size="lg"
                  variant="ghost"
                  onClick={() => setWithdrawOpen(true)}
                  disabled={!chainConfigured}
                >
                  Withdraw
                </Button>
              </div>
            </div>
          </Card>

          <FarcasterWalletCard />

          {/* Renders nothing unless this DID owns a second embedded wallet
              that holds USDC. */}
          <RecoverFundsCard />

          {/* winnings */}
          <div className="grid grid-cols-2 gap-2">
            <StatTile
              label="Lifetime winnings"
              value={
                rewards.isPending
                  ? "…"
                  : rewards.isError
                    ? "—"
                    : formatUsdcAmount(lifetimeWinnings(rewards.data))
              }
              hint="Prizes won across all leagues"
              tone="accent"
            />
            <div className="flex items-center justify-center rounded-md bg-surface-bright/60 px-3">
              <Link
                to="/rewards"
                className="inline-flex min-h-11 items-center text-sm font-semibold text-accent underline underline-offset-2"
              >
                View prize history
              </Link>
            </div>
          </div>
        </>
      )}

      {dialogAddress === null ? null : (
        <DepositModal
          open={depositOpen || cardReturn}
          onClose={() => {
            setDepositOpen(false);
            if (returnSession !== null) {
              setSearchParams(
                (params) => {
                  params.delete("onrampSession");
                  params.delete("status");
                  return params;
                },
                { replace: true },
              );
            }
          }}
          walletAddress={dialogAddress}
          onCopy={copyAddress}
          {...(solanaOnly && solanaChain
            ? { chainName: solanaChain.name }
            : {})}
        />
      )}
      {depositAddress === null ? null : (
        <WithdrawModal
          open={withdrawOpen}
          onClose={() => setWithdrawOpen(false)}
          balance={baseBalance}
        />
      )}

      {/* Both wallets, also while the Base wallet is still being set up. */}
      <Card title="Your wallets" padding="sm">
        <p className="mb-3 text-sm text-text-secondary">
          Every deposit, entry fee, prize and withdrawal is on-chain. The
          explorer shows the full record for each wallet.
        </p>
        <LeagueWalletList wallets={wallets} fullAddress />
      </Card>
    </div>
  );
}

/** Solana deposit and withdraw, while the Base wallet is set up. */
function SolanaWalletActions({
  onDeposit,
  onWithdraw,
}: {
  onDeposit: () => void;
  onWithdraw: () => void;
}) {
  return (
    <Card padding="sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-sm font-semibold text-text">
          <ChainLogo network="solana" size="md" decorative />
          Your Solana wallet is ready.
        </p>
        <div className="flex shrink-0 gap-2">
          <Button size="lg" onClick={onDeposit}>
            Deposit
          </Button>
          <Button size="lg" variant="ghost" onClick={onWithdraw}>
            Withdraw
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** The Base card's place while the session has no wallet yet. */
function WalletPending({ canRetry }: { canRetry: boolean }) {
  if (canRetry) {
    return (
      <Card padding="sm">
        <WalletSetupRetry />
      </Card>
    );
  }
  return (
    <Card padding="sm">
      <div className="flex items-center gap-3" aria-busy="true">
        <Spinner size="sm" />
        <p className="text-sm text-text-secondary">
          Your wallet is still being set up. This usually takes a moment after
          signing in — if it persists, reload the page.
        </p>
      </div>
    </Card>
  );
}

/**
 * The total. Core's `balanceText` words every kind; this screen draws a
 * skeleton while it loads and its own display figure once it is read.
 */
function BalanceFigure({
  status,
}: {
  status: WalletBalanceStatus;
}): ReactElement {
  if (status.kind === "unconfigured") {
    return (
      <p className="text-sm text-text-muted">
        On-chain addresses aren't configured in this build.
      </p>
    );
  }
  if (status.kind === "loading") {
    return <Skeleton className="mt-1 h-8 w-32" shape="md" />;
  }
  if (status.kind === "ready") {
    return (
      <p className="font-display text-3xl font-bold text-accent tabular-nums">
        {balanceText(status, { format: formatUsdcAmount })}
      </p>
    );
  }
  return <p className="text-sm text-text-muted">{balanceText(status)}</p>;
}
