import {
  decodeFunctionData,
  domainSeparator,
  parseAbi,
  TransactionReceiptNotFoundError,
} from "viem";
import { describe, expect, it, vi } from "vitest";
import type { ChainReader } from "../chain/reads.ts";
import {
  type EvmTransactionRequest,
  HostTxError,
  StubHostAdapter,
} from "../host/HostAdapter.ts";
import { PayFromWalletError } from "../payFromWallet.ts";
import {
  type AuthorizationFunding,
  type FundingStore,
  type PersistedFunding,
  payFromWalletOnce,
  payFundingKey,
} from "./fund.ts";

const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const BROUGHT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const CHAIN_ID = 31337;
const NOW = Date.parse("2026-10-12T12:00:00Z");
const KEY = payFundingKey("did:privy:me", BROUGHT, WALLET);

const receiveAbi = parseAbi([
  "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
]);

type Outcome = "lands" | "lands_then_times_out" | "times_out_unsent";

/** USDC with FiatToken's nonce rule, a brought wallet, and a League.fun wallet. */
function world() {
  const used = new Set<string>();
  const nonces: string[] = [];
  const outcomes: Outcome[] = [];
  let signatures = 0;
  /** The latest block's timestamp, in seconds. */
  const clock = { chainNow: BigInt(NOW / 1000), fail: false };
  const host = new (class extends StubHostAdapter {
    override sendTransaction(tx: EvmTransactionRequest) {
      const { args } = decodeFunctionData({
        abi: receiveAbi,
        data: tx.data ?? "0x",
      });
      const nonce = args[5];
      nonces.push(nonce);
      const outcome = outcomes.shift() ?? "lands";
      const hash = `0x${"cd".repeat(32)}` as const;
      if (outcome === "times_out_unsent") {
        return Promise.reject(new HostTxError("timeout", "wait", { hash }));
      }
      if (used.has(nonce)) {
        return Promise.reject(new HostTxError("reverted", "used"));
      }
      used.add(nonce);
      if (outcome === "lands_then_times_out") {
        return Promise.reject(new HostTxError("timeout", "wait", { hash }));
      }
      return super.sendTransaction(tx);
    }
  })({ walletAddress: WALLET, chainId: CHAIN_ID });
  host.typedDataSigner = () => {
    signatures += 1;
    return Promise.resolve(`0x${"11".repeat(65)}` as const);
  };
  const chain: ChainReader = {
    readContract: ({ functionName, args }) => {
      if (functionName === "balanceOf") return Promise.resolve(50_000_000n);
      if (functionName === "authorizationState")
        return Promise.resolve(used.has(String(args?.[1])));
      if (functionName === "name") return Promise.resolve("USD Coin");
      if (functionName === "DOMAIN_SEPARATOR")
        return Promise.resolve(
          domainSeparator({
            domain: {
              name: "USD Coin",
              version: "2",
              chainId: CHAIN_ID,
              verifyingContract: USDC,
            },
          }),
        );
      return Promise.reject(new Error(`unexpected read ${functionName}`));
    },
    getChainId: () => Promise.resolve(CHAIN_ID),
    getCode: () => Promise.resolve("0x"),
    getBalance: () => Promise.resolve(0n),
    getGasPrice: () => Promise.resolve(1n),
    getTransactionReceipt: () =>
      Promise.reject(new Error("unexpected receipt read")),
    getBlock: () =>
      clock.fail
        ? Promise.reject(new Error("rpc down"))
        : Promise.resolve({ number: 1n, timestamp: clock.chainNow }),
  };
  return {
    host,
    chain,
    clock,
    outcomes,
    nonces,
    signatures: () => signatures,
  };
}

/** Survives a reload: a new store object over the same records. */
function persistentStore(records: Map<string, PersistedFunding>): FundingStore {
  return {
    readFunding: (key) => records.get(key) ?? null,
    writeFunding: (record) => {
      records.set(record.leagueId, record);
    },
    clearFunding: (key) => {
      records.delete(key);
    },
  };
}

/** `now` moves the chain and the device clock together; `deviceSkewMs` splits them. */
function pay(
  w: ReturnType<typeof world>,
  store: FundingStore,
  now = NOW,
  deviceSkewMs = 0,
  amount = 5_000_000n,
) {
  w.clock.chainNow = BigInt(Math.floor(now / 1000));
  return payFromWalletOnce({
    host: w.host,
    chain: w.chain,
    store,
    chainId: CHAIN_ID,
    usdcAddress: USDC,
    key: KEY,
    from: BROUGHT,
    to: WALLET,
    amount,
    now: () => now + deviceSkewMs,
  });
}

describe("payFromWalletOnce", () => {
  it("moves the amount and keeps no record", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    const result = await pay(w, persistentStore(records));
    expect(result.amount).toBe(5_000_000n);
    expect(records.size).toBe(0);
  });

  it("never signs twice when a landed transfer timed out", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    w.outcomes.push("lands_then_times_out");
    await expect(pay(w, persistentStore(records))).rejects.toMatchObject({
      kind: "timeout",
    });
    expect((records.get(KEY) as AuthorizationFunding)?.signature).toBeDefined();

    const result = await pay(w, persistentStore(records));
    expect(result.amount).toBe(5_000_000n);
    expect(w.signatures()).toBe(1);
    expect(w.nonces).toHaveLength(1);
    expect(records.size).toBe(0);
  });

  it("submits the saved authorization again after a reload", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    w.outcomes.push("times_out_unsent");
    await expect(pay(w, persistentStore(records))).rejects.toThrow();

    await pay(w, persistentStore(records), NOW + 10_000);
    expect(w.signatures()).toBe(1);
    expect(w.nonces).toHaveLength(2);
    expect(w.nonces[1]).toBe(w.nonces[0]);
    expect(records.size).toBe(0);
  });

  it("does not count a saved payment of another amount as this one", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    w.outcomes.push("times_out_unsent");
    await expect(pay(w, persistentStore(records))).rejects.toThrow();

    // The player now asks for 2.00. The signed 5.00 settles, and says so.
    const error = await pay(
      w,
      persistentStore(records),
      NOW + 10_000,
      0,
      2_000_000n,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(error).toMatchObject({
      retryable: true,
      message: expect.stringContaining(
        "5.00 USDC arrived instead. Nothing new was sent.",
      ),
    });
    expect(w.signatures()).toBe(1);
    expect(records.size).toBe(0);

    // The next attempt is a new decision, so it signs the 2.00.
    await pay(w, persistentStore(records), NOW + 20_000, 0, 2_000_000n);
    expect(w.signatures()).toBe(2);
  });

  it("signs a new one only once the saved one can no longer land", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    w.outcomes.push("times_out_unsent");
    await expect(pay(w, persistentStore(records))).rejects.toThrow();

    await pay(w, persistentStore(records), NOW + 10 * 60 * 1000);
    expect(w.signatures()).toBe(2);
  });

  it("never signs twice when the device clock runs 10 minutes ahead of the chain", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    w.outcomes.push("times_out_unsent");
    await expect(pay(w, persistentStore(records))).rejects.toThrow();

    await pay(w, persistentStore(records), NOW + 10_000, 10 * 60 * 1000);
    expect(w.signatures()).toBe(1);
    expect(w.nonces[1]).toBe(w.nonces[0]);
  });

  it("keeps the saved one and rejects with PayFromWalletError when the block read fails", async () => {
    const w = world();
    const records = new Map<string, PersistedFunding>();
    w.outcomes.push("times_out_unsent");
    await expect(pay(w, persistentStore(records))).rejects.toThrow();

    w.clock.fail = true;
    const error = await pay(w, persistentStore(records)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PayFromWalletError);
    expect(w.signatures()).toBe(1);
    expect((records.get(KEY) as AuthorizationFunding)?.nonce).toBe(w.nonces[0]);
  });
});

describe("payFromWalletOnce — the fallback transfer", () => {
  it("a reload during the receipt wait never sends a second transfer", async () => {
    const hash = `0x${"fb".repeat(32)}` as const;
    const mined = new Set<string>();
    const sends: EvmTransactionRequest[] = [];
    const host = new (class extends StubHostAdapter {
      override async sendTransaction(tx: EvmTransactionRequest) {
        sends.push(tx);
        await tx.onBroadcast?.(hash);
        // The webview reloads before the receipt arrives.
        return new Promise<never>(() => {});
      }
    })({ walletAddress: WALLET, chainId: CHAIN_ID, kind: "farcaster" });
    host.typedDataSigner = () =>
      Promise.resolve(`0x${"ab".repeat(65)}${"6492".repeat(16)}` as const);
    const chain: ChainReader = {
      ...world().chain,
      getTransactionReceipt: (args) =>
        mined.has(args.hash)
          ? Promise.resolve({ status: "success" })
          : Promise.reject(new TransactionReceiptNotFoundError(args)),
    };
    const records = new Map<string, PersistedFunding>();
    const pay = () =>
      payFromWalletOnce({
        host,
        chain,
        store: persistentStore(records),
        chainId: CHAIN_ID,
        usdcAddress: USDC,
        key: KEY,
        from: BROUGHT,
        to: WALLET,
        amount: 5_000_000n,
        now: () => NOW,
      });

    void pay();
    await vi.waitFor(() =>
      expect(records.get(KEY)).toMatchObject({ kind: "transfer", hash }),
    );
    await expect(pay()).rejects.toMatchObject({ kind: "payment_pending" });
    mined.add(hash);
    await expect(pay()).resolves.toMatchObject({ hash, amount: 5_000_000n });

    expect(sends).toHaveLength(1);
    expect(records.size).toBe(0);
  });

  it("waits for a broadcast transfer across a reload and never sends a second", async () => {
    const hash = `0x${"fa".repeat(32)}` as const;
    const mined = new Set<string>();
    const sends: EvmTransactionRequest[] = [];
    const host = new (class extends StubHostAdapter {
      override sendTransaction(tx: EvmTransactionRequest) {
        sends.push(tx);
        return Promise.reject(new HostTxError("timeout", "wait", { hash }));
      }
    })({ walletAddress: WALLET, chainId: CHAIN_ID, kind: "farcaster" });
    // An undeployed smart wallet: the pay falls back to a transfer.
    host.typedDataSigner = () =>
      Promise.resolve(`0x${"ab".repeat(65)}${"6492".repeat(16)}` as const);
    const chain: ChainReader = {
      ...world().chain,
      getTransactionReceipt: (args) =>
        mined.has(args.hash)
          ? Promise.resolve({ status: "success" })
          : Promise.reject(new TransactionReceiptNotFoundError(args)),
    };
    const records = new Map<string, PersistedFunding>();
    const pay = () =>
      payFromWalletOnce({
        host,
        chain,
        store: persistentStore(records),
        chainId: CHAIN_ID,
        usdcAddress: USDC,
        key: KEY,
        from: BROUGHT,
        to: WALLET,
        amount: 5_000_000n,
        now: () => NOW,
      });

    await expect(pay()).rejects.toMatchObject({
      kind: "timeout",
      retryable: false,
    });
    await expect(pay()).rejects.toMatchObject({ kind: "payment_pending" });
    mined.add(hash);
    await expect(pay()).resolves.toMatchObject({ hash, amount: 5_000_000n });

    expect(sends).toHaveLength(1);
    expect(records.size).toBe(0);
  });
});
