import type { HostAdapter } from "@leaguefun/core";
import type { ComponentType } from "react";
import type { PrivyRuntimeProps } from "./PrivyRuntime";
import { registerSeekerWallet } from "./seekerWallet";

/**
 * Loads the Privy SDK late. The SDK is ~2.2MB (630KB over the wire), so a
 * static import puts it on the entry's module graph and every visitor pays for
 * it at first paint, including builds with no `VITE_PRIVY_APP_ID`.
 *
 * Nothing here imports the SDK. `./PrivyRuntime` is the only module that does,
 * reached solely through the dynamic import below.
 *
 * Three pieces, one concern: the memoized chunk loader, the session hint that
 * answers "is this visitor probably signed in?" without loading the SDK, and
 * the adapter handoff so a caller holding the placeholder can await the real
 * adapter.
 */

export type PrivyRuntimeComponent = ComponentType<PrivyRuntimeProps>;

let modulePromise: Promise<PrivyRuntimeComponent> | null = null;

/**
 * Fetch (once) the chunk holding every line of Privy in this app.
 *
 * A rejection clears the memo, so a retry can do something. Otherwise the
 * first failure is replayed to every later caller.
 */
export function loadPrivyRuntime(): Promise<PrivyRuntimeComponent> {
  // The Seeker wallet registers before Privy mounts, so the login modal lists
  // it from the first tap. `registerSeekerWallet` never rejects.
  modulePromise ??= Promise.all([
    import("./PrivyRuntime"),
    registerSeekerWallet(),
  ])
    .then(([module]) => module.PrivyRuntime)
    .catch((error: unknown) => {
      modulePromise = null;
      throw error;
    });
  return modulePromise;
}

/**
 * Warm the chunk on a likely-intent signal (hovering or focusing a sign-in
 * link). A failed prefetch is not an error: the real load reports it.
 */
export function prefetchPrivyRuntime(): void {
  void loadPrivyRuntime().catch(() => {
    /* speculative — the load that matters will surface the failure */
  });
}

/**
 * Written by the Privy runtime once the SDK has settled, read on the next cold
 * load. A hint, never an authority: it decides only whether to spend 630KB
 * restoring a session, and a wrong hint costs one wasted chunk load.
 *
 * Three states:
 *   absent  — never seen this device; fall back to sniffing Privy's own keys.
 *   ""      — Privy answered "signed out". Suppresses the fallback sniff, so a
 *             stale `privy:token` cannot re-trigger the SDK load every visit.
 *   a DID   — signed in as this identity.
 */
const SESSION_HINT_KEY = "leaguefun.session.v1";

export interface SessionHint {
  /** The DID, when we know it. Null means "signed in, identity unknown yet". */
  did: string | null;
}

export function readSessionHint(): SessionHint | null {
  const stored = safeReadHint();
  if (stored === "") return null;
  if (stored !== null) return { did: stored };
  return hasPrivyStorage() ? { did: null } : null;
}

/** `did` null records a confirmed signed-out state, not "unknown". */
export function writeSessionHint(did: string | null): void {
  try {
    window.localStorage.setItem(SESSION_HINT_KEY, did ?? "");
  } catch {
    // Safari private mode, quota, storage disabled. Losing the hint costs a
    // slower restore, never a broken session.
  }
}

function safeReadHint(): string | null {
  try {
    return window.localStorage.getItem(SESSION_HINT_KEY);
  } catch {
    return null;
  }
}

/**
 * Privy's own persisted session keys. Only consulted when our marker has never
 * been written, which covers a user whose marker was cleared but whose Privy
 * session survived.
 */
function hasPrivyStorage(): boolean {
  try {
    if (
      window.localStorage.getItem("privy:token") !== null ||
      window.localStorage.getItem("privy:refresh_token") !== null
    ) {
      return true;
    }
  } catch {
    // fall through to the cookie check
  }
  return document.cookie.includes("privy-token=");
}

/**
 * How the `DeferredHostAdapter` held while the chunk is in flight reaches the
 * real `WebHostAdapter`, so an API call made mid-restore waits for the real
 * token instead of racing ahead unauthenticated and 401ing.
 *
 * Publish only once Privy reports `ready`: an adapter bound to a half-hydrated
 * SDK hands back a null token, which reads as signed out.
 */
type Waiter = (adapter: HostAdapter | null) => void;

let liveAdapter: HostAdapter | null = null;
let waiters: Waiter[] = [];

export function publishHostAdapter(adapter: HostAdapter | null): void {
  liveAdapter = adapter;
  if (!adapter) return;
  const pending = waiters;
  waiters = [];
  for (const waiter of pending) waiter(adapter);
}

/** The chunk will never arrive. Release everyone waiting on it. */
export function abandonHostAdapter(): void {
  const pending = waiters;
  waiters = [];
  for (const waiter of pending) waiter(null);
}

/**
 * Resolves with the real adapter, or null if it does not turn up. The timeout
 * keeps a stalled chunk from leaving every awaiting caller on a promise that
 * never settles: a hung join sheet is worse than a failed one.
 */
export function whenHostAdapter(
  timeoutMs = 20_000,
): Promise<HostAdapter | null> {
  if (liveAdapter) return Promise.resolve(liveAdapter);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (adapter: HostAdapter | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(adapter);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    waiters.push(finish);
  });
}

/**
 * Whether this page load is the return leg of an OAuth sign-in.
 *
 * The X and Google flows leave the page entirely and come back to it, and the
 * session hint above cannot see that: the visitor was signed OUT when they
 * left, so the hint reads `""` and the SDK is never loaded. Only the SDK reads
 * the authorization code out of the URL, so without this the redirect lands on
 * a page that stays signed out and the header keeps offering "Sign in".
 *
 * The three parameters are the ones `@privy-io/react-auth` itself requires
 * before it treats a load as an OAuth return; matching its predicate exactly
 * is what keeps this from loading the SDK on a URL the SDK would ignore.
 */
export function isOAuthRedirectReturn(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    return (
      params.has("privy_oauth_code") &&
      params.has("privy_oauth_state") &&
      params.has("privy_oauth_provider")
    );
  } catch {
    return false;
  }
}
