import { useEffect, useState } from "react";

/**
 * A ticking clock, shared by every countdown on a page.
 *
 * One interval for the whole list rather than one per card: a dozen leagues
 * would otherwise schedule a dozen timers waking the main thread at slightly
 * different moments.
 *
 * `useEffect` is right here — a subscription to a timer, not data fetching
 * (invariant 4 is about server state).
 */
export function useNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);

  return now;
}
