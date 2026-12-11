import { CardError, type CardStore } from "@leaguefun/core";

/** Outlasts another tab's longest card call, which `CARD_CALL_TIMEOUT_MS` in core bounds at 20 s. */
export const CARD_LOCK_WAIT_MS = 45_000;

/** A cross-tab lock keeps one persisted attempt per wallet and environment. */
export const browserCardStore: CardStore = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
  withLock: async (key, task) => {
    if (!navigator.locks) {
      throw new Error(
        "Card purchases require a browser with secure storage and Web Locks support.",
      );
    }
    const wait = new AbortController();
    const timer = setTimeout(() => wait.abort(), CARD_LOCK_WAIT_MS);
    try {
      return await navigator.locks.request(key, { signal: wait.signal }, () => {
        clearTimeout(timer);
        return task();
      });
    } catch (error) {
      // Only an ungranted request can see the abort: the timer stops at grant.
      if (wait.signal.aborted) throw new CardError("busy");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  },
};

export function openCardPage(url: string): void {
  window.location.assign(url);
}
