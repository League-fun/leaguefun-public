import { DEPOSIT_NETWORKS, type DepositNetwork } from "./deposit.ts";
import { formatUsdc, shortenHex } from "./format.ts";
import type { WalletBalanceStatus } from "./wallet.ts";

/**
 * Why a wallet has no address yet. `unsupported` is final: the session cannot
 * hold that wallet, such as Solana in the mini app under the host signer.
 */
export type WalletSetup = "creating" | "failed" | "unsupported";

/**
 * The account's two League.fun wallets, one per network. Every surface that
 * shows the player's own wallet shows both (owner, docs/DECISIONS.md
 * 2026-10-14).
 */
export type LeagueWallet = {
  network: DepositNetwork;
  /** The row's name: the chain, or the wallet that stands in for it. */
  label: string;
} & (
  | { address: string }
  /** No wallet yet; `setup` says why. */
  | { address: null; setup: WalletSetup }
);

/**
 * Both wallets, in `DEPOSIT_NETWORKS` order. Under the mini app's host signer
 * the Base wallet is the Farcaster client's wallet, not a League.fun wallet,
 * so its row says so.
 */
export function leagueWallets(addresses: {
  evm: string | null | undefined;
  solana: string | null | undefined;
  hostWallet?: boolean | undefined;
  evmSetup?: WalletSetup | undefined;
  solanaSetup?: WalletSetup | undefined;
}): LeagueWallet[] {
  return DEPOSIT_NETWORKS.map((network): LeagueWallet => {
    const solana = network.id === "solana";
    const address = (solana ? addresses.solana : addresses.evm)?.trim();
    const label =
      !solana && addresses.hostWallet ? "Farcaster wallet" : network.label;
    if (address) return { network, label, address };
    const setup =
      (solana ? addresses.solanaSetup : addresses.evmSetup) ?? "creating";
    return { network, label, address: null, setup };
  });
}

/** Where one wallet's creation stands. */
export function walletSetup(options: {
  supported: boolean;
  failed: boolean;
}): WalletSetup {
  if (!options.supported) return "unsupported";
  return options.failed ? "failed" : "creating";
}

/** `0xD26F…2cB0` for EVM, `7xKX…gAsU` for base58: four characters each side. */
export function shortAddress(address: string): string {
  return address.startsWith("0x")
    ? shortenHex(address, 6, 4)
    : shortenHex(address, 4, 4);
}

/**
 * The balance total across both wallets. A Solana read that has not
 * produced an amount leaves the Base figure as the total, so a failed Solana
 * read never hides the money the player can spend.
 */
export function totalBalanceStatus(
  base: WalletBalanceStatus,
  solana: WalletBalanceStatus,
): WalletBalanceStatus {
  if (base.kind !== "ready" || solana.kind !== "ready") return base;
  return { kind: "ready", amount: base.amount + solana.amount };
}

/** Below one cent the Solana wallet holds nothing a league can take. */
const ONE_CENT = 10_000n;

/**
 * Whether the total adds money from both wallets. Each wallet pays only for
 * leagues on its own chain, so such a total says so (owner, docs/DECISIONS.md
 * 2026-10-15). No total that includes Solana, no line.
 */
export function totalSpansChains(
  base: WalletBalanceStatus,
  solana: WalletBalanceStatus,
): boolean {
  return (
    base.kind === "ready" &&
    solana.kind === "ready" &&
    solana.amount >= ONE_CENT
  );
}

/**
 * The words for a balance, one arm per kind, so every balance on screen says
 * the same thing for the same state. Hide masks only a figure: the other
 * kinds have no number to conceal.
 */
export function balanceText(
  status: WalletBalanceStatus,
  options: { hidden?: boolean; format?: (amount: bigint) => string } = {},
): string {
  switch (status.kind) {
    case "ready":
      if (options.hidden) return "$ ••••";
      return options.format
        ? options.format(status.amount)
        : `$${formatUsdc(status.amount)}`;
    case "loading":
      return "…";
    // A wallet row says "Setting up…" on its address line already.
    case "no_wallet":
      return "—";
    case "unavailable":
      return "unavailable";
    // A build that reads no chain for this wallet, such as Solana locally.
    case "unconfigured":
      return "Not on this network";
  }
}
