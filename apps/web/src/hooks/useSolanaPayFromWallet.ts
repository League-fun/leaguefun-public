import {
  PayFromWalletError,
  type PreparedSolanaDeposit,
  prepareSolanaDeposit,
  queryKeys,
  sendSolanaDeposit,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState, useSyncExternalStore } from "react";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { withBrowserLockIfFree } from "../lib/browserLock";
import { solanaPayBlockStore } from "../lib/joinStore";
import { solanaRpc } from "../lib/solanaRpc";
import { useChains } from "./useChains";

/**
 * React binding for core's Solana "Pay from your wallet". `review` builds and
 * checks the transfer. `confirm` only opens the wallet, so it must run in the
 * tap's own handler: a mobile wallet opens only from a user gesture.
 *
 * A send that may have left blocks a new payment from that wallet for
 * `BLOCK_MS` (docs/DECISIONS.md, 2026-12-08, Solana "Pay from your wallet",
 * #7). The block is written to storage before the wallet opens, so a reload,
 * another tab, or a Back tap that unmounts the panel still sees it.
 */
export interface UseSolanaPayFromWallet {
  phase: "idle" | "reviewing" | "ready" | "sending" | "done";
  prepared: PreparedSolanaDeposit | null;
  error: PayFromWalletError | null;
  /** A send from this wallet may have left. No new payment until it ends. */
  latched: boolean;
  /** Another view of this dialog is sending from this wallet right now. */
  sendingElsewhere: boolean;
  review: (amount: bigint) => Promise<void>;
  confirm: () => Promise<void>;
  /** Back to the amount form. */
  reset: () => void;
}

/**
 * Longer than a blockhash lives (150 blocks, about 60 to 90 seconds). After
 * it, a transfer that did not land can no longer land.
 */
const BLOCK_MS = 120_000;

/** Sends in flight in this tab, by `${did}:${wallet}`. */
const sending = new Set<string>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // A block ends on its own, so a mounted panel re-reads it once it can.
  const timer = setInterval(listener, 5_000);
  const onStorage = (event: StorageEvent) => {
    if (solanaPayBlockStore.owns(event.key)) listener();
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(listener);
    clearInterval(timer);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

/** A block this tab is not sending under: a send elsewhere or one that may have left. */
function mayHaveSent(key: string): boolean {
  return !sending.has(key) && (solanaPayBlockStore.read(key) ?? 0) > Date.now();
}

function isBlocked(key: string): boolean {
  return sending.has(key) || mayHaveSent(key);
}

function blockKey(did: string | null, wallet: string): string {
  return `${did ?? ""}:${wallet}`;
}

/** Tests only: forget this tab's memory, as a reload does. Storage stays. */
export function resetSolanaPayBlocksForTests() {
  sending.clear();
  solanaPayBlockStore.forgetMemoryForTests();
  notify();
}

/**
 * Runs while this tab holds the wallet's lock, so the check, the record and
 * the outcome are one step for every tab. The record is written before the
 * wallet opens, so a reload during the send still sees it.
 */
async function sendUnderLock(
  paying: string,
  send: () => Promise<unknown>,
): Promise<"sent" | "busy"> {
  // Another tab may have recorded a send after this tab's first check.
  if ((solanaPayBlockStore.read(paying) ?? 0) > Date.now()) return "busy";
  if (!solanaPayBlockStore.write(paying, Date.now() + BLOCK_MS)) {
    // Another tab could not see this send, so it could send it again.
    solanaPayBlockStore.clear(paying);
    throw new PayFromWalletError(
      "unknown",
      "submit",
      "This browser cannot save the payment, so it cannot stop a second one from another tab. Nothing was sent. Allow this site to store data, then try again.",
    );
  }
  try {
    await send();
  } catch (caught) {
    const failure = asPayError(caught, "submit");
    if (failure.retryable) solanaPayBlockStore.clear(paying);
    else solanaPayBlockStore.write(paying, Date.now() + BLOCK_MS);
    throw failure;
  }
  solanaPayBlockStore.clear(paying);
  return "sent";
}

export function useSolanaPayFromWallet(from: string): UseSolanaPayFromWallet {
  const { host, did } = useAuth();
  const chains = useChains();
  const queryClient = useQueryClient();
  const key = blockKey(did, from);
  const latched = useSyncExternalStore(subscribe, () => mayHaveSent(key));
  const walletSending = useSyncExternalStore(subscribe, () => sending.has(key));
  const [phase, setPhase] = useState<UseSolanaPayFromWallet["phase"]>("idle");
  const [reviewed, setPrepared] = useState<PreparedSolanaDeposit | null>(null);
  const [error, setError] = useState<PayFromWalletError | null>(null);
  const [reviewing, setReviewing] = useState(false);
  // A transfer reviewed for another wallet is never sent from this view.
  const prepared = reviewed?.from === from ? reviewed : null;

  const review = useCallback(
    async (amount: bigint) => {
      const chain = chains?.find((c) => c.encoding === "solana");
      if (isBlocked(key) || reviewing || !chain) return;
      setReviewing(true);
      setError(null);
      setPhase("reviewing");
      try {
        const next = await prepareSolanaDeposit(
          { host, api: apiClient, rpc: solanaRpc, chains },
          { chainKey: chain.key, from, amount },
        );
        setPrepared(next);
        setPhase("ready");
      } catch (caught) {
        // Nothing is sent before the tap, so a refusal here never blocks.
        setError(asPayError(caught, "balance"));
        setPhase("idle");
      } finally {
        setReviewing(false);
      }
    },
    [chains, reviewing, host, from, key],
  );

  const confirm = useCallback(async () => {
    if (prepared === null) return;
    // The block belongs to the wallet that pays, which `prepared` names.
    const paying = blockKey(did, prepared.from);
    if (isBlocked(paying)) return;
    sending.add(paying);
    notify();
    setError(null);
    setPhase("sending");
    try {
      const outcome = await withBrowserLockIfFree(
        `leaguefun:solpay:${paying}`,
        () =>
          sendUnderLock(paying, () => sendSolanaDeposit({ host }, prepared)),
      );
      if (outcome === "busy") {
        setError(
          new PayFromWalletError(
            "payment_pending",
            "submit",
            "A payment from this wallet is on its way in another tab. Check your League.fun wallet balance before you pay again.",
            { retryable: false },
          ),
        );
        setPhase("ready");
        return;
      }
      setPhase("done");
      void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
    } catch (caught) {
      setError(asPayError(caught, "submit"));
      // A refused prompt keeps the reviewed transfer for one more tap.
      setPhase("ready");
    } finally {
      sending.delete(paying);
      notify();
    }
  }, [did, prepared, host, queryClient]);

  const reset = useCallback(() => {
    if (isBlocked(key)) return;
    setPrepared(null);
    setError(null);
    setPhase("idle");
  }, [key]);

  return {
    phase,
    prepared,
    error,
    latched,
    sendingElsewhere: walletSending && phase !== "sending",
    review,
    confirm,
    reset,
  };
}

function asPayError(
  caught: unknown,
  step: "balance" | "submit",
): PayFromWalletError {
  if (caught instanceof PayFromWalletError) return caught;
  return new PayFromWalletError(
    "unknown",
    step,
    caught instanceof Error ? caught.message : "The payment failed.",
    // Only a failure at the send can mean money left.
    { retryable: step !== "submit" },
  );
}
