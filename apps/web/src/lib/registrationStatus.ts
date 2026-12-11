/**
 * Which DIDs ran out of registration retries in this page load.
 *
 * `RegistrationBridge` writes it, and `RegistrationFailedPrompt` reads it. The
 * bridge sits above `ToastProvider`, so it cannot raise the toast itself.
 * Memory only: a reload starts registration again, which is the remedy the
 * prompt offers.
 */

type Listener = () => void;

// Each failure gets a new key, so a second failure for the same DID is a new
// event even when the first one is still recorded.
let sequence = 0;
const failures = new Map<string, number>();
const listeners = new Set<Listener>();

function notify() {
  for (const listener of listeners) listener();
}

export const registrationStatus = {
  /** A key for the DID's latest failure, or null when it has none. */
  failureKey(did: string | null): string | null {
    if (did === null) return null;
    const n = failures.get(did);
    return n === undefined ? null : `${did}#${n}`;
  },

  markFailed(did: string): void {
    sequence += 1;
    failures.set(did, sequence);
    notify();
  },

  /** A run for the DID started, so the failure no longer describes it. */
  clear(did: string): void {
    if (failures.delete(did)) notify();
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
