import {
  ClaimError,
  claimFlightKey,
  findChain,
  queryKeys,
  type ReferralChainBalance,
  runGuardedClaim,
  runSolanaReferralClaim,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import { useChains } from "./useChains";
import type { ClaimOutcome, UseClaim } from "./useClaim";
import { useClaimFlight } from "./useClaimFlight";

/** The referral balance on one Solana chain, in the `UseClaim` shape. */
export function useSolanaReferralClaim(
  balance: ReferralChainBalance,
): UseClaim {
  const { host } = useAuth();
  const chains = useChains();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<UseClaim["step"]>(null);
  const [error, setError] = useState<ClaimError | null>(null);
  const [result, setResult] = useState<ClaimOutcome | null>(null);
  const flightKey = claimFlightKey("referral", balance.chain, balance.wallet);
  const flying = useClaimFlight(flightKey);

  const run = useCallback(async () => {
    setError(null);
    setResult(null);
    setStep("send");
    try {
      const paid = await runGuardedClaim(flightKey, () =>
        runSolanaReferralClaim(balance, {
          host,
          ...(chains ? { chains } : {}),
        }),
      );
      const chain = findChain(chains, balance.chain);
      setStep("done");
      setResult({
        outcome: "claimed",
        amount: paid.amount,
        hash: paid.transactions[0] ?? null,
        ...(chain ? { chain } : {}),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.referrals.all(),
      });
    } catch (caught) {
      // The step is over. While core still holds the wallet, `busy` stays
      // true, and a surface reads `busy && step` as a send in progress.
      setStep(null);
      setError(
        caught instanceof ClaimError
          ? caught
          : new ClaimError("unknown", "send", String(caught), true),
      );
    }
  }, [balance, host, chains, queryClient, flightKey]);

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
    // The session's Solana wallet is always a League.fun wallet.
    signer: "league",
  };
}
