import {
  queryKeys,
  runSolanaWithdraw,
  type SolanaWithdrawResult,
  WithdrawError,
  type WithdrawStep,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { useChains } from "./useChains";

/**
 * React binding for core's Solana withdraw, in the shape of `useWithdraw`, so
 * `WithdrawModal` renders either. Core decides every verdict, above all that a
 * send that may have left is never offered again.
 */
export interface UseSolanaWithdraw {
  step: WithdrawStep | null;
  error: WithdrawError | null;
  result: SolanaWithdrawResult | null;
  busy: boolean;
  run: (input: { from: string; to: string; amount: bigint }) => Promise<void>;
  reset: () => void;
}

export function useSolanaWithdraw(chainKey: string | null): UseSolanaWithdraw {
  const { host } = useAuth();
  const chains = useChains();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<WithdrawStep | null>(null);
  const [error, setError] = useState<WithdrawError | null>(null);
  const [result, setResult] = useState<SolanaWithdrawResult | null>(null);

  const run = useCallback(
    async (input: { from: string; to: string; amount: bigint }) => {
      setError(null);
      setResult(null);
      if (!chainKey) return;
      try {
        const outcome = await runSolanaWithdraw(
          { host, api: apiClient, ...(chains ? { chains } : {}) },
          { chainKey, ...input },
          setStep,
        );
        setResult(outcome);
        void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
      } catch (caught) {
        setError(
          caught instanceof WithdrawError
            ? caught
            : new WithdrawError(
                "unknown",
                "send",
                caught instanceof Error
                  ? caught.message
                  : "The transfer failed.",
                false,
              ),
        );
      }
    },
    [chainKey, host, chains, queryClient],
  );

  const reset = useCallback(() => {
    setStep(null);
    setError(null);
    setResult(null);
  }, []);

  return {
    step,
    error,
    result,
    busy: step !== null && step !== "done" && !error && !result,
    run,
    reset,
  };
}
