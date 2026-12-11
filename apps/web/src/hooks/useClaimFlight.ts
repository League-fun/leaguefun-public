import { isClaimInFlight, subscribeClaimFlights } from "@leaguefun/core";
import { useSyncExternalStore } from "react";

/**
 * Whether a claim for `key` is running anywhere in this session, including
 * on a surface that has since unmounted. A claim hook reads it into `busy`,
 * so a surface opened mid-claim shows the claim and offers no second one.
 */
export function useClaimFlight(key: string | null): boolean {
  return useSyncExternalStore(subscribeClaimFlights, () =>
    key === null ? false : isClaimInFlight(key),
  );
}
