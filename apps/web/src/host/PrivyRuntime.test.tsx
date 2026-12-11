import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../env";
import { publishMiniAppPort, resetMiniAppForTests } from "./miniapp";
import { captureLinkRequest, pendingLinkRequest } from "./oauthLinkTab";
import { consumeOAuthReturnPath } from "./oauthReturnPath";
import {
  PrivyRuntime,
  type PrivySnapshot,
  walletCreationRetry,
} from "./PrivyRuntime";

/**
 * The chain half of sponsorship, switchable per test. The real `env` is kept
 * for everything else, and only `gasSponsored` is answered from here, because
 * the runtime reads it once when it builds the bridge.
 */
const chainFlags = vi.hoisted(() => ({
  gasSponsored: true,
  signer: "embedded" as "host" | "embedded",
}));
const providerState = vi.hoisted(() => ({ config: null as unknown }));
vi.mock("../env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get miniAppSigner() {
        return chainFlags.signer;
      },
      chain: {
        ...actual.env.chain,
        get gasSponsored() {
          return chainFlags.gasSponsored;
        },
      },
    },
  };
});
afterEach(() => {
  chainFlags.gasSponsored = true;
  chainFlags.signer = "embedded";
});

/**
 * Which adapter gets built, and what it reports. One branch, made once at
 * boot, so no page or hook asks "am I in a mini app?". These tests cover the
 * properties that survive that branch: identity is the DID on both surfaces,
 * the wallet is not, and gas sponsorship follows the wallet, not the caller.
 */

const privy = {
  ready: true,
  authenticated: true,
  walletsReady: true,
  user: { id: "did:privy:me", linkedAccounts: [] as Array<{ type: string }> },
  login: vi.fn(),
  logout: vi.fn(),
  getAccessToken: vi.fn(),
  sendTransaction: vi.fn(),
  signMessage: vi.fn(),
  depositFunds: vi.fn(),
  linkFarcaster: vi.fn(),
  linkTwitter: vi.fn(),
  linkDiscord: vi.fn(),
  linkCallbacks: [] as Array<{
    onSuccess?: (params: { linkMethod: string }) => void;
    onError?: (error: string, details: { linkMethod: string }) => void;
  }>,
  loginCallbacks: [] as Array<{ onError?: (error: string) => void }>,
  createWalletCallbacks: [] as Array<{ onError?: (error: string) => void }>,
  createSolanaWallet: vi.fn(),
  createEvmWallet: vi.fn(),
  refreshUser: vi.fn(),
  wallets: [] as ConnectedWalletFixture[],
  addFunds: vi.fn(),
  solanaWallets: [] as Array<{ address: string }>,
  signAndSendSolana: vi.fn(),
  signSolana: vi.fn(),
};

type ConnectedWalletFixture = {
  type: "ethereum";
  address: string;
  chainId: string;
  walletClientType: string;
  connectorType: string;
  imported: boolean;
  walletIndex?: number;
  isConnected: ReturnType<typeof vi.fn>;
  switchChain?: ReturnType<typeof vi.fn>;
  getEthereumProvider?: ReturnType<typeof vi.fn>;
};

function connectedWallet(
  address: string,
  walletClientType = "privy",
  walletIndex?: number,
): ConnectedWalletFixture {
  return {
    type: "ethereum",
    address,
    chainId: "eip155:84532",
    walletClientType,
    connectorType: walletClientType === "privy" ? "embedded" : "injected",
    imported: false,
    isConnected: vi.fn().mockResolvedValue(true),
    ...(walletIndex === undefined ? {} : { walletIndex }),
  };
}

/**
 * Privy hands back new function identities on most renders, and fresh objects
 * for the accounts read off `user`. A mock returning one stable `vi.fn()` is
 * the one thing the real SDK never does, and it hides the render loop that
 * breaks every sign-in.
 *
 * The spies underneath stay stable, so call assertions still work; only the
 * identity handed to the component churns, as it does in production.
 */
const churning =
  (spy: (...args: unknown[]) => unknown) =>
  (...args: unknown[]) =>
    spy(...args);

/** A fresh `user`, with fresh linked accounts, as Privy's updates produce. */
const churningUser = () =>
  privy.user && {
    ...privy.user,
    linkedAccounts: privy.user.linkedAccounts.map((account) => ({
      ...account,
    })),
  };

const providerConfig = vi.fn();
const capturePrivyError = vi.hoisted(() => vi.fn());
vi.mock("../lib/errorTracking", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/errorTracking")>()),
  capturePrivyError,
}));
const hostOpenUrl = vi.fn();
const SOLANA_CONNECTORS = vi.hoisted(() => ({ solana: "connectors" }));
vi.mock("@privy-io/react-auth", async (importOriginal) => ({
  // A passthrough: the real provider would reach Privy's API.
  PrivyProvider: ({
    children,
    config,
  }: {
    children: React.ReactNode;
    config: unknown;
  }) => {
    providerState.config = config;
    providerConfig(config);
    return children;
  },
  usePrivy: () => ({
    ready: privy.ready,
    authenticated: privy.authenticated,
    user: churningUser(),
    login: privy.login,
    logout: privy.logout,
    getAccessToken: privy.getAccessToken,
  }),
  useSendTransaction: () => ({ sendTransaction: privy.sendTransaction }),
  useCreateWallet: (
    callbacks: (typeof privy.createWalletCallbacks)[number] = {},
  ) => {
    privy.createWalletCallbacks.push(callbacks);
    return { createWallet: churning(privy.createEvmWallet) };
  },
  useLogin: (callbacks: (typeof privy.loginCallbacks)[number] = {}) => {
    privy.loginCallbacks.push(callbacks);
    return { login: privy.login };
  },
  useDepositFunds: () => ({ depositFunds: churning(privy.depositFunds) }),
  useSignMessage: () => ({ signMessage: privy.signMessage }),
  useUser: () => ({ refreshUser: churning(privy.refreshUser) }),
  // Privy rebuilds connector objects on most renders.
  useWallets: () => ({
    wallets: privy.wallets.map((wallet) => ({ ...wallet })),
    ready: privy.walletsReady,
  }),
  useLinkAccount: (callbacks: (typeof privy.linkCallbacks)[number] = {}) => {
    privy.linkCallbacks.push(callbacks);
    return {
      linkFarcaster: churning(privy.linkFarcaster),
      linkTwitter: churning(privy.linkTwitter),
      linkDiscord: churning(privy.linkDiscord),
    };
  },
  useAddFunds: () => ({ addFunds: privy.addFunds }),
}));

vi.mock("@privy-io/react-auth/solana", () => ({
  toSolanaWalletConnectors: () => SOLANA_CONNECTORS,
  useCreateWallet: () => ({ createWallet: churning(privy.createSolanaWallet) }),
  useWallets: () => ({ wallets: privy.solanaWallets }),
  useSignAndSendTransaction: () => ({
    signAndSendTransaction: privy.signAndSendSolana,
  }),
  useSignTransaction: () => ({ signTransaction: privy.signSolana }),
}));

const solanaLib = vi.hoisted(() => ({
  compile: vi.fn(),
  sendSignedBytes: vi.fn(),
  confirmSolanaSignature: vi.fn(),
}));
vi.mock("../lib/solana", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/solana")>()),
  compileSolanaTransaction: solanaLib.compile,
  transactionBytes: () => new Uint8Array([1, 2, 3]),
  signatureText: () => "sent-signature",
  sendSignedBytes: solanaLib.sendSignedBytes,
  confirmSolanaSignature: solanaLib.confirmSolanaSignature,
}));

const seeker = vi.hoisted(() => ({ register: vi.fn() }));
vi.mock("./seekerWallet", () => ({ registerSeekerWallet: seeker.register }));

vi.mock("../lib/chain", () => ({
  activeChain: { id: 31337, name: "Local" },
  publicClient: {
    waitForTransactionReceipt: () => Promise.resolve({ status: "success" }),
  },
}));

/**
 * `detectMiniApp` is the adapter's own "am I in a host?" gate, and it short-
 * circuits every chain read. jsdom is never inside a host, so the port
 * behaviour below is only reachable with this answered for us. The port
 * functions stay real: they are what is under test.
 */
const inHost = vi.hoisted(() => ({ value: false }));
vi.mock("./miniapp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./miniapp")>()),
  openUrlThroughHost: (url: string) => hostOpenUrl(url),
  detectMiniApp: () => Promise.resolve(inHost.value),
}));

const EMBEDDED = "0x00000000000000000000000000000000000000e1" as const;
const EXTERNAL = "0x00000000000000000000000000000000000000e2" as const;
const HOST_WALLET = "0x00000000000000000000000000000000000000aa" as const;

/** Render the runtime and hand back the last snapshot it reported. */
async function snapshotFor(miniApp: boolean): Promise<PrivySnapshot> {
  const seen: PrivySnapshot[] = [];
  render(
    <PrivyRuntime
      appId="test-app"
      miniApp={miniApp}
      onSnapshot={(snapshot) => seen.push(snapshot)}
    />,
  );
  await waitFor(() => expect(seen.length).toBeGreaterThan(0));
  const last = seen.at(-1);
  if (!last) throw new Error("no snapshot");
  return last;
}

beforeEach(() => {
  window.sessionStorage.clear();
  resetMiniAppForTests();
  providerState.config = null;
  privy.ready = true;
  privy.authenticated = true;
  privy.walletsReady = true;
  privy.user = { id: "did:privy:me", linkedAccounts: [] };
  privy.wallets = [connectedWallet(EMBEDDED)];
  privy.solanaWallets = [];
  privy.signSolana.mockReset();
  privy.signAndSendSolana.mockReset();
  solanaLib.compile
    .mockReset()
    .mockResolvedValue({ transaction: "compiled", lastValidBlockHeight: 100n });
  solanaLib.sendSignedBytes.mockReset();
  solanaLib.confirmSolanaSignature.mockReset();
  privy.getAccessToken.mockReset().mockResolvedValue("jwt");
  privy.sendTransaction.mockReset().mockResolvedValue({ hash: "0xabc" });
  privy.logout.mockReset().mockResolvedValue(undefined);
  privy.linkFarcaster.mockReset();
  privy.linkTwitter.mockReset();
  privy.linkDiscord.mockReset();
  privy.linkCallbacks = [];
  privy.loginCallbacks = [];
  privy.createWalletCallbacks = [];
  capturePrivyError.mockReset();
  privy.createSolanaWallet.mockReset().mockResolvedValue({ wallet: {} });
  privy.createEvmWallet.mockReset().mockResolvedValue({});
  privy.refreshUser.mockReset().mockImplementation(async () => churningUser());
  providerConfig.mockReset();
});

describe("wallet creation at login", () => {
  it("is off in Privy for both chains, with no login plugin", async () => {
    await snapshotFor(false);
    const config = providerState.config as {
      embeddedWallets: {
        ethereum: { createOnLogin: string };
        solana: { createOnLogin: string };
      };
      plugins?: unknown;
    };
    expect(config.embeddedWallets.ethereum.createOnLogin).toBe("off");
    expect(config.embeddedWallets.solana.createOnLogin).toBe("off");
    expect(config.plugins).toBeUndefined();
  });
});

describe("the EVM wallet on the web", () => {
  const noSnapshot = () => {};
  // A new element each time: React skips a rerender of the same one.
  const runtime = (miniApp = false) => (
    <PrivyRuntime appId="test-app" miniApp={miniApp} onSnapshot={noSnapshot} />
  );
  const delays = walletCreationRetry.delaysMs;
  beforeEach(() => {
    walletCreationRetry.delaysMs = [0, 0];
  });
  afterEach(() => {
    walletCreationRetry.delaysMs = delays;
  });

  it("is created for a restored session that has none", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [{ type: "twitter_oauth" }],
    };
    await snapshotFor(false);
    await waitFor(() => expect(privy.createEvmWallet).toHaveBeenCalled());
    expect(privy.createEvmWallet).toHaveBeenCalledTimes(1);
  });

  it("waits until Privy's wallet iframe has answered", async () => {
    privy.walletsReady = false;
    const view = render(runtime());
    await waitFor(() => expect(providerState.config).not.toBeNull());
    expect(privy.refreshUser).not.toHaveBeenCalled();
    expect(privy.createEvmWallet).not.toHaveBeenCalled();

    privy.walletsReady = true;
    view.rerender(runtime());
    await waitFor(() => expect(privy.createEvmWallet).toHaveBeenCalledTimes(1));
  });

  it("does not hold back the Solana wallet of an account whose EVM wallet has no HD index", async () => {
    // Privy builds no connector for such a wallet, so `useWallets().ready`
    // stays false for the whole session.
    privy.walletsReady = false;
    privy.wallets = [];
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [
        {
          type: "wallet",
          address: EMBEDDED,
          chainType: "ethereum",
          walletClientType: "privy",
          walletIndex: null,
        } as { type: string },
      ],
    };
    await snapshotFor(false);
    await waitFor(() => expect(privy.createSolanaWallet).toHaveBeenCalled());
    expect(privy.createSolanaWallet).toHaveBeenCalledTimes(1);
    expect(privy.createEvmWallet).not.toHaveBeenCalled();
  });

  it("forgets a failed setup when the player signs out", async () => {
    privy.createEvmWallet.mockRejectedValue(new Error("network"));
    const seen: PrivySnapshot[] = [];
    const runtime = () => (
      <PrivyRuntime
        appId="test-app"
        miniApp={false}
        onSnapshot={(snapshot) => seen.push(snapshot)}
      />
    );
    const view = render(runtime());
    await waitFor(() => expect(seen.at(-1)?.evmWalletSetup).toBe("failed"));

    privy.authenticated = false;
    view.rerender(runtime());
    await waitFor(() => expect(seen.at(-1)?.retryWalletSetup).toBeNull());
    expect(seen.at(-1)?.retrySolanaWalletSetup).toBeNull();
  });

  it("is never created over a managed one", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [
        {
          type: "wallet",
          address: EMBEDDED,
          chainType: "ethereum",
          walletClientType: "privy",
          walletIndex: 0,
        } as { type: string },
      ],
    };
    await snapshotFor(false);
    expect(privy.createEvmWallet).not.toHaveBeenCalled();
  });

  it("fails the Solana row with it, and the Solana retry creates the EVM wallet", async () => {
    privy.createEvmWallet.mockRejectedValue(new Error("network"));
    const seen: PrivySnapshot[] = [];
    render(
      <PrivyRuntime
        appId="test-app"
        miniApp={false}
        onSnapshot={(snapshot) => seen.push(snapshot)}
      />,
    );
    await waitFor(() => expect(seen.at(-1)?.evmWalletSetup).toBe("failed"));
    expect(privy.createEvmWallet).toHaveBeenCalledTimes(3);
    expect(seen.at(-1)?.solanaWalletSetup).toBe("failed");
    expect(privy.createSolanaWallet).not.toHaveBeenCalled();
    expect(capturePrivyError).toHaveBeenCalledWith(
      "create_wallet",
      "evm_setup_failed",
    );

    privy.createEvmWallet.mockResolvedValue({});
    seen.at(-1)?.retrySolanaWalletSetup?.();
    await waitFor(() => expect(privy.createEvmWallet).toHaveBeenCalledTimes(4));
  });

  describe("a creator that has not started", () => {
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    beforeEach(() => {
      vi.useFakeTimers();
      privy.walletsReady = false;
      privy.wallets = [];
      privy.user = {
        id: "did:privy:me",
        linkedAccounts: [{ type: "twitter_oauth" }],
      };
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("is reported once, 30 seconds after the session needed it", async () => {
      const view = render(runtime());
      await advance(15_000);
      // Privy publishes a new `user` object on each render. The wait must
      // not start again.
      view.rerender(runtime());
      await advance(14_999);
      expect(capturePrivyError).not.toHaveBeenCalled();

      await advance(1);
      expect(capturePrivyError).toHaveBeenCalledTimes(1);
      expect(capturePrivyError).toHaveBeenCalledWith(
        "create_wallet",
        "evm_creator_not_started",
      );
      expect(privy.createEvmWallet).not.toHaveBeenCalled();

      view.rerender(runtime());
      await advance(120_000);
      expect(capturePrivyError).toHaveBeenCalledTimes(1);
    });

    it("is not reported when the wallet iframe answers late", async () => {
      const view = render(runtime());
      await advance(5_000);
      privy.walletsReady = true;
      view.rerender(runtime());
      await advance(60_000);
      expect(privy.createEvmWallet).toHaveBeenCalledTimes(1);

      // The creator has started, so a later false `ready` is not this state.
      privy.walletsReady = false;
      view.rerender(runtime());
      await advance(60_000);
      expect(capturePrivyError).not.toHaveBeenCalled();
    });

    it("is not reported for an account that has a managed EVM wallet", async () => {
      // A wallet with no HD index keeps `useWallets().ready` false for the
      // whole session, and the app creates no second wallet.
      privy.user = {
        id: "did:privy:me",
        linkedAccounts: [
          {
            type: "wallet",
            address: EMBEDDED,
            chainType: "ethereum",
            walletClientType: "privy",
            walletIndex: null,
          } as { type: string },
        ],
      };
      render(runtime());
      await advance(60_000);
      expect(capturePrivyError).not.toHaveBeenCalled();
    });

    it("is not reported in the mini app, whose creator does not wait", async () => {
      render(runtime(true));
      await advance(60_000);
      expect(privy.createEvmWallet).toHaveBeenCalledTimes(1);
      expect(capturePrivyError).not.toHaveBeenCalled();
    });

    it("is not reported for a player who signs out first", async () => {
      const view = render(runtime());
      await advance(10_000);
      privy.authenticated = false;
      view.rerender(runtime());
      await advance(60_000);
      expect(capturePrivyError).not.toHaveBeenCalled();
    });

    it("is reported for a new sign-in after a session whose creator started", async () => {
      privy.walletsReady = true;
      const view = render(runtime());
      await advance(1_000);
      expect(privy.createEvmWallet).toHaveBeenCalledTimes(1);

      privy.authenticated = false;
      view.rerender(runtime());
      await advance(1_000);
      privy.authenticated = true;
      privy.walletsReady = false;
      view.rerender(runtime());
      await advance(30_000);
      expect(capturePrivyError).toHaveBeenCalledTimes(1);
      expect(capturePrivyError).toHaveBeenCalledWith(
        "create_wallet",
        "evm_creator_not_started",
      );
    });

    it("is not reported while Privy is not ready", async () => {
      privy.ready = false;
      render(runtime());
      await advance(60_000);
      expect(capturePrivyError).not.toHaveBeenCalled();
    });
  });
});

describe("Solana session signer", () => {
  const index0 = {
    type: "wallet",
    address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    chainType: "solana",
    walletClientType: "privy",
    walletIndex: 0,
  };
  const index1 = {
    ...index0,
    address: "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs",
    walletIndex: 1,
  };

  it("selects the connected managed wallet at HD index 0", async () => {
    privy.user.linkedAccounts = [index1, index0];
    privy.solanaWallets = [
      { address: index1.address },
      { address: index0.address },
    ];
    expect((await snapshotFor(false)).solanaWalletAddress).toBe(index0.address);
  });

  it("shows no signer when index 0 has not connected", async () => {
    privy.user.linkedAccounts = [index1, index0];
    privy.solanaWallets = [{ address: index1.address }];
    expect((await snapshotFor(false)).solanaWalletAddress).toBeNull();
  });

  it("shows no signer when the account has only another HD index", async () => {
    privy.user.linkedAccounts = [index1];
    privy.solanaWallets = [{ address: index1.address }];
    expect((await snapshotFor(false)).solanaWalletAddress).toBeNull();
  });

  it("matches the case-sensitive base58 address exactly", async () => {
    privy.user.linkedAccounts = [index0];
    privy.solanaWallets = [{ address: index0.address.toLowerCase() }];
    expect((await snapshotFor(false)).solanaWalletAddress).toBeNull();
  });

  const phantom = {
    type: "wallet",
    address: "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy",
    chainType: "solana",
    walletClientType: "phantom",
  };

  it("never signs with a brought Phantom wallet", async () => {
    privy.user.linkedAccounts = [phantom];
    privy.solanaWallets = [{ address: phantom.address }];
    expect((await snapshotFor(false)).solanaWalletAddress).toBeNull();
  });

  it("signs with the managed wallet when Phantom is also linked", async () => {
    privy.user.linkedAccounts = [phantom, index0];
    privy.solanaWallets = [
      { address: phantom.address },
      { address: index0.address },
    ];
    expect((await snapshotFor(false)).solanaWalletAddress).toBe(index0.address);
  });
});

describe("a deposit from a brought Solana wallet", () => {
  const managed = {
    type: "wallet",
    address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    chainType: "solana",
    walletClientType: "privy",
    walletIndex: 0,
  };
  const seeker = {
    type: "wallet",
    address: "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy",
    chainType: "solana",
    walletClientType: "mobile_wallet_adapter",
  };
  const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

  function deposit(snapshot: PrivySnapshot, from = seeker.address) {
    return snapshot.adapter.sendTransaction({
      encoding: "solana",
      chain: DEVNET,
      deploymentId: "solana",
      from,
      instructions: [],
      signing: "prompt",
      allowLinkedExternalWallet: true,
    });
  }

  function connect(features: Record<string, unknown>) {
    privy.user.linkedAccounts = [managed, seeker];
    privy.solanaWallets = [
      { address: managed.address },
      { address: seeker.address, standardWallet: { features } },
    ] as typeof privy.solanaWallets;
  }

  it("lists the brought wallet as connected, apart from the managed one", async () => {
    connect({});
    const snapshot = await snapshotFor(false);
    expect(snapshot.linkedSolanaWallets).toEqual([
      { address: seeker.address, connected: true },
    ]);
    expect(snapshot.solanaWalletAddress).toBe(managed.address);
  });

  it("asks the wallet to sign only, then sends the bytes itself", async () => {
    connect({ "solana:signTransaction": {} });
    privy.signSolana.mockResolvedValue({
      signedTransaction: new Uint8Array([9]),
    });
    solanaLib.sendSignedBytes.mockResolvedValue("signed-and-sent");
    const snapshot = await snapshotFor(false);
    await expect(deposit(snapshot)).resolves.toEqual({
      encoding: "solana",
      signature: "signed-and-sent",
    });
    // Only the app holds these bytes, so a preflight refusal sent nothing.
    expect(solanaLib.sendSignedBytes).toHaveBeenCalledWith(
      new Uint8Array([9]),
      expect.anything(),
      { unsentOnPreflightRefusal: true },
    );
    expect(privy.signSolana).toHaveBeenCalledWith({
      transaction: new Uint8Array([1, 2, 3]),
      wallet: expect.objectContaining({ address: seeker.address }),
      // Without it, Privy asks the wallet for mainnet.
      chain: "solana:devnet",
    });
    expect(privy.signAndSendSolana).not.toHaveBeenCalled();
  });

  it("keeps a declined or failed signature retryable, however deeply wrapped", async () => {
    connect({ "solana:signTransaction": {} });
    const snapshot = await snapshotFor(false);
    privy.signSolana.mockRejectedValueOnce(
      new Error("Privy: signing failed", {
        cause: new Error("MWA: not signed", { cause: { code: -3 } }),
      }),
    );
    await expect(deposit(snapshot)).rejects.toMatchObject({
      kind: "rejected",
      nonRetryable: false,
    });
    // A bare string decline, wrapped once.
    privy.signSolana.mockRejectedValueOnce(
      new Error("signing failed", { cause: "User rejected the request" }),
    );
    await expect(deposit(snapshot)).rejects.toMatchObject({
      kind: "rejected",
      nonRetryable: false,
    });
    // The message that named the kind travels, so core can tell SOL from USDC.
    privy.signSolana.mockRejectedValueOnce(
      new Error("signing failed", {
        cause: new Error("insufficient funds for rent"),
      }),
    );
    await expect(deposit(snapshot)).rejects.toMatchObject({
      kind: "insufficient_funds",
      message: expect.stringContaining("insufficient funds for rent"),
    });
    // The rent words on the outer link survive too.
    privy.signSolana.mockRejectedValueOnce(
      new Error("Account needs lamports for rent", {
        cause: new Error("insufficient funds"),
      }),
    );
    await expect(deposit(snapshot)).rejects.toMatchObject({
      kind: "insufficient_funds",
      message: expect.stringContaining("lamports for rent"),
    });
    privy.signSolana.mockRejectedValueOnce(new Error("session closed"));
    await expect(deposit(snapshot)).rejects.toMatchObject({
      kind: "unavailable",
      nonRetryable: false,
    });
    expect(solanaLib.sendSignedBytes).not.toHaveBeenCalled();
  });

  it("compiles without lookup tables, and a failed compile sent nothing", async () => {
    connect({ "solana:signTransaction": {} });
    const snapshot = await snapshotFor(false);
    solanaLib.compile.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(
      snapshot.adapter.sendTransaction({
        encoding: "solana",
        chain: DEVNET,
        deploymentId: "solana",
        from: seeker.address,
        instructions: [],
        lookupTables: ["Table"],
        signing: "prompt",
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ nonRetryable: false });
    expect(solanaLib.compile).toHaveBeenCalledWith(
      expect.objectContaining({ lookupTables: [] }),
    );
    expect(privy.signSolana).not.toHaveBeenCalled();
  });

  it("lets a wallet that cannot only sign send, never sponsored", async () => {
    connect({ "solana:signAndSendTransaction": {} });
    privy.signAndSendSolana.mockResolvedValue({
      signature: new Uint8Array([7]),
    });
    solanaLib.confirmSolanaSignature.mockResolvedValue(undefined);
    const snapshot = await snapshotFor(false);
    await expect(deposit(snapshot)).resolves.toEqual({
      encoding: "solana",
      signature: "sent-signature",
    });
    expect(privy.signAndSendSolana).toHaveBeenCalledWith(
      expect.objectContaining({
        wallet: expect.objectContaining({ address: seeker.address }),
        chain: "solana:devnet",
        options: { sponsor: false },
      }),
    );
  });

  it("reads the wallet's codes at any depth, before its text", async () => {
    connect({ "solana:signAndSendTransaction": {} });
    const snapshot = await snapshotFor(false);
    // -4: the wallet may have sent, though the text says it is not connected.
    privy.signAndSendSolana.mockRejectedValueOnce(
      new Error("wallet not connected", {
        cause: new Error("MWA", { cause: { code: -4 } }),
      }),
    );
    await expect(deposit(snapshot)).rejects.toMatchObject({
      nonRetryable: true,
    });
    // Five wrappers deep, and a cause chain that loops, still read the code.
    const looped: { message: string; cause?: unknown; code?: number } = {
      message: "loop",
    };
    looped.cause = looped;
    let deep: unknown = { code: -4, cause: looped };
    for (let i = 0; i < 5; i += 1) {
      deep = new Error("wallet not connected", { cause: deep });
    }
    privy.signAndSendSolana.mockRejectedValueOnce(deep);
    await expect(deposit(snapshot)).rejects.toMatchObject({
      nonRetryable: true,
    });
    // -3 two wrappers down is a decline, though the text says nothing.
    privy.signAndSendSolana.mockRejectedValueOnce(
      new Error("request failed", {
        cause: new Error("MWA", { cause: { code: -3 } }),
      }),
    );
    await expect(deposit(snapshot)).rejects.toMatchObject({
      kind: "rejected",
      nonRetryable: false,
    });
    expect(solanaLib.confirmSolanaSignature).not.toHaveBeenCalled();
  });

  it("never signs from a managed wallet at another HD index", async () => {
    const index1 = {
      ...managed,
      address: "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs",
      walletIndex: 1,
    };
    privy.user.linkedAccounts = [managed, index1];
    privy.solanaWallets = [
      { address: managed.address },
      {
        address: index1.address,
        standardWallet: { features: { "solana:signTransaction": {} } },
      },
    ] as typeof privy.solanaWallets;
    const snapshot = await snapshotFor(false);
    await expect(deposit(snapshot, index1.address)).rejects.toMatchObject({
      kind: "unavailable",
    });
    expect(privy.signSolana).not.toHaveBeenCalled();
  });
});

describe("sign in", () => {
  it("retries the Seeker wallet's registration before the modal opens", async () => {
    const order: string[] = [];
    seeker.register.mockReset().mockImplementation(async () => {
      order.push("register");
    });
    privy.login.mockReset().mockImplementation(() => {
      order.push("login");
    });
    const snapshot = await snapshotFor(false);
    await snapshot.adapter.login();
    expect(order).toEqual(["register", "login"]);
  });
});

afterEach(() => {
  cleanup();
  resetMiniAppForTests();
  inHost.value = false;
});

describe("the Solana wallet", () => {
  const SOLANA = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const managedEvm = {
    type: "wallet",
    address: EMBEDDED,
    chainType: "ethereum",
    walletClientType: "privy",
    walletIndex: 0,
  };
  const managedSolana = {
    type: "wallet",
    address: SOLANA,
    chainType: "solana",
    walletClientType: "privy",
    walletIndex: 0,
  };

  it("creates it once, after the EVM wallet, for a Farcaster account on the web", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [{ type: "farcaster" }, managedEvm],
    };
    const snapshot = await snapshotFor(false);
    await waitFor(() => expect(privy.createSolanaWallet).toHaveBeenCalled());
    expect(privy.createSolanaWallet).toHaveBeenCalledTimes(1);
    expect(snapshot.solanaWalletAddress).toBeNull();
  });

  it("reports an existing one and creates no second", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [managedEvm, managedSolana],
    };
    // The address is reported once its connector hydrates.
    privy.solanaWallets = [{ address: SOLANA }];
    const snapshot = await snapshotFor(false);
    expect(snapshot.solanaWalletAddress).toBe(SOLANA);
    // The Base wallet stays the EVM one.
    expect(snapshot.walletAddress).toBe(EMBEDDED);
    expect(privy.createSolanaWallet).not.toHaveBeenCalled();
  });

  /** A fake Web Lock that runs requests for one name in order. */
  function installLocks() {
    const tails = new Map<string, Promise<unknown>>();
    const names: string[] = [];
    const requests: Promise<unknown>[] = [];
    const locks = {
      request: (name: string, run: () => Promise<unknown>) => {
        const result = (tails.get(name) ?? Promise.resolve()).then(run);
        tails.set(
          name,
          result.catch(() => undefined),
        );
        names.push(name);
        requests.push(result);
        return result;
      },
    };
    Object.defineProperty(navigator, "locks", {
      value: locks,
      configurable: true,
    });
    return { names, requests };
  }

  function renderTab() {
    render(
      <PrivyRuntime appId="test-app" miniApp={false} onSnapshot={() => {}} />,
    );
  }

  afterEach(() => {
    Reflect.deleteProperty(navigator, "locks");
  });

  it("creates one wallet when two tabs sign in at the same moment", async () => {
    // One Privy account behind both tabs: a create in one tab shows in the
    // other tab's next refresh.
    const server = [managedEvm] as Array<{ type: string }>;
    privy.user = { id: "did:privy:me", linkedAccounts: [...server] };
    privy.refreshUser.mockImplementation(async () => ({
      ...privy.user,
      linkedAccounts: [...server],
    }));
    privy.createSolanaWallet.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      server.push(managedSolana);
      return { wallet: {} };
    });
    const { names, requests } = installLocks();
    renderTab();
    renderTab();
    await waitFor(() => expect(requests).toHaveLength(2));
    await Promise.all(requests);
    expect(names).toEqual([
      "leaguefun:solana-wallet:did:privy:me",
      "leaguefun:solana-wallet:did:privy:me",
    ]);
    expect(privy.createSolanaWallet).toHaveBeenCalledTimes(1);
  });

  it("creates it once without Web Locks", async () => {
    privy.user = { id: "did:privy:me", linkedAccounts: [managedEvm] };
    expect(navigator.locks).toBeUndefined();
    renderTab();
    await waitFor(() => expect(privy.createSolanaWallet).toHaveBeenCalled());
    expect(privy.createSolanaWallet).toHaveBeenCalledTimes(1);
  });

  it("creates none when the session changes while the tab waits", async () => {
    privy.user = { id: "did:privy:me", linkedAccounts: [managedEvm] };
    privy.refreshUser.mockResolvedValue({
      id: "did:privy:other",
      linkedAccounts: [managedEvm],
    });
    const { requests } = installLocks();
    renderTab();
    await waitFor(() => expect(requests).toHaveLength(1));
    await Promise.all(requests);
    expect(privy.refreshUser).toHaveBeenCalled();
    expect(privy.createSolanaWallet).not.toHaveBeenCalled();
  });

  it("creates none inside the mini app under the host signer", async () => {
    chainFlags.signer = "host";
    privy.user = { id: "did:privy:me", linkedAccounts: [managedEvm] };
    const snapshot = await snapshotFor(true);
    expect(privy.createSolanaWallet).not.toHaveBeenCalled();
    // A final state, so the row never says "Setting up…" forever, and the
    // Base row is named after the Farcaster wallet.
    expect(snapshot.solanaWalletSetup).toBe("unsupported");
    expect(snapshot.hostWallet).toBe(true);
  });

  it("offers a retry once every Solana attempt failed, and recovers", async () => {
    const delays = walletCreationRetry.delaysMs;
    walletCreationRetry.delaysMs = [0, 0];
    try {
      privy.user = { id: "did:privy:me", linkedAccounts: [managedEvm] };
      privy.createSolanaWallet.mockRejectedValue(new Error("network"));
      const seen: PrivySnapshot[] = [];
      render(
        <PrivyRuntime
          appId="test-app"
          miniApp={false}
          onSnapshot={(snapshot) => seen.push(snapshot)}
        />,
      );
      await waitFor(() =>
        expect(seen.at(-1)?.solanaWalletSetup).toBe("failed"),
      );
      expect(privy.createSolanaWallet).toHaveBeenCalledTimes(3);

      privy.createSolanaWallet.mockResolvedValue({});
      seen.at(-1)?.retrySolanaWalletSetup?.();
      await waitFor(() =>
        expect(privy.createSolanaWallet).toHaveBeenCalledTimes(4),
      );
      await waitFor(() =>
        expect(seen.at(-1)?.retrySolanaWalletSetup).toBeNull(),
      );
      expect(seen.at(-1)?.solanaWalletSetup).toBe("creating");
    } finally {
      walletCreationRetry.delaysMs = delays;
    }
  });

  it("is still being created on the web", async () => {
    privy.user = { id: "did:privy:me", linkedAccounts: [managedEvm] };
    const snapshot = await snapshotFor(false);
    expect(snapshot.solanaWalletSetup).toBe("creating");
    expect(snapshot.hostWallet).toBe(false);
  });

  it("creates it inside the mini app under the embedded signer", async () => {
    privy.user = { id: "did:privy:me", linkedAccounts: [managedEvm] };
    await snapshotFor(true);
    await waitFor(() => expect(privy.createSolanaWallet).toHaveBeenCalled());
  });
});

describe("the EVM wallet in the mini app", () => {
  const delays = walletCreationRetry.delaysMs;
  beforeEach(() => {
    walletCreationRetry.delaysMs = [0, 0];
  });
  afterEach(() => {
    walletCreationRetry.delaysMs = delays;
  });

  it("retries a failed creation, then offers a retry once every try failed", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [{ type: "farcaster" }],
    };
    privy.createEvmWallet.mockRejectedValue(new Error("network"));
    const seen: PrivySnapshot[] = [];
    render(
      <PrivyRuntime
        appId="test-app"
        miniApp
        onSnapshot={(snapshot) => seen.push(snapshot)}
      />,
    );
    await waitFor(() =>
      expect(seen.at(-1)?.retryWalletSetup).toBeInstanceOf(Function),
    );
    expect(privy.createEvmWallet).toHaveBeenCalledTimes(3);
    // The Base row gets an end state rather than "Setting up…".
    expect(seen.at(-1)?.evmWalletSetup).toBe("failed");

    privy.createEvmWallet.mockResolvedValue({});
    seen.at(-1)?.retryWalletSetup?.();
    await waitFor(() => expect(privy.createEvmWallet).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(seen.at(-1)?.retryWalletSetup).toBeNull());
  });

  it("recovers from a transient failure without the player", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [{ type: "farcaster" }],
    };
    privy.createEvmWallet
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue({});
    const snapshot = await snapshotFor(true);
    await waitFor(() => expect(privy.createEvmWallet).toHaveBeenCalledTimes(2));
    expect(snapshot.retryWalletSetup).toBeNull();
  });

  it("is created after loginToMiniApp, which creates none", async () => {
    // The mini app's creator does not wait for `useWallets().ready`.
    privy.walletsReady = false;
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [{ type: "farcaster" }],
    };
    await snapshotFor(true);
    await waitFor(() => expect(privy.createEvmWallet).toHaveBeenCalled());
    expect(privy.createEvmWallet).toHaveBeenCalledTimes(1);
  });

  it("is never created twice", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [
        { type: "farcaster" },
        {
          type: "wallet",
          address: EMBEDDED,
          chainType: "ethereum",
          walletClientType: "privy",
          walletIndex: 0,
        } as { type: string },
      ],
    };
    await snapshotFor(true);
    expect(privy.createEvmWallet).not.toHaveBeenCalled();
  });

  it("is created by nobody under the host signer", async () => {
    privy.user = { id: "did:privy:me", linkedAccounts: [] };
    chainFlags.signer = "host";
    await snapshotFor(true);
    expect(privy.createEvmWallet).not.toHaveBeenCalled();
  });
});

describe("the Farcaster wallet under the embedded signer", () => {
  const hostPort = (overrides: Record<string, unknown> = {}) => ({
    signIn: () => Promise.resolve(),
    getHostChains: () => Promise.resolve([31337]),
    getHostWalletAddress: () => HOST_WALLET,
    connect: () => Promise.resolve(),
    sendTransaction: vi.fn().mockResolvedValue("0xfeed"),
    signTypedData: vi.fn().mockResolvedValue("0x5151"),
    ...overrides,
  });

  it("signs with the League.fun wallet, silently and sponsored", async () => {
    inHost.value = true;
    const snapshot = await snapshotFor(true);
    expect(await snapshot.adapter.getActiveWalletAddress()).toBe(EMBEDDED);
    expect(await snapshot.adapter.gasPolicy()).toBe("sponsored");
    await snapshot.adapter.sendTransaction({ to: EXTERNAL, signing: "auto" });
    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ address: EMBEDDED, sponsor: true }),
    );
  });

  it("signs typed data and its own sends through the host port", async () => {
    inHost.value = true;
    const port = hostPort();
    publishMiniAppPort(port);
    const snapshot = await snapshotFor(true);
    const typedData = {
      domain: {
        name: "USD Coin",
        version: "2",
        chainId: 31337,
        verifyingContract: EXTERNAL,
      },
      types: { Ping: [{ name: "x", type: "uint256" }] },
      primaryType: "Ping",
      message: { x: 1n },
    };

    expect(await snapshot.adapter.signTypedData?.(typedData, HOST_WALLET)).toBe(
      "0x5151",
    );
    await snapshot.adapter.sendTransaction({
      to: EXTERNAL,
      from: HOST_WALLET,
      allowLinkedExternalWallet: true,
    });
    expect(port.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ account: HOST_WALLET, chainId: 31337 }),
    );
    expect(privy.sendTransaction).not.toHaveBeenCalled();
  });
});

describe("adapter selection", () => {
  it("offers Discord at login and through the host adapter", async () => {
    const snapshot = await snapshotFor(false);
    const config = providerConfig.mock.calls.at(-1)?.[0] as {
      loginMethods: string[];
    };

    expect(config.loginMethods).toContain("discord");
    await snapshot.adapter.linkDiscord?.();
    expect(privy.linkDiscord).toHaveBeenCalledOnce();
  });

  it("returns OAuth to the allowed root URL from a nested page", async () => {
    window.history.replaceState(null, "", "/profile?ref=campaign");
    try {
      await snapshotFor(false);

      expect(providerConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          customOAuthRedirectUrl: `${window.location.origin}/`,
        }),
      );
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("offers Solana wallets at login, Solana first", async () => {
    await snapshotFor(false);

    const config = providerConfig.mock.calls.at(-1)?.[0] as {
      externalWallets: { solana: { connectors: unknown } };
      appearance: { walletChainType: string; walletList: string[] };
    };
    expect(config.externalWallets.solana.connectors).toBe(SOLANA_CONNECTORS);
    expect(config.appearance.walletChainType).toBe("ethereum-and-solana");
    expect(config.appearance.walletList[0]).toBe("detected_solana_wallets");
  });

  it("returns an X link to the profile page that started it", async () => {
    window.history.replaceState(null, "", "/profile?ref=campaign");
    try {
      const snapshot = await snapshotFor(false);
      snapshot.x?.link();

      expect(privy.linkTwitter).toHaveBeenCalledOnce();
      expect(consumeOAuthReturnPath()).toBe("/profile?ref=campaign");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("links X in a second tab with no opener, and keeps this page", async () => {
    window.history.replaceState(null, "", "/leagues/l1/draft");
    const tab = { opener: window as unknown, location: { href: "" } };
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue(tab as unknown as Window);
    try {
      const snapshot = await snapshotFor(false);
      snapshot.x?.linkInNewTab();

      expect(open).toHaveBeenCalledWith("", "_blank");
      // With an opener, Privy's callback posts the code to it and never
      // redeems it.
      expect(tab.opener).toBeNull();
      expect(tab.location.href).toBe(
        `${window.location.origin}/leagues/l1/draft?lf_link=twitter`,
      );
      expect(privy.linkTwitter).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/leagues/l1/draft");
    } finally {
      open.mockRestore();
      window.history.replaceState(null, "", "/");
    }
  });

  it("links X on this page when the browser blocks the tab", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const snapshot = await snapshotFor(false);
      snapshot.x?.linkInNewTab();

      expect(privy.linkTwitter).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }
  });

  it("starts the X link in the tab opened for it, and returns without the marker", async () => {
    window.history.replaceState(null, "", "/leagues/l1/draft?lf_link=twitter");
    captureLinkRequest();
    try {
      await snapshotFor(false);

      await waitFor(() => expect(privy.linkTwitter).toHaveBeenCalledOnce());
      expect(privy.linkDiscord).not.toHaveBeenCalled();
      expect(window.location.search).toBe("");
      expect(consumeOAuthReturnPath()).toBe("/leagues/l1/draft");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("refreshes the user when the player comes back from the link tab", async () => {
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue({ opener: null, location: { href: "" } } as never);
    try {
      const snapshot = await snapshotFor(false);
      act(() => snapshot.x?.linkInNewTab());
      privy.refreshUser.mockClear();

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      // Both events fire on one return; only one refresh runs.
      expect(privy.refreshUser).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }
  });

  describe("linking from the mini app", () => {
    const FARCASTER = { type: "farcaster", fid: 42 };

    it.each([
      ["X", "twitter", (s: PrivySnapshot) => s.x?.link()],
      ["X in a new tab", "twitter", (s: PrivySnapshot) => s.x?.linkInNewTab()],
      ["Discord", "discord", (s: PrivySnapshot) => s.discord?.link()],
    ])(
      "opens a browser for %s and never redirects the iframe",
      async (_name, provider, start) => {
        privy.user = { id: "did:privy:me", linkedAccounts: [FARCASTER] };
        hostOpenUrl.mockReset().mockResolvedValue(undefined);
        const open = vi.spyOn(window, "open");
        try {
          const snapshot = await snapshotFor(true);
          act(() => {
            start(snapshot);
          });

          await waitFor(() =>
            expect(hostOpenUrl).toHaveBeenCalledWith(
              `${window.location.origin}/profile?lf_link=${provider}&lf_fid=42`,
            ),
          );
          expect(open).not.toHaveBeenCalled();
          expect(privy.linkTwitter).not.toHaveBeenCalled();
          expect(privy.linkDiscord).not.toHaveBeenCalled();
        } finally {
          open.mockRestore();
        }
      },
    );

    it("says so when the host cannot open the browser", async () => {
      privy.user = { id: "did:privy:me", linkedAccounts: [FARCASTER] };
      hostOpenUrl.mockReset().mockRejectedValue(new Error("refused"));
      const seen: PrivySnapshot[] = [];
      render(
        <PrivyRuntime
          appId="test-app"
          miniApp
          onSnapshot={(snapshot) => seen.push(snapshot)}
        />,
      );
      await waitFor(() => expect(seen.length).toBeGreaterThan(0));

      act(() => seen.at(-1)?.x?.link());

      await waitFor(() =>
        expect(seen.at(-1)?.x?.error).toBe(
          "Couldn't open a browser to link X. Please try again.",
        ),
      );
    });

    it("refreshes the user when the player returns to the mini app", async () => {
      privy.user = { id: "did:privy:me", linkedAccounts: [FARCASTER] };
      hostOpenUrl.mockReset().mockResolvedValue(undefined);
      const snapshot = await snapshotFor(true);
      act(() => snapshot.x?.link());
      privy.refreshUser.mockClear();

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });

      expect(privy.refreshUser).toHaveBeenCalledOnce();
    });

    it("never starts a link inside the mini app from a URL marker", async () => {
      window.history.replaceState(null, "", "/profile?lf_link=twitter");
      captureLinkRequest();
      try {
        await snapshotFor(true);

        expect(privy.linkTwitter).not.toHaveBeenCalled();
      } finally {
        window.history.replaceState(null, "", "/");
      }
    });
  });

  describe("the browser a mini app sent the player to", () => {
    const MARKED = "/profile?lf_link=twitter&lf_fid=42";

    afterEach(() => window.history.replaceState(null, "", "/"));

    it("links once the player signs in, after the guard dropped the query", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();
      privy.authenticated = false;
      privy.user = null as never;
      const { rerender } = render(
        <PrivyRuntime appId="test-app" miniApp={false} onSnapshot={() => {}} />,
      );
      expect(privy.linkTwitter).not.toHaveBeenCalled();

      // `RequireAuth` went to /login, and a modal sign-in finishes there.
      window.history.replaceState(null, "", "/login");
      privy.authenticated = true;
      privy.user = {
        id: "did:privy:me",
        linkedAccounts: [{ type: "farcaster", fid: 42 } as { type: string }],
      };
      rerender(
        <PrivyRuntime appId="test-app" miniApp={false} onSnapshot={() => {}} />,
      );

      await waitFor(() => expect(privy.linkTwitter).toHaveBeenCalledOnce());
      expect(consumeOAuthReturnPath()).toBe("/profile");
      rerender(
        <PrivyRuntime appId="test-app" miniApp={false} onSnapshot={() => {}} />,
      );
      expect(privy.linkTwitter).toHaveBeenCalledOnce();
    });

    it("refuses to link on an account with another Farcaster ID", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();
      privy.user = {
        id: "did:privy:email",
        linkedAccounts: [{ type: "farcaster", fid: 7 } as { type: string }],
      };
      const seen: PrivySnapshot[] = [];
      render(
        <PrivyRuntime
          appId="test-app"
          miniApp={false}
          onSnapshot={(snapshot) => seen.push(snapshot)}
        />,
      );

      await waitFor(() =>
        expect(seen.at(-1)?.x?.error).toBe(
          "Sign in with the Farcaster account you use in the mini app to link X.",
        ),
      );
      expect(privy.linkTwitter).not.toHaveBeenCalled();
    });

    it("refuses to link on an account with no Farcaster", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();

      await snapshotFor(false);

      expect(privy.linkTwitter).not.toHaveBeenCalled();
    });

    it("drops the request when X is already linked", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();
      privy.user = {
        id: "did:privy:me",
        linkedAccounts: [
          { type: "farcaster", fid: 42 } as { type: string },
          { type: "twitter_oauth" },
        ],
      };

      await snapshotFor(false);

      await waitFor(() => expect(pendingLinkRequest("twitter")).toBeNull());
      expect(privy.linkTwitter).not.toHaveBeenCalled();
    });

    it("keeps the request and warns when another account already has X", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();
      privy.user = {
        id: "did:privy:x-login",
        linkedAccounts: [{ type: "twitter_oauth" }],
      };
      const seen: PrivySnapshot[] = [];
      render(
        <PrivyRuntime
          appId="test-app"
          miniApp={false}
          onSnapshot={(snapshot) => seen.push(snapshot)}
        />,
      );

      await waitFor(() => expect(seen.at(-1)?.x?.error).toMatch(/Farcaster/));
      expect(pendingLinkRequest("twitter")).not.toBeNull();
    });

    it("refuses the row's button on the wrong account", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();

      const snapshot = await snapshotFor(false);
      act(() => snapshot.x?.link());

      expect(privy.linkTwitter).not.toHaveBeenCalled();
    });

    it("refuses the second tab on the wrong account", async () => {
      window.history.replaceState(null, "", MARKED);
      captureLinkRequest();
      const open = vi.spyOn(window, "open");
      try {
        const snapshot = await snapshotFor(false);
        act(() => snapshot.x?.linkInNewTab());

        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    });
  });

  it("offers Discord at login", async () => {
    await snapshotFor(false);

    const config = providerConfig.mock.calls.at(-1)?.[0] as {
      loginMethods: string[];
    };
    expect(config.loginMethods).toContain("discord");
  });

  it("returns a Discord link to the profile page that started it", async () => {
    window.history.replaceState(null, "", "/profile");
    try {
      const snapshot = await snapshotFor(false);
      expect(snapshot.discord).toMatchObject({ linked: false, username: null });
      snapshot.discord.link();

      expect(privy.linkDiscord).toHaveBeenCalledOnce();
      expect(consumeOAuthReturnPath()).toBe("/profile");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("puts a failed link's error on its own provider only", async () => {
    const seen: PrivySnapshot[] = [];
    renderCollecting(seen);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    act(() => {
      for (const callbacks of privy.linkCallbacks) {
        callbacks.onError?.("exited_link_flow", { linkMethod: "discord" });
      }
    });

    const last = seen.at(-1);
    expect(last?.discord.error).toBe(
      "Couldn't link Discord. Please try again.",
    );
    expect(last?.x.error).toBeNull();
    expect(last?.farcaster.error).toBeNull();
  });

  it.each([
    ["X", "twitter", (s: PrivySnapshot) => s.x],
    ["Discord", "discord", (s: PrivySnapshot) => s.discord],
    ["Farcaster", "farcaster", (s: PrivySnapshot) => s.farcaster],
  ] as const)(
    "tells the %s row that another account holds it, not to retry",
    async (label, linkMethod, row) => {
      const seen: PrivySnapshot[] = [];
      renderCollecting(seen);
      await waitFor(() => expect(seen.length).toBeGreaterThan(0));
      vi.spyOn(console, "warn").mockImplementation(() => {});

      act(() => {
        for (const callbacks of privy.linkCallbacks) {
          callbacks.onError?.("linked_to_another_user", { linkMethod });
        }
      });

      expect(row(seen.at(-1) as PrivySnapshot).error).toBe(
        `This ${label} account belongs to another League.fun account. Link a different ${label} account.`,
      );
    },
  );

  it("reports Privy login, link and wallet-creation errors by code", async () => {
    await snapshotFor(false);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    act(() => {
      for (const callbacks of privy.loginCallbacks) {
        callbacks.onError?.("invalid_data");
      }
      for (const callbacks of privy.createWalletCallbacks) {
        callbacks.onError?.("embedded_wallet_create_error");
      }
      for (const callbacks of privy.linkCallbacks) {
        callbacks.onError?.("failed_to_link_account", {
          linkMethod: "twitter",
        });
      }
    });

    expect(capturePrivyError).toHaveBeenCalledWith("login", "invalid_data");
    expect(capturePrivyError).toHaveBeenCalledWith(
      "create_wallet",
      "embedded_wallet_create_error",
    );
    expect(capturePrivyError).toHaveBeenCalledWith(
      "link",
      "failed_to_link_account",
    );
  });

  it("builds the WEB adapter outside a mini app", async () => {
    const snapshot = await snapshotFor(false);

    expect(snapshot.adapter.kind).toBe("web");
    expect(snapshot.walletAddress).toBe(EMBEDDED);
  });

  it("claims from a linked MetaMask connector on the app chain without sponsorship", async () => {
    const external = connectedWallet(EXTERNAL, "metamask");
    external.chainId = "eip155:1";
    external.switchChain = vi.fn().mockResolvedValue(undefined);
    privy.user.linkedAccounts = [
      {
        type: "wallet",
        address: EXTERNAL,
        walletClientType: "metamask",
      } as never,
    ];
    privy.wallets = [connectedWallet(EMBEDDED), external];

    const snapshot = await snapshotFor(false);
    expect(snapshot.linkedExternalWallets).toEqual([
      { address: EXTERNAL, connected: true },
    ]);
    await snapshot.adapter.sendTransaction({
      to: HOST_WALLET,
      from: EXTERNAL,
      allowLinkedExternalWallet: true,
    });
    expect(external.switchChain).toHaveBeenCalledWith(env.chain.id);
    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: HOST_WALLET, chainId: env.chain.id }),
      expect.objectContaining({ address: EXTERNAL, sponsor: false }),
    );
  });

  it("signs typed data on the linked MetaMask connector after switching its chain", async () => {
    const order: string[] = [];
    const request = vi.fn(async () => {
      order.push("sign");
      return `0x${"11".repeat(65)}`;
    });
    const external = connectedWallet(EXTERNAL, "metamask");
    external.chainId = "eip155:1";
    external.switchChain = vi.fn(async () => {
      order.push("switch");
    });
    external.getEthereumProvider = vi.fn().mockResolvedValue({ request });
    privy.user.linkedAccounts = [
      {
        type: "wallet",
        address: EXTERNAL,
        walletClientType: "metamask",
      } as never,
    ];
    privy.wallets = [connectedWallet(EMBEDDED), external];

    const snapshot = await snapshotFor(false);
    const signature = await snapshot.adapter.signTypedData?.(
      {
        domain: {
          name: "USD Coin",
          version: "2",
          chainId: env.chain.id,
          verifyingContract: HOST_WALLET,
        },
        types: { Ping: [{ name: "value", type: "uint256" }] },
        primaryType: "Ping",
        message: { value: 5n },
      },
      EXTERNAL,
    );

    expect(signature).toBe(`0x${"11".repeat(65)}`);
    expect(order).toEqual(["switch", "sign"]);
    expect(request).toHaveBeenCalledWith({
      method: "eth_signTypedData_v4",
      params: [EXTERNAL, expect.any(String)],
    });
    const json = JSON.parse(
      (request.mock.calls[0] as unknown as [{ params: [string, string] }])[0]
        .params[1],
    );
    expect(json.message.value).toBe("5");
    // A v4 signer hashes the domain from this list, in this order.
    expect(json.types.EIP712Domain).toEqual([
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ]);
  });

  it("builds the FARCASTER adapter inside one", async () => {
    const snapshot = await snapshotFor(true);
    expect(snapshot.adapter.kind).toBe("farcaster");
  });

  it("keeps identity the DID on BOTH surfaces", async () => {
    // Invariant 1. A DID that differed per surface would strand the player on
    // a second account when they open the mini app.
    for (const miniApp of [false, true]) {
      cleanup();
      const snapshot = await snapshotFor(miniApp);
      expect(await snapshot.adapter.getDid()).toBe("did:privy:me");
      expect(await snapshot.adapter.getAuthToken()).toBe("jwt");
    }
  });

  it("takes the wallet from the HOST in a mini app, not from Privy", async () => {
    chainFlags.signer = "host";
    // Privy embedded wallets do not exist inside a Farcaster host, so
    // reporting one shows the player an address they cannot sign with.
    publishMiniAppPort({
      signIn: () => Promise.resolve(),
      getHostChains: () => Promise.resolve([31337]),
      getHostWalletAddress: () => HOST_WALLET,
      connect: () => Promise.resolve(),
      sendTransaction: () => Promise.resolve("0xfeed"),
    });

    const snapshot = await snapshotFor(true);
    expect(await snapshot.adapter.getActiveWalletAddress()).toBe(HOST_WALLET);
  });

  it("refuses to sign before the mini app runtime has published a wallet", async () => {
    chainFlags.signer = "host";
    // The placeholder port refuses rather than queueing: a promise resolving
    // minutes later leaves a join sheet spinning over real money.
    const snapshot = await snapshotFor(true);

    await expect(
      snapshot.adapter.sendTransaction({
        to: "0x1111111111111111111111111111111111111111",
      }),
    ).rejects.toBeDefined();
  });

  /**
   * The chain gate must not answer "this client cannot sign" while the only
   * thing missing is our own runtime chunk.
   *
   * `MiniAppNotice` holds this answer with `staleTime: Infinity`, so a read
   * taken from the placeholder port pins the read-only banner for the whole
   * session over a wallet that signs perfectly well. `PrivyRuntime` mounts as
   * soon as detection answers and passes `MiniApp={null}` until the chunk
   * lands, so that window is real on every cold start.
   */
  it("waits for the runtime's wallet before answering the chain gate", async () => {
    chainFlags.signer = "host";
    inHost.value = true;
    const snapshot = await snapshotFor(true);

    const gate = snapshot.adapter.canTransact(31337);
    let answer: boolean | null = null;
    void gate.then((value) => {
      answer = value;
    });

    // Let every microtask run. A gate that reads the placeholder port has
    // answered `false` by now, and that is the answer which gets cached.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answer).toBeNull();

    publishMiniAppPort({
      signIn: () => Promise.resolve(),
      getHostChains: () => Promise.resolve([31337]),
      getHostWalletAddress: () => HOST_WALLET,
      connect: () => Promise.resolve(),
      sendTransaction: () => Promise.resolve("0xfeed"),
    });

    await expect(gate).resolves.toBe(true);
  });

  it("still reports NO when the host itself signs on no chain we use", async () => {
    chainFlags.signer = "host";
    // The genuine answer, which stays cacheable for the session.
    inHost.value = true;
    publishMiniAppPort({
      signIn: () => Promise.resolve(),
      getHostChains: () => Promise.resolve([8453]),
      getHostWalletAddress: () => HOST_WALLET,
      connect: () => Promise.resolve(),
      sendTransaction: () => Promise.resolve("0xfeed"),
    });
    const snapshot = await snapshotFor(true);

    await expect(snapshot.adapter.canTransact(31337)).resolves.toBe(false);
  });
});

describe("gas sponsorship follows the wallet", () => {
  it("sponsors the embedded wallet we created", async () => {
    // PRODUCT.md §2: a new player needs no crypto knowledge, which is
    // impossible if they must buy ETH before joining a free league.
    const snapshot = await snapshotFor(false);

    expect(await snapshot.adapter.gasPolicy()).toBe("sponsored");
    await snapshot.adapter.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
    });
    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sponsor: true }),
    );
  });

  it("does not ASK on a chain with no paymaster — the wallet pays, and still signs silently", async () => {
    // On a chain with no paymaster, asking for sponsorship fails the send
    // before it signs ("Gas sponsorship is not configured for chain
    // eip155:31337"). The chain record says whether the paymaster exists
    // there, and it changes the ask, not who may sign without a modal.
    chainFlags.gasSponsored = false;
    const snapshot = await snapshotFor(false);

    expect(await snapshot.adapter.gasPolicy()).toBe("self");
    await snapshot.adapter.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
      signing: "auto",
    });
    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sponsor: false,
        uiOptions: expect.objectContaining({ showWalletUIs: false }),
      }),
    );
  });

  it("does NOT sponsor when there is no embedded wallet", async () => {
    // A player who signed in with an external wallet brought their own gas.
    privy.wallets = [connectedWallet(EXTERNAL, "metamask")];
    const snapshot = await snapshotFor(false);

    expect(await snapshot.adapter.gasPolicy()).toBe("self");
  });

  it("sponsors the embedded wallet after MetaMask login", async () => {
    privy.wallets = [
      connectedWallet(EXTERNAL, "metamask"),
      connectedWallet(EMBEDDED),
    ];
    const snapshot = await snapshotFor(false);

    expect(snapshot.walletAddress).toBe(EMBEDDED);
    expect(snapshot.embeddedWallets).toEqual([
      { address: EMBEDDED, walletIndex: null, connected: true },
    ]);
    expect(await snapshot.adapter.gasPolicy()).toBe("sponsored");
    await snapshot.adapter.sendTransaction({ to: HOST_WALLET });
    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ address: EMBEDDED, sponsor: true }),
    );
  });

  it("never sponsors under the host signer — the host wallet is the player's own", async () => {
    chainFlags.signer = "host";
    const snapshot = await snapshotFor(true);
    expect(await snapshot.adapter.gasPolicy()).toBe("self");
  });
});

describe("what the signing confirmation says", () => {
  it("forwards the intent into Privy's modal instead of raw calldata", async () => {
    const snapshot = await snapshotFor(false);

    await snapshot.adapter.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
      intent: {
        title: "Claim 40.00 USDC",
        description: "Transfers 40.00 USDC to 0x0000…00aa",
        action: "Claim",
      },
    });

    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        uiOptions: {
          description: "Transfers 40.00 USDC to 0x0000…00aa",
          // v3 shows the short summary in the details accordion, so `title`
          // would only rename the accordion.
          transactionInfo: { action: "Claim 40.00 USDC" },
          buttonText: "Claim",
        },
      }),
    );
  });

  it("sends no uiOptions at all for a send with neither copy nor a signing mode", async () => {
    // Privy renders its own default rather than an empty modal.
    const snapshot = await snapshotFor(false);

    await snapshot.adapter.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
    });

    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.not.objectContaining({ uiOptions: expect.anything() }),
    );
  });

  it("turns `signing: auto` into showWalletUIs: false for the embedded wallet", async () => {
    // In the two-click join the app's own sheet is the confirmation, so Privy (owner, 2026-09-03).
    // is asked not to open one of its own. See docs/DECISIONS.md.
    const snapshot = await snapshotFor(false);

    await snapshot.adapter.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
      signing: "auto",
      intent: {
        title: "Join for 5.00 USDC",
        description: "Calls applyLeague() on the Gateway.",
      },
    });

    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        uiOptions: {
          description: "Calls applyLeague() on the Gateway.",
          transactionInfo: { action: "Join for 5.00 USDC" },
          showWalletUIs: false,
        },
      }),
    );
  });

  it("carries showWalletUIs even when the send has NO copy to show", async () => {
    // `uiOptions` built only when an intent is present drops the suppression
    // for a send that asks for silence and nothing else, and a modal the app
    // promised would not appear is worse than no promise.
    const snapshot = await snapshotFor(false);

    await snapshot.adapter.sendTransaction({
      to: "0x1111111111111111111111111111111111111111",
      signing: "auto",
    });

    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ uiOptions: { showWalletUIs: false } }),
    );
  });

  // "an external wallet is never told to stay silent" is `WebHostAdapter`'s
  // rule and is asserted there (host.test.ts, "silent signing"). From here the
  // send cannot be issued at all, because `useSessionWallet` reports no
  // address for an account with no embedded wallet.
});

describe("a link that Privy rejects", () => {
  it.each([
    ["X", privy.linkTwitter, (s: PrivySnapshot) => s.x],
    ["Discord", privy.linkDiscord, (s: PrivySnapshot) => s.discord],
    ["Farcaster", privy.linkFarcaster, (s: PrivySnapshot) => s.farcaster],
  ])("shows the %s row an error", async (label, method, row) => {
    method.mockRejectedValue(new Error("User already has an account"));
    const seen: PrivySnapshot[] = [];
    render(
      <PrivyRuntime
        appId="test-app"
        miniApp={false}
        onSnapshot={(snapshot) => seen.push(snapshot)}
      />,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    const latest = () => row(seen.at(-1) as PrivySnapshot);

    act(() => latest()?.link());

    await waitFor(() =>
      expect(latest()?.error).toBe(`Couldn't link ${label}. Please try again.`),
    );
  });
});

describe("the Farcaster pre-link", () => {
  it("reports an unlinked account, and a way to link it", async () => {
    const snapshot = await snapshotFor(false);

    expect(snapshot.farcaster.linked).toBe(false);
    snapshot.farcaster.link();
    expect(privy.linkFarcaster).toHaveBeenCalledTimes(1);
  });

  it("reports the handle once Privy has one linked", async () => {
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [
        { type: "farcaster", username: "player", fid: 99 } as never,
      ],
    };
    const snapshot = await snapshotFor(false);

    expect(snapshot.farcaster).toMatchObject({
      linked: true,
      username: "player",
      fid: 99,
    });
  });
});

describe("the session wallet is a session attribute", () => {
  it("picks the embedded wallet deterministically when there are two", async () => {
    // A user with two embedded wallets must not see their address flip between
    // sessions with array order.
    privy.wallets = [
      connectedWallet("0x00000000000000000000000000000000000000ff"),
      connectedWallet("0x000000000000000000000000000000000000000a"),
    ];
    const snapshot = await snapshotFor(false);

    expect(snapshot.walletAddress).toBe(
      "0x000000000000000000000000000000000000000a",
    );
  });

  it("uses linked HD indices when connected wallets omit them", async () => {
    const index0 = "0x00000000000000000000000000000000000000ff";
    const index1 = "0x000000000000000000000000000000000000000a";
    privy.user.linkedAccounts = [
      {
        type: "wallet",
        address: index0,
        walletClientType: "privy",
        walletIndex: 0,
      } as never,
      {
        type: "wallet",
        address: index1,
        walletClientType: "privy",
        walletIndex: 1,
      } as never,
    ];
    privy.wallets = [connectedWallet(index1), connectedWallet(index0)];
    const snapshot = await snapshotFor(false);

    expect(snapshot.walletAddress).toBe(index0);
    expect(
      snapshot.embeddedWallets.map((wallet) => wallet.walletIndex),
    ).toEqual([0, 1]);
    expect(await snapshot.adapter.gasPolicy()).toBe("sponsored");
    await snapshot.adapter.sendTransaction({ to: HOST_WALLET });
    expect(privy.sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ address: index0, sponsor: true }),
    );
  });

  it("waits for index 0 instead of signing from a connected index 1", async () => {
    const index0 = "0x00000000000000000000000000000000000000ff";
    const index1 = "0x000000000000000000000000000000000000000a";
    privy.user.linkedAccounts = [
      {
        type: "wallet",
        address: index0,
        walletClientType: "privy",
        walletIndex: 0,
      } as never,
      {
        type: "wallet",
        address: index1,
        walletClientType: "privy",
        walletIndex: 1,
      } as never,
    ];
    privy.wallets = [connectedWallet(index1)];
    const snapshot = await snapshotFor(false);

    expect(snapshot.walletAddress).toBeNull();
    expect(await snapshot.adapter.gasPolicy()).toBe("self");
    await expect(
      snapshot.adapter.sendTransaction({ to: HOST_WALLET }),
    ).rejects.toBeDefined();
    expect(privy.sendTransaction).not.toHaveBeenCalled();
  });

  it("reports no wallet at all when Privy has hydrated none", async () => {
    privy.wallets = [];
    const snapshot = await snapshotFor(false);

    expect(snapshot.walletAddress).toBeNull();
    expect(await snapshot.adapter.gasPolicy()).toBe("self");
  });
});

/**
 * The render loop that takes every sign-in down: "Maximum update depth
 * exceeded", thrown from this file's chunk.
 *
 * A `link` rebuilt whenever Privy hands back a new `linkFarcaster` makes
 * `farcaster` and `x` new objects on every render, and both are dependencies
 * of the effect that reports the snapshot upward into parent state. Render,
 * report, setState, render.
 *
 * What the player sees names none of it: no adapter is ever published, so
 * `whenHostAdapter()` times out after 20s and the app blames the wallet SDK.
 */
function renderCollecting(seen: PrivySnapshot[]) {
  // Stable, exactly as AppProviders' `setSnapshot` is. An unstable callback
  // here would be a second loop of its own and would mask the one under test.
  const onSnapshot = (snapshot: PrivySnapshot) => {
    seen.push(snapshot);
  };
  const view = () => (
    <PrivyRuntime appId="test-app" miniApp={false} onSnapshot={onSnapshot} />
  );
  const { rerender } = render(view());
  return () => rerender(view());
}

/**
 * The cap is what makes the loop testable. React never raises "Maximum update
 * depth exceeded" for an effect-driven update: it spins until vitest dies of
 * heap exhaustion, taking every other result in this file with it. Past the
 * cap the holder stops storing, so a regression fails on the count instead.
 */
const RENDER_CAP = 20;

function SnapshotHolder({ renders }: { renders: { count: number } }) {
  // AppProviders' wiring, and the half the tests above do not have:
  // `onSnapshot` is a setState, which is what turns churn into a loop.
  const [snapshot, setSnapshot] = useState<PrivySnapshot | null>(null);
  renders.count += 1;
  const store = useCallback(
    (next: PrivySnapshot) => {
      if (renders.count > RENDER_CAP) return;
      setSnapshot(next);
    },
    [renders],
  );
  return (
    <>
      <PrivyRuntime appId="test-app" miniApp={false} onSnapshot={store} />
      {snapshot ? "signed in" : "waiting"}
    </>
  );
}

describe("stability under Privy's identity churn", () => {
  it("reports ONE snapshot however often Privy re-renders", async () => {
    const seen: PrivySnapshot[] = [];
    const rerender = renderCollecting(seen);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));

    for (let i = 0; i < 5; i++) rerender();

    // Nothing the snapshot carries changed here, only the identities Privy
    // handed back. A second report is the loop, caught one render in.
    expect(seen).toHaveLength(1);
  });

  it("reports ONE snapshot when Privy rebuilds the linked accounts too", async () => {
    // The other half of the same loop: memoizing `farcaster` and `x` on
    // `account`'s object identity churns even with a stable `link`, because
    // `.find()` returns a new object every time Privy rebuilds `user`.
    privy.user = {
      id: "did:privy:me",
      linkedAccounts: [
        { type: "farcaster", username: "player", fid: 99 } as never,
        { type: "twitter_oauth", username: "@player" } as never,
        { type: "discord_oauth", username: "player#0" } as never,
      ],
    };
    const seen: PrivySnapshot[] = [];
    const rerender = renderCollecting(seen);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));

    for (let i = 0; i < 5; i++) rerender();

    expect(seen).toHaveLength(1);
    // Stabilising must not cost the values themselves.
    expect(seen[0]?.farcaster).toMatchObject({ linked: true, fid: 99 });
    expect(seen[0]?.x.handle).toBe("player");
    expect(seen[0]?.discord).toMatchObject({
      linked: true,
      username: "player",
    });
  });

  it("does not drive a parent that stores the snapshot into a render loop", () => {
    const renders = { count: 0 };

    // With the loop this throws "Maximum update depth exceeded" instead of
    // settling.
    render(<SnapshotHolder renders={renders} />);

    expect(renders.count).toBeLessThan(5);
  });
});

describe("card wallet proof", () => {
  it("passes the exact challenge and destination to Privy", async () => {
    privy.signMessage.mockResolvedValue({ signature: "0x1234" });
    const snapshot = await snapshotFor(false);
    await expect(
      snapshot.adapter.signMessage?.(
        "Exact provider challenge\nNonce: 123",
        EMBEDDED,
      ),
    ).resolves.toBe("0x1234");
    expect(privy.signMessage).toHaveBeenCalledWith(
      { message: "Exact provider challenge\nNonce: 123" },
      { address: EMBEDDED },
    );
  });
});

describe("Privy's deposit modal", () => {
  it("passes the request through and returns the crypto outcome", async () => {
    privy.depositFunds
      .mockReset()
      .mockResolvedValue({ method: "crypto", status: "completed" });
    const snapshot = await snapshotFor(false);
    const request = {
      destination: { asset: "0xusdc", chain: "eip155:31337", wallet: EMBEDDED },
      crypto: {
        source: { mode: "include" as const, values: [] },
      },
    };
    await expect(snapshot.depositFunds?.(request)).resolves.toBe("completed");
    expect(privy.depositFunds).toHaveBeenCalledWith(request);
  });

  it("is absent in a mini app", async () => {
    const snapshot = await snapshotFor(true);
    expect(snapshot.depositFunds).toBeNull();
  });
});
