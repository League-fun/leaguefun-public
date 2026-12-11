import type { HostTypedData } from "@leaguefun/core";
import type { ComponentType } from "react";
import type { MiniAppRuntimeProps } from "./MiniAppRuntime";
import type {
  AddMiniAppOutcome,
  MiniAppStatus,
  MiniAppStatusEvent,
  SafeAreaInsets,
} from "./miniappSdk";

export type { AddMiniAppOutcome, MiniAppStatus, MiniAppStatusEvent };

/**
 * Loads the Farcaster SDK late — the shape of `./authRuntime.ts`, for the same
 * reason.
 *
 * Nothing here imports the Farcaster SDK, wagmi or the connector.
 * `./miniappSdk.ts` and `./MiniAppRuntime.tsx` are the only modules that do,
 * and both are reached solely through the dynamic imports below, which keeps
 * the entry graph identical to a build with no Farcaster support.
 *
 * Four pieces, one concern:
 *  1. the synchronous gate that decides whether to load the SDK at all,
 *  2. the cached detection probe and the runtime chunk loader,
 *  3. the wallet port, which is how the runtime (mounted deep inside Privy's
 *     provider) hands its host wallet back up to the adapter,
 *  4. the safe-area insets, which are CSS variables rather than props because
 *     four fixed elements in three packages need them.
 */

/**
 * Could this page be inside a mini app host? Synchronous and correct in the
 * direction that matters: `false` is final, so a normal browser tab never
 * fetches a byte of the SDK.
 *
 * This is the SDK's own short-circuit (`!window.ReactNativeWebView && window
 * === window.parent`), hoisted in front of the import so that loading the SDK
 * is not the price of asking. A page embedded in another site's iframe answers
 * true and pays one small chunk to learn otherwise.
 */
export function maybeInMiniApp(): boolean {
  if (typeof window === "undefined") return false;
  const embedded =
    Boolean((window as { ReactNativeWebView?: unknown }).ReactNativeWebView) ||
    window.parent !== window;
  return embedded || forcedMiniApp();
}

/**
 * `?miniapp=1` forces mini app mode in a normal tab, because no real Farcaster
 * host runs locally.
 *
 * It forces the candidate gate only: `probeMiniApp()` still has to find a
 * host, so this cannot fake a session. It exercises the loading path, the
 * manifest and the layout.
 */
function forcedMiniApp(): boolean {
  try {
    return new URLSearchParams(window.location.search).has("miniapp");
  } catch {
    return false;
  }
}

let detection: Promise<boolean> | null = null;

/**
 * "Are we in a mini app?", asked once per page load.
 *
 * The result is cached as a promise, not a boolean, so every caller awaits the
 * same answer instead of racing a React state update that is still `false` for
 * the first ~100ms. A write fired in that window falls through to the web
 * wallet inside a host that has none.
 */
export function detectMiniApp(): Promise<boolean> {
  if (!maybeInMiniApp()) return Promise.resolve(false);
  detection ??= import("./miniappSdk")
    .then((module) => module.probeMiniApp())
    .catch(() => false);
  return detection;
}

let splashSignalled = false;

/**
 * Dismiss the host's splash screen, exactly once per page load. Without it the
 * Farcaster client sits on its splash forever and nothing here can be seen.
 *
 * It lives here, not in `MiniAppRuntime`, because that runtime only mounts
 * when Privy is configured: a build without `VITE_PRIVY_APP_ID` would hang the
 * host on its splash over a usable read-only app. `main.tsx` calls this
 * unconditionally and the runtime calls it again; both are idempotent.
 *
 * The rAF guarantees a frame has painted first. Revealing the app before it
 * has drawn anything shows the player a blank screen.
 */
export function dismissMiniAppSplash(): void {
  if (splashSignalled) return;
  splashSignalled = true;
  void detectMiniApp()
    .then(async (inHost) => {
      if (!inHost) return;
      const module = await import("./miniappSdk");
      requestAnimationFrame(() => {
        void module.signalReady();
      });
    })
    .catch(() => {
      // A host we cannot reach is a host that is not showing our splash.
    });
}

/**
 * Open a URL through the host. Called only from the mini app adapter, so the
 * SDK chunk is already in memory; the dynamic import keeps `PrivyRuntime`,
 * which builds that adapter, free of a static Farcaster import.
 */
export async function openUrlThroughHost(url: string): Promise<void> {
  const module = await import("./miniappSdk");
  await module.hostOpenUrl(url);
}

/**
 * The notification trio. They live here rather than on the port because they
 * are not wallet concerns: they need no Privy, no wagmi and no
 * `MiniAppRuntime`, so tying them to the runtime chunk would stop a build
 * without `VITE_PRIVY_APP_ID` offering notifications at all.
 */
export async function readMiniAppStatusThroughHost(): Promise<MiniAppStatus> {
  if (!(await detectMiniApp()))
    return { added: false, notificationsEnabled: false };
  const module = await import("./miniappSdk");
  return module.readMiniAppStatus();
}

export async function addMiniAppThroughHost(): Promise<AddMiniAppOutcome> {
  if (!(await detectMiniApp())) return "unavailable";
  const module = await import("./miniappSdk");
  return module.hostAddMiniApp();
}

/**
 * Synchronous unsubscribe over an asynchronous subscribe: React effects clean
 * up synchronously, and a cleanup that returned a promise would let a listener
 * attach after the component that wanted it had already gone.
 */
export function subscribeMiniAppStatusThroughHost(
  listener: (event: MiniAppStatusEvent) => void,
): () => void {
  let unsubscribe: (() => void) | null = null;
  let cancelled = false;
  void detectMiniApp()
    .then(async (inHost) => {
      if (!inHost || cancelled) return;
      const module = await import("./miniappSdk");
      if (cancelled) return;
      unsubscribe = module.subscribeMiniAppStatus(listener);
    })
    .catch(() => {
      // A host we cannot reach cannot tell us about changes either.
    });
  return () => {
    cancelled = true;
    unsubscribe?.();
    unsubscribe = null;
  };
}

export type MiniAppRuntimeComponent = ComponentType<MiniAppRuntimeProps>;

let runtimePromise: Promise<MiniAppRuntimeComponent> | null = null;

/**
 * Fetch the chunk holding wagmi, the Farcaster connector and Privy's mini app
 * login. A rejection clears the memo so a retry can do something.
 */
export function loadMiniAppRuntime(): Promise<MiniAppRuntimeComponent> {
  runtimePromise ??= import("./MiniAppRuntime")
    .then((module) => module.MiniAppRuntime)
    .catch((error: unknown) => {
      runtimePromise = null;
      throw error;
    });
  return runtimePromise;
}

/**
 * Everything the mini app runtime owns, as plain functions.
 *
 * `MiniAppRuntime` mounts inside Privy's provider, because it needs Privy's
 * mini app login hook, while the adapter that consumes it is built one level
 * up. React context would only join them by making the runtime a wrapper,
 * which remounts the whole app when its chunk lands. This module-level port is
 * the handoff instead, as `authRuntime.publishHostAdapter` is for Privy.
 */
export interface MiniAppPort {
  /**
   * The silent sign-in handshake: Privy nonce, `sdk.actions.signIn`, Privy
   * session. Resolves without prompting when a session already exists.
   */
  signIn(): Promise<void>;
  /** Chain ids the host wallet can sign on. Null until the host answers. */
  getHostChains(): Promise<number[] | null>;
  /** The connector's account, or null before it has connected. */
  getHostWalletAddress(): `0x${string}` | null;
  connect(): Promise<void>;
  signMessage?(message: string, address: `0x${string}`): Promise<`0x${string}`>;
  /** EIP-712 from the host wallet. Pay from your wallet under `embedded`. */
  signTypedData?(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`>;
  sendTransaction(tx: {
    to: `0x${string}`;
    data?: `0x${string}`;
    value?: bigint;
    account?: `0x${string}`;
    chainId: number;
  }): Promise<`0x${string}`>;
}

let port: MiniAppPort | null = null;
let portWaiters: ((port: MiniAppPort) => void)[] = [];

export function publishMiniAppPort(next: MiniAppPort | null): void {
  port = next;
  if (!next) return;
  const waiting = portWaiters;
  portWaiters = [];
  for (const resolve of waiting) resolve(next);
}

export function readMiniAppPort(): MiniAppPort | null {
  return port;
}

/**
 * How long a READ may wait for the runtime chunk before it answers "no host
 * wallet".
 *
 * Long enough that a slow phone on a cold connection still gets the true
 * answer, because the wrong one is cached for the session. It costs nothing on
 * a healthy boot — the port lands in well under a second — and it bounds only
 * the window before the runtime mounts, never a later read.
 */
const PORT_ARRIVAL_DEADLINE_MS = 15_000;

/**
 * The port, once the runtime has published it.
 *
 * Only READS may use this, never a signature — see `UNAVAILABLE_PORT` for why
 * signing refuses instead of queueing.
 *
 * A read that answers from the placeholder answers "not asked yet" in the
 * vocabulary of "the host said no", and a caller that caches the answer keeps
 * it for the session: `MiniAppNotice` holds `canTransact` with an infinite
 * `staleTime`, so a gate consulted in the window between Privy becoming ready
 * and this chunk landing pins the read-only banner over a wallet that signs.
 * Waiting for the real port is what makes the answer a settled one.
 *
 * Null after the deadline. The runtime chunk failed, and "no wallet" is then
 * the truth rather than a guess.
 */
export function awaitMiniAppPort(): Promise<MiniAppPort | null> {
  if (port) return Promise.resolve(port);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      portWaiters = portWaiters.filter((waiter) => waiter !== settle);
      resolve(null);
    }, PORT_ARRIVAL_DEADLINE_MS);
    const settle = (arrived: MiniAppPort) => {
      clearTimeout(timer);
      resolve(arrived);
    };
    portWaiters.push(settle);
  });
}

/**
 * The port before the runtime chunk has landed.
 *
 * Signing is refused rather than queued: the join flow renders an unavailable
 * wallet, whereas a promise that resolves minutes later leaves a sheet
 * spinning over real money. `getHostChains` returns null, which
 * `FarcasterHostAdapter` reads as not transactable, so no CTA invites a click
 * that cannot be honored.
 */
export const UNAVAILABLE_PORT: MiniAppPort = {
  signIn: () => Promise.resolve(),
  getHostChains: () => Promise.resolve(null),
  getHostWalletAddress: () => null,
  connect: () => Promise.reject(new Error("The mini app wallet is not ready.")),
  sendTransaction: () =>
    Promise.reject(new Error("The mini app wallet is not ready.")),
};

/**
 * The host's insets, published as the same CSS variables `index.css` defines
 * from `env(safe-area-inset-*)`.
 *
 * Inside a mini app the app is an iframe, so `env()` is always 0 however much
 * notch or host chrome is really there; the numbers exist only in
 * `sdk.context`. Overriding the variables on the root element moves the
 * header, the tab bar, the sheets and the toaster without any of them knowing
 * a mini app exists.
 */
export function applySafeAreaInsets(insets: SafeAreaInsets): void {
  const root = document.documentElement;
  root.style.setProperty("--lf-safe-top", `${insets.top}px`);
  root.style.setProperty("--lf-safe-bottom", `${insets.bottom}px`);
  root.style.setProperty("--lf-safe-left", `${insets.left}px`);
  root.style.setProperty("--lf-safe-right", `${insets.right}px`);
}

/** Test seam: forget every cached probe and handoff. */
export function resetMiniAppForTests(): void {
  detection = null;
  runtimePromise = null;
  port = null;
  portWaiters = [];
  splashSignalled = false;
}
