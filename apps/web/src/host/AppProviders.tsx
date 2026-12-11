import type { HostKind } from "@leaguefun/core";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { authConfigured, env } from "../env";
import {
  AuthProvider,
  type AuthState,
  type SignInOptions,
  UnconfiguredAuthProvider,
} from "./AuthProvider";
import {
  abandonHostAdapter,
  isOAuthRedirectReturn,
  loadPrivyRuntime,
  type PrivyRuntimeComponent,
  prefetchPrivyRuntime,
  readSessionHint,
} from "./authRuntime";
import { DeferredHostAdapter } from "./DeferredHostAdapter";
import { HostAdapterProvider, UnconfiguredHostProvider } from "./HostProvider";
import {
  detectMiniApp,
  loadMiniAppRuntime,
  type MiniAppRuntimeComponent,
  maybeInMiniApp,
} from "./miniapp";
import {
  clearOAuthReturnPath,
  rememberOAuthReturnPath,
} from "./oauthReturnPath";
import type { PrivySnapshot } from "./PrivyRuntime";
import { SdkLoadNotice } from "./SdkLoadNotice";
import { signOut } from "./signOut";

/**
 * The provider stack, branched once on whether auth is configured. The branch
 * is a component boundary, not an `if` inside a hook: the two subtrees have
 * different providers, and a conditional hook breaks the rules of hooks.
 */
export function AppProviders({ children }: { children: ReactNode }) {
  if (!authConfigured) {
    return (
      <UnconfiguredHostProvider>
        <UnconfiguredAuthProvider>{children}</UnconfiguredAuthProvider>
      </UnconfiguredHostProvider>
    );
  }
  return <LazyAuthProviders>{children}</LazyAuthProviders>;
}

/**
 * `idle`    — no SDK, no intention of loading one. The dashboard is public;
 *             an anonymous visitor stays in this state forever.
 * `loading` — the chunk is in flight (a sign-in click, or a session to
 *             restore).
 * `active`  — the chunk landed and the Privy runtime is mounted. Still not
 *             `ready` until Privy itself says so.
 * `failed`  — the import rejected. Offline, or the deploy that produced this
 *             filename has been replaced. Retryable.
 */
type LoadPhase = "idle" | "loading" | "active" | "failed";

/**
 * How long a restore may take before the app stops waiting on it. Unbounded, a
 * stalled chunk leaves `RequireAuth` spinning forever on a page the user can
 * never reach. At the deadline the auth state resolves to signed out and a
 * notice offers a retry.
 */
const LOAD_DEADLINE_MS = 15_000;

/**
 * What counts as sign-in intent, for warming the wallet SDK chunk on hover.
 *
 * `[data-signin-intent]` is how a sign-in control that is NOT an anchor opts
 * in: `SignInCta` opens Privy's modal in place, so it renders a button and no
 * href selector can see it.
 */
const SIGN_IN_INTENT =
  'a[href="/login"], a[href="/profile"], [data-signin-intent]';

function LazyAuthProviders({ children }: { children: ReactNode }) {
  // One synchronous localStorage read, before the first render, is the whole
  // cost of deciding whether this visitor needs the wallet SDK at all.
  const [hint] = useState(readSessionHint);
  /**
   * Mini app detection, resolved before the Privy runtime mounts.
   *
   * `null` means still asking, and only a page that could be inside a host
   * ever waits: `maybeInMiniApp()` is a synchronous iframe check, so a normal
   * tab starts at `false` and never loads a byte of the Farcaster SDK.
   *
   * It must settle first because it decides which adapter gets built, and an
   * adapter that changed identity mid-session would rebuild the join flow
   * underneath a player part-way through paying an entry fee.
   */
  const [miniApp, setMiniApp] = useState<boolean | null>(() =>
    maybeInMiniApp() ? null : false,
  );
  const [MiniApp, setMiniAppRuntime] = useState<MiniAppRuntimeComponent | null>(
    null,
  );
  /**
   * An OAuth sign-in returns to a page that has no session yet, so the hint
   * says signed out and no click is coming: the SDK must load anyway, because
   * it is the only thing that reads the authorization code out of the URL.
   */
  const [oauthReturn] = useState(isOAuthRedirectReturn);
  // A mini app player is already signed in with the host, so there is nothing
  // to click and the SDK must load without waiting for an intent signal.
  const [phase, setPhase] = useState<LoadPhase>(
    hint || miniApp !== false || oauthReturn ? "loading" : "idle",
  );
  const [Runtime, setRuntime] = useState<PrivyRuntimeComponent | null>(null);
  const [snapshot, setSnapshot] = useState<PrivySnapshot | null>(null);
  const [stalled, setStalled] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const wake = useCallback(() => {
    setPhase((current) => (current === "idle" ? "loading" : current));
  }, []);

  const retry = useCallback(() => {
    setStalled(false);
    setPhase("loading");
    setAttempt((n) => n + 1);
  }, []);

  // Fetch the chunk in an effect, so it runs after the first paint and even a
  // returning signed-in user gets the dashboard drawn before a byte of wallet
  // SDK is requested.
  useEffect(() => {
    if (phase !== "loading") return;
    let cancelled = false;
    loadPrivyRuntime()
      .then((component) => {
        if (cancelled) return;
        // A component is a function, and a bare function passed to a state
        // setter is treated as an updater. The wrapper is required.
        setRuntime(() => component);
        setPhase("active");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn("[auth] the wallet SDK chunk failed to load", error);
        // Release anything awaiting the real adapter rather than leaving it to
        // hang until its own timeout.
        abandonHostAdapter();
        setPhase("failed");
      });
    return () => {
      cancelled = true;
    };
    // `attempt` is not a dependency on purpose: a retry always moves the phase
    // back to "loading" from somewhere else, which is what re-runs this.
  }, [phase]);

  /**
   * Ask the host whether this really is a mini app.
   *
   * It runs in parallel with the Privy chunk and is skipped for a page that is
   * not embedded. A rejected detection resolves `false` inside
   * `detectMiniApp`, so the app falls back to the web surface rather than
   * hanging on a host that is not there.
   */
  useEffect(() => {
    if (miniApp !== null) return;
    let cancelled = false;
    void detectMiniApp().then((inHost) => {
      if (!cancelled) setMiniApp(inHost);
    });
    return () => {
      cancelled = true;
    };
  }, [miniApp]);

  /**
   * Fetch the mini app runtime, in an effect of its own.
   *
   * It must not share the effect above, because that one sets its own
   * dependency. `setMiniApp(true)` re-runs it, and React fires the previous
   * run's cleanup first, so a `cancelled` flag raised there discards the chunk
   * the same run asked for — the import still resolves, and its component is
   * thrown away on arrival. Nothing then publishes the wallet port, so
   * `UNAVAILABLE_PORT` stands in for the session: silent sign-in becomes a
   * no-op, the header keeps offering "Sign in", and the read-only banner
   * appears in a client whose wallet is fine. The failure is silent, because
   * discarding a component that loaded correctly logs nothing.
   */
  useEffect(() => {
    if (miniApp !== true) return;
    let cancelled = false;
    loadMiniAppRuntime()
      .then((component) => {
        if (!cancelled) setMiniAppRuntime(() => component);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // The adapter's placeholder port refuses to sign, so the surface
        // degrades to read-only rather than breaking.
        console.warn("[miniapp] the runtime chunk failed to load", error);
      });
    return () => {
      cancelled = true;
    };
  }, [miniApp]);

  // The deadline. Armed while waiting on the SDK and disarmed the moment it
  // settles, so a slow but successful load never trips it. `stalled` is a
  // dependency so that clearing it, which is all "try again" can do while a
  // request is in flight, re-arms the clock rather than returning the app to
  // an unbounded wait.
  const settled = snapshot?.ready === true;
  const loginStarted = useRef(false);
  useEffect(() => {
    // Email and wallet login can finish in the modal without an OAuth page
    // load. Their saved destination must not remain for a later, unrelated
    // redirect. X linking never sets loginStarted, so its destination survives.
    if (!oauthReturn && loginStarted.current && snapshot?.authenticated) {
      loginStarted.current = false;
      clearOAuthReturnPath();
    }
  }, [oauthReturn, snapshot?.authenticated]);
  useEffect(() => {
    if (settled || stalled || phase === "idle" || phase === "failed") return;
    const timer = window.setTimeout(() => setStalled(true), LOAD_DEADLINE_MS);
    return () => window.clearTimeout(timer);
  }, [settled, stalled, phase]);

  // Prefetch on intent. A delegated listener rather than props on the sign-in
  // controls, so staying correct needs no edit in every page that owns one.
  // Registered when the browser is idle and removed after the first hit, so
  // nothing here runs on first paint.
  const idlePhase = phase === "idle";
  useEffect(() => {
    if (!idlePhase) return;
    let detach = () => {};
    const onIntent = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!target.closest(SIGN_IN_INTENT)) return;
      prefetchPrivyRuntime();
      detach();
    };
    const schedule =
      window.requestIdleCallback ??
      ((run: () => void) => window.setTimeout(run, 1_000));
    const scheduled = schedule(() => {
      // Landing straight on the sign-in page is intent all by itself.
      if (window.location.pathname === "/login") prefetchPrivyRuntime();
      window.addEventListener("pointerover", onIntent, { passive: true });
      window.addEventListener("focusin", onIntent, { passive: true });
      detach = () => {
        window.removeEventListener("pointerover", onIntent);
        window.removeEventListener("focusin", onIntent);
      };
    });
    return () => {
      (window.cancelIdleCallback ?? window.clearTimeout)(scheduled as number);
      detach();
    };
  }, [idlePhase]);

  // The adapter handed out while Privy is absent. Its identity must be stable,
  // because `useJoinFlow` rebuilds the join flow whenever the host changes, so
  // the live phase is read through refs rather than captured.
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const deferredHost = useMemo(
    () =>
      new DeferredHostAdapter({
        wake,
        pending: () =>
          phaseRef.current === "loading" || phaseRef.current === "active",
        chainId: env.chain.id,
      }),
    [wake],
  );

  const host = snapshot?.ready ? snapshot.adapter : deferredHost;

  const login = useCallback(
    async (options?: SignInOptions) => {
      try {
        loginStarted.current = true;
        // LoginPage stores its route-state destination first; elsewhere the
        // current page is the return target, including in-place sign-in CTAs.
        if (window.location.pathname !== "/login") {
          const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
          rememberOAuthReturnPath(options?.returnTo ?? here, here);
        }
        await host.login();
      } catch (error) {
        // The notice already shows the failure. A rejected promise from an
        // onClick would only add an unhandled rejection to it.
        console.warn("[auth] sign-in could not start", error);
      }
    },
    [host],
  );

  // Read through a ref, not a `logout` dependency, so a DID change never
  // forces every `logout` consumer to re-render for an identity it is not
  // rendering. It must mirror `state.did`'s three branches below, because this
  // is the same account logout is about to sign out of.
  const currentDid = snapshot?.ready
    ? snapshot.authenticated
      ? snapshot.did
      : null
    : (hint?.did ?? null);
  const didRef = useRef(currentDid);
  didRef.current = currentDid;

  const logout = useCallback(() => signOut(didRef.current, host), [host]);

  const resolved = settled || phase === "idle" || phase === "failed" || stalled;

  const state = useMemo<AuthState>(() => {
    if (snapshot?.ready) {
      return { ...sessionFields(snapshot, host.kind), login, logout, host };
    }
    if (resolved) {
      // No session to restore, or the restore failed. Either way the honest
      // answer is signed out, never a spinner with no end.
      return {
        ready: true,
        did: null,
        isAuthenticated: false,
        email: null,
        walletAddress: null,
        embeddedWallets: [],
        linkedExternalWallets: [],
        login,
        logout,
        host,
        // Nothing to link until Privy has an account to link it to.
        farcaster: null,
        x: null,
        discord: null,
      };
    }
    // Restoring. `ready: false` means do not act on this yet. The identity
    // comes from the hint, so the header does not flash "Sign in" at a signed-
    // in user.
    return {
      ready: false,
      did: hint?.did ?? null,
      isAuthenticated: hint !== null,
      // A session attribute not known yet, like the wallet below: the restore
      // hint carries the DID and nothing else.
      email: null,
      walletAddress: null,
      embeddedWallets: [],
      linkedExternalWallets: [],
      login,
      logout,
      host,
      farcaster: null,
      x: null,
      discord: null,
    };
  }, [snapshot, resolved, hint, login, logout, host]);

  return (
    <HostAdapterProvider adapter={host}>
      <AuthProvider state={state}>
        {/* A sibling, not a wrapper: `children` must not remount when the
            chunk lands mid-session. */}
        {Runtime && miniApp !== null ? (
          <Runtime
            appId={env.privyAppId}
            miniApp={miniApp}
            MiniApp={MiniApp}
            onSnapshot={setSnapshot}
          />
        ) : null}
        {phase === "failed" || (stalled && !settled) ? (
          <SdkLoadNotice
            failed={phase === "failed"}
            attempts={attempt}
            onRetry={retry}
          />
        ) : null}
        {children}
      </AuthProvider>
    </HostAdapterProvider>
  );
}

/**
 * The session half of a settled Privy snapshot. Signed out, every session
 * attribute is empty.
 */
function sessionFields(
  snapshot: PrivySnapshot,
  hostKind: HostKind,
): Omit<AuthState, "login" | "logout" | "host"> {
  const on = snapshot.authenticated;
  return {
    ready: true,
    did: on ? snapshot.did : null,
    isAuthenticated: on && Boolean(snapshot.did),
    email: on ? snapshot.email : null,
    walletAddress: on ? snapshot.walletAddress : null,
    embeddedWallets: on ? snapshot.embeddedWallets : [],
    // In the mini app `PrivyRuntime` lists only the Farcaster wallet as
    // connected, so it is safe to pass through.
    linkedExternalWallets: on ? snapshot.linkedExternalWallets : [],
    linkedSolanaWallets: on ? snapshot.linkedSolanaWallets : [],
    solanaWalletAddress: on ? snapshot.solanaWalletAddress : null,
    hostWallet: on && snapshot.hostWallet,
    evmWalletSetup: on ? snapshot.evmWalletSetup : "creating",
    solanaWalletSetup: on ? snapshot.solanaWalletSetup : "creating",
    farcaster: snapshot.farcaster,
    x: snapshot.x,
    discord: snapshot.discord,
    depositFunds: on && hostKind === "web" ? snapshot.depositFunds : null,
    retryWalletSetup: on ? snapshot.retryWalletSetup : null,
    retrySolanaWalletSetup: on ? snapshot.retrySolanaWalletSetup : null,
  };
}
