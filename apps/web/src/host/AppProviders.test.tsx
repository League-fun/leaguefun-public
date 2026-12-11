import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { type ComponentType, type ReactNode, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "./AuthProvider";
import type { MiniAppRuntimeProps } from "./MiniAppRuntime";
import type { PrivySnapshot } from "./PrivyRuntime";

/**
 * The two cold starts that reach a session without a click.
 *
 * The OAuth return leg is the one with a session to reach and no session yet
 * to hint at it. `AppProviders` decides whether to spend 630KB on the wallet
 * SDK from a localStorage hint. An X sign-in leaves the page, and the visitor
 * is signed OUT when it does, so the hint reads "signed out" on the way back —
 * while the URL carries an authorization code only the SDK knows how to
 * redeem. Loading it here is what turns the redirect into a session; skipping
 * it leaves the player on a page still offering "Sign in".
 *
 * The mini app leg is the other: the host already knows the player, so the
 * runtime signs in for them. It only can if its chunk reaches the tree.
 */

const loadPrivyRuntime = vi.fn();
const prefetchPrivyRuntime = vi.fn();
const maybeInMiniApp = vi.fn();
const detectMiniApp = vi.fn();
const loadMiniAppRuntime = vi.fn();

vi.mock("./authRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./authRuntime")>()),
  loadPrivyRuntime,
  prefetchPrivyRuntime,
}));

vi.mock("./miniapp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./miniapp")>()),
  maybeInMiniApp,
  detectMiniApp,
  loadMiniAppRuntime,
}));

vi.mock("../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../env")>()),
  authConfigured: true,
}));

const OAUTH_RETURN =
  "?privy_oauth_code=abc&privy_oauth_state=xyz&privy_oauth_provider=twitter";

function visit(search: string, path = "/leagues") {
  window.history.replaceState(null, "", `${path}${search}`);
}

/** `AuthProvider` bridges the access token into the query cache. */
function withQueryClient(children: ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  // What Privy writes the moment a signed-out visitor opens its modal, and
  // therefore the state every OAuth redirect comes back to.
  window.localStorage.setItem("leaguefun.session.v1", "");
  loadPrivyRuntime.mockReturnValue(new Promise(() => {}));
  // A normal browser tab, which is what every test but the mini app one is.
  maybeInMiniApp.mockReturnValue(false);
  detectMiniApp.mockResolvedValue(false);
  loadMiniAppRuntime.mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("AppProviders loads the wallet SDK on an OAuth return", () => {
  it("loads it on the root callback used by Privy", async () => {
    visit(OAUTH_RETURN, "/");
    const { AppProviders } = await import("./AppProviders");

    render(withQueryClient(<AppProviders>ready</AppProviders>));

    await waitFor(() => expect(loadPrivyRuntime).toHaveBeenCalled());
  });

  it("loads it even though the hint says signed out", async () => {
    visit(OAUTH_RETURN);
    const { AppProviders } = await import("./AppProviders");

    render(withQueryClient(<AppProviders>ready</AppProviders>));

    await waitFor(() => expect(loadPrivyRuntime).toHaveBeenCalled());
  });

  it("leaves it unloaded on the same page without the redirect", async () => {
    visit("");
    const { AppProviders } = await import("./AppProviders");

    render(withQueryClient(<AppProviders>ready</AppProviders>));

    // The public dashboard: an anonymous visitor must still pay nothing.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loadPrivyRuntime).not.toHaveBeenCalled();
  });

  it("ignores a partial redirect the SDK would ignore too", async () => {
    visit("?privy_oauth_code=abc");
    const { AppProviders } = await import("./AppProviders");

    render(withQueryClient(<AppProviders>ready</AppProviders>));

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loadPrivyRuntime).not.toHaveBeenCalled();
  });
});

describe("AppProviders mounts the mini app runtime", () => {
  /**
   * The chunk lands after React commits the detection result. That is the
   * order a browser produces: a dynamic import is a network fetch, and React's
   * scheduler runs long before one returns.
   *
   * The detection and the fetch must therefore not share one effect keyed on
   * the state the detection sets. Such an effect discards its own work:
   * `setMiniApp(true)` re-runs it, React fires the previous run's cleanup, and
   * the `cancelled` flag that cleanup raises throws the component away when
   * the import resolves. `MiniAppRuntime` then never mounts, nothing publishes
   * the wallet port, and `UNAVAILABLE_PORT` answers for the session — its
   * `signIn` resolves without doing anything, so the header keeps offering
   * "Sign in" inside a host that already knows the player.
   */
  it("still mounts it when the chunk lands after detection commits", async () => {
    let landChunk = () => {};
    maybeInMiniApp.mockReturnValue(true);
    detectMiniApp.mockResolvedValue(true);
    loadMiniAppRuntime.mockReturnValue(
      new Promise<ComponentType<MiniAppRuntimeProps>>((resolve) => {
        landChunk = () =>
          resolve(() => <span data-testid="miniapp-runtime-mounted" />);
      }),
    );
    // The Privy runtime is where the mini app runtime mounts, so the stand-in
    // has to render the component it is handed.
    loadPrivyRuntime.mockResolvedValue(
      ({ MiniApp }: { MiniApp?: ComponentType<MiniAppRuntimeProps> | null }) =>
        MiniApp ? (
          <MiniApp
            privyReady
            privyAuthenticated={false}
            onSnapshot={() => {}}
          />
        ) : null,
    );
    const { AppProviders } = await import("./AppProviders");

    const screen = render(withQueryClient(<AppProviders>ready</AppProviders>));
    // Let detection resolve and React commit the state change it causes,
    // BEFORE the chunk lands. That ordering is the whole test.
    await act(async () => {
      await Promise.resolve();
    });
    // Pins that ordering. Without it a run where the flush above did nothing
    // would land the chunk before any effect had asked for it, which the old
    // code also survives — so the test would pass on the bug.
    expect(loadMiniAppRuntime).toHaveBeenCalled();

    await act(async () => {
      landChunk();
    });

    expect(screen.queryByTestId("miniapp-runtime-mounted")).not.toBeNull();
  });
});

describe("linked external claim candidates", () => {
  it.each([
    ["web", false, "1:deposit", "SolanaWallet"],
    ["farcaster", true, "1:none", "SolanaWallet"],
  ] as const)(
    "shows linked external wallets and the Solana wallet on the %s host, and the deposit modal only on the web",
    async (kind, miniApp, expectedCount, expectedSolana) => {
      visit(OAUTH_RETURN);
      maybeInMiniApp.mockReturnValue(miniApp);
      detectMiniApp.mockResolvedValue(miniApp);
      const snapshot: PrivySnapshot = {
        ready: true,
        authenticated: true,
        did: "did:privy:test",
        email: null,
        walletAddress: null,
        embeddedWallets: [],
        solanaWalletAddress: "SolanaWallet",
        linkedSolanaWallets: [],
        linkedExternalWallets: [
          {
            address: "0x0000000000000000000000000000000000000001",
            connected: true,
          },
        ],
        hostWallet: false,
        evmWalletSetup: "creating",
        solanaWalletSetup: "creating",
        retrySolanaWalletSetup: null,
        adapter: { kind } as PrivySnapshot["adapter"],
        farcaster: {
          linked: false,
          username: null,
          fid: null,
          link: () => {},
          error: null,
        },
        x: {
          linked: false,
          handle: null,
          link: () => {},
          linkInNewTab: () => {},
          error: null,
        },
        discord: { linked: false, username: null, link: () => {}, error: null },
        depositFunds: () => Promise.resolve("completed"),
        retryWalletSetup: null,
      };
      loadPrivyRuntime.mockResolvedValue(
        ({ onSnapshot }: { onSnapshot: (value: PrivySnapshot) => void }) => {
          useEffect(() => onSnapshot(snapshot), [onSnapshot]);
          return null;
        },
      );
      const { AppProviders } = await import("./AppProviders");
      function ClaimCandidates() {
        const { linkedExternalWallets, depositFunds, solanaWalletAddress } =
          useAuth();
        return (
          <>
            <span data-testid="candidate-count">
              {`${linkedExternalWallets.length}:${depositFunds ? "deposit" : "none"}`}
            </span>
            <span data-testid="solana-wallet">
              {solanaWalletAddress ?? "none"}
            </span>
          </>
        );
      }

      const screen = render(
        withQueryClient(
          <AppProviders>
            <ClaimCandidates />
          </AppProviders>,
        ),
      );
      await waitFor(() =>
        expect(screen.getByTestId("candidate-count").textContent).toBe(
          expectedCount,
        ),
      );
      expect(screen.getByTestId("solana-wallet").textContent).toBe(
        expectedSolana,
      );
    },
  );
});
