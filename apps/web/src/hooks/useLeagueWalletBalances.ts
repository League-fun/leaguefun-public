import {
  type LeagueWallet,
  leagueWallets,
  solanaUsdcBalanceQuery,
  totalBalanceStatus,
  totalSpansChains,
  usdcBalanceQuery,
  type WalletBalanceStatus,
  walletBalanceStatus,
} from "@leaguefun/core";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useAuth } from "../host/AuthProvider";
import {
  chainConfigured,
  publicClient,
  usdcAddress,
  ZERO_ADDRESS,
} from "../lib/chain";
import { solanaRpc } from "../lib/solanaRpc";
import { useChains } from "./useChains";

type LeagueWalletBalance = LeagueWallet & { status: WalletBalanceStatus };

function statusOf(
  query: UseQueryResult<bigint>,
  configured: boolean,
  address: string | null,
): WalletBalanceStatus {
  return walletBalanceStatus({
    chainConfigured: configured,
    walletAddress: address,
    pending: query.isPending,
    fetchStatus: query.fetchStatus,
    error: query.isError,
    amount: query.data,
  });
}

/**
 * Both League.fun wallets with their USDC, and the total. `evmAddress` is the
 * caller's session wallet; the Solana wallet comes from the session.
 */
export function useLeagueWalletBalances(evmAddress: `0x${string}` | null) {
  const auth = useAuth();
  const evmSetup = auth.evmWalletSetup;
  const solanaAddress = auth.solanaWalletAddress ?? null;
  const base = useQuery(
    usdcBalanceQuery(
      publicClient,
      {
        usdcAddress: usdcAddress ?? ZERO_ADDRESS,
        owner: evmAddress ?? ZERO_ADDRESS,
      },
      chainConfigured && evmAddress !== null,
    ),
  );
  // The mint is the one every Solana money path moves (invariant 6).
  const chains = useChains();
  const solanaChain = chains?.find((chain) => chain.encoding === "solana");
  const solana = useQuery(
    solanaUsdcBalanceQuery(
      solanaRpc,
      { owner: solanaAddress ?? "", mint: solanaChain?.payment_token ?? "" },
      solanaAddress !== null && solanaChain !== undefined,
    ),
  );
  const baseStatus = statusOf(base, chainConfigured, evmAddress);
  // Until `/chains` answers, a Solana chain may still arrive.
  const solanaStatus: WalletBalanceStatus =
    chains === undefined && solanaAddress !== null
      ? { kind: "loading" }
      : statusOf(
          solana,
          chains === undefined || solanaChain !== undefined,
          solanaAddress,
        );
  const wallets: LeagueWalletBalance[] = leagueWallets({
    evm: evmAddress,
    solana: solanaAddress,
    hostWallet: auth.hostWallet,
    evmSetup,
    solanaSetup: auth.solanaWalletSetup,
  }).map((wallet) => ({
    ...wallet,
    status: wallet.network.id === "solana" ? solanaStatus : baseStatus,
  }));
  return {
    wallets,
    total: totalBalanceStatus(baseStatus, solanaStatus),
    /** The total adds two wallets that pay on different chains. */
    mixed: totalSpansChains(baseStatus, solanaStatus),
    baseBalance: base.data ?? null,
  };
}
