import { describe, expect, it, vi } from "vitest";
import { EmbeddedHostAdapter } from "./EmbeddedHostAdapter.ts";
import { FarcasterHostAdapter } from "./FarcasterHostAdapter.ts";
import { HostTxError, type SolanaTransactionRequest } from "./HostAdapter.ts";
import { type PrivyBridge, WebHostAdapter } from "./WebHostAdapter.ts";

const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

function request(
  overrides: Partial<SolanaTransactionRequest> = {},
): SolanaTransactionRequest {
  return {
    encoding: "solana",
    chain: SOLANA_KEY,
    deploymentId: "lfd1_solana",
    from: SOL_WALLET,
    instructions: [{ program: "Program", accounts: [], data: "AA==" }],
    ...overrides,
  };
}

function bridge(overrides: Partial<PrivyBridge> = {}): PrivyBridge {
  return {
    ready: true,
    authenticated: true,
    did: "did:privy:abc",
    walletAddress: WALLET,
    canSponsor: true,
    solanaWalletAddress: SOL_WALLET,
    solanaSponsorship: () => true,
    sendSolanaTransaction: vi.fn().mockResolvedValue({ signature: "sig1" }),
    login: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    getAccessToken: vi.fn().mockResolvedValue("jwt"),
    sendTransaction: vi.fn().mockResolvedValue({ hash: "0xabc" }),
    ...overrides,
  };
}

function adapter(overrides: Partial<PrivyBridge> = {}) {
  const b = bridge(overrides);
  return {
    bridge: b,
    adapter: new WebHostAdapter({
      bridge: b,
      receipts: { waitForTransactionReceipt: vi.fn() },
      chainId: 8453,
    }),
  };
}

describe("WebHostAdapter — Solana", () => {
  it("reports the Solana wallet only while signed in", async () => {
    expect(await adapter().adapter.getSolanaWalletAddress()).toBe(SOL_WALLET);
    expect(
      await adapter({ authenticated: false }).adapter.getSolanaWalletAddress(),
    ).toBeNull();
    expect(
      await adapter({
        solanaWalletAddress: undefined,
      }).adapter.getSolanaWalletAddress(),
    ).toBeNull();
  });

  it("sends through the bridge, sponsored and silent when asked", async () => {
    const t = adapter();
    const result = await t.adapter.sendTransaction(
      request({ signing: "auto" }),
    );
    expect(result).toEqual({ encoding: "solana", signature: "sig1" });
    expect(t.bridge.sendSolanaTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ from: SOL_WALLET }),
      { sponsor: true, silent: true },
    );
  });

  it("prompts by default and pays its own fee where no sponsor exists", async () => {
    const t = adapter({ solanaSponsorship: () => false });
    await t.adapter.sendTransaction(request());
    expect(t.bridge.sendSolanaTransaction).toHaveBeenCalledWith(
      expect.anything(),
      { sponsor: false, silent: false },
    );
  });

  it("refuses a request built for another wallet", async () => {
    await expect(
      adapter().adapter.sendTransaction(request({ from: "Other" })),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("refuses without a Solana wallet or a bridge that signs", async () => {
    await expect(
      adapter({ solanaWalletAddress: null }).adapter.sendTransaction(request()),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      adapter({ sendSolanaTransaction: undefined }).adapter.sendTransaction(
        request(),
      ),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("says the sponsorship failed rather than asking for SOL", async () => {
    const t = adapter({
      sendSolanaTransaction: vi
        .fn()
        .mockRejectedValue(new Error("insufficient lamports 0, need 5000")),
    });
    await expect(t.adapter.sendTransaction(request())).rejects.toMatchObject({
      kind: "sponsorship_unavailable",
      nonRetryable: false,
    });
  });

  it("classifies a program failure as a revert", async () => {
    const t = adapter({
      solanaSponsorship: undefined,
      sendSolanaTransaction: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error processing Instruction 1: custom program error: 0x1771",
          ),
        ),
    });
    const failure = await t.adapter
      .sendTransaction(request())
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostTxError);
    expect(failure).toMatchObject({ kind: "reverted" });
  });
});

describe("WebHostAdapter — Solana deposit from a brought wallet", () => {
  const BROUGHT = "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV";

  it("sends from a connected brought wallet, prompting and unsponsored", async () => {
    const t = adapter({
      linkedSolanaWallets: [{ address: BROUGHT, connected: true }],
    });
    await t.adapter.sendTransaction(
      request({
        from: BROUGHT,
        signing: "auto",
        allowLinkedExternalWallet: true,
      }),
    );
    expect(t.bridge.sendSolanaTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ from: BROUGHT }),
      { sponsor: false, silent: false },
    );
  });

  it("refuses a brought wallet without the flag", async () => {
    const t = adapter({
      linkedSolanaWallets: [{ address: BROUGHT, connected: true }],
    });
    await expect(
      t.adapter.sendTransaction(request({ from: BROUGHT })),
    ).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("active wallet changed"),
    });
    expect(t.bridge.sendSolanaTransaction).not.toHaveBeenCalled();
  });

  it("asks to connect a linked wallet that is not connected", async () => {
    const t = adapter({
      linkedSolanaWallets: [{ address: BROUGHT, connected: false }],
    });
    await expect(
      t.adapter.sendTransaction(
        request({ from: BROUGHT, allowLinkedExternalWallet: true }),
      ),
    ).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("Connect the wallet you pay from"),
    });
    expect(t.bridge.sendSolanaTransaction).not.toHaveBeenCalled();
  });

  it("refuses an address that is not linked, even with the flag", async () => {
    const t = adapter({ linkedSolanaWallets: [] });
    await expect(
      t.adapter.sendTransaction(
        request({ from: BROUGHT, allowLinkedExternalWallet: true }),
      ),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("does not remap a fee shortfall to a sponsorship failure", async () => {
    const t = adapter({
      linkedSolanaWallets: [{ address: BROUGHT, connected: true }],
      sendSolanaTransaction: vi
        .fn()
        .mockRejectedValue(new Error("insufficient lamports 0, need 5000")),
    });
    await expect(
      t.adapter.sendTransaction(
        request({ from: BROUGHT, allowLinkedExternalWallet: true }),
      ),
    ).rejects.toMatchObject({ kind: "insufficient_funds" });
  });
});

describe("surfaces without a Solana wallet", () => {
  it("report none", async () => {
    const embedded = new EmbeddedHostAdapter({
      provider: null,
      receipts: { waitForTransactionReceipt: vi.fn() },
      chainId: 8453,
    });
    expect(await embedded.getSolanaWalletAddress()).toBeNull();
    const farcaster = new FarcasterHostAdapter({
      bridge: {
        isInMiniApp: () => Promise.resolve(true),
        getDid: () => Promise.resolve(null),
        getAuthToken: () => Promise.resolve(null),
        signIn: () => Promise.resolve(),
        logout: () => Promise.resolve(),
        openUrl: () => Promise.resolve(),
        getHostChains: () => Promise.resolve([8453]),
        getHostWalletAddress: () => Promise.resolve(null),
        connect: () => Promise.resolve(),
        sendTransaction: () => Promise.resolve("0x1"),
      },
      receipts: { waitForTransactionReceipt: vi.fn() },
      chainId: 8453,
    } as never);
    expect(await farcaster.getSolanaWalletAddress()).toBeNull();
  });
});
