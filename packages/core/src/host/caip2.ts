/**
 * CAIP-2 chain identifiers — the vocabulary a Farcaster host answers
 * `sdk.getChains()` in. Pure string and number policy with no DOM and no SDK,
 * so the rules stay unit-testable without a browser.
 */

/** Base mainnet. */
export const BASE_CHAIN_ID = 8453;

/**
 * What a host that predates `getChains()` is assumed to support. Every
 * Farcaster client wallet signs on Base mainnet and none on a testnet, so "no
 * answer" means an older client, not "no chains".
 *
 * The bridge applies this fallback. The adapter still treats an unknown list
 * as not transactable, because during the detection window there is no answer
 * at all rather than an old one.
 */
export const FARCASTER_LEGACY_HOST_CHAINS: readonly number[] = [BASE_CHAIN_ID];

/** `8453` → `"eip155:8453"`. */
export function toCaip2(chainId: number): string {
  return `eip155:${chainId}`;
}

/**
 * The chain's name as a person says it, for signing confirmations and error
 * copy. A player recognizes "Base" and not `8453`.
 */
export function chainLabel(chainId: number): string {
  switch (chainId) {
    case BASE_CHAIN_ID:
      return "Base";
    case 84532:
      return "Base Sepolia";
    case 31337:
      return "the local chain";
    default:
      return `chain ${chainId}`;
  }
}

/**
 * `"eip155:8453"` → `8453`. Null for anything that is not an `eip155`
 * reference with a plain decimal id: a Solana or Bitcoin entry in the host's
 * list must not read as an EVM chain.
 */
export function parseCaip2(id: string): number | null {
  const match = /^eip155:(\d+)$/i.exec(id.trim());
  if (!match?.[1]) return null;
  const chainId = Number(match[1]);
  return Number.isSafeInteger(chainId) && chainId > 0 ? chainId : null;
}

/**
 * The host's CAIP-2 list as chain ids. `null` means the host has no
 * `getChains()`, so the answer is the fallback above. An empty list is the
 * host answering "none" and stays empty. Unparseable entries are dropped
 * rather than failing the whole list.
 */
export function resolveHostChains(caip2: readonly string[] | null): number[] {
  if (caip2 === null) return [...FARCASTER_LEGACY_HOST_CHAINS];
  const ids: number[] = [];
  for (const entry of caip2) {
    const id = parseCaip2(entry);
    if (id !== null && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
