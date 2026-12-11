import type {
  BridgeOutcome,
  BridgeRequest,
  EmbeddedWalletRef,
  HostAdapter,
  LinkedExternalWalletRef,
  LinkedSolanaWalletRef,
  WalletSetup,
} from "@leaguefun/core";
import {
  buildRegisterRequest,
  classifyRegistration,
  planAfterBadCode,
  planXHandleSync,
  queryKeys,
  REGISTRATION_RETRY_DELAYS_MS,
  registrationGate,
  selfQuery,
  shouldClearCode,
  shouldRetryAfterBadCode,
} from "@leaguefun/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { env } from "../env";
import { apiClient, setAuthTokenSource } from "../lib/api";
import { inviteStore } from "../lib/inviteStore";
import { registrationStatus } from "../lib/registrationStatus";
import { clearApiCache } from "../lib/swApiCache";
import { devDid, devSolanaAddress } from "./devLogin";
import {
  currentDevAccount,
  devBroughtAccount,
  ensureDevBackendState,
  subscribeDevSession,
} from "./devSession";
import { useHost } from "./HostProvider";
import { signOut } from "./signOut";

/**
 * The app's answer to "who is this?": a Privy DID (invariant 1). The wallet
 * address is exposed separately and labeled a session attribute, because it
 * may be null while the SDK hydrates and differs per surface for one account.
 *
 * No `useEffect` fetches a session here. A session is derived from the host
 * adapter's flags, not polled as server state.
 *
 * This file imports no wallet SDK. It is on the import path of every page that
 * calls `useAuth()`, so a static Privy import here puts the 2.2MB chunk back
 * in the entry graph. See `./authRuntime`.
 */

/**
 * The Farcaster pre-link, as the app sees it. Declared here rather than next
 * to Privy's hook because this is the shape every consumer reads;
 * `PrivyRuntime` fills it in and is the only file that may hold
 * `useLinkAccount`.
 */
export interface FarcasterLink {
  linked: boolean;
  username: string | null;
  fid: number | null;
  /** Opens Privy's link modal. Fire-and-forget: failures land in `error`. */
  link: () => void;
  error: string | null;
}

/**
 * The X (Twitter) link, as the app sees it. Twin of `FarcasterLink`, declared
 * here for the same reason.
 *
 * `handle` carries no "@": one canonical form everywhere, and core's
 * `displayIdentity` adds the sigil at render time.
 */
export interface XLink {
  linked: boolean;
  handle: string | null;
  /**
   * Starts the OAuth link, in a browser when this is a mini app.
   * Fire-and-forget: failures land in `error`.
   */
  link: () => void;
  /**
   * Links in a second tab, so this page and its unsaved state survive the
   * OAuth redirect. Falls back to `link` when the browser blocks the tab. A
   * mini app has no second tab, so there it is the same as `link`.
   */
  linkInNewTab: () => void;
  error: string | null;
}

/**
 * The Discord link, as the app sees it. Twin of `XLink`, declared here for the
 * same reason. `username` is a label; the DID is still the identity.
 */
export interface DiscordLink {
  linked: boolean;
  username: string | null;
  /** The same as `XLink.link`. */
  link: () => void;
  error: string | null;
}

/**
 * Opens Privy's deposit modal and resolves when it closes with a result. It
 * rejects with Privy's error code, `USER_EXITED` included.
 */
export type DepositFunds = (request: BridgeRequest) => Promise<BridgeOutcome>;

export interface SignInOptions {
  /**
   * Where an X sign-in's full-page redirect returns on success. The default is
   * the current page. A failed sign-in always returns to the current page.
   */
  returnTo?: string;
}

export interface AuthState {
  /**
   * False until the auth SDK has settled. Route guards must wait for it.
   *
   * While it is false the other fields are the best answer available, not the
   * confirmed one: on a cold load for a returning user they come from the
   * persisted session hint, so the header does not flash "Sign in" at someone
   * who is signed in. A route guard, a redirect or a signature waits.
   */
  ready: boolean;
  /** The identity. Null when signed out. */
  did: string | null;
  isAuthenticated: boolean;
  /**
   * The signed-in email, when the host has one. A session attribute with the
   * same standing as `walletAddress`, never identity: a Farcaster or
   * wallet-only session has none, and one DID can carry a different one per
   * surface. It labels the header's account dropdown; nothing may branch on
   * it.
   */
  email: string | null;
  /** Session attribute, never identity. Null until a wallet is hydrated. */
  walletAddress: `0x${string}` | null;
  /**
   * Every embedded EVM wallet on the DID, in canonical order, active included.
   * Empty until the wallet SDK hydrates and on surfaces that cannot know. A
   * session attribute like `walletAddress`: the multi-wallet money surfaces
   * read the set from here, and everything else keeps reading `walletAddress`.
   */
  embeddedWallets: readonly EmbeddedWalletRef[];
  /** Linked external addresses can retain claims after managed onboarding. */
  linkedExternalWallets: readonly LinkedExternalWalletRef[];
  /**
   * Solana wallets the player brought, such as the Seeker wallet. One can pay
   * a deposit into the League.fun Solana wallet. Absent on surfaces without
   * one.
   */
  linkedSolanaWallets?: readonly LinkedSolanaWalletRef[];
  /**
   * The League.fun Solana wallet at HD index 0, a session attribute like
   * `walletAddress`. Absent on surfaces without one.
   */
  solanaWalletAddress?: string | null;
  /**
   * True when the session wallet is the Farcaster client's (the mini app's
   * host signer), not a League.fun wallet. It names the wallet's row.
   */
  hostWallet?: boolean;
  /** Why the Base wallet has no address yet. Absent means "creating". */
  evmWalletSetup?: WalletSetup;
  /** Why the Solana wallet has no address yet. Absent means "creating". */
  solanaWalletSetup?: WalletSetup;
  login: (options?: SignInOptions) => Promise<void>;
  logout: () => Promise<void>;
  /** The adapter, for flows that need to sign. */
  host: HostAdapter;
  /**
   * The Farcaster account linked to this Privy user, and how to link one.
   * Null until the wallet SDK has settled, and on builds with no auth.
   *
   * Linking on web, before ever opening the mini app, is what makes the mini
   * app's silent sign-in resolve to the player's existing DID. Without it they
   * get a second Privy user and lose their XP and leagues.
   */
  farcaster: FarcasterLink | null;
  /**
   * The X account linked to this Privy user, and how to link one. A player who
   * links X is shown by their handle on the leaderboard instead of their
   * username (see `docs/DECISIONS.md` #61 A3/B3). Privy knows the handle and
   * the backend stores it, so `XHandleBridge` reconciles the two. It is a
   * label; the DID is still the identity.
   */
  x: XLink | null;
  /**
   * The Discord account linked to this Privy user, and how to link one. A
   * player can also arrive with one by signing in with Discord.
   */
  discord: DiscordLink | null;
  /**
   * Privy's deposit modal, when this session can use it: a web session with
   * the Privy SDK loaded. Absent everywhere else. Core's `bridgeAvailable`
   * decides whether the deposit dialog offers it.
   */
  depositFunds?: DepositFunds | null;
  /**
   * Set when the League.fun EVM wallet could not be created. Calling it
   * tries again.
   */
  retryWalletSetup?: (() => void) | null;
  /**
   * Set when the Solana wallet cannot be created yet. While the EVM wallet
   * is missing, this is the EVM retry.
   */
  retrySolanaWalletSetup?: (() => void) | null;
}

const AuthContext = createContext<AuthState | null>(null);

/**
 * Publishes an already-computed auth state. `AppProviders` owns the
 * derivation, because deciding the state while the SDK is loading is its job.
 */
export function AuthProvider({
  state,
  children,
}: {
  state: AuthState;
  children: ReactNode;
}) {
  return (
    <AuthContext.Provider value={state}>
      <AuthTokenBridge did={state.did} host={state.host} />
      <RegistrationBridge ready={state.ready} did={state.did} />
      <XHandleBridge
        ready={state.ready}
        did={state.did}
        isAuthenticated={state.isAuthenticated}
        x={state.x}
      />
      {children}
    </AuthContext.Provider>
  );
}

/**
 * Points the API client's token source at the live host adapter, and drops
 * every user-scoped cache entry when the identity changes.
 *
 * `useEffect` does not breach invariant 4 here: it registers a subscription
 * and reacts to an identity change, fetching nothing.
 */
function AuthTokenBridge({
  did,
  host,
}: {
  did: string | null;
  host: HostAdapter;
}) {
  const queryClient = useQueryClient();
  // `undefined` until the first run, so mount is not read as a change.
  const previousDid = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    setAuthTokenSource(() => host.getAuthToken());
  }, [host]);

  useEffect(() => {
    const previous = previousDid.current;
    previousDid.current = did;
    if (previous === undefined || previous === did) return;

    // Reset, not invalidate, on every change. Invalidating leaves the
    // previous user's data stale but renderable. A late mutation rollback
    // can also write it back after a sign-out, so the next sign-in clears
    // again. Reset rather than remove, so a mounted query drops its data now
    // and refetches as the new account.
    for (const key of [
      queryKeys.users.all(),
      queryKeys.referrals.all(),
      queryKeys.notifications.all(),
    ]) {
      void queryClient.resetQueries({ queryKey: key });
    }
    // A cache an earlier build wrote can still hold credentialed reads.
    void clearApiCache();

    // `joined` on every league is viewer-dependent, so the list is stale on
    // any identity change in either direction.
    void queryClient.invalidateQueries({ queryKey: queryKeys.leagues.all() });
  }, [did, queryClient]);

  return null;
}

/**
 * Creates the backend account for a newly signed-in DID and attributes it to
 * whoever invited them.
 *
 * A Privy sign-in produces an identity, not an account. `POST /auth/register`
 * creates the `users` row, and it is the only moment a referral code can be
 * attached to a signup. A code captured by `/join?ref=CODE` and never sent
 * here leaves the signup unattributed and the referrer unpaid.
 *
 * `useEffect` does not breach invariant 4: this is a one-shot side effect
 * fired by an identity transition, and nothing renders from its result.
 *
 * Guarantees:
 *  - No POST for an account that exists. `registrationGate` reads
 *    `/users/self` first, so a returning player sends nothing.
 *  - One run per DID per page load (`attempted`), so a re-render or a wallet
 *    hydrating cannot re-POST. A `retryable` outcome retries inside that run
 *    on `REGISTRATION_RETRY_DELAYS_MS`, so a player who signs up while the API
 *    restarts still gets an account.
 *  - Only the newest run acts (`latestRun`). After A, B, then A again inside
 *    one retry wait, the first run for A sends nothing more and clears
 *    nothing. A request it already sent still lands, and a repeat gets 409.
 *  - Waits for `ready`. A registration sent mid-hydration carries a null token
 *    and 401s.
 *  - Drops a result only when the identity changed. `cancelled` is not that
 *    test: StrictMode cancels the first effect run and the latch skips the
 *    second, so the one real response arrives "cancelled".
 *  - Only discards the referral code when it is spent or provably dead. A
 *    network blip keeps it, because discarding it costs a referrer a fee.
 */
function RegistrationBridge({
  ready,
  did,
}: {
  ready: boolean;
  did: string | null;
}) {
  const queryClient = useQueryClient();
  const self = useQuery(selfQuery(apiClient, ready && did !== null));
  const gate =
    did === null
      ? "wait"
      : registrationGate(did, {
          settled: self.fetchStatus === "idle" && self.status !== "pending",
          profileDid: self.data?.privy_user_id,
        });
  const attempted = useRef<string | null>(null);
  const latestRun = useRef(0);
  const currentDid = useRef(did);
  currentDid.current = did;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!ready || did === null || gate === "wait") return;
    if (attempted.current === did) return;
    attempted.current = did;
    const run = ++latestRun.current;
    // A run is trying, so a reload would only start what is already running.
    registrationStatus.clear(did);

    if (gate === "skip") {
      // A code cannot attach to an existing account, so a kept one would
      // attribute the next sign-up in this browser.
      inviteStore.clearPendingCode();
      return;
    }

    void (async () => {
      const current = () =>
        mounted.current &&
        currentDid.current === did &&
        latestRun.current === run;

      const register = async (referrerCode: string | null) => {
        const result = await apiClient.register(
          buildRegisterRequest({ referrerCode }),
        );
        return classifyRegistration({
          ok: result.ok,
          status: result.ok ? 200 : result.status,
          error: result.ok ? null : result.error,
        });
      };

      // Every attempt, a retry included, can find the code dead. The account
      // still needs creating, so it registers again, with a code a link
      // stored meanwhile or with none.
      const attempt = async () => {
        let code = inviteStore.readPendingCode();
        let outcome = await register(code);
        let mayReread = true;
        while (code && shouldRetryAfterBadCode(outcome) && current()) {
          const plan = planAfterBadCode({
            sent: code,
            stored: inviteStore.readPendingCode(),
            mayReread,
          });
          if (plan.clearStored) inviteStore.clearPendingCode();
          code = plan.retryWith;
          mayReread = false;
          outcome = await register(code);
        }
        return outcome;
      };

      let outcome = await attempt();

      for (const delay of REGISTRATION_RETRY_DELAYS_MS) {
        if (outcome !== "retryable" || !current()) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (!current()) break;
        outcome = await attempt();
      }

      if (!current()) {
        // The same DID can sign in again in this page load, and must run again.
        if (latestRun.current === run && attempted.current === did) {
          attempted.current = null;
        }
        return;
      }

      // Clear whatever is stored, a code captured mid-request included. Once
      // the account exists nothing sends a code for this player, so a kept
      // code would attribute the next sign-up in this browser.
      if (shouldClearCode(outcome)) inviteStore.clearPendingCode();

      // A new row changes what /users/self answers.
      if (outcome === "registered") {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.users.self(),
        });
      }

      // Out of retries: the next identity change tries again, and the player
      // is told a reload does it now.
      if (outcome === "retryable") {
        attempted.current = null;
        registrationStatus.markFailed(did);
      }
    })();
  }, [ready, did, gate, queryClient]);

  return null;
}

/**
 * Asks the server to reconcile `users.x_handle` with the X account Privy
 * reports for this session.
 *
 * It sends no handle. The server reads the account from Privy itself, so a
 * client cannot spoof one: posting a handle would let any authenticated caller
 * be `@satoshi` on a public leaderboard. This decides only when to ask.
 *
 * It is a reconciliation, not a click handler, because a player can acquire a
 * linked account three ways: the "Add X profile" control, signing in with X
 * (`twitter` is one of Privy's `loginMethods`), or linking on another device.
 * Only the first has a success callback, so writing from there shows a
 * username to somebody who just signed in with X.
 *
 * `planXHandleSync` in core owns the decision. The three guards below decide
 * when it is safe to ask:
 *
 *  - `x === null` means the SDK has not settled, not "nothing linked". Acting
 *    on it clears a good handle on every cold load.
 *  - `profile.data === undefined` would compare against nothing.
 *  - one attempt per (DID, linked, handle) triple, and a failed attempt keeps
 *    its latch. Unlatching on failure turns every 500 into another POST on the
 *    next snapshot, and Privy hands back a new `x` object on most renders, so
 *    that is nearly every render. A transient failure retries on the next
 *    identity or handle change, the same terms `RegistrationBridge` uses.
 *
 * `useEffect` is correct on the same terms as `RegistrationBridge` above.
 */
function XHandleBridge({
  ready,
  did,
  isAuthenticated,
  x,
}: {
  ready: boolean;
  did: string | null;
  isAuthenticated: boolean;
  x: XLink | null;
}) {
  const queryClient = useQueryClient();
  const profile = useQuery(selfQuery(apiClient, isAuthenticated));
  const attempted = useRef<string | null>(null);

  const storedHandle = profile.data?.x_handle ?? null;
  const linked = x?.linked ?? false;
  const privyHandle = x?.handle ?? null;
  const profileLoaded = profile.data !== undefined;

  useEffect(() => {
    if (!ready || did === null || x === null || !profileLoaded) return;

    const plan = planXHandleSync({ linked, privyHandle, storedHandle });
    if (plan.action === "none") return;

    // Keyed on everything the decision depends on, so a later change gets its
    // own attempt while a repeat of the same state does not.
    const key = `${did}:${linked}:${privyHandle ?? "-"}`;
    if (attempted.current === key) return;
    attempted.current = key;

    let cancelled = false;
    void (async () => {
      const result = await apiClient.syncXHandle();
      // Ignore a response that outlived its effect: an unmount, or a newer
      // attempt that already claimed the latch. Without this, a write started
      // for handle A can land after an unlink and put A back.
      if (cancelled || attempted.current !== key) return;
      if (!result.ok) {
        // Deliberately not unlatched. See the guard note above.
        return;
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.users.self() });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    ready,
    did,
    x,
    profileLoaded,
    linked,
    privyHandle,
    storedHandle,
    queryClient,
  ]);

  return null;
}

/**
 * The no-Privy provider, used when `VITE_PRIVY_APP_ID` is unset. It reports
 * `ready: true` and signed out rather than hanging, so every public page
 * renders and the login screen explains what is missing.
 */
export function UnconfiguredAuthProvider({
  children,
}: {
  children: ReactNode;
}) {
  const host = useHost();
  // The local anvil session, when a dev stack wrote one and a developer picked
  // an account. `currentDevAccount()` is always null in a production build,
  // because devLogin's body sits behind `import.meta.env.DEV`, so this
  // collapses to the signed-out state with no branch in the output.
  //
  // Derived rather than hardcoded: a hardcoded `isAuthenticated: false` makes
  // the picker appear to do nothing, because the host adapter swaps underneath
  // while the auth layer goes on reporting signed out.
  const devAccount = useSyncExternalStore(
    subscribeDevSession,
    currentDevAccount,
    () => null,
  );
  // Establish the backend state for whichever account is active, including one
  // restored from a previous page load, which never passes through the picker.
  // A side effect, not a fetch: nothing here feeds render state, so it does not
  // belong in TanStack Query (invariant 4).
  useEffect(() => {
    if (devAccount) void ensureDevBackendState(devAccount);
  }, [devAccount]);

  const currentDevDid = devAccount ? devDid(devAccount) : null;
  const devDidRef = useRef(currentDevDid);
  devDidRef.current = currentDevDid;

  const state = useMemo<AuthState>(() => {
    const brought = devAccount ? devBroughtAccount() : null;
    return {
      ready: true,
      did: devAccount ? devDid(devAccount) : null,
      isAuthenticated: devAccount !== null,
      // The anvil picker signs in with an address, never an email, so the
      // account dropdown falls back to the address line, as a wallet-only
      // session on a real host does.
      email: null,
      walletAddress: devAccount ? devAccount.address : null,
      // One dev wallet per account, index unknowable. Enough for the
      // multi-wallet surfaces to collapse to single-wallet behavior.
      embeddedWallets: devAccount
        ? [
            {
              address: devAccount.address,
              walletIndex: null,
              connected: true,
            },
          ]
        : [],
      linkedExternalWallets: brought
        ? [{ address: brought.address, connected: true }]
        : [],
      // The dev-login file's keypair signs on the local validator. Without
      // one, a stand-in address only shows the wallet.
      solanaWalletAddress: devAccount
        ? (devAccount.solana?.address ??
          devSolanaAddress(devAccount, env.chain.id))
        : null,
      // The picker is the login screen here; there is nothing to open.
      login: () => Promise.resolve(),
      logout: () => signOut(devDidRef.current, host),
      host,
      farcaster: null,
      x: null,
      discord: null,
    };
  }, [host, devAccount]);

  return <AuthProvider state={state}>{children}</AuthProvider>;
}

export function useAuth(): AuthState {
  const state = useContext(AuthContext);
  if (!state) {
    throw new Error("useAuth must be used inside an <AuthProvider>");
  }
  return state;
}
