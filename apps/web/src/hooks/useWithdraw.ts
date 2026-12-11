import {
  type PossiblySentWithdrawal,
  queryKeys,
  runWithdraw,
  WithdrawError,
  type WithdrawInput,
  type WithdrawResult,
  type WithdrawStep,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { withBrowserLock } from "../lib/browserLock";
import { publicClient, usdcAddress } from "../lib/chain";
import {
  possiblySentStore,
  subscribePossiblySent,
} from "../lib/possiblySentStore";

/**
 * React binding for core's withdraw flow, mirroring `useClaim`: this hook owns
 * step/error state and cache invalidation; core owns every decision — above all
 * that a retry is never offered after a possible broadcast, which the UI
 * enforces by rendering a retry action only when `error.retryable` says so.
 */
export interface UseWithdraw {
  step: WithdrawStep | null;
  error: WithdrawError | null;
  result: WithdrawResult | null;
  busy: boolean;
  run: (input: WithdrawInput) => Promise<void>;
  reset: () => void;
  /** A transfer that may have broadcast. It survives `reset` and a close. */
  possiblySent: PossiblySentWithdrawal | null;
  dismissPossiblySent: () => void;
}

export function useWithdraw(): UseWithdraw {
  const { host, did } = useAuth();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<WithdrawStep | null>(null);
  const [error, setError] = useState<WithdrawError | null>(null);
  const [result, setResult] = useState<WithdrawResult | null>(null);
  const marker = useMemo(() => possiblySentStore(did ?? ""), [did]);
  const possiblySent = useSyncExternalStore(subscribePossiblySent, marker.read);

  const run = useCallback(
    async (input: WithdrawInput) => {
      setError(null);
      setResult(null);

      if (!usdcAddress) {
        setError(
          new WithdrawError(
            "unavailable",
            "preflight",
            "On-chain addresses are not configured for this build, so withdrawing is unavailable.",
            false,
          ),
        );
        return;
      }

      const token = usdcAddress;
      try {
        // One send at a time across tabs. The second tab then reads the
        // moved balance, which differs from the one it reviewed.
        const outcome = await withBrowserLock(
          `leaguefun:withdraw:${did ?? ""}`,
          () =>
            runWithdraw(
              {
                host,
                chain: publicClient,
                usdcAddress: token,
                chainId: env.chain.id,
                possiblySent: marker,
              },
              input,
              setStep,
            ),
        );
        setResult(outcome);
      } catch (caught) {
        // core always rejects with a WithdrawError; the cast states that
        // contract.
        setError(caught as WithdrawError);
      }
      // The balance on screen may be wrong now; drop every on-chain read so
      // it corrects itself.
      void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
    },
    [host, did, queryClient, marker],
  );

  const reset = useCallback(() => {
    setStep(null);
    setError(null);
    setResult(null);
  }, []);

  const dismiss = useCallback(() => marker.write(null), [marker]);

  return {
    step,
    error,
    result,
    busy: step !== null && step !== "done" && !error && !result,
    run,
    reset,
    possiblySent,
    dismissPossiblySent: dismiss,
  };
}
