import {
  type ChainInfo,
  explorerAddressLink,
  explorerTxLink,
} from "@leaguefun/core";
import { createPublicClient, defineChain } from "viem";
import { base, baseSepolia } from "viem/chains";
import { env } from "../env";
import { countMetric } from "./errorTracking";
import { evmTransport } from "./evmTransport";

/**
 * The one chain client (invariant 6): viem only. Reads go through
 * `publicClient`; writes go through the HostAdapter with calldata from
 * `@leaguefun/core`.
 */

const localAnvil = defineChain({
  id: 31337,
  name: "Local Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [env.rpcUrl] } },
});

/** The viem chain matching `VITE_CHAIN`. */
export const activeChain =
  env.chain.id === base.id
    ? base
    : env.chain.id === baseSepolia.id
      ? baseSepolia
      : localAnvil;

let fallbackCounted = false;

/**
 * Counts the first fallback of a page load only. One metric per page load
 * says how many page loads the outage reached; one per request would say only
 * how often the app polls. A reload counts again.
 */
export function countPublicFallback(): void {
  if (fallbackCounted) return;
  fallbackCounted = true;
  void countMetric("rpc.evm_public_fallback");
}

/** Test seam: count the next fallback again. */
export function resetPublicFallbackCountForTests(): void {
  fallbackCounted = false;
}

/** The one EVM read transport, shared by `publicClient` and the mini app. */
export const evmReadTransport = evmTransport(
  env.rpcUrl,
  activeChain,
  countPublicFallback,
);

/** The one read client for direct chain reads. */
export const publicClient = createPublicClient({
  chain: activeChain,
  transport: evmReadTransport,
});

/**
 * Narrows a configured contract address to a `0x`-string. `null` means "not
 * configured" — a real state in local dev before `up.sh` has deployed, and the
 * UI says so rather than encoding calldata against an empty address.
 */
function asAddress(value: string): `0x${string}` | null {
  return /^0x[0-9a-fA-F]{40}$/.test(value) ? (value as `0x${string}`) : null;
}

export const gatewayAddress = asAddress(env.gatewayAddress);
export const usdcAddress = asAddress(env.usdcAddress);

/** True when both addresses are present — the precondition for any tx. */
export const chainConfigured = gatewayAddress !== null && usdcAddress !== null;

/**
 * The placeholder a disabled chain read is given. `queryOptions` needs its
 * params before it knows whether the query runs, so a read gated on
 * `enabled: false` still has to be handed an address-shaped value. Named, so
 * the reason it is safe — the query never fires — is readable at the call site.
 */
export const ZERO_ADDRESS =
  "0x0000000000000000000000000000000000000000" as const;

/**
 * Link out to a block explorer. A chain from `GET /chains` answers from its
 * configured template; without one, the build's own Base chain answers.
 */
export function explorerTxUrl(hash: string, chain?: ChainInfo): string | null {
  if (chain) return explorerTxLink(chain, hash);
  return env.chain.explorer ? `${env.chain.explorer}/tx/${hash}` : null;
}

/**
 * The explorer's page for one address. This is the wallet screen's transaction
 * history: the API has no /transactions endpoint, and the chain keeps the
 * ledger.
 */
export function explorerAddressUrl(
  address: string,
  chain?: ChainInfo,
): string | null {
  if (chain) return explorerAddressLink(chain, address);
  return env.chain.explorer ? `${env.chain.explorer}/address/${address}` : null;
}
