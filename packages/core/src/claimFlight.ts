import { ClaimError, type ClaimKind } from "./claim.ts";

/**
 * The claims in flight in this app session, one per kind, chain and wallet,
 * so a claim survives the surface that started it (`docs/DECISIONS.md`,
 * 2026-12-01, "a claim in flight survives the surface that started it").
 */

const flights = new Set<string>();
const listeners = new Set<() => void>();
/** The hold timers of keys kept after a possible broadcast, by key. */
const holds = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Best-effort: a listener that throws must not abort a claim after its key
 * is taken, or the key would stay held for the session.
 */
function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // The listener's failure is its own; the registry stays consistent.
    }
  }
}

/**
 * The registry key. An EVM address is case-insensitive, so it is lowercased.
 * A Solana address is base58, where case is part of the address.
 *
 * A Base claim card pays the wallet's legacy accumulator too, so a legacy
 * prize claim and a card claim on one wallet share a key: `chain` is the
 * CAIP-2 id for both.
 */
export function claimFlightKey(
  kind: ClaimKind,
  chain: string,
  wallet: string,
): string {
  const address = wallet.startsWith("0x") ? wallet.toLowerCase() : wallet;
  return `${kind}:${chain}:${address}`;
}

export function isClaimInFlight(key: string): boolean {
  return flights.has(key);
}

/** Calls `listener` whenever a claim starts or settles. Returns the unsubscribe. */
export function subscribeClaimFlights(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Runs `claim` as the one claim in flight for `key`. A second call while the
 * first runs rejects with `in_flight` before it does anything, so it sends
 * nothing. The key is released when the claim settles, except after a
 * failure that may have broadcast (`mayHaveBroadcast`).
 */
export async function runGuardedClaim<T>(
  key: string,
  claim: () => Promise<T>,
): Promise<T> {
  if (flights.has(key)) {
    throw new ClaimError(
      "in_flight",
      "preflight",
      "A claim from this wallet is still confirming. Nothing new was sent.",
      true,
    );
  }
  flights.add(key);
  notify();
  try {
    const result = await claim();
    release(key);
    return result;
  } catch (error) {
    // A send that may have gone out keeps the key for a while: the
    // transaction can still be pending, and the balance still reads funded.
    if (mayHaveBroadcast(error)) {
      holds.set(
        key,
        setTimeout(() => release(key), BROADCAST_HOLD_MS),
      );
    } else {
      release(key);
    }
    throw error;
  }
}

/**
 * How long a key stays held after a failure that may have broadcast. Long
 * enough for a slow transaction to land or drop; short enough that a dropped
 * one does not lock the wallet until a reload.
 */
export const BROADCAST_HOLD_MS = 10 * 60_000;

function release(key: string): void {
  holds.delete(key);
  flights.delete(key);
  notify();
}

/**
 * Clears every key and its hold timer. For test isolation only: the registry
 * is module state, and a held key would otherwise leak into the next test.
 */
export function resetClaimFlights(): void {
  for (const timer of holds.values()) clearTimeout(timer);
  holds.clear();
  flights.clear();
  notify();
}

/**
 * A failure past the preflight that the flow could not prove harmless. The
 * error says so itself (`ClaimError.mayHaveBroadcast`). A preflight failure
 * sent nothing, whatever it says.
 */
function mayHaveBroadcast(error: unknown): boolean {
  return (
    error instanceof ClaimError &&
    error.step !== "preflight" &&
    error.mayHaveBroadcast
  );
}
