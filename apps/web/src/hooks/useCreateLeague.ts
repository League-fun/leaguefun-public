import {
  type CreateError,
  CreateError as CreateErrorClass,
  type CreateLeagueForm,
  type CreateState,
  chainsQuery,
  createCreateLeagueFlow,
  type PersistedCreate,
  queryKeys,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { gatewayAddress, publicClient } from "../lib/chain";
import { createRecords } from "../lib/createStore";

/**
 * React binding for core's create-league flow — the twin of `useJoinFlow`.
 *
 * The hook owns exactly three things: the flow instance, the current state,
 * and cache invalidation on success. Every decision — what to persist, what
 * to resume, what is retryable — belongs to `createCreateLeagueFlow`.
 *
 * `start` deliberately does NOT throw: the sheet renders the error, so a
 * rejected wallet prompt should not also produce an unhandled rejection.
 */
export interface UseCreateLeague {
  state: CreateState | null;
  error: CreateError | null;
  /**
   * True from the moment a run starts until it settles, INCLUDING the
   * pre-voucher window a state-derived flag cannot see (see `inFlight`). The
   * CTA's disabled/loading state.
   */
  busy: boolean;
  start: (form: CreateLeagueForm) => Promise<void>;
  /** Re-run the last attempt from wherever it left off. */
  retry: () => Promise<void>;
  /** Pick up an in-flight creation after a reload. */
  resume: (pendingLeagueId: string) => Promise<void>;
  /** Every resumable in-flight creation (for the reopen prompt). */
  pending: () => PersistedCreate[];
  /** Drop a persisted creation the user gave up on. */
  abandon: (pendingLeagueId: string) => void;
  reset: () => void;
}

export function useCreateLeague(): UseCreateLeague {
  const { host, did } = useAuth();
  const queryClient = useQueryClient();
  const [state, setState] = useState<CreateState | null>(null);
  const [error, setError] = useState<CreateError | null>(null);
  const lastForm = useRef<CreateLeagueForm | null>(null);
  // A private league's entry code must not reach the next account. The reset
  // runs during render, because an effect paints one frame of the old state.
  // `generation` drops callbacks from a run the previous account started.
  const generation = useRef(0);
  const [owner, setOwner] = useState(did);
  if (owner !== did) {
    setOwner(did);
    setState(null);
    setError(null);
    lastForm.current = null;
    generation.current += 1;
  }

  // Per account: another account must never list or resume these records.
  const store = useMemo(() => (did ? createRecords(did) : null), [did]);

  const flow = useMemo(() => {
    // The address is validated at module load; the flow refuses to build
    // without it rather than encoding calldata against an empty address.
    if (!gatewayAddress || !store) return null;
    return createCreateLeagueFlow({
      api: apiClient,
      host,
      store,
      addresses: { gateway: gatewayAddress },
      chainId: publicClient.chain.id,
      chains: () =>
        queryClient.getQueryData(chainsQuery(apiClient).queryKey) ?? undefined,
    });
  }, [host, queryClient, store]);

  const onSettled = useCallback(() => {
    // A confirmed creation adds a league to the dashboard list.
    void queryClient.invalidateQueries({ queryKey: queryKeys.leagues.all() });
  }, [queryClient]);

  /**
   * The in-flight latch for every entry point (start, retry, resume). It has to
   * be a REF and it has to be here.
   *
   * A ref, because a state flag is not visible until the next render: two
   * submits in one frame — a double-click on the CTA, or Enter held in the name
   * field, which the form's native submit repeats — run against the same
   * closure and both pass a state-based guard.
   *
   * Here rather than in the sheet, because the window is wider than it looks:
   * `flow.run` emits `step: "idle"` and then awaits
   * `host.getActiveWalletAddress()` before emitting "voucher", so a `busy`
   * derived from the state machine reads false for the whole of that await.
   *
   * A second run is not a wasted request. `pending_leagues.name` is unique, so
   * the loser 409s and paints its error over the winner's LIVE wallet prompt:
   * the user is told the creation failed while signing the one that succeeds,
   * and Retry from there starts a third.
   */
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);

  const drive = useCallback(
    async (
      action: (onState: (next: CreateState) => void) => Promise<unknown>,
    ) => {
      if (inFlight.current) return;
      inFlight.current = true;
      const started = generation.current;
      const current = () => generation.current === started;
      setBusy(true);
      setError(null);
      try {
        await action((next) => {
          if (current()) setState(next);
        });
        onSettled();
      } catch (caught) {
        // core always rejects with a CreateError; the cast states that
        // contract.
        if (current()) setError(caught as CreateError);
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [onSettled],
  );

  const start = useCallback(
    async (form: CreateLeagueForm) => {
      if (!gatewayAddress) {
        setError(unconfiguredError());
        return;
      }
      if (!flow) return;
      lastForm.current = form;
      await drive((onState) => flow.run(form, onState));
    },
    [flow, drive],
  );

  const retry = useCallback(async () => {
    if (!flow) return;
    // Resume first: a persisted voucher is cheaper and safer than asking the
    // backend for a second one.
    const pendingId = state?.pendingLeagueId;
    if (pendingId && store?.read(pendingId)) {
      await drive((onState) => flow.resume(pendingId, onState));
      return;
    }
    const form = lastForm.current;
    if (form) await start(form);
  }, [flow, drive, start, state, store]);

  const resume = useCallback(
    async (pendingLeagueId: string) => {
      if (!flow) return;
      await drive(async (onState) => {
        const result = await flow.resume(pendingLeagueId, onState);
        if (result) onState(result);
      });
    },
    [flow, drive],
  );

  const pending = useCallback(() => flow?.pending() ?? [], [flow]);

  const abandon = useCallback(
    (pendingLeagueId: string) => flow?.abandon(pendingLeagueId),
    [flow],
  );

  const reset = useCallback(() => {
    setState(null);
    setError(null);
  }, []);

  return {
    state,
    error,
    busy,
    start,
    retry,
    resume,
    pending,
    abandon,
    reset,
  };
}

function unconfiguredError(): CreateError {
  return new CreateErrorClass(
    "unavailable",
    "idle",
    "On-chain addresses are not configured for this build, so creating a league is unavailable.",
    false,
  );
}
