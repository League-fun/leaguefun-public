import { describe, expect, it, vi } from "vitest";
import { EmbeddedHostAdapter } from "./EmbeddedHostAdapter.ts";
import { FarcasterHostAdapter } from "./FarcasterHostAdapter.ts";
import {
  evmTransactionHash,
  HostTxError,
  isWarmupTimeout,
  StubHostAdapter,
} from "./HostAdapter.ts";
import {
  classifyTxErrorKind,
  describeTxError,
  toHostTxError,
  unlessProvablyUnsent,
} from "./txErrors.ts";
import {
  type PrivyBridge,
  type ReceiptWaiter,
  WebHostAdapter,
} from "./WebHostAdapter.ts";

const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const OTHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const TO = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const CHAIN_ID = 31337;

describe("classifyTxErrorKind", () => {
  it("recognises rejection by EIP-1193 code and by prose", () => {
    expect(classifyTxErrorKind({ code: 4001 })).toBe("rejected");
    expect(classifyTxErrorKind({ code: "ACTION_REJECTED" })).toBe("rejected");
    expect(classifyTxErrorKind(new Error("User rejected the request"))).toBe(
      "rejected",
    );
    expect(classifyTxErrorKind(new Error("user denied transaction"))).toBe(
      "rejected",
    );
  });

  it("recognises a declined Solana wallet prompt, but not an unsubmitted send", () => {
    const mwa = (code: number) =>
      new Error("wallet error", { cause: { code } });
    expect(classifyTxErrorKind(mwa(-3))).toBe("rejected");
    expect(classifyTxErrorKind(mwa(-4))).toBe("unknown");
    expect(unlessProvablyUnsent(mwa(-4)).nonRetryable).toBe(true);
    expect(classifyTxErrorKind(new Error("User declined the request"))).toBe(
      "rejected",
    );
    expect(
      classifyTxErrorKind(
        new Error(
          "Transaction results in an account with insufficient funds for rent",
        ),
      ),
    ).toBe("insufficient_funds");
  });

  it("unwraps a code nested one level down, as wagmi wraps it", () => {
    expect(classifyTxErrorKind({ cause: { code: 4001 } })).toBe("rejected");
  });

  it("recognises the money and network failures", () => {
    expect(classifyTxErrorKind(new Error("insufficient funds for gas"))).toBe(
      "insufficient_funds",
    );
    expect(
      classifyTxErrorKind(new Error("transfer amount exceeds balance")),
    ).toBe("insufficient_funds");
    expect(classifyTxErrorKind({ code: 4902 })).toBe("wrong_chain");
    expect(classifyTxErrorKind(new Error("unsupported chain"))).toBe(
      "wrong_chain",
    );
  });

  it("recognises contract reverts, including our named errors", () => {
    expect(classifyTxErrorKind(new Error("execution reverted"))).toBe(
      "reverted",
    );
    expect(classifyTxErrorKind(new Error("VoucherExpired()"))).toBe("reverted");
    expect(classifyTxErrorKind(new Error("AlreadyInLeague()"))).toBe(
      "reverted",
    );
  });

  it("reads viem's shortMessage/details, not just message", () => {
    const viemish = Object.assign(new Error("Transaction failed"), {
      shortMessage: "User rejected the request.",
    });
    expect(classifyTxErrorKind(viemish)).toBe("rejected");
  });

  it("reads a wallet that lacks the method as unavailable", () => {
    expect(classifyTxErrorKind({ code: 4200 })).toBe("unavailable");
    expect(classifyTxErrorKind({ cause: { code: -32601 } })).toBe(
      "unavailable",
    );
    expect(classifyTxErrorKind({ code: -32004 })).toBe("unavailable");
    expect(
      classifyTxErrorKind(
        new Error("Method eth_signTypedData_v4 not supported"),
      ),
    ).toBe("unavailable");
    expect(
      classifyTxErrorKind(
        new Error("The method is not supported by this wallet"),
      ),
    ).toBe("unavailable");
    expect(classifyTxErrorKind(new Error("unsupported method"))).toBe(
      "unavailable",
    );
    // Too broad to mean a missing method.
    expect(
      classifyTxErrorKind(new Error("This wallet does not support Base")),
    ).toBe("unknown");
  });

  it("falls back to unknown rather than guessing", () => {
    expect(classifyTxErrorKind(new Error("something odd"))).toBe("unknown");
    expect(classifyTxErrorKind(null)).toBe("unknown");
  });
});

describe("toHostTxError", () => {
  it("marks timeouts non-retryable because they may be post-broadcast", () => {
    const error = toHostTxError(new Error("request timed out"));
    expect(error.kind).toBe("timeout");
    expect(error.nonRetryable).toBe(true);
  });

  it("keeps a Privy warm-up timeout retryable — it fails before broadcast", () => {
    // The exact shape v1 retried: the wallet-auth call times out first.
    for (const message of [
      "<no response> [TimeoutError]: The operation was aborted due to timeout",
      "POST /api/v1/wallets/authenticate timed out",
      "The operation was aborted due to timeout",
    ]) {
      const error = toHostTxError(new Error(message));
      expect(error.kind).toBe("timeout");
      expect(error.nonRetryable).toBe(false);
    }
  });

  it("marks Privy's API request timeout non-retryable — it names no call", () => {
    // From @privy-io/js-sdk-core 0.81.0, a Privy API call that passes its
    // 20 s limit fails with this message, not with an AbortError. It does not
    // say which call timed out, so it is no warm-up evidence (2026-09-08 #1,
    // 2026-11-30).
    const error = toHostTxError(
      new Error("The request timed out. Please try again."),
    );
    expect(error.kind).toBe("timeout");
    expect(error.nonRetryable).toBe(true);
  });

  it("stays non-retryable when a warm-up-shaped timeout carries a hash", () => {
    // A hash proves broadcast, so it wins over the message: a receipt wait
    // that fails with vendor prose must never read as safe to resend. This
    // is the test that fails if the hash clause is ever dropped.
    for (const message of [
      "<no response> [TimeoutError]: The operation was aborted due to timeout",
      "The operation was aborted due to timeout while waiting for receipt",
    ]) {
      const error = toHostTxError(new Error(message), { hash: "0xabc" });
      expect(error.kind).toBe("timeout");
      expect(error.hash).toBe("0xabc");
      expect(error.nonRetryable).toBe(true);
    }
  });

  it("applies the same rule to directly constructed errors", () => {
    // The constructor owns the verdict, so `new HostTxError` and
    // `toHostTxError` cannot disagree: a plain timeout and a hash-carrying
    // one stay non-retryable, and only a hashless warm-up failure clears it.
    expect(new HostTxError("timeout", "request timed out").nonRetryable).toBe(
      true,
    );
    expect(
      new HostTxError("timeout", "request timed out", { hash: "0xabc" })
        .nonRetryable,
    ).toBe(true);
    expect(
      new HostTxError("timeout", "POST /api/v1/wallets/authenticate timed out")
        .nonRetryable,
    ).toBe(false);
    expect(
      new HostTxError(
        "timeout",
        "POST /api/v1/wallets/authenticate timed out",
        { hash: "0xabc" },
      ).nonRetryable,
    ).toBe(true);
  });

  it("leaves definitively-failed kinds retryable", () => {
    expect(toHostTxError({ code: 4001 }).nonRetryable).toBe(false);
    expect(toHostTxError(new Error("execution reverted")).nonRetryable).toBe(
      false,
    );
  });

  it("passes an already-classified error through unchanged", () => {
    const original = new HostTxError("wrong_chain", "nope");
    expect(toHostTxError(original)).toBe(original);
  });

  it("gives every kind human copy", () => {
    for (const kind of [
      "rejected",
      "insufficient_funds",
      "wrong_chain",
      "reverted",
      "timeout",
      "unavailable",
      "sponsorship_unavailable",
    ] as const) {
      expect(describeTxError(new HostTxError(kind, "raw"))).not.toBe("raw");
    }
    // Unknown has nothing better to say than the underlying message.
    expect(describeTxError(new HostTxError("unknown", "raw"))).toBe("raw");
  });

  it("prints the verdict the timeout carries, not one copy for both", () => {
    expect(describeTxError(new HostTxError("timeout", "raw"))).toBe(
      "The wallet did not respond in time. Check your wallet before retrying — the transaction may already be on its way.",
    );
    expect(
      describeTxError(
        new HostTxError(
          "timeout",
          "POST /api/v1/wallets/authenticate timed out",
        ),
      ),
    ).toBe(
      "The wallet did not respond in time. Nothing was sent — you can safely try again.",
    );
  });
});

describe("isWarmupTimeout", () => {
  it("matches the wallet-auth call and vendor timeout prose", () => {
    expect(isWarmupTimeout("POST /api/v1/wallets/authenticate timed out")).toBe(
      true,
    );
    expect(
      isWarmupTimeout(
        "<no response> [TimeoutError]: The operation was aborted due to timeout",
      ),
    ).toBe(true);
  });

  it("does not match a plain timeout with no warm-up evidence", () => {
    expect(isWarmupTimeout("request timed out")).toBe(false);
    expect(isWarmupTimeout("Timed out while waiting for receipt")).toBe(false);
  });
});

function bridge(overrides: Partial<PrivyBridge> = {}): PrivyBridge {
  return {
    ready: true,
    authenticated: true,
    did: "did:privy:abc",
    walletAddress: WALLET,
    // The common case: a Privy embedded wallet we created, whose gas we pay.
    canSponsor: true,
    login: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    getAccessToken: vi.fn().mockResolvedValue("jwt-1"),
    sendTransaction: vi.fn().mockResolvedValue({ hash: "0xabc" }),
    ...overrides,
  };
}

function receipts(status: "success" | "reverted" = "success"): ReceiptWaiter {
  return {
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status }),
  };
}

describe("WebHostAdapter", () => {
  it("exposes the DID as identity and the wallet as a session attribute", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.getDid()).toBe("did:privy:abc");
    expect(await adapter.getActiveWalletAddress()).toBe(WALLET);
  });

  it("reports no identity and no wallet when unauthenticated", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge({ authenticated: false }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.getDid()).toBeNull();
    expect(await adapter.getActiveWalletAddress()).toBeNull();
    expect(await adapter.getAuthToken()).toBeNull();
  });

  it("treats a token refresh failure as logged out, not as an exception", async () => {
    // Throwing here would blank every public card on the page.
    const adapter = new WebHostAdapter({
      bridge: bridge({
        getAccessToken: vi.fn().mockRejectedValue(new Error("privy down")),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.getAuthToken()).toBeNull();
  });

  it("waits for the receipt so a broadcast is not mistaken for success", async () => {
    const waiter = receipts();
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: waiter,
      chainId: CHAIN_ID,
    });

    const result = await adapter.sendTransaction({ to: TO, data: "0x1234" });

    expect(result).toEqual({ encoding: "evm", hash: "0xabc" });
    expect(waiter.waitForTransactionReceipt).toHaveBeenCalledWith({
      hash: "0xabc",
      timeout: 120_000,
    });
  });

  it("hands the hash to onBroadcast before the receipt wait", async () => {
    const order: string[] = [];
    const waiter: ReceiptWaiter = {
      waitForTransactionReceipt: vi.fn(() => {
        order.push("wait");
        return Promise.resolve({ status: "success" as const });
      }),
    };
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: waiter,
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({
      to: TO,
      onBroadcast: (hash) => {
        order.push(`broadcast ${hash}`);
      },
    });

    expect(order).toEqual(["broadcast 0xabc", "wait"]);
  });

  it("fails the send with its hash when onBroadcast rejects", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({
        to: TO,
        onBroadcast: () => Promise.reject(new Error("storage full")),
      }),
    ).rejects.toMatchObject({ hash: "0xabc" });
  });

  it("adds the hash when onBroadcast rejects with a classified error", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({
        to: TO,
        onBroadcast: () =>
          Promise.reject(new HostTxError("unknown", "storage full")),
      }),
    ).rejects.toMatchObject({ kind: "unknown", hash: "0xabc" });
  });

  it("turns a reverted receipt into a reverted HostTxError", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts("reverted"),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "reverted",
      hash: "0xabc",
    });
  });

  it("refuses to sign from a wallet other than the one the calldata targets", async () => {
    // Vouchers are caller-bound: another account reverts after the user
    // already approved.
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({ to: TO, from: OTHER }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("refuses to transact without a wallet", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge({ walletAddress: null }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.canTransact(CHAIN_ID)).toBe(false);
    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("only claims it can transact on its configured chain", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.canTransact(CHAIN_ID)).toBe(true);
    expect(await adapter.canTransact(1)).toBe(false);
  });

  it("classifies a wallet rejection from the bridge", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge({
        sendTransaction: vi.fn().mockRejectedValue({ code: 4001 }),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "rejected",
    });
  });
});

describe("WebHostAdapter — secondary embedded wallets", () => {
  // Two embedded wallets on one DID. The claim and sweep flows sign from the
  // non-active one through this adapter, never a second signing path
  // (invariant 6).
  const twoWallets = [
    { address: WALLET, walletIndex: 0, connected: true },
    { address: OTHER, walletIndex: 1, connected: false },
  ] as const;

  it("signs from a listed secondary embedded wallet on the same DID", async () => {
    const sends = vi.fn().mockResolvedValue({ hash: "0xabc" });
    const adapter = new WebHostAdapter({
      bridge: bridge({ sendTransaction: sends, embeddedWallets: twoWallets }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({ to: TO, data: "0x1234", from: OTHER });

    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({ address: OTHER }),
    );
  });

  it("sponsors the gas for a secondary embedded wallet even when the active one is external", async () => {
    // A stranded duplicate typically holds 0 ETH. `canSponsor` describes the
    // active wallet; the secondary is ours by construction.
    const sends = vi.fn().mockResolvedValue({ hash: "0xabc" });
    const adapter = new WebHostAdapter({
      bridge: bridge({
        canSponsor: false,
        sendTransaction: sends,
        embeddedWallets: twoWallets,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({ to: TO, from: OTHER });

    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({ sponsor: true }),
    );
  });

  it("still refuses an address that is NOT an embedded wallet on the DID", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge({
        embeddedWallets: [{ address: WALLET, walletIndex: 0, connected: true }],
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({ to: TO, from: OTHER }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });
});

describe("WebHostAdapter — legacy external claims", () => {
  const linked = [{ address: OTHER, connected: true }] as const;

  it("switches the exact linked signer and claims with self-paid gas", async () => {
    const sends = vi.fn().mockResolvedValue({ hash: "0xabc" });
    const ensureExternalChain = vi.fn().mockResolvedValue(undefined);
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: linked,
        ensureExternalChain,
        sendTransaction: sends,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({
      to: TO,
      from: OTHER,
      allowLinkedExternalWallet: true,
    });
    expect(ensureExternalChain).toHaveBeenCalledWith(OTHER, CHAIN_ID);
    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({
        address: OTHER,
        chainId: CHAIN_ID,
        sponsor: false,
      }),
    );
  });

  it("preserves a wallet rejection during the chain switch", async () => {
    const sends = vi.fn();
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: linked,
        ensureExternalChain: vi.fn().mockRejectedValue({ code: 4001 }),
        sendTransaction: sends,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "rejected" });
    expect(sends).not.toHaveBeenCalled();
  });

  it("reports an unsupported target chain before signing", async () => {
    const sends = vi.fn();
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: linked,
        ensureExternalChain: vi.fn().mockRejectedValue({ code: 4902 }),
        sendTransaction: sends,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "wrong_chain" });
    expect(sends).not.toHaveBeenCalled();
  });

  it("fails as unavailable if the linked connector disconnects mid-claim", async () => {
    const sends = vi.fn();
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: linked,
        ensureExternalChain: vi
          .fn()
          .mockRejectedValue(
            new HostTxError("unavailable", "Wallet disconnected"),
          ),
        sendTransaction: sends,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(sends).not.toHaveBeenCalled();
  });

  it("rejects unlinked, disconnected, and non-claim external sends", async () => {
    const sends = vi.fn();
    const adapter = new WebHostAdapter({
      bridge: bridge({ linkedExternalWallets: linked, sendTransaction: sends }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    const disconnected = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: [{ address: OTHER, connected: false }],
        sendTransaction: sends,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    const unlinked = new WebHostAdapter({
      bridge: bridge({ sendTransaction: sends }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({ to: TO, from: OTHER }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      disconnected.sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      unlinked.sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(sends).not.toHaveBeenCalled();
  });
});

describe("signTypedData", () => {
  const typedData = {
    domain: {
      name: "USD Coin",
      version: "2",
      chainId: CHAIN_ID,
      verifyingContract: TO,
    },
    types: { Ping: [{ name: "value", type: "uint256" }] },
    primaryType: "Ping",
    message: { value: 1n },
  };
  const SIGNATURE = `0x${"11".repeat(65)}` as const;

  it("switches the brought wallet's chain, then signs with it", async () => {
    const order: string[] = [];
    const ensureExternalChain = vi.fn(async () => {
      order.push("switch");
    });
    const signTypedData = vi.fn(async () => {
      order.push("sign");
      return SIGNATURE;
    });
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: [{ address: OTHER, connected: true }],
        ensureExternalChain,
        signTypedData,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.signTypedData(typedData, OTHER)).toBe(SIGNATURE);
    expect(ensureExternalChain).toHaveBeenCalledWith(OTHER, CHAIN_ID);
    expect(signTypedData).toHaveBeenCalledWith(typedData, OTHER);
    expect(order).toEqual(["switch", "sign"]);
  });

  it("refuses the League.fun wallet and a disconnected brought wallet", async () => {
    const signTypedData = vi.fn();
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: [{ address: OTHER, connected: false }],
        ensureExternalChain: vi.fn(),
        signTypedData,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    for (const address of [WALLET, OTHER]) {
      await expect(
        adapter.signTypedData(typedData, address),
      ).rejects.toMatchObject({ kind: "unavailable" });
    }
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("refuses a domain for another chain before touching the wallet", async () => {
    const ensureExternalChain = vi.fn();
    const signTypedData = vi.fn();
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: [{ address: OTHER, connected: true }],
        ensureExternalChain,
        signTypedData,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.signTypedData(
        { ...typedData, domain: { ...typedData.domain, chainId: 1 } },
        OTHER,
      ),
    ).rejects.toMatchObject({ kind: "wrong_chain" });
    expect(ensureExternalChain).not.toHaveBeenCalled();
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("classifies a dismissed wallet prompt as rejected", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge({
        linkedExternalWallets: [{ address: OTHER, connected: true }],
        ensureExternalChain: vi.fn().mockResolvedValue(undefined),
        signTypedData: vi.fn().mockRejectedValue({ code: 4001 }),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.signTypedData(typedData, OTHER)).rejects.toMatchObject(
      { kind: "rejected" },
    );
  });

  it("is unavailable in the mini app and the embedded browser", async () => {
    const farcaster = new FarcasterHostAdapter({
      bridge: {
        isInMiniApp: vi.fn(),
        getHostChains: vi.fn(),
        getHostWalletAddress: vi.fn(),
        getDid: vi.fn(),
        getAuthToken: vi.fn(),
        signIn: vi.fn(),
        logout: vi.fn(),
        connect: vi.fn(),
        sendTransaction: vi.fn(),
        openUrl: vi.fn(),
      },
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    const embedded = new EmbeddedHostAdapter({
      provider: { request: vi.fn() },
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    for (const adapter of [farcaster, embedded]) {
      await expect(
        adapter.signTypedData(typedData, OTHER),
      ).rejects.toMatchObject({ kind: "unavailable" });
    }
  });
});

describe("WebHostAdapter — gas sponsorship", () => {
  it("sponsors an embedded wallet, because that is the whole product promise", async () => {
    // PRODUCT.md §2: a new player needs no crypto knowledge. Unsponsored, they
    // must buy ETH on Base before they can join a free league.
    const wallet = bridge({ canSponsor: true });
    const adapter = new WebHostAdapter({
      bridge: wallet,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.gasPolicy()).toBe("sponsored");
    await adapter.sendTransaction({ to: TO });
    expect(wallet.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sponsor: true }),
    );
  });

  it("does NOT sponsor a wallet the player brought themselves", async () => {
    // An external wallet is theirs; paying its gas was never the offer.
    const wallet = bridge({ canSponsor: false });
    const adapter = new WebHostAdapter({
      bridge: wallet,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.gasPolicy()).toBe("self");
    await adapter.sendTransaction({ to: TO });
    expect(wallet.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sponsor: false }),
    );
  });

  it("does not ask for sponsorship on a chain with no paymaster, and still signs silently", async () => {
    // On a chain with no paymaster, asking Privy to sponsor fails the whole
    // send even though the wallet is ours and holds ETH. So the chain half
    // (`sponsorshipAvailable`) gates the ask, and the wallet half
    // (`canSponsor`) gates the silence.
    const wallet = bridge({ canSponsor: true, sponsorshipAvailable: false });
    const adapter = new WebHostAdapter({
      bridge: wallet,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.gasPolicy()).toBe("self");
    await adapter.sendTransaction({ to: TO, signing: "auto" });
    expect(wallet.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sponsor: false, showWalletUIs: false }),
    );
  });

  it("keeps 'no funds' as the player's problem where we were not paying", async () => {
    // The rename to `sponsorship_unavailable` keeps a sponsored player from
    // being told to buy ETH. Unsponsored, "you need ETH" is true and stands.
    const wallet = bridge({
      canSponsor: true,
      sponsorshipAvailable: false,
      sendTransaction: vi.fn(() =>
        Promise.reject(new Error("insufficient funds for gas * price + value")),
      ),
    });
    const adapter = new WebHostAdapter({
      bridge: wallet,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "insufficient_funds",
    });
  });

  it("renames 'no funds' to a sponsorship failure when WE were paying", async () => {
    // The two are the same on-chain and opposite in the UI: a player with a
    // sponsored embedded wallet cannot act on "buy ETH".
    const adapter = new WebHostAdapter({
      bridge: bridge({
        canSponsor: true,
        sendTransaction: vi
          .fn()
          .mockRejectedValue(new Error("insufficient funds for gas")),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    const failure = await adapter.sendTransaction({ to: TO }).catch((e) => e);
    expect(failure).toMatchObject({
      kind: "sponsorship_unavailable",
      // Nothing was broadcast, so a retry cannot double-spend.
      nonRetryable: false,
    });
    expect(describeTxError(failure)).not.toMatch(/top up|add eth|buy eth/i);
  });

  it("leaves 'no funds' alone when the player really is paying", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge({
        canSponsor: false,
        sendTransaction: vi
          .fn()
          .mockRejectedValue(new Error("insufficient funds for gas")),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "insufficient_funds",
    });
  });

  it("recognises a paymaster failure by name, before the funds pattern", async () => {
    expect(classifyTxErrorKind(new Error("paymaster rejected request"))).toBe(
      "sponsorship_unavailable",
    );
    expect(classifyTxErrorKind(new Error("gas sponsorship unavailable"))).toBe(
      "sponsorship_unavailable",
    );
  });
});

describe("WebHostAdapter — signing intent", () => {
  it("passes the intent to the wallet so the user can check what they sign", async () => {
    const wallet = bridge();
    const adapter = new WebHostAdapter({
      bridge: wallet,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({
      to: TO,
      intent: {
        title: "Claim 40.00 USDC",
        description: "Transfers 40.00 USDC to 0x1234…",
        action: "Claim",
      },
    });

    expect(wallet.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        ui: {
          title: "Claim 40.00 USDC",
          description: "Transfers 40.00 USDC to 0x1234…",
          buttonText: "Claim",
        },
      }),
    );
  });

  it("sends no ui block at all when the caller supplied no intent", async () => {
    // Privy renders its own default rather than an empty modal.
    const wallet = bridge();
    const adapter = new WebHostAdapter({
      bridge: wallet,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({ to: TO });

    expect(wallet.sendTransaction).toHaveBeenCalledWith(
      expect.not.objectContaining({ ui: expect.anything() }),
    );
  });
});

/**
 * `signing: "auto"` says the app already showed the amount and the recipient,
 * so no wallet modal is needed. Privy honors it only for an embedded wallet.
 * For anything else the key must be absent rather than `false`: `false` to a
 * wallet that prompts anyway is a promise the adapter cannot keep, and it
 * overrules the app's configured default.
 */
describe("WebHostAdapter — silent signing", () => {
  const silentSend = async (
    tx: Parameters<WebHostAdapter["sendTransaction"]>[0],
    overrides: Partial<PrivyBridge> = {},
  ) => {
    const sends = vi.fn().mockResolvedValue({ hash: "0xabc" });
    const adapter = new WebHostAdapter({
      bridge: bridge({ sendTransaction: sends, ...overrides }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    await adapter.sendTransaction(tx);
    return sends;
  };

  it("suppresses the wallet modal for a wallet WE provisioned", async () => {
    const sends = await silentSend({ to: TO, signing: "auto" });

    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({ showWalletUIs: false }),
    );
  });

  it("still passes the intent, so the copy exists if a prompt happens anyway", async () => {
    // Privy's dashboard setting can override us, and an external wallet always
    // does. The copy must not depend on which wallet answered.
    const sends = await silentSend({
      to: TO,
      signing: "auto",
      intent: {
        title: "Join for 5.00 USDC",
        description: "Calls applyLeague() on the Gateway.",
      },
    });

    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({
        showWalletUIs: false,
        ui: {
          title: "Join for 5.00 USDC",
          description: "Calls applyLeague() on the Gateway.",
        },
      }),
    );
  });

  it("says NOTHING about wallet UIs for a wallet the player brought", async () => {
    // An external wallet prompts in its own UI whatever we ask.
    const sends = await silentSend(
      { to: TO, signing: "auto" },
      {
        canSponsor: false,
      },
    );

    expect(sends).toHaveBeenCalledWith(
      expect.not.objectContaining({ showWalletUIs: expect.anything() }),
    );
  });

  it("leaves the modal alone for `prompt` and for an unset mode", async () => {
    // The default stays "the host confirms" for a caller that did not show
    // the amount itself.
    for (const signing of ["prompt", undefined] as const) {
      const sends = await silentSend({
        to: TO,
        ...(signing ? { signing } : {}),
      });
      expect(sends).toHaveBeenCalledWith(
        expect.not.objectContaining({ showWalletUIs: expect.anything() }),
      );
    }
  });

  it("keeps the prompt for a claim from a linked external wallet", async () => {
    // `claim()` pays msg.sender, so a prize owed to MetaMask is claimed from
    // MetaMask, with its own prompt, even when the active wallet is ours.
    const sends = await silentSend(
      {
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
        signing: "auto",
      },
      {
        linkedExternalWallets: [{ address: OTHER, connected: true }],
        ensureExternalChain: vi.fn().mockResolvedValue(undefined),
      },
    );

    expect(sends).toHaveBeenCalledWith(
      expect.not.objectContaining({ showWalletUIs: expect.anything() }),
    );
    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({ address: OTHER, sponsor: false }),
    );
  });

  it("suppresses it for a SECONDARY embedded wallet, even off an external active one", async () => {
    // A secondary embedded wallet is one we provisioned, whatever the active
    // wallet is — the same carve-out `sponsor` gets.
    const sends = await silentSend(
      { to: TO, from: OTHER, signing: "auto" },
      {
        canSponsor: false,
        embeddedWallets: [
          { address: WALLET, walletIndex: 0, connected: true },
          { address: OTHER, walletIndex: 1, connected: false },
        ],
      },
    );

    expect(sends).toHaveBeenCalledWith(
      expect.objectContaining({ showWalletUIs: false }),
    );
  });
});

describe("FarcasterHostAdapter", () => {
  const farcasterBridge = (chains: number[] | null) => ({
    isInMiniApp: vi.fn().mockResolvedValue(true),
    getHostChains: vi.fn().mockResolvedValue(chains),
    getHostWalletAddress: vi.fn().mockResolvedValue(WALLET),
    getDid: vi.fn().mockResolvedValue("did:privy:mini"),
    getAuthToken: vi.fn().mockResolvedValue("privy-token"),
    signIn: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    sendTransaction: vi.fn().mockResolvedValue("0xabc"),
    openUrl: vi.fn().mockResolvedValue(undefined),
  });

  const adapterFor = (bridge: ReturnType<typeof farcasterBridge>) =>
    new FarcasterHostAdapter({
      bridge,
      receipts: receipts(),
      chainId: CHAIN_ID,
      signer: "host",
    });

  it("treats an unknown host chain list as NOT transactable", async () => {
    // An optimistic default lets writes fire during the detection window and
    // fail inside the host sheet.
    const adapter = adapterFor(farcasterBridge(null));

    expect(await adapter.canTransact(CHAIN_ID)).toBe(false);
    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "wrong_chain",
    });
  });

  it("treats an empty host chain list as NOT transactable", async () => {
    const adapter = adapterFor(farcasterBridge([]));
    expect(await adapter.canTransact(CHAIN_ID)).toBe(false);
  });

  it("is not transactable outside a mini app host, whatever the chains say", async () => {
    const bridge = farcasterBridge([CHAIN_ID]);
    bridge.isInMiniApp.mockResolvedValue(false);

    expect(await adapterFor(bridge).canTransact(CHAIN_ID)).toBe(false);
  });

  it("transacts when the host advertises our chain", async () => {
    const bridge = farcasterBridge([CHAIN_ID]);
    const adapter = adapterFor(bridge);

    expect(await adapter.canTransact(CHAIN_ID)).toBe(true);
    expect(await adapter.sendTransaction({ to: TO })).toEqual({
      encoding: "evm",
      hash: "0xabc",
    });
    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: TO, chainId: CHAIN_ID }),
    );
  });

  it("signs from the address the calldata was built for", async () => {
    // Vouchers are caller-bound: the host's own active account reverts after
    // the user approved.
    const bridge = farcasterBridge([CHAIN_ID]);
    await adapterFor(bridge).sendTransaction({ to: TO, from: OTHER });

    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ account: OTHER }),
    );
  });

  it("rejects a reverted receipt rather than reporting success", async () => {
    // Host wallets broadcast without the pre-flight simulation Privy does.
    const adapter = new FarcasterHostAdapter({
      bridge: farcasterBridge([CHAIN_ID]),
      receipts: receipts("reverted"),
      chainId: CHAIN_ID,
      signer: "host",
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "reverted",
      hash: "0xabc",
      // A revert is settled on-chain, so retrying is safe.
      nonRetryable: false,
    });
  });

  it("marks a post-broadcast timeout non-retryable", async () => {
    // The double-broadcast guard: a host failure can arrive after the send.
    const bridge = farcasterBridge([CHAIN_ID]);
    bridge.sendTransaction.mockRejectedValue(
      new Error("Request timed out waiting for the wallet"),
    );

    await expect(
      adapterFor(bridge).sendTransaction({ to: TO }),
    ).rejects.toMatchObject({ kind: "timeout", nonRetryable: true });
  });

  it("reports the PRIVY DID as identity, never an fid", async () => {
    // An `fid:` identity would fork the account away from the XP and leagues
    // the player has on web (invariant 1).
    const adapter = adapterFor(farcasterBridge([CHAIN_ID]));

    expect(await adapter.getDid()).toBe("did:privy:mini");
    expect(await adapter.getAuthToken()).toBe("privy-token");
  });

  it("signs in first and connects the wallet second", async () => {
    const bridge = farcasterBridge([CHAIN_ID]);
    await adapterFor(bridge).login();

    expect(bridge.signIn).toHaveBeenCalledTimes(1);
    expect(bridge.connect).toHaveBeenCalledTimes(1);
  });

  it("stays signed in when the host wallet refuses to connect", async () => {
    // An older client, or a dismissed host sheet. Browsing must keep working;
    // only signing is unavailable.
    const bridge = farcasterBridge([CHAIN_ID]);
    bridge.connect.mockRejectedValue(new Error("no wallet"));

    await expect(adapterFor(bridge).login()).resolves.toBeUndefined();
    expect(bridge.signIn).toHaveBeenCalledTimes(1);
  });

  it("logs out of Privy only — the host's own session is not ours to end", async () => {
    const bridge = farcasterBridge([CHAIN_ID]);
    await adapterFor(bridge).logout();

    expect(bridge.logout).toHaveBeenCalledTimes(1);
  });

  it("survives a bridge with no logout at all", async () => {
    const bridge = farcasterBridge([CHAIN_ID]);
    const partial: Partial<typeof bridge> = { ...bridge };
    delete partial.logout;

    await expect(
      adapterFor(partial as typeof bridge).logout(),
    ).resolves.toBeUndefined();
  });

  it("reports the host chain id, preferring ours when the host has both", async () => {
    expect(await adapterFor(farcasterBridge([1, CHAIN_ID])).getChainId()).toBe(
      CHAIN_ID,
    );
    // A host that cannot do our chain still reports what it can do, so the
    // read-only notice can name it.
    expect(await adapterFor(farcasterBridge([1])).getChainId()).toBe(1);
    expect(await adapterFor(farcasterBridge(null)).getChainId()).toBeNull();
  });

  it("routes openUrl through the host", async () => {
    const bridge = farcasterBridge([CHAIN_ID]);
    await adapterFor(bridge).openUrl("https://league.fun");

    expect(bridge.openUrl).toHaveBeenCalledWith("https://league.fun");
  });

  it("never sponsors gas — the host wallet is the player's own", async () => {
    // The host wallet is used across every mini app the player opens, so it is
    // not ours to fund.
    expect(await adapterFor(farcasterBridge([CHAIN_ID])).gasPolicy()).toBe(
      "self",
    );
  });

  it("ignores `signing: auto` — a Farcaster client's sheet is not ours to suppress", async () => {
    // The client draws its own confirmation and no flag of ours reaches it, so
    // the adapter must not pass one.
    const bridge = farcasterBridge([CHAIN_ID]);
    await adapterFor(bridge).sendTransaction({ to: TO, signing: "auto" });

    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.not.objectContaining({ showWalletUIs: expect.anything() }),
    );
  });
});

/**
 * `MiniAppSigner` decides whether the mini app is the player's same account or
 * a second one. `Gateway.claim()` pays `msg.sender`, and a prize is credited
 * to whichever address joined: under `"host"` a player who joined on web signs
 * from a different address and their claim reverts, while under `"embedded"`
 * there is one address per DID.
 *
 * These tests pin the behaviors that follow from the flag, so flipping it is a
 * one-line change with proof attached.
 */
describe("FarcasterHostAdapter — the embedded signer", () => {
  const embeddedBridge = () => ({
    isInMiniApp: vi.fn().mockResolvedValue(true),
    // A host that can sign on nothing. Under the embedded signer that must not
    // matter, which is the point of the switch.
    getHostChains: vi.fn().mockResolvedValue([]),
    getHostWalletAddress: vi.fn().mockResolvedValue(WALLET),
    getDid: vi.fn().mockResolvedValue("did:privy:mini"),
    getAuthToken: vi.fn().mockResolvedValue("privy-token"),
    signIn: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    sendTransaction: vi.fn().mockResolvedValue("0xabc"),
    openUrl: vi.fn().mockResolvedValue(undefined),
  });

  const embeddedAdapter = (
    bridge: ReturnType<typeof embeddedBridge>,
    receiptStatus?: "reverted",
  ) =>
    new FarcasterHostAdapter({
      bridge,
      receipts: receipts(receiptStatus),
      chainId: CHAIN_ID,
      signer: "embedded",
    });

  it("defaults to the embedded signer: the player never pays gas", async () => {
    // docs/DECISIONS.md, 2026-10-13.
    const adapter = new FarcasterHostAdapter({
      bridge: embeddedBridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.gasPolicy()).toBe("sponsored");
    expect(await adapter.canTransact(CHAIN_ID)).toBe(true);
  });

  it("sponsors gas, because the wallet is one WE created", async () => {
    // The difference between a Farcaster player needing ETH on Base to enter a
    // free league, and not (PRODUCT.md §2).
    expect(await embeddedAdapter(embeddedBridge()).gasPolicy()).toBe(
      "sponsored",
    );
  });

  it("does not ask for sponsorship on a chain with no paymaster, and still signs silently", async () => {
    // Under the embedded signer this is web's Privy wallet, so the same
    // wallet-versus-chain split applies. With no paymaster the ask would fail
    // the send before a signature, but the wallet is still ours, so the join
    // signs without a modal and gasPolicy tells the UI the wallet pays.
    const bridge = embeddedBridge();
    const adapter = new FarcasterHostAdapter({
      bridge,
      receipts: receipts(),
      chainId: CHAIN_ID,
      signer: "embedded",
      sponsorshipAvailable: false,
    });

    expect(await adapter.gasPolicy()).toBe("self");
    await adapter.sendTransaction({ to: TO, signing: "auto" });
    const sent = bridge.sendTransaction.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(sent.showWalletUIs).toBe(false);
    expect("sponsor" in sent).toBe(false);
  });

  it("keeps 'no funds' as the player's problem where we were not paying", async () => {
    const bridge = embeddedBridge();
    bridge.sendTransaction.mockRejectedValue(
      new Error("insufficient funds for gas * price + value"),
    );
    const adapter = new FarcasterHostAdapter({
      bridge,
      receipts: receipts(),
      chainId: CHAIN_ID,
      signer: "embedded",
      sponsorshipAvailable: false,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "insufficient_funds",
    });
  });

  it("ignores the host's chain list entirely", async () => {
    // A Privy wallet signs on the app's chain whatever the client's own wallet
    // can reach, so a client that cannot transact under the host signer is
    // usable under this one.
    const bridge = embeddedBridge();
    const adapter = embeddedAdapter(bridge);

    expect(await adapter.canTransact(CHAIN_ID)).toBe(true);
    expect(await adapter.getChainId()).toBe(CHAIN_ID);
    expect(bridge.getHostChains).not.toHaveBeenCalled();
  });

  it("still refuses a chain that is not ours", async () => {
    expect(await embeddedAdapter(embeddedBridge()).canTransact(1)).toBe(false);
  });

  it("waits for the wallet to hydrate rather than signing from nothing", async () => {
    const bridge = embeddedBridge();
    bridge.getHostWalletAddress.mockResolvedValue(null);

    expect(await embeddedAdapter(bridge).canTransact(CHAIN_ID)).toBe(false);
  });

  it("is still gated on actually being inside a host", async () => {
    const bridge = embeddedBridge();
    bridge.isInMiniApp.mockResolvedValue(false);

    expect(await embeddedAdapter(bridge).canTransact(CHAIN_ID)).toBe(false);
  });

  it("asks for sponsorship and passes the confirmation copy through", async () => {
    // Privy's modal can be told what to say, unlike a Farcaster client's own
    // sheet, so the last screen before money moves names the amount.
    const bridge = embeddedBridge();
    await embeddedAdapter(bridge).sendTransaction({
      to: TO,
      intent: {
        title: "Claim 40.00 USDC",
        description: "Claim your prize from the Gateway on Base.",
        action: "Claim",
      },
    });

    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        sponsor: true,
        ui: {
          title: "Claim 40.00 USDC",
          description: "Claim your prize from the Gateway on Base.",
          buttonText: "Claim",
        },
      }),
    );
  });

  it("signs the join silently, because the wallet is the SAME one web signs with", async () => {
    // The embedded half of the bridge is web's Privy send, so the two-click
    // join reaches a mini app on this signer and only on this one.
    const bridge = embeddedBridge();
    await embeddedAdapter(bridge).sendTransaction({
      to: TO,
      signing: "auto",
      intent: {
        title: "Join for 5.00 USDC",
        description: "Calls applyLeague() on the Gateway.",
      },
    });

    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sponsor: true, showWalletUIs: false }),
    );
  });

  it("leaves the modal alone when the caller did not ask for silence", async () => {
    const bridge = embeddedBridge();
    await embeddedAdapter(bridge).sendTransaction({ to: TO });

    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.not.objectContaining({ showWalletUIs: expect.anything() }),
    );
  });

  it("renames a sponsored insufficient-funds failure as OUR fault", async () => {
    // A player whose gas we promised holds no ETH by design, so "you need ETH"
    // is unactionable. Same rename as WebHostAdapter.
    const bridge = embeddedBridge();
    bridge.sendTransaction.mockRejectedValue(
      new Error("insufficient funds for gas * price + value"),
    );

    await expect(
      embeddedAdapter(bridge).sendTransaction({ to: TO }),
    ).rejects.toMatchObject({
      kind: "sponsorship_unavailable",
      nonRetryable: false,
    });
  });

  it("still awaits the receipt, so a revert cannot read as success", async () => {
    await expect(
      embeddedAdapter(embeddedBridge(), "reverted").sendTransaction({ to: TO }),
    ).rejects.toMatchObject({ kind: "reverted" });
  });

  it("keeps the SILENT SIGN-IN — identity is the host's job either way", async () => {
    // The switch chooses which wallet signs, not who the player is. The DID
    // still comes from the host's Farcaster handshake.
    const bridge = embeddedBridge();
    await embeddedAdapter(bridge).login();

    expect(bridge.signIn).toHaveBeenCalledTimes(1);
    expect(await embeddedAdapter(bridge).getDid()).toBe("did:privy:mini");
  });
});

describe("FarcasterHostAdapter — the Farcaster wallet beside the League.fun wallet", () => {
  // WALLET is the League.fun wallet; OTHER is the Farcaster client wallet.
  const clientBridge = (chains: number[] | null = [CHAIN_ID]) => ({
    isInMiniApp: vi.fn().mockResolvedValue(true),
    getHostChains: vi.fn().mockResolvedValue(chains),
    getHostWalletAddress: vi.fn().mockResolvedValue(WALLET),
    getClientWalletAddress: vi.fn().mockResolvedValue(OTHER),
    getDid: vi.fn().mockResolvedValue("did:privy:mini"),
    getAuthToken: vi.fn().mockResolvedValue("privy-token"),
    signIn: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    sendTransaction: vi.fn().mockResolvedValue("0xabc"),
    sendFromClient: vi.fn().mockResolvedValue("0xdef"),
    signTypedDataWithClient: vi.fn().mockResolvedValue("0x5151"),
    openUrl: vi.fn().mockResolvedValue(undefined),
  });
  const adapterFor = (
    bridge: ReturnType<typeof clientBridge>,
    signer: "host" | "embedded" = "embedded",
  ) =>
    new FarcasterHostAdapter({
      bridge,
      receipts: receipts(),
      chainId: CHAIN_ID,
      signer,
    });
  const typedData = {
    domain: {
      name: "USD Coin",
      version: "2",
      chainId: CHAIN_ID,
      verifyingContract: TO,
    },
    types: { Ping: [{ name: "x", type: "uint256" }] },
    primaryType: "Ping",
    message: { x: 1n },
  };

  it("claims a prize owed to the Farcaster wallet from that wallet, with its prompt", async () => {
    // Gateway.claim() pays msg.sender, so only the wallet that earned the
    // prize can claim it.
    const bridge = clientBridge();
    const result = await adapterFor(bridge).sendTransaction({
      to: TO,
      from: OTHER,
      allowLinkedExternalWallet: true,
      signing: "auto",
    });

    expect(evmTransactionHash(result)).toBe("0xdef");
    expect(bridge.sendTransaction).not.toHaveBeenCalled();
    const sent = bridge.sendFromClient.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(sent).toMatchObject({ to: TO, account: OTHER, chainId: CHAIN_ID });
    // No sponsorship and no silence: the client draws its own sheet.
    expect("sponsor" in sent).toBe(false);
    expect("showWalletUIs" in sent).toBe(false);
  });

  it("hands the Farcaster wallet's hash to onBroadcast", async () => {
    const seen: string[] = [];
    await adapterFor(clientBridge()).sendTransaction({
      to: TO,
      from: OTHER,
      allowLinkedExternalWallet: true,
      onBroadcast: (hash) => {
        seen.push(hash);
      },
    });

    expect(seen).toEqual(["0xdef"]);
  });

  it("claims a prize owed to the League.fun wallet silently and sponsored", async () => {
    const bridge = clientBridge();
    await adapterFor(bridge).sendTransaction({
      to: TO,
      from: WALLET,
      allowLinkedExternalWallet: true,
      signing: "auto",
    });

    expect(bridge.sendFromClient).not.toHaveBeenCalled();
    expect(bridge.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ sponsor: true, showWalletUIs: false }),
    );
  });

  it("refuses a Farcaster wallet send before its address is known", async () => {
    const bridge = clientBridge();
    bridge.getClientWalletAddress.mockResolvedValue(null);
    await expect(
      adapterFor(bridge).sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(bridge.sendTransaction).not.toHaveBeenCalled();
    expect(bridge.sendFromClient).not.toHaveBeenCalled();
  });

  it("never joins from the Farcaster wallet", async () => {
    const bridge = clientBridge();
    await expect(
      adapterFor(bridge).sendTransaction({ to: TO, from: OTHER }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(bridge.sendFromClient).not.toHaveBeenCalled();
  });

  it("refuses a Farcaster wallet send on a client without our chain", async () => {
    const bridge = clientBridge([1]);
    await expect(
      adapterFor(bridge).sendTransaction({
        to: TO,
        from: OTHER,
        allowLinkedExternalWallet: true,
      }),
    ).rejects.toMatchObject({ kind: "wrong_chain" });
  });

  it("signs typed data only from the Farcaster wallet", async () => {
    const bridge = clientBridge();
    const adapter = adapterFor(bridge);

    expect(await adapter.signTypedData(typedData, OTHER)).toBe("0x5151");
    await expect(
      adapter.signTypedData(typedData, WALLET),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("accepts a domain chain id given as a bigint", async () => {
    const bridge = clientBridge();
    const domain = { ...typedData.domain, chainId: BigInt(CHAIN_ID) };
    expect(
      await adapterFor(bridge).signTypedData(
        { ...typedData, domain } as unknown as typeof typedData,
        OTHER,
      ),
    ).toBe("0x5151");
  });

  it("reads a client without typed-data support as unavailable", async () => {
    // pay from your wallet then falls back to a plain transfer.
    const bridge = clientBridge();
    bridge.signTypedDataWithClient.mockRejectedValue({
      code: 4200,
      message: "Unsupported method",
    });
    await expect(
      adapterFor(bridge).signTypedData(typedData, OTHER),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("keeps the Farcaster wallet as the only signer under the host signer", async () => {
    const bridge = clientBridge();
    const adapter = adapterFor(bridge, "host");

    await expect(adapter.signTypedData(typedData, OTHER)).rejects.toMatchObject(
      { kind: "unavailable" },
    );
    await adapter.sendTransaction({
      to: TO,
      from: OTHER,
      allowLinkedExternalWallet: true,
    });
    expect(bridge.sendFromClient).not.toHaveBeenCalled();
    expect(bridge.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("EmbeddedHostAdapter (seam)", () => {
  /**
   * `overrides` replaces the answer for one RPC method, including by throwing,
   * which drives the provider-failure paths below.
   */
  const provider = (
    chainIdHex: string,
    accounts: string[],
    overrides: Record<string, () => unknown> = {},
  ) => ({
    request: vi.fn(async ({ method }: { method: string }) => {
      const override = overrides[method];
      if (override) return override();
      if (method === "eth_chainId") return chainIdHex;
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return accounts;
      if (method === "eth_sendTransaction") return "0xabc";
      throw new Error(`unexpected ${method}`);
    }),
  });

  /** 0x7a69 === 31337 === CHAIN_ID. */
  const RIGHT_CHAIN = "0x7a69";

  it("reads the chain live so a mid-session network switch is caught", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider("0x7a69", [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.getChainId()).toBe(CHAIN_ID);
    expect(await adapter.canTransact(CHAIN_ID)).toBe(true);
  });

  it("refuses to sign on the wrong network", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider("0x1", [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "wrong_chain",
    });
  });

  it("refuses to sign from an account other than the calldata's", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider("0x7a69", [OTHER]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.sendTransaction({ to: TO, from: WALLET }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("has no identity until a session exchange is wired", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider("0x7a69", [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.login();
    expect(await adapter.getDid()).toBeNull();
  });

  it("is not ready without an injected provider", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: null,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.isReady()).toBe(false);
    expect(await adapter.canTransact(CHAIN_ID)).toBe(false);
  });

  it("sends from the wallet's own account and resolves on a mined receipt", async () => {
    const p = provider(RIGHT_CHAIN, [WALLET]);
    const wait = receipts();
    const adapter = new EmbeddedHostAdapter({
      provider: p,
      receipts: wait,
      chainId: CHAIN_ID,
    });

    const result = await adapter.sendTransaction({
      to: TO,
      data: "0xdeadbeef",
      value: 1_000_000n,
    });

    expect(result).toEqual({ encoding: "evm", hash: "0xabc" });
    // `from` is the account the provider reports, never one the caller passed:
    // the wallet signs as itself, and the guard above keeps the two in
    // agreement. Value goes out hex-encoded, not decimal.
    expect(p.request).toHaveBeenCalledWith({
      method: "eth_sendTransaction",
      params: [{ from: WALLET, to: TO, data: "0xdeadbeef", value: "0xf4240" }],
    });
    expect(wait.waitForTransactionReceipt).toHaveBeenCalledWith({
      hash: "0xabc",
      timeout: 120_000,
    });
  });

  it("hands the hash to onBroadcast", async () => {
    const seen: string[] = [];
    await new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    }).sendTransaction({
      to: TO,
      onBroadcast: (hash) => {
        seen.push(hash);
      },
    });

    expect(seen).toEqual(["0xabc"]);
  });

  it("omits data and value entirely when the caller sets neither", async () => {
    const p = provider(RIGHT_CHAIN, [WALLET]);
    const adapter = new EmbeddedHostAdapter({
      provider: p,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await adapter.sendTransaction({ to: TO });

    // Not `data: undefined` — some wallets reject an explicit undefined.
    expect(p.request).toHaveBeenCalledWith({
      method: "eth_sendTransaction",
      params: [{ from: WALLET, to: TO }],
    });
  });

  it("honours a caller-supplied receipt timeout", async () => {
    const wait = receipts();
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: wait,
      chainId: CHAIN_ID,
      receiptTimeoutMs: 5_000,
    });

    await adapter.sendTransaction({ to: TO });

    expect(wait.waitForTransactionReceipt).toHaveBeenCalledWith({
      hash: "0xabc",
      timeout: 5_000,
    });
  });

  it("reports a reverted mine as a failure, carrying the hash", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: receipts("reverted"),
      chainId: CHAIN_ID,
    });

    // The receipt decides, not the broadcast. The hash survives so the app can
    // show the user what happened on-chain.
    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "reverted",
      hash: "0xabc",
    });
  });

  it("keeps the hash and blocks retry when the receipt wait times out", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: {
        waitForTransactionReceipt: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "The operation was aborted due to timeout while waiting for receipt",
            ),
          ),
      },
      chainId: CHAIN_ID,
    });

    // The transaction is broadcast at this point, so re-sending would
    // double-spend: the error carries both the hash and nonRetryable. The
    // message is vendor prose a warm-up pattern also matches — the hash is
    // what keeps this non-retryable, and this test fails without that clause.
    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "timeout",
      hash: "0xabc",
      nonRetryable: true,
    });
  });

  it("blocks retry when the receipt wait fails with a generic RPC error", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: {
        waitForTransactionReceipt: vi
          .fn()
          .mockRejectedValue(new Error("HTTP 503 Service Unavailable")),
      },
      chainId: CHAIN_ID,
    });

    // Not a timeout, but the hash still proves broadcast.
    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "unknown",
      hash: "0xabc",
      nonRetryable: true,
    });
  });

  it("treats a non-string send result as a failure rather than a hash", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET], {
        eth_sendTransaction: () => ({ notAHash: true }),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "unknown",
    });
  });

  it("classifies a wallet rejection at the send call", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET], {
        eth_sendTransaction: () => {
          throw Object.assign(new Error("User rejected the request"), {
            code: 4001,
          });
        },
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "rejected",
      hash: null,
    });
  });

  it("refuses to send with no injected wallet at all", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: null,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("refuses to send when the wallet has no account selected", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, []),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.sendTransaction({ to: TO })).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("never claims sponsored gas — the injected wallet is the user's own", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.gasPolicy()).toBe("self");
  });

  it("carries the DID and token once a session exchange is wired", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
      exchangeSession: async (address) => ({
        did: `did:privy:${address}`,
        token: "jwt-token",
      }),
    });

    await adapter.login();

    expect(await adapter.getDid()).toBe(`did:privy:${WALLET}`);
    expect(await adapter.getAuthToken()).toBe("jwt-token");
  });

  it("drops the session on logout", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
      exchangeSession: async () => ({ did: "did:privy:x", token: "jwt" }),
    });

    await adapter.login();
    await adapter.logout();

    // EIP-1193 has no disconnect, so the session is all we control, and it
    // must clear or a logged-out player keeps an authenticated token.
    expect(await adapter.getDid()).toBeNull();
    expect(await adapter.getAuthToken()).toBeNull();
  });

  it("fails login when the wallet shares no account", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, []),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(adapter.login()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("accepts a numeric chain id and rejects an unreadable one", async () => {
    const numeric = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET], {
        eth_chainId: () => CHAIN_ID,
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    expect(await numeric.getChainId()).toBe(CHAIN_ID);

    const garbage = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET], {
        eth_chainId: () => ({ nope: true }),
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    expect(await garbage.getChainId()).toBeNull();
  });

  it("reports no chain and no wallet when the provider throws", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET], {
        eth_chainId: () => {
          throw new Error("provider is asleep");
        },
        eth_accounts: () => {
          throw new Error("provider is asleep");
        },
      }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    // A dead provider means "cannot transact", never an unhandled rejection.
    expect(await adapter.getChainId()).toBeNull();
    expect(await adapter.getActiveWalletAddress()).toBeNull();
    expect(await adapter.canTransact(CHAIN_ID)).toBe(false);
  });

  it("ignores a non-string account entry", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [], { eth_accounts: () => [42] }),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    expect(await adapter.getActiveWalletAddress()).toBeNull();
  });

  it("cannot open a url — the app layer falls back to an anchor", async () => {
    const adapter = new EmbeddedHostAdapter({
      provider: provider(RIGHT_CHAIN, [WALLET]),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });

    await expect(
      adapter.openUrl("https://league.fun/leagues"),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });
});

const SOLANA_TX = {
  encoding: "solana" as const,
  chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  deploymentId: "lfd1",
  from: "Wallet111",
  instructions: [],
};

describe("Solana requests", () => {
  it("are refused by an EVM-only adapter before anything signs", async () => {
    const adapter = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    await expect(adapter.sendTransaction(SOLANA_TX)).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("are recorded apart from EVM sends by the stub", async () => {
    const stub = new StubHostAdapter({ walletAddress: WALLET, chainId: 1 });
    const solana = await stub.sendTransaction(SOLANA_TX);
    const evm = await stub.sendTransaction({ to: TO });
    expect(stub.sentSolanaTransactions).toEqual([SOLANA_TX]);
    expect(stub.sentTransactions).toHaveLength(1);
    expect(solana.encoding).toBe("solana");
    expect(evm.encoding).toBe("evm");
  });

  it("give a signature that an EVM caller cannot read as a hash", () => {
    expect(() =>
      evmTransactionHash({ encoding: "solana", signature: "5sig" }),
    ).toThrow(/Solana result/);
    expect(evmTransactionHash({ encoding: "evm", hash: "0xabc" })).toBe(
      "0xabc",
    );
  });
});

describe("StubHostAdapter", () => {
  it("drops identity on logout", async () => {
    const stub = new StubHostAdapter({
      did: "did:privy:x",
      authToken: "t",
    });
    expect(await stub.getDid()).toBe("did:privy:x");
    // Production uses this stub without a Privy app id, so two sends must not
    // share a hash.
    const first = await stub.sendTransaction({ to: TO });
    const second = await stub.sendTransaction({ to: TO, data: "0x01" });
    expect(evmTransactionHash(first)).not.toBe(evmTransactionHash(second));
    await stub.logout();
    expect(await stub.getDid()).toBeNull();
    expect(await stub.getAuthToken()).toBeNull();
  });
});

describe("card address proof signing", () => {
  it("exposes web signing only when the bridge supports it and preserves the exact message", async () => {
    const unsupported = new WebHostAdapter({
      bridge: bridge(),
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    expect(unsupported.signMessage).toBeUndefined();
    const signMessage = vi.fn().mockResolvedValue("0xsigned");
    const b = bridge({ signMessage });
    const adapter = new WebHostAdapter({
      bridge: b,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    await expect(adapter.signMessage?.("Exact\nmessage", WALLET)).resolves.toBe(
      "0xsigned",
    );
    expect(signMessage).toHaveBeenCalledWith("Exact\nmessage", WALLET);
    b.walletAddress = OTHER;
    await expect(
      adapter.signMessage?.("Exact\nmessage", WALLET),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(signMessage).toHaveBeenCalledTimes(1);
  });
  it("uses personal_sign with UTF-8 hex bytes and the expected injected account", async () => {
    const signature = `0x${"a".repeat(130)}`;
    const request = vi.fn(async ({ method }: { method: string }) =>
      method === "eth_accounts" ? [WALLET] : signature,
    );
    const adapter = new EmbeddedHostAdapter({
      provider: { request },
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    await expect(adapter.signMessage("A\nB", WALLET)).resolves.toBe(signature);
    expect(request).toHaveBeenLastCalledWith({
      method: "personal_sign",
      params: ["0x410a42", WALLET],
    });
    await expect(adapter.signMessage("message", OTHER)).rejects.toMatchObject({
      kind: "unavailable",
    });
    request.mockImplementation(async ({ method }) =>
      method === "eth_accounts" ? [WALLET] : "malformed",
    );
    await expect(adapter.signMessage("message", WALLET)).rejects.toMatchObject({
      kind: "unavailable",
    });
  });
  it("checks the current Farcaster signer before forwarding a proof", async () => {
    const signMessage = vi.fn().mockResolvedValue("0xsigned");
    const getHostWalletAddress = vi.fn().mockResolvedValue(WALLET);
    const b = {
      signMessage,
      getHostWalletAddress,
      isInMiniApp: async () => true,
      getHostChains: async () => [CHAIN_ID],
      getDid: async () => "did:privy:me",
      getAuthToken: async () => "token",
      signIn: async () => {},
      connect: async () => {},
      sendTransaction: async () => "0xabc" as const,
      openUrl: async () => {},
    };
    const adapter = new FarcasterHostAdapter({
      bridge: b,
      receipts: receipts(),
      chainId: CHAIN_ID,
    });
    await expect(adapter.signMessage?.("Exact\nmessage", WALLET)).resolves.toBe(
      "0xsigned",
    );
    getHostWalletAddress.mockResolvedValue(OTHER);
    await expect(
      adapter.signMessage?.("message", WALLET),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(signMessage).toHaveBeenCalledTimes(1);
  });
});

describe("unlessProvablyUnsent", () => {
  it("blocks a retry of a failure that may follow a broadcast", () => {
    for (const error of [
      new Error("Failed to fetch"),
      new Error("Internal server error"),
      new Error("<no response> The operation was aborted due to timeout"),
      "no signature in the response",
    ]) {
      expect(unlessProvablyUnsent(error).nonRetryable).toBe(true);
    }
  });

  it("keeps a failure from before the broadcast retryable", () => {
    for (const error of [
      new Error("User rejected the request"),
      new Error("Simulation failed: custom program error: 0x1771"),
      new Error("insufficient lamports 0, need 5000"),
      new Error("Wallet unavailable"),
    ]) {
      expect(unlessProvablyUnsent(error).nonRetryable).toBe(false);
    }
  });

  it("keeps the kind and the hash of what it wraps", () => {
    const wrapped = unlessProvablyUnsent(
      new HostTxError("unknown", "lost", { hash: "0xabc" }),
    );
    expect(wrapped).toMatchObject({ kind: "unknown", hash: "0xabc" });
  });
});
