import { formatEth, formatUsdcAmount, type JoinBlocker } from "@leaguefun/core";
import { Button } from "@leaguefun/ui";
import { env } from "../env";
import { useChainWallet } from "../hooks/useChainWallet";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useSignedJoinPayment } from "../hooks/useJoinFlow";
import { ChainLogo } from "./ChainLogo";
import { APP_NETWORK, DepositPanel } from "./DepositPanel";
import { WalletSetupRetry } from "./WalletSetupRetry";

/**
 * The wallet guard for core's `blocked` join step. `JoinSheet` mounts it in
 * place of the step list; a voucher is already in flight there, so "I've
 * deposited" resumes on the same one rather than spending a second.
 *
 * Three owners, which is why this is not folded into `JoinSheet`: core decides
 * the verdict (`joinBlocker`), this file writes the words, and the caller
 * supplies the actions through `JoinBlockedActions`.
 */

/**
 * The guard's words for a verdict core reached.
 *
 * `insufficient_funds` also covers a PARTIAL balance, so the "wallet is empty"
 * headline is conditional on `balance === 0n` — the body prints the balance and
 * would contradict it otherwise.
 */
export function blockerCopy(blocker: JoinBlocker): {
  title: string;
  body: string;
} {
  if (blocker.kind === "no_wallet") {
    return {
      title: "Your wallet isn't ready",
      body: "Joining a league is an on-chain entry, so it needs a wallet. Yours is created for you when you sign in — this usually resolves in a moment.",
    };
  }
  if (blocker.kind === "insufficient_gas") {
    return {
      title: "Not enough ETH for the network fee",
      body: `Your wallet pays its own network fee on ${env.chain.name}. It holds ${formatEth(blocker.balance)} and this entry needs about ${formatEth(blocker.required, "up")}. Send at least ${formatEth(blocker.shortfall, "up")} on ${env.chain.name} to the address below, then try again.`,
    };
  }
  return {
    title:
      blocker.balance === 0n
        ? "Ops! Your wallet is empty"
        : "Not enough USDC to join",
    body: `This league costs ${formatUsdcAmount(blocker.required)} to enter and your wallet holds ${formatUsdcAmount(blocker.balance)}. You can deposit the ${formatUsdcAmount(blocker.shortfall)} you need right now using the address below, or do so later — your spot is held until then.`,
  };
}

/**
 * The empty-wallet guard, as a state of the flow.
 *
 * The blocker kinds are never merged, because the remedies differ: a missing
 * wallet is a session still hydrating, and an empty one has an exact deficit
 * and an address to send it to. The USDC deposit surface is `DepositPanel`,
 * the same chooser the wallet screen mounts, inline rather than a link —
 * sending someone to another route mid-join is how a join gets abandoned. The
 * ETH shortfall shows the address without `DepositPanel`, whose warning says
 * only USDC is supported.
 */
export function JoinWalletGuard({
  blocker,
  chain,
  leagueId = null,
  onPayFromWallet,
}: {
  blocker: JoinBlocker;
  /**
   * The league's chain. The deposit and the setup retry are for the wallet on
   * it.
   */
  chain?: string;
  leagueId?: string | null;
  /** Runs the join again, funded from the brought wallet up to `amount`. */
  onPayFromWallet?: (from: `0x${string}`, amount: bigint) => void;
}) {
  const wallet = useChainWallet(chain);
  const walletAddress = wallet.address;
  const signed = useSignedJoinPayment(leagueId);
  const copyAddress = useCopyAddress(walletAddress);
  const copy = blockerCopy(blocker);

  return (
    <div data-slot="join-wallet-guard" className="flex flex-col gap-4">
      {/* The surface's own title already carries `copy.title`. */}
      <div role="alert" className="rounded-md bg-warn/10 p-3">
        <p className="text-sm text-text-secondary">{copy.body}</p>
      </div>

      {blocker.kind === "no_wallet" ? (
        <WalletSetupRetry chain={wallet.encoding} />
      ) : null}

      {blocker.kind === "insufficient_funds" && walletAddress ? (
        <DepositPanel
          walletAddress={walletAddress}
          onCopy={copyAddress}
          chainName={wallet.name}
          // In a sheet that already carries the shortfall and a footer, the QR
          // pushes the action off a phone screen.
          showQr={false}
          // Each box runs one Base chain. A Solana address opens on its own
          // receive view, which takes no network.
          network={wallet.encoding === "evm" ? APP_NETWORK : undefined}
          inJoin
          join={
            onPayFromWallet && wallet.encoding === "evm"
              ? {
                  shortfall: blocker.shortfall,
                  signed,
                  // The flow funds up to the entry fee, so it moves only the shortfall.
                  onPay: (from) => onPayFromWallet(from, blocker.required),
                }
              : undefined
          }
        />
      ) : null}

      {blocker.kind === "insufficient_gas" && walletAddress ? (
        <div className="flex flex-col gap-2">
          <div className="w-full rounded-md bg-surface-bright p-3">
            <p className="text-xs text-text-muted uppercase tracking-wide">
              Wallet address
            </p>
            <p className="mt-1 flex items-start gap-2 break-all font-mono text-xs text-text-secondary">
              <ChainLogo
                network={wallet.encoding === "solana" ? "solana" : "base"}
              />
              {walletAddress}
            </p>
          </div>
          <Button fullWidth variant="ghost" onClick={copyAddress}>
            Copy address
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const RETRY_LABEL: Record<JoinBlocker["kind"], string> = {
  no_wallet: "Try again",
  insufficient_funds: "I've deposited",
  insufficient_gas: "I've added ETH",
};

/**
 * The guard's footer. Neither action leaves the page: the guard above already
 * carries the address for `insufficient_funds`, and `/wallet` has nothing to
 * add for `no_wallet` beyond the sentence this surface already prints
 * (docs/DECISIONS.md, 2026-09-08). Mid-draft the lineup is component state, so
 * a link here would discard the team on the way to a screen the player did not
 * need.
 *
 * "Maybe Later" is not giving up: the blocked record survives the dismissal,
 * so reopening Join resumes where this left off.
 */
export function JoinBlockedActions({
  blocker,
  onRetry,
  onDismiss,
}: {
  blocker: JoinBlocker;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Button fullWidth onClick={onRetry}>
        {RETRY_LABEL[blocker.kind]}
      </Button>
      <Button variant="ghost" fullWidth onClick={onDismiss}>
        Maybe Later
      </Button>
    </div>
  );
}
