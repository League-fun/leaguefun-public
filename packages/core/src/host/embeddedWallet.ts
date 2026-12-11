/**
 * Deterministic selection of the user's Privy embedded EVM wallet.
 *
 * Some accounts carry two embedded Ethereum wallets on one DID, HD index 0 and
 * HD index 1, because the app once raced Privy's `createOnLogin` with a manual
 * `createWallet()`. A call site that picks "the first embedded wallet" shows
 * the balance of one while the user signs from the other.
 *
 * The rule is stable for a user forever, and must stay aligned with the
 * backend's `pkg/privy` embedded-wallet resolution — vouchers and rewards land
 * where the user signs only when both sides agree:
 *
 *   1. EVM (chainType ethereum or unset) and Privy-embedded, then
 *   2. lowest HD `walletIndex` (index 0 was created first), then
 *   3. lowest lowercase address, when no index is available.
 *
 * Sorting by address alone picks the other wallet for a two-wallet user whose
 * index-1 wallet sorts first alphabetically, so every session-wallet choice
 * goes through this module.
 */

/** The subset of Privy's wallet shape the selection rule reads. */
export interface WalletLike {
  address?: string;
  chainType?: string;
  walletClientType?: string;
  connectorType?: string;
  type?: string;
  /** HD index — present on Privy embedded wallets, absent on external ones. */
  walletIndex?: number | null;
  /** True on `linkedAccounts` entries for wallets the user imported. */
  imported?: boolean;
}

/** Privy's managed client types identify custody; connector labels do not. */
export function isPrivyEmbedded(w: WalletLike | undefined | null): boolean {
  if (!w) return false;
  const client = String(w.walletClientType ?? "")
    .trim()
    .toLowerCase();
  return client === "privy" || client === "privy-v2";
}

/**
 * True for EVM wallets. An unset chainType means Ethereum in Privy's payloads.
 * A non-EVM address decodes to garbage inside an EIP-712 voucher, so it must
 * never become the session wallet.
 */
export function isEvmWallet(w: WalletLike | undefined | null): boolean {
  const chainType = String(w?.chainType ?? "")
    .trim()
    .toLowerCase();
  return chainType === "" || chainType === "ethereum";
}

/**
 * Orders wallets so the first is always the same for a given user: HD index
 * ascending, then lowercase address. A wallet without an index sorts last.
 */
function byStableOrder(a: WalletLike, b: WalletLike): number {
  const ia =
    typeof a.walletIndex === "number" ? a.walletIndex : Number.MAX_SAFE_INTEGER;
  const ib =
    typeof b.walletIndex === "number" ? b.walletIndex : Number.MAX_SAFE_INTEGER;
  if (ia !== ib) return ia - ib;
  return String(a.address ?? "")
    .toLowerCase()
    .localeCompare(String(b.address ?? "").toLowerCase());
}

/** Select the first wallet by the shared HD-index and address order. */
export function selectWalletByStableOrder<
  W extends Pick<WalletLike, "address" | "walletIndex">,
>(wallets: readonly W[]): W | null {
  return [...wallets].sort(byStableOrder)[0] ?? null;
}

/**
 * The one embedded EVM wallet this session uses, or null when the user has
 * none: external-only, non-EVM-only, or signed out.
 */
export function selectEmbeddedWallet<W extends WalletLike>(
  wallets: readonly W[],
): W | null {
  const candidates = wallets.filter(isManagedEmbeddedEvmWallet);
  return selectWalletByStableOrder(candidates);
}

/**
 * One embedded EVM wallet on the logged-in DID, as the multi-wallet money
 * surfaces see it. The duplicate-wallet cohort has two; everybody else has at
 * most one, and every fan-out collapses to single-wallet behavior for them.
 */
export interface EmbeddedWalletRef {
  address: `0x${string}`;
  /** HD index when Privy reported one, else null. Never guessed. */
  walletIndex: number | null;
  /** True once a live connector has hydrated for this address. */
  connected: boolean;
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** Base58 (no 0, O, I, l), the 32 to 44 characters of a Solana public key. */
const SOLANA_ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Privy uses `wallet` for linked accounts and `ethereum` for connectors. */
export function isManagedEmbeddedEvmWallet(
  wallet: WalletLike | undefined | null,
): wallet is WalletLike {
  return (
    wallet !== null &&
    wallet !== undefined &&
    (wallet.type === undefined ||
      wallet.type === "wallet" ||
      wallet.type === "ethereum") &&
    wallet.imported !== true &&
    isPrivyEmbedded(wallet) &&
    isEvmWallet(wallet) &&
    ADDRESS_PATTERN.test(String(wallet.address ?? ""))
  );
}

/**
 * A League.fun Solana wallet at any HD index: Privy-managed and not imported.
 * `isEvmWallet` keeps it off every Base money path.
 */
export function isManagedEmbeddedSolanaWallet(
  wallet: WalletLike | undefined | null,
): wallet is WalletLike {
  return (
    wallet !== null &&
    wallet !== undefined &&
    (wallet.type === undefined ||
      wallet.type === "wallet" ||
      wallet.type === "solana") &&
    wallet.imported !== true &&
    isPrivyEmbedded(wallet) &&
    String(wallet.chainType ?? "")
      .trim()
      .toLowerCase() === "solana" &&
    SOLANA_ADDRESS_PATTERN.test(String(wallet.address ?? ""))
  );
}

/** The address of the account's Solana wallet, by the shared stable order. */
export function selectEmbeddedSolanaAddress(
  linkedAccounts: readonly WalletLike[] | undefined | null,
): string | null {
  const managed = (linkedAccounts ?? []).filter(isManagedEmbeddedSolanaWallet);
  return selectWalletByStableOrder(managed)?.address ?? null;
}

/**
 * The admission test both sources must pass, as one function so they cannot
 * disagree about what "embedded" means.
 *
 * Membership in this list is what the multi-wallet surfaces treat as "the
 * account can sign for this": it feeds the claim fan-out's signer choice and
 * the orphan sweep's candidate set, and downstream that means an authorized
 * `from` and sponsored gas. An imported wallet is the user's own key material,
 * so it is excluded whichever source carries it.
 *
 * Returns the validated address, or null for anything inadmissible.
 */
function admissibleEmbeddedAddress(
  wallet: WalletLike | undefined | null,
): `0x${string}` | null {
  return isManagedEmbeddedEvmWallet(wallet)
    ? (wallet.address as `0x${string}`)
    : null;
}

/** Privy's HD index when it reported a real one, else null. Never guessed. */
function hdIndexOf(wallet: WalletLike): number | null {
  return typeof wallet.walletIndex === "number" &&
    Number.isFinite(wallet.walletIndex)
    ? wallet.walletIndex
    : null;
}

/**
 * Every embedded EVM wallet on the DID, in canonical order. A pure function so
 * it can live in core, which is DOM-free.
 *
 * Two Privy sources, each missing what the other has:
 *
 *   `linkedAccounts`   the server-side account list. Hydrates first, lists
 *                      every wallet from the first render, and is the only
 *                      source that carries `walletIndex`. It is also what
 *                      `useSendTransaction` resolves its `address` option
 *                      against, so membership here means Privy will sign
 *                      for it.
 *   connector wallets  hydrate late and only grow, but know which wallets
 *                      have a live connector.
 *
 * Merging gives a set that is complete from the first authenticated render and
 * ordered by real HD index, with the address as tie-break. Neither source ever
 * lists a wallet outside the logged-in DID.
 */
export function listEmbeddedWallets(
  linkedAccounts: readonly WalletLike[] | undefined | null,
  connectorWallets: readonly WalletLike[] | undefined | null,
): EmbeddedWalletRef[] {
  const byAddress = new Map<string, EmbeddedWalletRef>();

  for (const account of linkedAccounts ?? []) {
    // `linkedAccounts` mixes wallets with emails and socials.
    if (account?.type !== "wallet") continue;
    const address = admissibleEmbeddedAddress(account);
    if (!address) continue;
    byAddress.set(address.toLowerCase(), {
      address,
      walletIndex: hdIndexOf(account),
      connected: false,
    });
  }

  for (const wallet of connectorWallets ?? []) {
    const address = admissibleEmbeddedAddress(wallet);
    if (!address) continue;
    const key = address.toLowerCase();
    const existing = byAddress.get(key);
    if (existing) {
      existing.connected = true;
      continue;
    }
    byAddress.set(key, {
      address,
      walletIndex: hdIndexOf(wallet),
      connected: true,
    });
  }

  return [...byAddress.values()].sort(byStableOrder);
}
