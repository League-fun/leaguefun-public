import {
  BuyProError,
  type BuyProResult,
  type BuyProStep,
  chainEncoding,
  queryKeys,
  runBuyPro,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { gatewayAddress, publicClient } from "../lib/chain";
import { solanaRpc } from "../lib/solanaRpc";
import { useChains } from "./useChains";

/**
 * React binding for core's PRO purchase flow (init → approve → buyPRO).
 *
 * The hook owns step/error state and the cache work after a purchase. PRO
 * activation is asynchronous: the buy mines, then the backend's indexer sees
 * ProBought and flips `claimed_badge` seconds later. So success invalidates the
 * user-shaped queries TWICE — immediately for a fast indexer, again after a
 * delay for a normal one. Until the second refetch lands, the UI says
 * "activating" rather than claiming PRO is live.
 */

/** How long to wait before the second refetch. */
const REPOLL_DELAY_MS = 8_000;

export interface UseBuyPro {
  step: BuyProStep | null;
  error: BuyProError | null;
  result: BuyProResult | null;
  busy: boolean;
  /** `expectedAmount` is the price on screen. */
  run: (expectedAmount: bigint) => Promise<void>;
  reset: () => void;
}

/**
 * `payOn` is the chain the player pays on; PRO then applies on every chain
 * (DECISIONS 2026-09-23 #3). Null pays on this build's Base chain.
 */
export function useBuyPro(payOn: string | null = null): UseBuyPro {
  const { host } = useAuth();
  const chains = useChains();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<BuyProStep | null>(null);
  const [error, setError] = useState<BuyProError | null>(null);
  const [result, setResult] = useState<BuyProResult | null>(null);
  const repollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Timer hygiene, not data fetching: an unmounted page must not fire a stale
  // invalidation later.
  useEffect(
    () => () => {
      if (repollTimer.current !== null) clearTimeout(repollTimer.current);
    },
    [],
  );

  const invalidateProSurfaces = useCallback(() => {
    // claimed_badge lives on the profile; the referral gate and the streak
    // ladder both read it; the wallet balance just dropped by the price.
    void queryClient.invalidateQueries({ queryKey: queryKeys.users.self() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.users.streak() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.referrals.all() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
  }, [queryClient]);

  const run = useCallback(
    async (expectedAmount: bigint) => {
      setError(null);
      setResult(null);

      const onSolana = payOn !== null && chainEncoding(payOn) === "solana";
      if (!gatewayAddress && !onSolana) {
        setError(
          new BuyProError(
            "not_configured",
            "init",
            "On-chain addresses are not configured for this build, so buying PRO is unavailable.",
            false,
          ),
        );
        return;
      }

      try {
        const outcome = await runBuyPro(
          {
            api: apiClient,
            host,
            chain: publicClient,
            chainId: env.chain.id,
            ...(payOn ? { payOn } : {}),
            ...(chains ? { chains } : {}),
            solanaRpc,
          },
          { expectedAmount },
          setStep,
        );
        setResult(outcome);
        invalidateProSurfaces();
        repollTimer.current = setTimeout(
          invalidateProSurfaces,
          REPOLL_DELAY_MS,
        );
      } catch (caught) {
        const error = caught as BuyProError;
        // Refresh the price on screen, so the next press shows what it charges.
        if (error.kind === "price_changed") {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.pro.price(),
          });
        }
        setError(error);
      }
    },
    [host, invalidateProSurfaces, queryClient, payOn, chains],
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
    busy:
      step !== null && step !== "done" && step !== "idle" && !error && !result,
    run,
    reset,
  };
}
