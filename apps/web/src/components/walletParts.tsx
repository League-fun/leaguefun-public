import {
  type DepositNetworkId,
  shortAddress,
  type WalletSetup,
} from "@leaguefun/core";
import { Badge, Card, cx } from "@leaguefun/ui";
import { Link } from "react-router";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useAuth } from "../host/AuthProvider";
import { ChainLogo } from "./ChainLogo";
import { WalletSetupRetry } from "./WalletSetupRetry";

// Small pieces every view of the League.fun wallets shares.

/** The pill on a Solana action that this box or session cannot run. */
export function AvailableSoon() {
  return <Badge tone="neutral">Available soon</Badge>;
}

/** Shown where a wallet has no address yet. */
const SETTING_UP = "Setting up…";

export function CopyAddressButton({
  address,
  network,
  role,
  className,
}: {
  address: string;
  /** The chain name, for the button's accessible name. */
  network: string;
  /** Inside the account dropdown the button is one of the menu's items. */
  role?: "menuitem";
  className?: string;
}) {
  const copy = useCopyAddress(address);
  return (
    <button
      type="button"
      role={role}
      onClick={copy}
      // The address in the name tells two copy buttons apart by more than
      // their chain.
      aria-label={`Copy ${network} address ${shortAddress(address)}`}
      className={cx(
        "inline-flex min-h-11 shrink-0 items-center rounded-full px-3 text-xs font-semibold text-accent hover:bg-surface-bright focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        className,
      )}
    >
      Copy
    </button>
  );
}

/** The line under a total that adds both wallets. */
export function ChainSplitNote({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <p className="text-xs text-text-muted">
      Each wallet pays for leagues on its own chain.
    </p>
  );
}

/**
 * What a wallet with no address shows: "Setting up…" while Privy creates it,
 * a retry once creation failed, or the "Available soon" pill where this
 * session cannot hold it: the Farcaster mini app under the host signer.
 */
export function WalletSetupState({
  network,
  setup,
  role,
}: {
  network: DepositNetworkId;
  setup: WalletSetup;
  /** Inside the account dropdown the link is one of the menu's items. */
  role?: "menuitem";
}) {
  if (setup === "unsupported") return <AvailableSoon />;
  if (setup !== "failed") {
    return <span className="text-xs text-text-muted">{SETTING_UP}</span>;
  }
  if (network === "solana") return <WalletSetupRetry chain="solana" />;
  // The Base wallet keeps one retry, on the wallet screen and in the join
  // guard, so its row points there.
  return (
    <span className="text-xs text-text-muted">
      Couldn't set up.{" "}
      <Link
        to="/wallet"
        role={role}
        // Menu mode reads one item at a time, so the item carries the whole sentence.
        aria-label={role ? "Couldn't set up. Open Wallet to retry." : undefined}
        className="inline-flex min-h-11 items-center font-semibold text-accent underline underline-offset-2"
      >
        Open Wallet to retry
      </Link>
      .
    </span>
  );
}

/**
 * The Solana wallet beside a list of Base claims, on a box that runs no
 * Solana chain. A box that runs one shows its Solana claim cards instead.
 */
export function SolanaClaimRow({
  what,
}: {
  what: "Prizes" | "Referral earnings";
}) {
  const { isAuthenticated, solanaWalletAddress, solanaWalletSetup } = useAuth();
  if (!isAuthenticated) return null;
  return (
    <Card padding="sm">
      <div
        data-wallet="solana"
        className="flex flex-wrap items-center gap-x-3 gap-y-2"
      >
        <ChainLogo network="solana" size="md" decorative />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-text">{`${what} on Solana`}</p>
          {solanaWalletAddress ? (
            <p className="truncate font-mono text-xs text-text-muted">
              {shortAddress(solanaWalletAddress)}
            </p>
          ) : solanaWalletSetup === "unsupported" ? null : (
            <WalletSetupState
              network="solana"
              setup={solanaWalletSetup ?? "creating"}
            />
          )}
        </div>
        <AvailableSoon />
      </div>
    </Card>
  );
}
