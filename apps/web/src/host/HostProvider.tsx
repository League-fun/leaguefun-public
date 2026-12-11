import { type HostAdapter, StubHostAdapter } from "@leaguefun/core";
import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";
import { env } from "../env";
import { currentDevAccount, subscribeDevSession } from "./devSession";
import { LocalHostAdapter } from "./LocalHostAdapter";

/**
 * The seam every consumer asks for a host adapter through.
 *
 * This file imports nothing from a wallet SDK. Every page reaches `useHost()`
 * through `./AuthProvider`, so a Privy import in either module graph puts the
 * 2.2MB chunk back on the entry. Privy lives in `./PrivyRuntime`, behind a
 * dynamic import — see `./authRuntime`.
 *
 * The adapter comes from `@leaguefun/core` and holds all the policy; whoever
 * builds it hands it in here, so a new surface is a sibling runtime rather
 * than an edit at every call site.
 */

const HostContext = createContext<HostAdapter | null>(null);

/** Publishes whichever adapter the provider layer currently has. */
export function HostAdapterProvider({
  adapter,
  children,
}: {
  adapter: HostAdapter;
  children: ReactNode;
}) {
  return (
    <HostContext.Provider value={adapter}>{children}</HostContext.Provider>
  );
}

/**
 * Host for the no-Privy case (`VITE_PRIVY_APP_ID` unset). A `StubHostAdapter`
 * that reports "no wallet" keeps every read-only page working; anything that
 * would sign fails with a clear `unavailable` rather than a crash.
 */
export function UnconfiguredHostProvider({
  children,
}: {
  children: ReactNode;
}) {
  // The local anvil session, when a dev stack wrote one and a developer picked
  // an account. In a production build `currentDevAccount()` is always null,
  // because the whole module sits behind `import.meta.env.DEV`, so this
  // collapses to the StubHostAdapter with no branch left in the output.
  const account = useSyncExternalStore(
    subscribeDevSession,
    currentDevAccount,
    () => null,
  );
  const adapter = useMemo(
    () =>
      account
        ? new LocalHostAdapter(account)
        : new StubHostAdapter({ chainId: env.chain.id }),
    [account],
  );
  return (
    <HostContext.Provider value={adapter}>{children}</HostContext.Provider>
  );
}

export function useHost(): HostAdapter {
  const adapter = useContext(HostContext);
  if (!adapter) {
    throw new Error("useHost must be used inside a <HostProvider>");
  }
  return adapter;
}
