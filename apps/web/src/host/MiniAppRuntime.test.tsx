import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The mini app runtime, exercised against a mocked host, because no real
 * Farcaster client runs locally. The tests assert what is invisible until it
 * goes wrong in production: `ready()` firing exactly once, sign-in not
 * prompting twice, and the chain gate asked once and shared.
 *
 * `MiniAppRuntime` keeps per-page state at module level (the `ready()` latch,
 * the cached chain list), so every test resets the module registry and imports
 * it afresh. The `vi.mock` factories below do not re-run on reset — they are
 * one instance for the file — so each test reconfigures every mock it uses.
 */

const sdk = {
  probeMiniApp: vi.fn(),
  signalReady: vi.fn(),
  readHostChains: vi.fn(),
  readSafeAreaInsets: vi.fn(),
  hostSignIn: vi.fn(),
  hostOpenUrl: vi.fn(),
};

vi.mock("./miniappSdk", () => ({
  probeMiniApp: (...args: unknown[]) => sdk.probeMiniApp(...args),
  signalReady: (...args: unknown[]) => sdk.signalReady(...args),
  readHostChains: (...args: unknown[]) => sdk.readHostChains(...args),
  readSafeAreaInsets: (...args: unknown[]) => sdk.readSafeAreaInsets(...args),
  hostSignIn: (...args: unknown[]) => sdk.hostSignIn(...args),
  hostOpenUrl: (...args: unknown[]) => sdk.hostOpenUrl(...args),
}));

const privy = {
  initLoginToMiniApp: vi.fn(),
  loginToMiniApp: vi.fn(),
};

vi.mock("@privy-io/react-auth/farcaster", () => ({
  useLoginToMiniApp: () => ({
    initLoginToMiniApp: (...args: unknown[]) =>
      privy.initLoginToMiniApp(...args),
    loginToMiniApp: (...args: unknown[]) => privy.loginToMiniApp(...args),
  }),
}));

const wallet = {
  connectAsync: vi.fn(),
  sendTransactionAsync: vi.fn(),
  signMessageAsync: vi.fn(),
  signTypedDataAsync: vi.fn(),
  connectors: [{ id: "farcasterMiniApp" }] as Array<{ id: string }>,
  address: undefined as `0x${string}` | undefined,
  isConnected: false,
};

vi.mock("wagmi", () => ({
  // A passthrough: everything under test reads the mocked hooks, and a real
  // WagmiProvider would try to reach a transport.
  WagmiProvider: ({ children }: { children: React.ReactNode }) => children,
  createConfig: () => ({}),
  http: () => ({}),
  useConnect: () => ({
    connectAsync: (...args: unknown[]) => wallet.connectAsync(...args),
    connectors: wallet.connectors,
  }),
  useAccount: () => ({
    address: wallet.address,
    isConnected: wallet.isConnected,
  }),
  useSignMessage: () => ({
    signMessageAsync: (...args: unknown[]) => wallet.signMessageAsync(...args),
  }),
  useSignTypedData: () => ({
    signTypedDataAsync: (...args: unknown[]) =>
      wallet.signTypedDataAsync(...args),
  }),
  useSendTransaction: () => ({
    sendTransactionAsync: (...args: unknown[]) =>
      wallet.sendTransactionAsync(...args),
  }),
}));

vi.mock("@farcaster/miniapp-wagmi-connector", () => ({
  farcasterMiniApp: () => ({ id: "farcasterMiniApp" }),
}));

const INSETS = { top: 44, bottom: 34, left: 0, right: 0 };
const HOST_WALLET = "0x00000000000000000000000000000000000000aa" as const;

/** Reconfigure every mock, then import the freshly reset module. */
async function loadRuntime(
  overrides: {
    chains?: number[];
    insets?: typeof INSETS;
    signIn?: () => Promise<{ message: string; signature: string }>;
    address?: `0x${string}`;
    isConnected?: boolean;
    connectors?: Array<{ id: string }>;
  } = {},
) {
  sdk.probeMiniApp.mockReset().mockResolvedValue(true);
  sdk.signalReady.mockReset().mockResolvedValue(undefined);
  sdk.readHostChains.mockReset().mockResolvedValue(overrides.chains ?? [8453]);
  sdk.readSafeAreaInsets
    .mockReset()
    .mockResolvedValue(overrides.insets ?? INSETS);
  sdk.hostSignIn
    .mockReset()
    .mockImplementation(
      overrides.signIn ??
        (() => Promise.resolve({ message: "siwf", signature: "0xsig" })),
    );
  sdk.hostOpenUrl.mockReset().mockResolvedValue(undefined);

  privy.initLoginToMiniApp.mockReset().mockResolvedValue({ nonce: "nonce-1" });
  privy.loginToMiniApp.mockReset().mockResolvedValue(undefined);

  wallet.connectAsync.mockReset().mockResolvedValue(undefined);
  wallet.sendTransactionAsync.mockReset().mockResolvedValue("0xhash");
  wallet.signTypedDataAsync.mockReset().mockResolvedValue("0x5151");
  wallet.connectors = overrides.connectors ?? [{ id: "farcasterMiniApp" }];
  wallet.address = overrides.address;
  wallet.isConnected = overrides.isConnected ?? false;

  // The splash latch lives in ./miniapp and signals only once the probe
  // confirms a host. `?miniapp=1` gets past the synchronous iframe gate, and
  // `probeMiniApp` above answers that a host is there. Every test in this file
  // is a mini app scenario, so both hold throughout.
  window.history.replaceState({}, "", "/?miniapp=1");

  /**
   * `vi.resetModules()` gives the runtime a fresh `./miniapp` instance, so the
   * port must be read from that same instance. A static import at the top of
   * this file would observe a different module and always see null.
   */
  const [runtime, seam] = await Promise.all([
    import("./MiniAppRuntime"),
    import("./miniapp"),
  ]);
  return { ...runtime, readMiniAppPort: seam.readMiniAppPort };
}

beforeEach(() => {
  vi.resetModules();
  document.documentElement.removeAttribute("style");
  Reflect.deleteProperty(document.documentElement.dataset, "miniapp");
  // rAF must flush synchronously so the ready() effect runs in this tick.
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("dismissing the host splash screen", () => {
  it("calls ready() exactly once, even under StrictMode's double mount", async () => {
    // Without ready() the host never reveals the app. Calling it twice is not
    // fatal but is a protocol violation the host logs.
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <StrictMode>
        <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />
      </StrictMode>,
    );

    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalledTimes(1));
  });

  it("calls it once per PAGE, not once per mount", async () => {
    const { MiniAppRuntime } = await loadRuntime();
    const props = {
      privyReady: true,
      privyAuthenticated: true,
      onSnapshot: () => {},
    };

    const first = render(<MiniAppRuntime {...props} />);
    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalledTimes(1));
    first.unmount();
    render(<MiniAppRuntime {...props} />);

    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalledTimes(1));
  });
});

describe("safe areas", () => {
  it("publishes the host's insets as CSS variables and marks the root", async () => {
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() =>
      expect(
        document.documentElement.style.getPropertyValue("--lf-safe-top"),
      ).toBe("44px"),
    );
    expect(
      document.documentElement.style.getPropertyValue("--lf-safe-bottom"),
    ).toBe("34px");
    expect(document.documentElement.dataset.miniapp).toBe("true");
  });
});

describe("the silent sign-in", () => {
  it("runs nonce → host signature → Privy session, exactly once", async () => {
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <StrictMode>
        <MiniAppRuntime
          privyReady
          privyAuthenticated={false}
          onSnapshot={() => {}}
        />
      </StrictMode>,
    );

    await waitFor(() => expect(privy.loginToMiniApp).toHaveBeenCalledTimes(1));
    // The nonce must come from Privy, or the signature is not exchangeable
    // for a Privy session and the player lands on a different DID.
    expect(sdk.hostSignIn).toHaveBeenCalledWith("nonce-1");
    expect(privy.loginToMiniApp).toHaveBeenCalledWith({
      message: "siwf",
      signature: "0xsig",
    });
  });

  it("does not prompt a player who is already signed in", async () => {
    // A mini app that re-prompted on every navigation would be unusable.
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalled());
    expect(privy.initLoginToMiniApp).not.toHaveBeenCalled();
  });

  it("waits for Privy to settle before trying", async () => {
    // A sign-in sent mid-hydration cannot succeed.
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <MiniAppRuntime
        privyReady={false}
        privyAuthenticated={false}
        onSnapshot={() => {}}
      />,
    );

    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalled());
    expect(privy.initLoginToMiniApp).not.toHaveBeenCalled();
  });

  it("retries a failure with backoff, and gives up after three attempts", async () => {
    vi.useFakeTimers();
    try {
      const { MiniAppRuntime } = await loadRuntime({
        signIn: () => Promise.reject(new Error("host refused")),
      });

      render(
        <MiniAppRuntime
          privyReady
          privyAuthenticated={false}
          onSnapshot={() => {}}
        />,
      );

      // Attempt 1 fires immediately; each retry waits attempts * 2s.
      await vi.waitFor(() => expect(sdk.hostSignIn).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(sdk.hostSignIn).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.waitFor(() => expect(sdk.hostSignIn).toHaveBeenCalledTimes(3));

      // Bounded: a host that keeps refusing must not be asked forever.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sdk.hostSignIn).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the host wallet", () => {
  it("auto-connects once there is an identity — there is no wallet picker", async () => {
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <StrictMode>
        <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />
      </StrictMode>,
    );

    await waitFor(() => expect(wallet.connectAsync).toHaveBeenCalledTimes(1));
    expect(wallet.connectAsync).toHaveBeenCalledWith({
      connector: { id: "farcasterMiniApp" },
    });
  });

  it("does not connect before the player has an identity", async () => {
    const { MiniAppRuntime } = await loadRuntime();

    render(
      <MiniAppRuntime
        privyReady
        privyAuthenticated={false}
        onSnapshot={() => {}}
      />,
    );

    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalled());
    expect(wallet.connectAsync).not.toHaveBeenCalled();
  });

  it("survives a wallet that refuses to connect, leaving a read-only session", async () => {
    // An older client, or a dismissed host sheet. Browsing must keep working.
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime();
    wallet.connectAsync.mockRejectedValue(new Error("no wallet"));

    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() => expect(wallet.connectAsync).toHaveBeenCalled());
    expect(readMiniAppPort()).not.toBeNull();
  });

  it("picks the connector by id, so a future second connector cannot take over", async () => {
    const { MiniAppRuntime } = await loadRuntime({
      connectors: [{ id: "injected" }, { id: "farcasterMiniApp" }],
    });

    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() =>
      expect(wallet.connectAsync).toHaveBeenCalledWith({
        connector: { id: "farcasterMiniApp" },
      }),
    );
  });

  it("reports the host address upward as a session attribute", async () => {
    const snapshots: Array<{ walletAddress: `0x${string}` | null }> = [];
    const { MiniAppRuntime } = await loadRuntime({ address: HOST_WALLET });

    render(
      <MiniAppRuntime
        privyReady
        privyAuthenticated
        onSnapshot={(snapshot) => snapshots.push(snapshot)}
      />,
    );

    await waitFor(() =>
      expect(snapshots.at(-1)?.walletAddress).toBe(HOST_WALLET),
    );
  });
});

describe("the published port", () => {
  it("signs the exact card challenge for the selected host account", async () => {
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime({
      address: HOST_WALLET,
      isConnected: true,
    });
    wallet.signMessageAsync.mockResolvedValue("0x1234");
    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );
    await waitFor(() => expect(readMiniAppPort()).not.toBeNull());
    await expect(
      readMiniAppPort()?.signMessage?.(
        "Exact challenge\nNonce: abc",
        HOST_WALLET,
      ),
    ).resolves.toBe("0x1234");
    expect(wallet.signMessageAsync).toHaveBeenCalledWith({
      message: "Exact challenge\nNonce: abc",
      account: HOST_WALLET,
    });
    await expect(
      readMiniAppPort()?.signMessage?.(
        "Exact challenge",
        "0x00000000000000000000000000000000000000bb",
      ),
    ).rejects.toThrow("active wallet changed");
  });

  it("hands the adapter a wallet that pins the chain and the signer", async () => {
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime({
      isConnected: true,
      address: HOST_WALLET,
    });

    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() => expect(readMiniAppPort()).not.toBeNull());
    const hash = await readMiniAppPort()?.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
      data: "0xdead",
      account: HOST_WALLET,
      chainId: 8453,
    });

    expect(hash).toBe("0xhash");
    expect(wallet.sendTransactionAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        // Vouchers are caller-bound, so letting the host pick its active
        // account produces a revert the player has already paid gas for.
        account: HOST_WALLET,
        // Pinned so wagmi errors instead of signing on another network.
        chainId: 8453,
      }),
    );
  });

  it("refuses a send when the host's active wallet is another one", async () => {
    // A claim drains msg.sender, so a swapped account must not sign it.
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime({
      isConnected: true,
      address: HOST_WALLET,
    });
    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );
    await waitFor(() => expect(readMiniAppPort()).not.toBeNull());

    await expect(
      readMiniAppPort()?.sendTransaction({
        to: "0x1111111111111111111111111111111111111111",
        account: "0x2222222222222222222222222222222222222222",
        chainId: 8453,
      }),
    ).rejects.toThrow(/active wallet changed/);
    expect(wallet.sendTransactionAsync).not.toHaveBeenCalled();
  });

  it("signs typed data from the host wallet only", async () => {
    // Pay from your wallet under the embedded signer: the Farcaster wallet
    // signs, and the League.fun wallet submits.
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime({
      isConnected: true,
      address: HOST_WALLET,
    });
    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );
    await waitFor(() => expect(readMiniAppPort()).not.toBeNull());
    const typedData = {
      domain: {
        name: "USD Coin",
        version: "2",
        chainId: 8453,
        verifyingContract: "0x1111111111111111111111111111111111111111",
      },
      types: { Ping: [{ name: "x", type: "uint256" }] },
      primaryType: "Ping",
      message: { x: 1n },
    } as const;

    expect(
      await readMiniAppPort()?.signTypedData?.(typedData, HOST_WALLET),
    ).toBe("0x5151");
    expect(wallet.signTypedDataAsync).toHaveBeenCalledWith(
      expect.objectContaining({ account: HOST_WALLET, primaryType: "Ping" }),
    );
    await expect(
      readMiniAppPort()?.signTypedData?.(
        typedData,
        "0x2222222222222222222222222222222222222222",
      ),
    ).rejects.toThrow(/active wallet changed/);
  });

  it("asks the host for its chains ONCE and shares the answer", async () => {
    // The adapter's transaction gate and this component must await the same
    // promise: a boolean in React state is still its default during the round
    // trip, and a write in that window slips past the gate.
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime({
      chains: [8453],
    });

    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() => expect(readMiniAppPort()).not.toBeNull());
    await readMiniAppPort()?.getHostChains();
    await readMiniAppPort()?.getHostChains();

    expect(sdk.readHostChains).toHaveBeenCalledTimes(1);
  });

  it("is withdrawn on unmount, so the adapter cannot sign through a dead tree", async () => {
    const { MiniAppRuntime, readMiniAppPort } = await loadRuntime();
    const view = render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );

    await waitFor(() => expect(readMiniAppPort()).not.toBeNull());
    view.unmount();
    expect(readMiniAppPort()).toBeNull();
  });
});

describe("external links", () => {
  async function renderWithLink(html: string) {
    const { MiniAppRuntime } = await loadRuntime();
    render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );
    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalled());
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.append(host);
    return host.querySelector("a") as HTMLAnchorElement;
  }

  it("routes a target=_blank click through the host", async () => {
    // `window.open` and new tabs are unreliable inside a mini app WebView.
    const anchor = await renderWithLink(
      '<a href="https://basescan.org/tx/0x1" target="_blank">tx</a>',
    );

    fireEvent.click(anchor);

    expect(sdk.hostOpenUrl).toHaveBeenCalledWith("https://basescan.org/tx/0x1");
  });

  it("logs a refused link instead of raising an unhandled rejection", async () => {
    const anchor = await renderWithLink(
      '<a href="https://basescan.org/tx/0x1" target="_blank">tx</a>',
    );
    const refused = new Error("refused");
    sdk.hostOpenUrl.mockRejectedValueOnce(refused);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    fireEvent.click(anchor);

    await waitFor(() =>
      expect(log).toHaveBeenCalledWith("[miniapp] openUrl failed", refused),
    );
    log.mockRestore();
  });

  it("resolves a relative href against the page before handing it over", async () => {
    const anchor = await renderWithLink(
      '<a href="/terms" target="_blank">t</a>',
    );

    fireEvent.click(anchor);

    expect(sdk.hostOpenUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^https?:\/\/[^/]+\/terms$/),
    );
  });

  it("leaves in-app navigation alone", async () => {
    // Intercepting these would break every route in the app.
    const anchor = await renderWithLink('<a href="/leagues">leagues</a>');

    fireEvent.click(anchor);

    expect(sdk.hostOpenUrl).not.toHaveBeenCalled();
  });

  it("leaves non-http schemes alone", async () => {
    // mailto:/tel: belong to the OS, not to the Farcaster host.
    const anchor = await renderWithLink(
      '<a href="mailto:hi@league.fun" target="_blank">mail</a>',
    );

    fireEvent.click(anchor);

    expect(sdk.hostOpenUrl).not.toHaveBeenCalled();
  });

  it("stops intercepting once the runtime unmounts", async () => {
    const { MiniAppRuntime } = await loadRuntime();
    const view = render(
      <MiniAppRuntime privyReady privyAuthenticated onSnapshot={() => {}} />,
    );
    await waitFor(() => expect(sdk.signalReady).toHaveBeenCalled());

    const host = document.createElement("div");
    host.innerHTML = '<a href="https://league.fun" target="_blank">x</a>';
    document.body.append(host);
    view.unmount();

    fireEvent.click(host.querySelector("a") as HTMLAnchorElement);

    expect(sdk.hostOpenUrl).not.toHaveBeenCalled();
  });
});
