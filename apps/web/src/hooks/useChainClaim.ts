import {
  type ChainClaimCard,
  ClaimError,
  claimFlightKey,
  findChain,
  queryKeys,
  runChainClaim,
  runGuardedClaim,
  type SendSigner,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { gatewayAddress, publicClient } from "../lib/chain";
import { solanaRpc } from "../lib/solanaRpc";
import { useChains } from "./useChains";
import type { ClaimOutcome, UseClaim } from "./useClaim";
import { useClaimFlight } from "./useClaimFlight";
import { useSendSigner } from "./useSendSigner";

/**
 * React binding for one claim card: core's `runChainClaim` pays every prize
 * and refund the card's wallet is owed on its chain. The same `UseClaim`
 * shape as the legacy claim, so every claim surface renders either.
 */
export function useChainClaim(card: ChainClaimCard | null): UseClaim {
  const { host } = useAuth();
  const chains = useChains();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<UseClaim["step"]>(null);
  const [error, setError] = useState<ClaimError | null>(null);
  const [result, setResult] = useState<ClaimOutcome | null>(null);
  // An EVM card signs from its own wallet. A Solana card signs from the
  // session's Solana wallet, which is always a League.fun wallet.
  const evmSigner = useSendSigner(
    card?.encoding === "evm" ? (card.wallet as `0x${string}`) : null,
  );
  const signer: SendSigner = card?.encoding === "solana" ? "league" : evmSigner;
  // A Base card pays the legacy accumulator too, so it shares the legacy
  // prize claim's key for the same wallet (`claimFlightKey`).
  const flightKey = card
    ? claimFlightKey("prize", card.chain, card.wallet)
    : null;
  const flying = useClaimFlight(flightKey);

  const run = useCallback(async () => {
    if (!card || flightKey === null) return;
    setError(null);
    setResult(null);
    try {
      const paid = await runGuardedClaim(flightKey, () =>
        runChainClaim(
          card,
          {
            host,
            ...(chains ? { chains } : {}),
            chain: publicClient,
            ...(gatewayAddress ? { gatewayAddress } : {}),
            chainId: env.chain.id,
            solanaRpc,
          },
          setStep,
        ),
      );
      const chain = findChain(chains, card.chain);
      setResult({
        outcome: "claimed",
        amount: paid.amount,
        hash: paid.transactions[0] ?? null,
        ...(chain ? { chain } : {}),
      });
    } catch (caught) {
      // The step is over. While core still holds the wallet, `busy` stays
      // true, and a surface reads `busy && step` as a send in progress.
      setStep(null);
      setError(
        caught instanceof ClaimError
          ? caught
          : new ClaimError(
              "unknown",
              "send",
              caught instanceof Error ? caught.message : "The claim failed.",
              true,
            ),
      );
    } finally {
      // A failed claim can follow sends that paid, so the lists refresh either way.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.users.all(),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.leagues.all(),
      });
    }
  }, [card, host, chains, queryClient, flightKey]);

  const reset = useCallback(() => {
    setStep(null);
    setError(null);
    setResult(null);
  }, []);

  return {
    step,
    error,
    result,
    busy:
      (step !== null && step !== "done" && !error && !result) ||
      (flying && !result),
    run,
    reset,
    signer,
  };
}
