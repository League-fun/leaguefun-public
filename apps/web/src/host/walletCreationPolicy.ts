import {
  isManagedEmbeddedEvmWallet,
  isManagedEmbeddedSolanaWallet,
  type WalletLike,
} from "@leaguefun/core";

type LoginUser = { linkedAccounts: readonly WalletLike[] };

/**
 * Whether the app creates the EVM wallet. The app is its only creator
 * (docs/DECISIONS.md, 2026-11-12). A second managed EVM wallet splits the
 * account's prizes, so any managed EVM wallet means no
 * (docs/DECISIONS.md, 2026-09-28 #3 and #5).
 */
export function shouldCreateEmbeddedWallet(user: LoginUser): boolean {
  return !user.linkedAccounts.some(isManagedEmbeddedEvmWallet);
}

/**
 * The app creates the Solana wallet after the EVM wallet, never at login
 * (docs/DECISIONS.md, 2026-11-04 and 2026-11-12).
 */
export function shouldCreateSolanaWallet(user: LoginUser): boolean {
  return (
    user.linkedAccounts.some(isManagedEmbeddedEvmWallet) &&
    !user.linkedAccounts.some(isManagedEmbeddedSolanaWallet)
  );
}
