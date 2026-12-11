import { type Chain, fallback, http, type Transport } from "viem";
import { base, baseSepolia } from "viem/chains";

/**
 * The public endpoint of a Base chain, from viem's own chain definition.
 * `null` for any other chain: a local Anvil has no public twin.
 */
export function publicBaseRpcUrl(chainId: number): string | null {
  if (chainId === base.id) return base.rpcUrls.default.http[0];
  if (chainId === baseSepolia.id) return baseSepolia.rpcUrls.default.http[0];
  return null;
}

/**
 * Whether two RPC URLs name one endpoint. A trailing slash, a letter case in
 * the host or a default port must not make the public endpoint its own
 * fallback.
 */
function sameEndpoint(a: string, b: string): boolean {
  const key = (raw: string): string => {
    try {
      const url = new URL(raw);
      return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
    } catch {
      return raw;
    }
  };
  return key(a) === key(b);
}

/**
 * The transport for every EVM read in the web. It asks the configured
 * endpoint first and the chain's public endpoint only when that fails, for
 * example when Alchemy answers 429 because the team's monthly limit is used
 * up (issue #546). The public endpoints limit each IP address, which one
 * browser stays under and the backend does not (`docs/DECISIONS.md`,
 * 2026-11-18).
 *
 * `onFallback` runs for each request that reaches the public endpoint.
 */
export function evmTransport(
  primaryUrl: string,
  chain: Chain,
  onFallback: () => void,
): Transport {
  const publicUrl = publicBaseRpcUrl(chain.id);
  if (publicUrl === null || sameEndpoint(publicUrl, primaryUrl)) {
    return http(primaryUrl);
  }
  return fallback(
    [
      // One retry, not viem's three: a used-up monthly limit does not recover
      // in seconds, and each retry delays a read that the public endpoint
      // can answer now.
      http(primaryUrl, { retryCount: 1 }),
      http(publicUrl, { onFetchRequest: onFallback }),
    ],
    { rank: false },
  );
}
