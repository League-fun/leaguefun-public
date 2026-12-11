import {
  queryKeys,
  runOrphanSweep,
  SweepError,
  type SweepResult,
  type SweepStep,
  selfRewardsQuery,
  sweepAnchorAddress,
  sweepEligibility,
  usdcBalancesQuery,
} from "@leaguefun/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import {
  chainConfigured,
  publicClient,
  usdcAddress,
  ZERO_ADDRESS,
} from "../lib/chain";

/**
 * React binding for the orphan-wallet recovery. Read core's `orphanSweep.ts`
 * header before touching anything here: core decides everything — who the
 * destination is, when to offer nothing, whether a failure may retry — and this
 * hook only assembles core's inputs from the session and owns step/error state.
 *
 * The scan is TanStack Query end to end (invariant 4): eligibility derives from
 * `useAuth()` plus the rewards rows, and the candidate balances are one
 * `usdcBalancesQuery`. Nothing here fetches in an effect.
 */

/**
 * Not exported: consumers reach this shape structurally through
 * `UseOrphanRecovery["orphans"]`, and knip fails the gate on a dead export.
 */
interface OrphanWallet {
  address: `0x${string}`;
  /** Atomic USDC — what the sweep would transfer. Display via formatUsdcAmount. */
  amount: bigint;
}

export interface UseOrphanRecovery {
  /** Sweep destination — the wallet this session plays with, or null. */
  destination: `0x${string}` | null;
  /** Non-active embedded wallets currently holding USDC. Usually empty. */
  orphans: OrphanWallet[];
  /** True while the candidate balances are being read. */
  scanning: boolean;
  /** The address currently being swept, or null. */
  recovering: `0x${string}` | null;
  step: SweepStep | null;
  error: SweepError | null;
  result: SweepResult | null;
  recover: (source: `0x${string}`) => Promise<void>;
  reset: () => void;
}

export function useOrphanRecovery(): UseOrphanRecovery {
  const { isAuthenticated, walletAddress, embeddedWallets, host } = useAuth();
  const queryClient = useQueryClient();

  // The backend anchor rides on rewards rows the app already fetches, so there
  // is no new endpoint. Core treats its absence as "no veto".
  const rewards = useQuery(selfRewardsQuery(apiClient, isAuthenticated));
  const eligibility = sweepEligibility({
    activeWallet: walletAddress,
    wallets: embeddedWallets,
    anchor: sweepAnchorAddress(rewards.data),
  });

  const owners = eligibility.candidates.map((candidate) => candidate.address);
  const balances = useQuery(
    usdcBalancesQuery(
      publicClient,
      { usdcAddress: usdcAddress ?? ZERO_ADDRESS, owners },
      chainConfigured && owners.length > 0,
    ),
  );

  const orphans: OrphanWallet[] = (balances.data ?? [])
    .filter((row) => row.amount > 0n)
    .map((row) => ({ address: row.owner, amount: row.amount }));

  const [step, setStep] = useState<SweepStep | null>(null);
  const [recovering, setRecovering] = useState<`0x${string}` | null>(null);
  const [error, setError] = useState<SweepError | null>(null);
  const [result, setResult] = useState<SweepResult | null>(null);

  const destination = eligibility.destination;

  /**
   * The in-flight latch, and it must be a ref rather than the `recovering`
   * state above.
   *
   * `recovering` is React state: two clicks in one frame — a double-click, or
   * Enter held on a focused button — both run against the SAME render's
   * closure, where it is still null, so both pass the guard and both broadcast
   * a sweep. Each preflight reads the same balance and sends a full-balance
   * transfer; the second reverts, and the user is shown a failure for money
   * that did arrive. A ref is written synchronously, so the second call sees
   * the first.
   *
   * `recovering` stays as the state that DRIVES the UI (which row is spinning).
   * This ref only decides whether to start.
   */
  const inFlight = useRef(false);

  const recover = useCallback(
    async (source: `0x${string}`) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setError(null);
      setResult(null);

      if (!usdcAddress || !destination) {
        setError(
          new SweepError(
            "unavailable",
            "preflight",
            "Recovery isn't available right now — reload and try again.",
            false,
          ),
        );
        // Nothing was sent, so the latch must reopen: otherwise one
        // misconfigured render disables recovery for the whole session.
        inFlight.current = false;
        return;
      }

      setRecovering(source);
      try {
        const outcome = await runOrphanSweep(
          { host, chain: publicClient, usdcAddress, chainId: env.chain.id },
          { source, destination },
          setStep,
        );
        setResult(outcome);
        // The money moved between two wallets we display, so every on-chain
        // read is stale. The scan's refetch is what makes the card disappear.
        void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
      } catch (caught) {
        // core always rejects with a SweepError; the cast states that contract.
        setError(caught as SweepError);
      } finally {
        setRecovering(null);
        inFlight.current = false;
      }
    },
    [host, destination, queryClient],
  );

  const reset = useCallback(() => {
    setStep(null);
    setError(null);
    setResult(null);
  }, []);

  return {
    destination,
    orphans,
    scanning: balances.isPending && balances.fetchStatus !== "idle",
    recovering,
    step,
    error,
    result,
    recover,
    reset,
  };
}
