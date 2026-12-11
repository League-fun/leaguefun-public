/**
 * The chain a page is scoped to (DECISIONS 2026-09-23 #15): `?chain=<CAIP-2
 * key>` in the URL, remembered for the tab so in-app navigation keeps it. A
 * chain-specific host embeds the app this way, and the Farcaster mini app is
 * scoped to Base.
 */

import { env } from "../env";

export const CHAIN_PARAM = "chain";

/** This build's Base chain as `GET /chains` keys it. */
export const baseChainKey = `eip155:${env.chain.id}`;

const STORAGE_KEY = "leaguefun.chain-scope";

/** Session storage throws in some private modes; the URL still works there. */
export function readStoredChainScope(): string | null {
  try {
    return window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeChainScope(key: string): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, key);
  } catch {
    // The URL parameter still scopes the page it is on.
  }
}

/** The scope a location carries, or the one this tab remembered. */
export function chainScopeKey(search: string): string | null {
  return new URLSearchParams(search).get(CHAIN_PARAM) ?? readStoredChainScope();
}
