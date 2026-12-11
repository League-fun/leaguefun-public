import {
  fundingCanLand,
  PayFromWalletError,
  type PayFromWalletResult,
  type PersistedFunding,
  payFromWalletOnce,
  payFundingKey,
  queryKeys,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { withBrowserLock } from "../lib/browserLock";
import { publicClient, usdcAddress } from "../lib/chain";
import { payFundingStore } from "../lib/joinStore";

/**
 * React binding for core's `payFromWalletOnce` outside a join. A signed
 * authorization is saved before the submit, and a later pay settles it
 * before it signs again, so a retry or a reload cannot move USDC twice.
 */
export interface UsePayFromWallet {
  busy: boolean;
  error: PayFromWalletError | null;
  result: PayFromWalletResult | null;
  /** A signed payment not settled yet. A new payment waits for it. */
  saved: PersistedFunding | null;
  run: (amount: bigint) => Promise<void>;
}

export function usePayFromWallet(
  from: `0x${string}`,
  to: `0x${string}`,
): UsePayFromWallet {
  const { host, did } = useAuth();
  const queryClient = useQueryClient();
  const key = did ? payFundingKey(did, from, to) : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PayFromWalletError | null>(null);
  const [result, setResult] = useState<PayFromWalletResult | null>(null);
  // Read on each render; `rerender` runs one after each attempt.
  const [, rerender] = useState(0);
  const stored = key && did ? payFundingStore(did).readFunding(key) : null;
  // One that can no longer land blocks nothing; the next pay settles it.
  const saved = stored && fundingCanLand(stored, Date.now()) ? stored : null;

  const run = useCallback(
    async (amount: bigint) => {
      setError(null);
      setResult(null);
      const token = usdcAddress;
      if (!token || !key || !did) {
        setError(
          new PayFromWalletError(
            "unavailable",
            "balance",
            "Paying from another wallet is not available here.",
          ),
        );
        return;
      }
      setBusy(true);
      try {
        // Another tab paying the same pair settles first; this one then
        // reads its saved authorization instead of signing a second.
        setResult(
          await withBrowserLock(`leaguefun:pay:${key}`, () =>
            payFromWalletOnce({
              host,
              chain: publicClient,
              store: payFundingStore(did),
              key,
              from,
              to,
              amount,
              chainId: env.chain.id,
              usdcAddress: token,
              now: Date.now,
            }),
          ),
        );
        // Both wallets' balances moved.
        void queryClient.invalidateQueries({ queryKey: queryKeys.chain.all() });
      } catch (caught) {
        // core rejects with PayFromWalletError; the cast states that contract.
        setError(caught as PayFromWalletError);
      } finally {
        setBusy(false);
        rerender((n) => n + 1);
      }
    },
    [host, key, did, from, to, queryClient],
  );

  return { busy, error, result, saved, run };
}
