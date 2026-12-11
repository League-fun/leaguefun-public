import { type ChainInfo, chainEncoding, findChain } from "@leaguefun/core";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { baseChainKey } from "../lib/chainScope";
import { useChains } from "./useChains";

export interface ChainWallet {
  /** The chain's key; this build's Base chain when none was named. */
  key: string;
  chain: ChainInfo | undefined;
  /** The chain's display name, for copy. */
  name: string;
  encoding: "evm" | "solana";
  /** The session's wallet on this chain, or null while none exists. */
  address: string | null;
}

/**
 * The player's wallet on one chain. Wallets are per encoding, so one Solana
 * address serves every Solana chain and one EVM address every EVM chain.
 */
export function useChainWallet(key: string | null | undefined): ChainWallet {
  const { walletAddress, solanaWalletAddress } = useAuth();
  const chains = useChains();
  const resolved = key || baseChainKey;
  const encoding = chainEncoding(resolved) ?? "evm";
  const chain = findChain(chains, resolved);
  const address =
    encoding === "solana" ? (solanaWalletAddress ?? null) : walletAddress;
  return {
    key: resolved,
    chain,
    name: chain?.name ?? (encoding === "evm" ? env.chain.name : "Solana"),
    encoding,
    address,
  };
}
