import {
  balanceText,
  type LeagueWallet,
  shortAddress,
  type WalletBalanceStatus,
} from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { explorerAddressUrl } from "../lib/chain";
import { solanaExplorerUrl } from "../lib/solana";
import { ChainLogo } from "./ChainLogo";
import { CopyAddressButton, WalletSetupState } from "./walletParts";

/** The explorer page of a League.fun wallet, or null without an explorer. */
function walletExplorerUrl(wallet: LeagueWallet): string | null {
  if (wallet.address === null) return null;
  return wallet.network.id === "solana"
    ? solanaExplorerUrl(wallet.address)
    : explorerAddressUrl(wallet.address);
}

/**
 * Both League.fun wallets, one row each: the chain, the address, its USDC
 * and its explorer page. The profile and the wallet screen render it, so
 * the two show both wallets the same way.
 */
export function LeagueWalletList({
  wallets,
  hidden = false,
  fullAddress = false,
}: {
  wallets: readonly (LeagueWallet & { status: WalletBalanceStatus })[];
  /** The profile's Hide control masks every figure, not only the total. */
  hidden?: boolean;
  /** The wallet screen prints the whole address. */
  fullAddress?: boolean;
}) {
  return (
    <ul className="flex flex-col divide-y divide-line">
      {wallets.map((wallet) => (
        <WalletRow
          key={wallet.network.id}
          wallet={wallet}
          hidden={hidden}
          fullAddress={fullAddress}
        />
      ))}
    </ul>
  );
}

function WalletRow({
  wallet,
  hidden,
  fullAddress,
}: {
  wallet: LeagueWallet & { status: WalletBalanceStatus };
  hidden: boolean;
  fullAddress: boolean;
}) {
  const explorer = walletExplorerUrl(wallet);
  const name = wallet.label;
  return (
    <li
      data-wallet={wallet.network.id}
      className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0"
    >
      <div className="flex items-center gap-2">
        <ChainLogo network={wallet.network.id} size="md" decorative />
        <span className="text-sm font-semibold text-text">{name}</span>
        <span className="ml-auto text-base font-medium tabular-nums text-text">
          {balanceText(wallet.status, { hidden })}
        </span>
      </div>
      {wallet.address === null ? (
        <div>
          <WalletSetupState network={wallet.network.id} setup={wallet.setup} />
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-1">
          <span
            title={wallet.address}
            className={cx(
              "min-w-0 font-mono text-xs text-text-secondary",
              fullAddress ? "break-all" : "tabular-nums",
            )}
          >
            {fullAddress ? wallet.address : shortAddress(wallet.address)}
          </span>
          <CopyAddressButton address={wallet.address} network={name} />
          {explorer ? (
            <a
              href={explorer}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open the ${wallet.network.label} wallet in the explorer`}
              className="inline-flex min-h-11 items-center rounded-full px-3 text-xs font-semibold text-accent hover:bg-surface-bright focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              Explorer
            </a>
          ) : null}
        </div>
      )}
    </li>
  );
}
