import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "./api/client.ts";
import type { ChainReader } from "./chain/reads.ts";
import { runClaim } from "./claim.ts";
import {
  type FarcasterBridge,
  FarcasterHostAdapter,
} from "./host/FarcasterHostAdapter.ts";
import type { HostAdapter } from "./host/HostAdapter.ts";
import { type PrivyBridge, WebHostAdapter } from "./host/WebHostAdapter.ts";
import { runOrphanSweep } from "./orphanSweep.ts";
import { runBuyPro } from "./pro.ts";
import { runWithdraw } from "./wallet.ts";

/**
 * Each money flow asks for `signing: "auto"`, and the adapter's `provisioned`
 * check decides. These run the real flows through the real adapters, in the
 * signer states production creates: our wallet signs with no Privy prompt and
 * sponsored gas, and a wallet the player brought keeps its own prompt and
 * pays its own gas. docs/DECISIONS.md 2026-10-12 #2.
 */

const ACTIVE = "0x00000000000000000000000000000000000000aa" as const;
const SECOND = "0x00000000000000000000000000000000000000bb" as const;
const LINKED = "0x00000000000000000000000000000000000000cc" as const;
const DEST = "0x00000000000000000000000000000000000000dd" as const;
const USDC = "0x2222222222222222222222222222222222222222" as const;
const GATEWAY = "0x1111111111111111111111111111111111111111" as const;
const CHAIN_ID = 8453;
const AMOUNT = 10_000_000n;

const receipts = () => ({
  waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
});

function reader(): ChainReader {
  const answers: Record<string, unknown> = {
    balanceOf: AMOUNT,
    allowance: 0n,
    getClaimable: AMOUNT,
    referralClaimable: AMOUNT,
    paused: false,
    proPrice: AMOUNT,
    paymentToken: USDC,
  };
  return {
    readContract: vi.fn((args: { functionName: string }) =>
      Promise.resolve(answers[args.functionName]),
    ) as unknown as ChainReader["readContract"],
    getChainId: () => Promise.resolve(CHAIN_ID),
    getCode: () => Promise.resolve("0x"),
    getBalance: () => Promise.resolve(0n),
    getGasPrice: () => Promise.resolve(0n),
    getTransactionReceipt: () =>
      Promise.reject(new Error("unexpected receipt read")),
    getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
  };
}

type Sent = Record<string, unknown>;

/** The web session: its active wallet is always our connected embedded one. */
function web(overrides: Partial<PrivyBridge> = {}) {
  const sends = vi.fn().mockResolvedValue({ hash: "0xabc" });
  const bridge: PrivyBridge = {
    ready: true,
    authenticated: true,
    did: "did:privy:me",
    walletAddress: ACTIVE,
    canSponsor: true,
    login: vi.fn(),
    logout: vi.fn(),
    getAccessToken: vi.fn().mockResolvedValue("jwt"),
    sendTransaction: sends,
    ...overrides,
  };
  const host = new WebHostAdapter({
    bridge,
    receipts: receipts(),
    chainId: CHAIN_ID,
  });
  return { host, sent: () => sends.mock.calls.map(([tx]) => tx as Sent) };
}

/** The mini app on the default host signer: the player's Farcaster wallet. */
function farcasterHost() {
  const sends = vi.fn().mockResolvedValue("0xabc");
  const bridge: FarcasterBridge = {
    isInMiniApp: vi.fn().mockResolvedValue(true),
    getHostChains: vi.fn().mockResolvedValue([CHAIN_ID]),
    getHostWalletAddress: vi.fn().mockResolvedValue(ACTIVE),
    getDid: vi.fn().mockResolvedValue("did:privy:me"),
    getAuthToken: vi.fn().mockResolvedValue("jwt"),
    signIn: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    sendTransaction: sends,
    openUrl: vi.fn().mockResolvedValue(undefined),
  };
  const host = new FarcasterHostAdapter({
    bridge,
    receipts: receipts(),
    chainId: CHAIN_ID,
    signer: "host",
  });
  return { host, sent: () => sends.mock.calls.map(([tx]) => tx as Sent) };
}

const proApi = {
  initProPurchase: () =>
    Promise.resolve({
      ok: true,
      data: {
        amount: AMOUNT.toString(),
        gateway_address: GATEWAY,
        token_address: USDC,
      },
    }),
} as unknown as ApiClient;

const withdraw = async (host: HostAdapter) =>
  runWithdraw(
    {
      host,
      chain: reader(),
      usdcAddress: USDC,
      chainId: CHAIN_ID,
      possiblySent: { read: () => null, write: () => {} },
    },
    {
      from: (await host.getActiveWalletAddress()) ?? ACTIVE,
      to: DEST,
      amount: AMOUNT,
    },
  );

const buyPro = (host: HostAdapter) =>
  runBuyPro(
    { api: proApi, host, chain: reader(), chainId: CHAIN_ID },
    { expectedAmount: AMOUNT },
  );

const claim = (host: HostAdapter, wallet?: `0x${string}`) =>
  runClaim("prize", {
    host,
    chain: reader(),
    gatewayAddress: GATEWAY,
    chainId: CHAIN_ID,
    ...(wallet ? { wallet } : {}),
  });

const silent = { showWalletUIs: false, sponsor: true };

/** A brought wallet: no wallet-UI flag at all, and no sponsored gas. */
function expectPrompted(tx: Sent | undefined) {
  expect(tx).toBeDefined();
  expect(tx).not.toHaveProperty("showWalletUIs");
  expect(tx?.sponsor ?? false).toBe(false);
}

describe("silent signing — the League.fun wallet", () => {
  it("withdraws with no Privy prompt and sponsored gas", async () => {
    const { host, sent } = web();
    await withdraw(host);
    expect(sent()).toEqual([expect.objectContaining(silent)]);
  });

  it("buys PRO with no Privy prompt on either send", async () => {
    const { host, sent } = web();
    await buyPro(host);
    expect(sent()).toEqual([
      expect.objectContaining(silent),
      expect.objectContaining(silent),
    ]);
  });

  it("claims with no Privy prompt", async () => {
    const { host, sent } = web();
    await claim(host);
    expect(sent()).toEqual([expect.objectContaining(silent)]);
  });

  it("sweeps an older embedded wallet with no Privy prompt", async () => {
    const { host, sent } = web({
      embeddedWallets: [
        { address: ACTIVE, walletIndex: 0, connected: true },
        { address: SECOND, walletIndex: 1, connected: false },
      ],
    });
    await runOrphanSweep(
      { host, chain: reader(), usdcAddress: USDC, chainId: CHAIN_ID },
      { source: SECOND, destination: ACTIVE },
    );
    expect(sent()).toEqual([expect.objectContaining(silent)]);
  });
});

describe("silent signing — a wallet the player brought", () => {
  it("claims a prize owed to a linked external wallet from that wallet, with its prompt", async () => {
    // `claim()` pays msg.sender, so the sender stays the linked wallet even
    // when the active wallet is ours.
    const { host, sent } = web({
      linkedExternalWallets: [{ address: LINKED, connected: true }],
      ensureExternalChain: vi.fn().mockResolvedValue(undefined),
    });
    await claim(host, LINKED);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.address).toBe(LINKED);
    expectPrompted(sent()[0]);
  });

  it("withdraws from a Farcaster host wallet with its own sheet", async () => {
    const { host, sent } = farcasterHost();
    await withdraw(host);
    expect(sent()).toHaveLength(1);
    expectPrompted(sent()[0]);
  });

  it("buys PRO from a Farcaster host wallet with its own sheet on both sends", async () => {
    const { host, sent } = farcasterHost();
    await buyPro(host);
    expect(sent()).toHaveLength(2);
    for (const tx of sent()) expectPrompted(tx);
  });

  it("claims from a Farcaster host wallet with its own sheet", async () => {
    const { host, sent } = farcasterHost();
    await claim(host);
    expect(sent()).toHaveLength(1);
    expectPrompted(sent()[0]);
  });
});
