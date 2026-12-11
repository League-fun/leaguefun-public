import {
  chainsQuery,
  createJoinFlow,
  finishableFundJoin,
  fundingCanLand,
  JoinError,
  type JoinInput,
  type JoinState,
  queryKeys,
  toFundJoinRecord,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { withBrowserLock } from "../lib/browserLock";
import { gatewayAddress, publicClient, usdcAddress } from "../lib/chain";
import {
  adoptLegacyJoins,
  joinFundingStore,
  joinRecords,
  joinStore,
} from "../lib/joinStore";
import { solanaRpc } from "../lib/solanaRpc";
import { useChains } from "./useChains";

/**
 * React binding for core's join flow.
 *
 * The hook owns exactly three things: the flow instance, the current state,
 * and cache invalidation on success. Every decision — what to skip, what to
 * retry, what to persist — belongs to `createJoinFlow`.
 *
 * `run` deliberately does NOT throw: the sheet renders the error, so a
 * rejected wallet prompt should not also produce an unhandled rejection.
 */
export interface UseJoinFlow {
  state: JoinState | null;
  error: JoinError | null;
  /** True while any step is in flight. */
  busy: boolean;
  /** The league currently being joined, if any. */
  activeLeagueId: string | null;
  start: (input: JoinInput) => Promise<void>;
  /** True while the current attempt pays from the brought wallet. */
  payingFromWallet: boolean;
  /**
   * Run the last attempt again, funded from `from`. Not `retry()`: the
   * transfer must land before the voucher, so the flow starts over and the
   * backend replays the pending voucher.
   */
  payFromWallet: (from: `0x${string}`, amount: bigint) => Promise<void>;
  /** Re-run the last attempt from wherever it left off. */
  retry: () => Promise<void>;
  /** Pick up an in-flight join after a reload. */
  resume: (leagueId: string) => Promise<void>;
  reset: () => void;
}

export function useJoinFlow(): UseJoinFlow {
  const {
    host,
    did,
    walletAddress,
    embeddedWallets = [],
    linkedExternalWallets = [],
  } = useAuth();
  const queryClient = useQueryClient();
  // The flow reads the chains at send time; mounting the query here means a
  // draft opened from a shared link has them too.
  useChains();
  const [state, setState] = useState<JoinState | null>(null);
  const [error, setError] = useState<JoinError | null>(null);
  const lastInput = useRef<JoinInput | null>(null);
  const [payingFromWallet, setPayingFromWallet] = useState(false);
  const didRef = useRef(did);
  didRef.current = did;
  // Once the session wallet is known, so a join finds an older build's record.
  // Only a wallet of this account: the record's key names no account.
  const ownWallet =
    walletAddress !== null &&
    [...embeddedWallets, ...linkedExternalWallets].some(
      (wallet) => wallet.address.toLowerCase() === walletAddress.toLowerCase(),
    )
      ? walletAddress
      : null;
  useEffect(() => {
    if (did && ownWallet) adoptLegacyJoins(did, ownWallet);
  }, [did, ownWallet]);

  const flow = useMemo(() => {
    // Both addresses are validated at module load; the flow refuses to build
    // without them rather than encoding calldata against an empty address.
    if (!gatewayAddress || !usdcAddress || !did) return null;
    // Rebuilt per account: core's memory copy of a funding record must not
    // reach the next account.
    const fundings = joinFundingStore(did);
    return createJoinFlow({
      api: apiClient,
      host,
      chain: publicClient,
      store: {
        ...joinRecords(did),
        readFunding: fundings.readFunding,
        clearFunding: fundings.clearFunding,
        // The saved join is written with the signature, so a cancelled
        // prompt leaves nothing behind.
        writeFunding: (record) => {
          fundings.writeFunding(record);
          const input = lastInput.current;
          const saved = input ? toFundJoinRecord(input, Date.now()) : null;
          if (saved) joinStore.writeFundJoin(did, saved);
        },
      },
      addresses: { gateway: gatewayAddress, usdc: usdcAddress },
      chainId: publicClient.chain.id,
      chains: () =>
        queryClient.getQueryData(chainsQuery(apiClient).queryKey) ?? undefined,
      solanaRpc,
      lock: (name, task) => withBrowserLock(`leaguefun:${did}:${name}`, task),
    });
  }, [host, did, queryClient]);

  const onSettled = useCallback(
    (leagueId: string) => {
      if (didRef.current) joinStore.clearFundJoin(didRef.current, leagueId);
      // A confirmed join changes `joined` and `participant_count` on the list,
      // and everything under the league's detail key.
      void queryClient.invalidateQueries({ queryKey: queryKeys.leagues.all() });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.leagues.detail(leagueId),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.users.self() });
    },
    [queryClient],
  );

  const drive = useCallback(
    async (
      action: (onState: (next: JoinState) => void) => Promise<unknown>,
      leagueId: string,
    ) => {
      setError(null);
      try {
        await action((next) => setState(next));
        onSettled(leagueId);
      } catch (caught) {
        // Nothing signed survives this failure, so nothing is left to finish.
        if (
          didRef.current &&
          !joinFundingStore(didRef.current).readFunding(leagueId)
        ) {
          joinStore.clearFundJoin(didRef.current, leagueId);
        }
        // core always rejects with a JoinError; the cast states that contract.
        setError(caught as JoinError);
      }
    },
    [onSettled],
  );

  const runStoredOrNew = useCallback(
    async (input: JoinInput, onState: (next: JoinState) => void) => {
      if (!flow) return;
      // A join that pays from a wallet goes through `run()`, which resumes a
      // record at apply or later instead of funding again.
      const persisted =
        !input.fund && didRef.current
          ? joinRecords(didRef.current).read(input.leagueId)
          : null;
      if (persisted) {
        const resumed = await flow.resume(input.leagueId, onState);
        if (resumed) return;
      }
      await flow.run(input, onState);
    },
    [flow],
  );

  const start = useCallback(
    async (input: JoinInput) => {
      if (!flow) {
        setError(didRef.current ? unconfiguredError() : signedOutError());
        return;
      }
      lastInput.current = input;
      setPayingFromWallet(input.fund !== undefined);
      setState({
        leagueId: input.leagueId,
        step: "idle",
        voucher: null,
        approveHash: null,
        applyHash: null,
        blocker: null,
        error: null,
      });
      await drive((onState) => runStoredOrNew(input, onState), input.leagueId);
    },
    [flow, drive, runStoredOrNew],
  );

  const payFromWallet = useCallback(
    async (from: `0x${string}`, amount: bigint) => {
      const input = lastInput.current;
      if (!input) return;
      await start({ ...input, fund: { from, amount } });
    },
    [start],
  );

  const retry = useCallback(async () => {
    const input = lastInput.current;
    if (!flow || !input) return;
    await drive((onState) => runStoredOrNew(input, onState), input.leagueId);
  }, [flow, drive, runStoredOrNew]);

  const resume = useCallback(
    async (leagueId: string) => {
      if (!flow) return;
      const result = await flow.resume(leagueId);
      if (result) {
        setState(result);
        onSettled(leagueId);
      }
    },
    [flow, onSettled],
  );

  const reset = useCallback(() => {
    setState(null);
    setError(null);
    setPayingFromWallet(false);
  }, []);

  return {
    state,
    error,
    busy:
      state !== null &&
      state.step !== "done" &&
      state.step !== "idle" &&
      !error,
    activeLeagueId: state?.leagueId ?? null,
    start,
    payingFromWallet,
    payFromWallet,
    retry,
    resume,
    reset,
  };
}

/** Read once: a record that can no longer be finished is deleted. */
function readFinishable(
  did: string | null,
  leagueId: string,
  entryCode: string | null,
  expectedFee: bigint,
): JoinInput | null {
  if (!did) return null;
  const record = joinStore.readFundJoin(did, leagueId);
  if (!record) return null;
  const input = finishableFundJoin({
    record,
    funding: joinFundingStore(did).readFunding(leagueId),
    now: Date.now(),
    expectedFee,
    entryCode,
  });
  if (!input) joinStore.clearFundJoin(did, leagueId);
  return input;
}

/**
 * A join that paid from the brought wallet and stopped at a reload. The
 * draft is empty after a reload, so the saved input carries the team.
 * `hide` takes the offer away once the player acts on it; a finished join
 * deletes the record, so it does not come back after a reload.
 */
export function useFinishableFundJoin(
  leagueId: string,
  entryCode: string | null,
  expectedFee: bigint,
): {
  input: JoinInput | null;
  hide: () => void;
  dismiss: () => void;
} {
  const { did } = useAuth();
  const [hidden, setHidden] = useState(false);
  // Keyed on `did`: the session can settle after the first render. The
  // delete inside is idempotent, so a repeated run is harmless.
  const input = useMemo(
    () =>
      hidden ? null : readFinishable(did, leagueId, entryCode, expectedFee),
    [hidden, did, leagueId, entryCode, expectedFee],
  );
  const hide = useCallback(() => setHidden(true), []);
  const dismiss = useCallback(() => {
    if (did) joinStore.clearFundJoin(did, leagueId);
    setHidden(true);
  }, [did, leagueId]);
  return { input, hide, dismiss };
}

function signedOutError(): JoinError {
  return new JoinError("unavailable", "idle", "Sign in to join.", false);
}

function unconfiguredError(): JoinError {
  return new JoinError(
    "unavailable",
    "idle",
    "On-chain addresses are not configured for this build, so joining is unavailable.",
    false,
  );
}

/**
 * The amount of this league's signed payment that can still land. The join
 * finishes it before it signs again, so the pay button must name it.
 */
export function useSignedJoinPayment(leagueId: string | null): bigint | null {
  const { did } = useAuth();
  if (!did || !leagueId) return null;
  const record = joinFundingStore(did).readFunding(leagueId);
  return record && !record.landed && fundingCanLand(record, Date.now())
    ? BigInt(record.value)
    : null;
}
