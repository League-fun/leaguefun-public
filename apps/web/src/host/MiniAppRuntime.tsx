import { farcasterMiniApp } from "@farcaster/miniapp-wagmi-connector";
import { useLoginToMiniApp } from "@privy-io/react-auth/farcaster";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { Chain } from "viem";
import {
  createConfig,
  useAccount,
  useConnect,
  useSendTransaction,
  useSignMessage,
  useSignTypedData,
  WagmiProvider,
} from "wagmi";
import { activeChain, evmReadTransport } from "../lib/chain";
import {
  applySafeAreaInsets,
  dismissMiniAppSplash,
  type MiniAppPort,
  publishMiniAppPort,
} from "./miniapp";
import {
  hostOpenUrl,
  hostSignIn,
  readHostChains,
  readSafeAreaInsets,
} from "./miniappSdk";

/**
 * The Farcaster mini app runtime, sibling of `./PrivyRuntime.tsx` and the only
 * module that imports wagmi, the Farcaster connector or Privy's mini app
 * login. Reached exclusively through the dynamic import in `./miniapp.ts`.
 *
 * It mounts inside `<PrivyProvider>` because `useLoginToMiniApp` needs Privy's
 * context, and, like PrivyRuntime, as a sibling of the app rather than a
 * wrapper, so the tree below never remounts when this chunk lands mid-session.
 * It publishes the wallet through the module-level port in `./miniapp.ts` and
 * the address upward through `onSnapshot`.
 *
 * Five jobs, in the order they matter:
 *  1. `sdk.actions.ready()` exactly once. Without it the host sits on its
 *     splash screen forever and nothing else here can be seen.
 *  2. Silent sign-in, so the player arrives as their existing DID.
 *  3. Auto-connect the host wallet; there is no wallet picker in a mini app.
 *  4. Safe-area insets, which `env()` cannot see from inside an iframe.
 *  5. Route `target="_blank"` clicks through the host, where `window.open` is
 *     unreliable.
 */

/**
 * wagmi's config, built once for the module.
 *
 * Only the app's own chain is registered, and `sendTransaction` pins
 * `chainId`, so wagmi errors instead of signing on whatever the host is
 * pointed at. The adapter's `canTransact` gate catches an unreachable chain
 * earlier still.
 *
 * Reads never go through wagmi: `lib/chain.ts` owns the one viem client
 * (invariant 6). This config exists to give the connector a home.
 */
// Widened to `Chain` on purpose: `activeChain` is a union of the three chains
// `VITE_CHAIN` can select, and wagmi would otherwise demand a transport for
// every member of that union rather than for the one in use.
const chain: Chain = activeChain;

const wagmiConfig = createConfig({
  chains: [chain],
  transports: { [chain.id]: evmReadTransport },
  connectors: [farcasterMiniApp()],
});

export interface MiniAppSnapshot {
  /** The host-injected wallet. A session attribute, never identity. */
  walletAddress: `0x${string}` | null;
}

export interface MiniAppRuntimeProps {
  /** Privy's own `ready`. Signing in before it settles cannot work. */
  privyReady: boolean;
  privyAuthenticated: boolean;
  onSnapshot: (snapshot: MiniAppSnapshot) => void;
}

export function MiniAppRuntime(props: MiniAppRuntimeProps) {
  return (
    <WagmiProvider config={wagmiConfig}>
      <MiniAppSidecar {...props} />
    </WagmiProvider>
  );
}

/**
 * The host's chain list, cached as a promise for the page lifetime, so the
 * adapter's transaction gate and this component await the same answer. A
 * boolean in React state is still its optimistic default during the round
 * trip, and a write fired in that window fails inside the host's own sheet.
 */
let hostChains: Promise<number[]> | null = null;
function chainsOnce(): Promise<number[]> {
  hostChains ??= readHostChains();
  return hostChains;
}

/** Give up on the silent handshake rather than prompting forever. */
const MAX_SIGN_IN_ATTEMPTS = 3;

function MiniAppSidecar({
  privyReady,
  privyAuthenticated,
  onSnapshot,
}: MiniAppRuntimeProps) {
  const { initLoginToMiniApp, loginToMiniApp } = useLoginToMiniApp();
  const { connectAsync, connectors } = useConnect();
  const { address, isConnected } = useAccount();
  const { sendTransactionAsync } = useSendTransaction();
  const { signMessageAsync } = useSignMessage();
  const { signTypedDataAsync } = useSignTypedData();

  // Privy and wagmi both hand back new function identities on most renders.
  // Reading them through a ref is what lets the port below be built exactly
  // once: the adapter holds it for the session, so it must not churn.
  const live = useRef({
    privyAuthenticated,
    isConnected,
    address,
    connectors,
    connectAsync,
    initLoginToMiniApp,
    loginToMiniApp,
    sendTransactionAsync,
    signMessageAsync,
    signTypedDataAsync,
  });
  live.current = {
    privyAuthenticated,
    isConnected,
    address,
    connectors,
    connectAsync,
    initLoginToMiniApp,
    loginToMiniApp,
    sendTransactionAsync,
    signMessageAsync,
    signTypedDataAsync,
  };

  /**
   * The handshake, as one function, so the automatic attempt below and the
   * adapter's `login()` cannot diverge into two different sign-ins.
   *
   * An already signed-in player resolves immediately: a mini app that
   * re-prompted on every navigation would be unusable.
   */
  const signIn = useCallback(async () => {
    if (live.current.privyAuthenticated) return;
    const { nonce } = await live.current.initLoginToMiniApp();
    const result = await hostSignIn(nonce);
    await live.current.loginToMiniApp({
      message: result.message,
      signature: result.signature,
    });
  }, []);

  /**
   * Connect the host wallet. There is no wallet-selection UI in a mini app.
   * Picking by id rather than by index stops a future second connector taking
   * over silently.
   */
  const connect = useCallback(async () => {
    if (live.current.isConnected) return;
    const connector =
      live.current.connectors.find((candidate) =>
        candidate.id.toLowerCase().includes("farcaster"),
      ) ?? live.current.connectors[0];
    if (!connector) throw new Error("No mini app wallet connector available.");
    await live.current.connectAsync({ connector });
  }, []);

  const port = useMemo<MiniAppPort>(
    () => ({
      signIn,
      connect,
      getHostChains: () => chainsOnce(),
      getHostWalletAddress: () => live.current.address ?? null,
      signMessage: async (message, account) => {
        await connect();
        if (live.current.address?.toLowerCase() !== account.toLowerCase()) {
          throw new Error(
            "The active wallet changed. Try again with the original wallet.",
          );
        }
        return live.current.signMessageAsync({ message, account });
      },
      signTypedData: async (typedData, account) => {
        await connect();
        if (live.current.address?.toLowerCase() !== account.toLowerCase()) {
          throw new Error(
            "The active wallet changed. Try again with the original wallet.",
          );
        }
        // wagmi adds `EIP712Domain` to the types itself.
        return live.current.signTypedDataAsync({
          account,
          domain: typedData.domain,
          types: typedData.types,
          primaryType: typedData.primaryType,
          message: typedData.message,
        } as Parameters<typeof live.current.signTypedDataAsync>[0]);
      },
      sendTransaction: async (tx) => {
        await connect();
        if (
          tx.account !== undefined &&
          live.current.address?.toLowerCase() !== tx.account.toLowerCase()
        ) {
          throw new Error(
            "The active wallet changed. Try again with the original wallet.",
          );
        }
        return live.current.sendTransactionAsync({
          to: tx.to,
          ...(tx.data !== undefined ? { data: tx.data } : {}),
          ...(tx.value !== undefined ? { value: tx.value } : {}),
          // Sign from the address the calldata was built for. Vouchers are
          // caller-bound, so letting the host pick its active account produces
          // a revert the player has already paid gas for.
          ...(tx.account !== undefined ? { account: tx.account } : {}),
          chainId: tx.chainId,
        });
      },
    }),
    [signIn, connect],
  );

  // Publish the port first: the adapter may already hold the unavailable
  // placeholder and be waiting for a real wallet.
  useEffect(() => {
    publishMiniAppPort(port);
    return () => publishMiniAppPort(null);
  }, [port]);

  // 1. Dismiss the splash screen. The latch lives in ./miniapp so `main.tsx`
  // can fire it on a build with no Privy, where this component never mounts.
  // Calling it again here keeps the guarantee local to the mini app path, and
  // it is idempotent.
  useEffect(() => {
    dismissMiniAppSplash();
  }, []);

  // 2. Safe areas. `env(safe-area-inset-*)` is 0 inside the host's iframe
  // however much chrome is really there, so the numbers come from the host and
  // are published as the same CSS variables index.css defines.
  useEffect(() => {
    let cancelled = false;
    void readSafeAreaInsets().then((insets) => {
      if (!cancelled) applySafeAreaInsets(insets);
    });
    document.documentElement.dataset.miniapp = "true";
    return () => {
      cancelled = true;
    };
  }, []);

  // 3. Warm the chain gate. Nothing awaits it here — the point is that the
  // round trip is already in flight by the time a CTA is tapped.
  useEffect(() => {
    void chainsOnce();
  }, []);

  // 4. Silent sign-in. A one-shot side effect fired by a readiness transition,
  // not a data fetch: nothing renders from its result, so it does not breach
  // invariant 4. Attempts are bounded with linear backoff, because a host that
  // keeps refusing must not be asked forever.
  const signInState = useRef({ attempts: 0, inFlight: false });
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!privyReady || privyAuthenticated) return;
    const state = signInState.current;
    // `inFlight` keeps StrictMode's double-effect from running two sign-in
    // flows at once, which would prompt the host twice.
    if (state.inFlight || state.attempts >= MAX_SIGN_IN_ATTEMPTS) return;

    /**
     * The retry chain lives inside this closure rather than in React state:
     * re-running the effect to retry is cancelled by StrictMode's own remount,
     * and a sign-in that never retries looks like one that never ran.
     */
    const attempt = () => {
      if (live.current.privyAuthenticated) return;
      state.inFlight = true;
      state.attempts += 1;
      void signIn()
        .catch((error: unknown) => {
          console.warn(
            `[miniapp] silent sign-in failed (${state.attempts}/${MAX_SIGN_IN_ATTEMPTS})`,
            error,
          );
          if (state.attempts >= MAX_SIGN_IN_ATTEMPTS) return;
          retryTimer.current = setTimeout(attempt, state.attempts * 2_000);
        })
        .finally(() => {
          state.inFlight = false;
        });
    };
    attempt();
  }, [privyReady, privyAuthenticated, signIn]);

  // Only a real unmount stops the retries. See the note above for why the
  // effect's own cleanup must not.
  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
    },
    [],
  );

  // 5. Auto-connect the wallet once there is an identity. Under the host
  // signer it signs; under the embedded signer it funds the League.fun wallet
  // and claims its own prizes. Failure is not fatal: the send path connects
  // on demand.
  const connectAttempted = useRef(false);
  useEffect(() => {
    if (!privyAuthenticated || isConnected || connectAttempted.current) return;
    connectAttempted.current = true;
    void connect().catch((error: unknown) => {
      connectAttempted.current = false;
      console.warn("[miniapp] host wallet did not connect", error);
    });
  }, [privyAuthenticated, isConnected, connect]);

  // 6. External links. `window.open` and new tabs are unreliable inside a mini
  // app WebView, so the host has to do the opening. Capture phase, so it runs
  // before the browser's default navigation. Non-http(s) schemes (mailto:,
  // tel:) and already-handled clicks are left alone.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[target="_blank"]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      let url: URL;
      try {
        url = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      event.preventDefault();
      hostOpenUrl(url.toString()).catch((error: unknown) => {
        // A failed link click is not worth an unhandled global error.
        console.error("[miniapp] openUrl failed", error);
      });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  useEffect(() => {
    onSnapshot({ walletAddress: address ?? null });
  }, [address, onSnapshot]);

  return null;
}
