import {
  type ChainInfo,
  ClaimError,
  type ClaimKind,
  type ClaimStep,
  claimFlightKey,
  noClaimWalletError,
  queryKeys,
  runClaim,
  runGuardedClaim,
  type SendSigner,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { gatewayAddress, publicClient } from "../lib/chain";
import { baseChainKey } from "../lib/chainScope";
import { useClaimFlight } from "./useClaimFlight";
import { useSendSigner } from "./useSendSigner";

/**
 * React binding for core's claim flow (prize money or referral earnings).
 *
 * The hook owns step/error state and cache invalidation; core's `runClaim` owns
 * every decision, above all that a claim is never retried once it has been
 * broadcast. This hook never re-runs anything on its own: `run` is callable
 * again only when core marked the failure retryable, and the button rendering
 * `error.retryable` is the enforcement point in the UI.
 */
/** What a claim paid, in the words every claim surface prints. */
export interface ClaimOutcome {
  outcome: "claimed" | "confirmed_after_timeout";
  amount: bigint;
  /** The first transaction's hash or signature. */
  hash: string | null;
  /** The chain the claim paid on, for its explorer link. */
  chain?: ChainInfo;
}

export interface UseClaim {
  step: ClaimStep | "done" | null;
  error: ClaimError | null;
  result: ClaimOutcome | null;
  /** True while a claim is in flight. */
  busy: boolean;
  /** Who signs this claim, for the step label and the fee line. */
  signer: SendSigner;
  run: () => Promise<void>;
  reset: () => void;
}

/**
 * `wallet` names the exact signer for a claim. It may be another managed
 * wallet or a linked external wallet with a live connector. Omitted, the
 * session's managed wallet claims.
 */
export function useClaim(kind: ClaimKind, wallet?: `0x${string}`): UseClaim {
  const { host, walletAddress } = useAuth();
  const signer = useSendSigner(wallet);
  // For `busy` only. Omitted, the session's managed wallet claims; before the
  // session hydrates that is unknown, so the run keys on the host's answer.
  const flightKey = claimFlightKey(
    kind,
    baseChainKey,
    wallet ?? walletAddress ?? "",
  );
  const flying = useClaimFlight(flightKey);
  const queryClient = useQueryClient();
  const [step, setStep] = useState<ClaimStep | null>(null);
  const [error, setError] = useState<ClaimError | null>(null);
  const [result, setResult] = useState<ClaimOutcome | null>(null);

  const run = useCallback(async () => {
    setError(null);
    setResult(null);

    if (!gatewayAddress) {
      setError(
        new ClaimError(
          "unavailable",
          "preflight",
          "On-chain addresses are not configured for this build, so claiming is unavailable.",
          false,
        ),
      );
      return;
    }

    const gateway = gatewayAddress;
    try {
      // One read of the signing wallet, passed into `runClaim`, so the key
      // and the signer are one value: a wallet switch between two reads
      // would lock one wallet and sign from another.
      const signing = wallet ?? (await host.getActiveWalletAddress());
      if (!signing) throw noClaimWalletError();
      const runKey = claimFlightKey(kind, baseChainKey, signing);
      const outcome = await runGuardedClaim(runKey, () =>
        runClaim(
          kind,
          {
            host,
            chain: publicClient,
            gatewayAddress: gateway,
            chainId: env.chain.id,
            wallet: signing,
          },
          setStep,
        ),
      );
      setResult(outcome);
      // The money moved: the reward rows, the referral balances and every
      // on-chain read are stale. The indexer may lag the chain by a block or
      // two, so invalidating now lets the UI catch up as soon as it lands.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.users.rewards(),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.referrals.all(),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
    } catch (caught) {
      // The step is over. While core still holds the wallet, `busy` stays
      // true, and a surface reads `busy && step` as a send in progress.
      setStep(null);
      // core always rejects with a ClaimError; the cast states that contract.
      setError(caught as ClaimError);
    }
  }, [kind, host, wallet, queryClient]);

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
    signer,
    run,
    reset,
  };
}
