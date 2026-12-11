import {
  isEvmWallet,
  isPrivyEmbedded,
  type WalletLike,
} from "./embeddedWallet.ts";

/** An external Ethereum wallet linked to this Privy account. */
export interface LinkedExternalWalletRef {
  address: `0x${string}`;
  /** A live connector must exist before this wallet can sign. */
  connected: boolean;
}

/** Find the linked external signer for an exact address. */
export function linkedExternalWalletFor(
  wallets: readonly LinkedExternalWalletRef[],
  address: string | null | undefined,
): LinkedExternalWalletRef | undefined {
  if (!address) return undefined;
  return wallets.find(
    (wallet) => wallet.address.toLowerCase() === address.toLowerCase(),
  );
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

/** Only linked addresses are visible; only their live connectors may sign. */
export function listLinkedExternalWallets(
  linkedAccounts: readonly WalletLike[] | undefined | null,
  connectorWallets: readonly WalletLike[] | undefined | null,
): LinkedExternalWalletRef[] {
  const connected = new Set(
    (connectorWallets ?? [])
      .filter(
        (wallet) =>
          wallet.type === "ethereum" &&
          isEvmWallet(wallet) &&
          wallet.imported !== true &&
          !isPrivyEmbedded(wallet),
      )
      .map((wallet) => String(wallet.address ?? "").toLowerCase()),
  );
  const byAddress = new Map<string, LinkedExternalWalletRef>();
  for (const account of linkedAccounts ?? []) {
    if (account.type !== "wallet" || !isEvmWallet(account)) continue;
    if (account.imported === true || isPrivyEmbedded(account)) continue;
    const address = String(account.address ?? "");
    if (!ADDRESS_PATTERN.test(address)) continue;
    const key = address.toLowerCase();
    byAddress.set(key, {
      address: address as `0x${string}`,
      connected: connected.has(key),
    });
  }
  return [...byAddress.values()].sort((a, b) =>
    a.address.toLowerCase().localeCompare(b.address.toLowerCase()),
  );
}

/**
 * A Solana wallet the player brought (the Seeker wallet, Phantom, Solflare),
 * linked to this Privy account. It pays into the League.fun Solana wallet and
 * signs nothing else (docs/DECISIONS.md, 2026-12-08, pay from a Solana wallet).
 */
export interface LinkedSolanaWalletRef {
  /** Base58. */
  address: string;
  /** A live connector must exist before this wallet can sign. */
  connected: boolean;
}

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isSolanaWallet(w: WalletLike): boolean {
  return String(w.chainType ?? "").toLowerCase() === "solana";
}

/**
 * Linked external Solana wallets, in a stable order. A Privy wallet (the
 * League.fun one) and an imported key are not brought wallets. The API's
 * deposit endpoint uses the same split, so a wallet listed here is one it
 * accepts as `from`.
 */
export function listLinkedSolanaWallets(
  linkedAccounts: readonly WalletLike[] | undefined | null,
  connectorWallets: readonly WalletLike[] | undefined | null,
): LinkedSolanaWalletRef[] {
  const connected = new Set(
    (connectorWallets ?? []).map((wallet) => String(wallet.address ?? "")),
  );
  const byAddress = new Map<string, LinkedSolanaWalletRef>();
  for (const account of linkedAccounts ?? []) {
    if (account.type !== "wallet" || !isSolanaWallet(account)) continue;
    if (account.imported === true || isPrivyEmbedded(account)) continue;
    const address = String(account.address ?? "");
    if (!BASE58_ADDRESS.test(address)) continue;
    byAddress.set(address, { address, connected: connected.has(address) });
  }
  return [...byAddress.values()].sort((a, b) =>
    a.address.localeCompare(b.address),
  );
}
