import {
  type ChainBalance,
  type ChainInfo,
  chainBalancesQuery,
  preferredChain,
} from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../host/AuthProvider";
import { publicClient } from "../lib/chain";
import { solanaRpc } from "../lib/solanaRpc";
import { useChains } from "./useChains";

/** The player's USDC on every chain, read with the wallet each chain uses. */
export function useChainBalances(): {
  balances: readonly ChainBalance[] | undefined;
  pending: boolean;
} {
  const { walletAddress, solanaWalletAddress } = useAuth();
  const chains = useChains();
  const query = useQuery(
    chainBalancesQuery(
      {
        chains,
        evm: { reader: publicClient, owner: walletAddress },
        solana: { rpc: solanaRpc, owner: solanaWalletAddress ?? null },
      },
      walletAddress !== null || Boolean(solanaWalletAddress),
    ),
  );
  return { balances: query.data, pending: query.isPending };
}

/**
 * A picker's chain: the one the player chose, else the one where they hold
 * the most USDC (DECISIONS 2026-09-23 #14c).
 */
export function usePreferredChain(
  choices: readonly ChainInfo[],
  picked: string | null,
): string | null {
  const { balances } = useChainBalances();
  if (picked && choices.some((chain) => chain.key === picked)) return picked;
  return preferredChain(choices, balances)?.key ?? null;
}
