import {
  decodeFunctionData,
  domainSeparator,
  parseAbi,
  TransactionReceiptNotFoundError,
} from "viem";
import { describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../api/client.ts";
import type { SignedVoucher } from "../api/types.ts";
import type { ChainReader } from "../chain/reads.ts";
import {
  type EvmTransactionRequest,
  type HostKind,
  HostTxError,
  StubHostAdapter,
} from "../host/HostAdapter.ts";
import type { AuthorizationFunding, PersistedFunding } from "./fund.ts";
import {
  createJoinFlow,
  type JoinFlowDeps,
  type JoinState,
  type JoinStore,
  type PersistedJoin,
  requiredGasWei,
} from "./machine.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const BROUGHT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const NOW = Date.parse("2026-10-12T12:00:00Z");
const NOW_S = NOW / 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const CHAIN_ID = 31337;
const FEE = 5_000_000n;
const SIGNATURE = `0x${"11".repeat(65)}` as const;
const TEAM = {
  captain: "bitcoin",
  players: ["ethereum", "solana", "dogecoin", "cardano"],
};

const receiveAbi = parseAbi([
  "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
]);
const transferAbi = parseAbi(["function transfer(address,uint256)"]);
const TRANSFER_SELECTOR = "0xa9059cbb";

function voucher(overrides: Partial<SignedVoucher> = {}): SignedVoucher {
  return {
    caller: WALLET,
    leagueId: "3",
    functionSelector: "0x628d0f24",
    nonce: "0",
    deadline: Math.floor(NOW / 1000) + 3_600,
    expectedValue: FEE.toString(),
    initialPrizepool: "0",
    referrer: "0x0000000000000000000000000000000000000000",
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    ...overrides,
  };
}

/** A JoinStore with the funding methods, shared across flows like a reload. */
function storeWithFunding() {
  const joins = new Map<string, PersistedJoin>();
  const fundings = new Map<string, PersistedFunding>();
  const store: JoinStore = {
    read: (id) => joins.get(id) ?? null,
    write: (record) => {
      joins.set(record.leagueId, record);
    },
    clear: (id) => {
      joins.delete(id);
    },
    list: () => [...joins.values()],
    readFunding: (id) => fundings.get(id) ?? null,
    writeFunding: (record) => {
      fundings.set(record.leagueId, record);
    },
    clearFunding: (id) => {
      fundings.delete(id);
    },
  };
  return { store, joins, fundings };
}

type ReceiveOutcome =
  | "lands"
  | "lands_then_times_out"
  | "times_out_unsent"
  /** The earlier submit mines first, so this one reverts on the used nonce. */
  | "loses_race";

type TransferOutcome =
  | "lands"
  /** Broadcast, and the receipt wait gave up before it mined. */
  | "broadcast_then_times_out"
  /** The wallet never answers, as when the webview reloads. */
  | "no_answer"
  | "rejected"
  /** A retryable error with no hash, which may follow a broadcast. */
  | "fails_without_hash"
  /** The brought wallet has no ETH for gas, so it sends nothing. */
  | "no_gas"
  /**
   * The player approves after the window would have ended. The hash comes
   * back and the receipt wait never ends, as when the webview reloads.
   */
  | "slow_prompt_no_receipt";

const TRANSFER_HASH = `0x${"fa".repeat(32)}` as const;

/** USDC and the wallets, with FiatToken's nonce rule. */
class World {
  readonly events: string[] = [];
  readonly balances = new Map<string, bigint>([
    [WALLET.toLowerCase(), 0n],
    [BROUGHT.toLowerCase(), 50_000_000n],
  ]);
  readonly usedNonces = new Set<string>();
  readonly receiveCalls: EvmTransactionRequest[] = [];
  readonly transferCalls: EvmTransactionRequest[] = [];
  transferOutcomes: TransferOutcome[] = [];
  /** Mined transactions, by hash. */
  readonly receipts = new Map<string, "success" | "reverted">();
  paymentToken: string = USDC;
  ethBalance = 10n ** 18n;
  receiveOutcomes: ReceiveOutcome[] = [];
  failApplyOnce = false;
  /** The API's `joined` for the player: true once a confirm succeeds. */
  joined = false;
  /** The latest block's timestamp. The device clock is the flow's `now`. */
  chainNow = BigInt(NOW_S);
  readonly blockNumber = 4_242n;
  blockReadError: Error | null = null;
  /** The `blockNumber` of each `authorizationState` read. */
  readonly nonceReadBlocks: (bigint | undefined)[] = [];
  readonly host: StubHostAdapter;
  readonly chain: ChainReader;

  constructor(
    options: {
      leagueBalance?: bigint;
      gas?: "self" | "sponsored";
      kind?: HostKind;
    } = {},
  ) {
    this.balances.set(WALLET.toLowerCase(), options.leagueBalance ?? 0n);
    const world = this;
    class Host extends StubHostAdapter {
      override sendTransaction(tx: EvmTransactionRequest) {
        return world.send(tx, (t) => super.sendTransaction(t));
      }
    }
    this.host = new Host({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
      gas: options.gas ?? "sponsored",
      kind: options.kind ?? "web",
    });
    this.host.typedDataSigner = () => {
      this.events.push("sign");
      return Promise.resolve(SIGNATURE);
    };
    this.chain = {
      readContract: ({ functionName, args, blockNumber }) => {
        if (functionName === "authorizationState") {
          this.nonceReadBlocks.push(blockNumber);
        }
        return this.read(functionName, args);
      },
      getChainId: () => Promise.resolve(CHAIN_ID),
      getCode: () => Promise.resolve("0x1234"),
      getBalance: () => Promise.resolve(this.ethBalance),
      getGasPrice: () => Promise.resolve(1_000_000n),
      getTransactionReceipt: ({ hash }) => {
        const status = this.receipts.get(hash);
        return status
          ? Promise.resolve({ status })
          : Promise.reject(new TransactionReceiptNotFoundError({ hash }));
      },
      getBlock: () =>
        this.blockReadError
          ? Promise.reject(this.blockReadError)
          : Promise.resolve({
              number: this.blockNumber,
              timestamp: this.chainNow,
            }),
    };
  }

  private read(functionName: string, args?: readonly unknown[]) {
    switch (functionName) {
      case "paymentToken":
        return Promise.resolve(this.paymentToken);
      case "balanceOf":
        return Promise.resolve(
          this.balances.get(String(args?.[0]).toLowerCase()) ?? 0n,
        );
      case "allowance":
        return Promise.resolve(0n);
      case "name":
        return Promise.resolve("USD Coin");
      case "DOMAIN_SEPARATOR":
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
      case "authorizationState":
        return Promise.resolve(this.usedNonces.has(String(args?.[1])));
      default:
        return Promise.reject(new Error(`unexpected read ${functionName}`));
    }
  }

  private send(
    tx: EvmTransactionRequest,
    record: (
      tx: EvmTransactionRequest,
    ) => ReturnType<StubHostAdapter["sendTransaction"]>,
  ) {
    if (tx.to === GATEWAY) {
      this.events.push("apply");
      if (this.failApplyOnce) {
        this.failApplyOnce = false;
        return Promise.reject(new HostTxError("reverted", "VoucherExpired()"));
      }
      return record(tx);
    }
    if (tx.data?.startsWith(TRANSFER_SELECTOR))
      return this.transfer(tx, record);
    if (!tx.data?.startsWith("0x095ea7b3")) return this.receive(tx, record);
    this.events.push("approve");
    return record(tx);
  }

  private receive(
    tx: EvmTransactionRequest,
    record: (
      tx: EvmTransactionRequest,
    ) => ReturnType<StubHostAdapter["sendTransaction"]>,
  ) {
    this.events.push("receive");
    this.receiveCalls.push(tx);
    const { args } = decodeFunctionData({
      abi: receiveAbi,
      data: tx.data ?? "0x",
    });
    const [from, to, value, , , nonce] = args;
    const outcome = this.receiveOutcomes.shift() ?? "lands";
    const hash = `0x${"cd".repeat(32)}` as const;
    if (outcome === "times_out_unsent") {
      return Promise.reject(
        new HostTxError("timeout", "receipt wait", { hash }),
      );
    }
    if (this.usedNonces.has(nonce)) {
      return Promise.reject(
        new HostTxError(
          "reverted",
          "FiatTokenV2: authorization is used or canceled",
        ),
      );
    }
    this.usedNonces.add(nonce);
    this.move(from, to, value);
    if (outcome === "loses_race") {
      return Promise.reject(
        new HostTxError("reverted", "FiatTokenV2: authorization is used"),
      );
    }
    if (outcome === "lands_then_times_out") {
      return Promise.reject(
        new HostTxError("timeout", "receipt wait", { hash }),
      );
    }
    return record(tx);
  }

  /** Like a real adapter: `onBroadcast` runs once the hash is known. */
  private async transfer(
    tx: EvmTransactionRequest,
    record: (
      tx: EvmTransactionRequest,
    ) => ReturnType<StubHostAdapter["sendTransaction"]>,
  ) {
    this.events.push("transfer");
    this.transferCalls.push(tx);
    switch (this.transferOutcomes.shift() ?? "lands") {
      case "no_answer":
        return new Promise<never>(() => {});
      case "rejected":
        throw Object.assign(new Error("User rejected"), { code: 4001 });
      case "fails_without_hash":
        throw new HostTxError("unknown", "wallet error");
      case "no_gas":
        throw new HostTxError("insufficient_funds", "insufficient funds");
      case "broadcast_then_times_out":
        await tx.onBroadcast?.(TRANSFER_HASH);
        throw new HostTxError("timeout", "receipt wait", {
          hash: TRANSFER_HASH,
        });
      case "slow_prompt_no_receipt":
        this.chainNow += 700n;
        await tx.onBroadcast?.(TRANSFER_HASH);
        return new Promise<never>(() => {});
      default:
        await record({ ...tx, onBroadcast: undefined });
        await tx.onBroadcast?.(TRANSFER_HASH);
        this.mineTransfer(tx);
        return { encoding: "evm" as const, hash: TRANSFER_HASH };
    }
  }

  /** Mine a transfer that was sent earlier. */
  mineTransfer(tx: EvmTransactionRequest) {
    const { args } = decodeFunctionData({
      abi: transferAbi,
      data: tx.data ?? "0x",
    });
    this.move(tx.from ?? "", args[0], args[1]);
    this.receipts.set(TRANSFER_HASH, "success");
  }

  private move(from: string, to: string, value: bigint) {
    const key = (a: string) => a.toLowerCase();
    this.balances.set(key(from), (this.balances.get(key(from)) ?? 0n) - value);
    this.balances.set(key(to), (this.balances.get(key(to)) ?? 0n) + value);
  }

  /** Every receive submitted, including the ones that failed. */
  receives() {
    return this.receiveCalls;
  }
}

function flowFor(
  world: World,
  options: {
    store?: JoinStore;
    now?: () => number;
    nonceFill?: number;
    lock?: JoinFlowDeps["lock"];
  } = {},
) {
  const fetchFn = vi.fn<FetchLike>(async (input) => {
    if (input.includes("/join")) {
      world.events.push("voucher");
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ voucher: voucher() }),
        text: () => Promise.resolve(""),
      };
    }
    if (input.endsWith("/leagues/l1")) {
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: "l1", joined: world.joined }),
        text: () => Promise.resolve(""),
      };
    }
    if (input.includes("/confirm")) {
      world.joined = true;
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(""),
      };
    }
    // The gateway config endpoint is unreachable: the preflight skips it.
    throw new Error(`unexpected request ${input}`);
  });
  let nonceFill = options.nonceFill ?? 0x01;
  const flow = createJoinFlow({
    api: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    host: world.host,
    chain: world.chain,
    store: options.store ?? storeWithFunding().store,
    addresses: { gateway: GATEWAY, usdc: USDC },
    chainId: CHAIN_ID,
    now: options.now ?? (() => NOW),
    sleep: () => Promise.resolve(),
    randomBytes: (length) => new Uint8Array(length).fill(nonceFill++),
    ...(options.lock ? { lock: options.lock } : {}),
  });
  return { flow, fetchFn };
}

const input = (amount = FEE) => ({
  leagueId: "l1",
  team: TEAM,
  expectedFee: FEE,
  fund: { from: BROUGHT, amount },
});

function savedFunding(
  overrides: Partial<PersistedFunding> = {},
): PersistedFunding {
  return {
    leagueId: "l1",
    from: BROUGHT,
    to: WALLET,
    value: FEE.toString(),
    validAfter: "0",
    validBefore: String(NOW_S + 300),
    nonce: `0x${"77".repeat(32)}`,
    signature: SIGNATURE,
    landed: false,
    hash: null,
    savedAt: NOW,
    ...overrides,
  };
}

describe("join flow — pay from your wallet", () => {
  it("runs the preflight, then funds, then requests the voucher", async () => {
    const world = new World({ leagueBalance: 1_000_000n });
    const { flow } = flowFor(world);
    const states: JoinState[] = [];

    const final = await flow.run(input(), (s) => states.push({ ...s }));

    expect(final.step).toBe("done");
    expect(states.map((s) => s.step).slice(0, 5)).toEqual([
      "idle",
      "preflight",
      "fund",
      "fund",
      "voucher",
    ]);
    expect(world.events).toEqual([
      "sign",
      "receive",
      "voucher",
      "approve",
      "apply",
    ]);
    // FiatToken requires msg.sender == to, so the League.fun wallet submits.
    expect(world.receives()[0]?.from).toBe(WALLET);
    expect(world.host.signedTypedData[0]?.address).toBe(BROUGHT);
    expect(final.funded).toMatchObject({ from: BROUGHT, amount: 4_000_000n });
  });

  it("moves no USDC and requests no voucher when the preflight fails", async () => {
    const world = new World();
    world.paymentToken = "0x000000000000000000000000000000000000dEaD";
    const { flow, fetchFn } = flowFor(world);

    const error = await flow.run(input()).catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "wrong_payment_token",
      step: "preflight",
    });
    expect(world.events).toEqual([]);
    expect(fetchFn.mock.calls.some(([url]) => url.includes("/join"))).toBe(
      false,
    );
  });

  it("counts the receive send in the gas a self-paid wallet needs", async () => {
    const world = new World({ gas: "self" });
    // Enough for approve and apply, not for the extra receive send.
    world.ethBalance = requiredGasWei({
      gasPrice: 1_000_000n,
      needsApprove: true,
    });
    const { flow } = flowFor(world);
    const states: JoinState[] = [];

    const error = await flow
      .run(input(), (s) => states.push({ ...s }))
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "insufficient_gas", step: "blocked" });
    expect(states.at(-1)?.blocker).toMatchObject({
      kind: "insufficient_gas",
      required: requiredGasWei({
        gasPrice: 1_000_000n,
        needsApprove: true,
        needsFund: true,
      }),
    });
    expect(world.events).toEqual([]);
  });

  it("asks for nothing when the League.fun wallet already holds the fee", async () => {
    const world = new World({ leagueBalance: FEE });
    const { flow } = flowFor(world);

    const final = await flow.run(input());

    expect(final.step).toBe("done");
    expect(world.events).not.toContain("sign");
    expect(final.funded).toBeNull();
  });

  it("skips funding for a zero amount", async () => {
    const world = new World();
    const { flow } = flowFor(world);
    const states: JoinState[] = [];

    await flow.run(input(0n), (s) => states.push({ ...s })).catch(() => null);

    expect(states.map((s) => s.step)).not.toContain("fund");
    expect(world.events).not.toContain("sign");
  });

  it("maps an ERC-6492 signature to its own error at the fund step", async () => {
    const world = new World();
    world.host.typedDataSigner = () =>
      Promise.resolve(`0x${"ab".repeat(65)}${"6492".repeat(16)}` as const);
    const { flow } = flowFor(world);

    const error = await flow.run(input()).catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "undeployed_smart_wallet",
      step: "fund",
      retryable: false,
    });
    expect(world.receives()).toHaveLength(0);
  });
});

describe("join flow — pay from your wallet never transfers twice", () => {
  it("a receipt timeout, then a retry, signs one authorization", async () => {
    const world = new World();
    world.receiveOutcomes = ["lands_then_times_out"];
    const { flow } = flowFor(world);

    const error = await flow.run(input()).catch((e: unknown) => e);
    expect(error).toMatchObject({
      kind: "timeout",
      step: "fund",
      retryable: false,
    });

    const final = await flow.run(input());

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
    expect(final.funded).toMatchObject({ hash: `0x${"cd".repeat(32)}` });
  });

  it("a resubmit that loses to the first submit counts as funded", async () => {
    const world = new World();
    world.receiveOutcomes = ["times_out_unsent", "loses_race"];
    const { flow } = flowFor(world);

    await flow.run(input()).catch(() => null);
    const final = await flow.run(input());

    expect(final.step).toBe("done");
    expect(final.funded).toMatchObject({ amount: FEE });
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.balances.get(BROUGHT.toLowerCase())).toBe(50_000_000n - FEE);
  });

  it("a reload resubmits the saved authorization, not a new one", async () => {
    const world = new World();
    world.receiveOutcomes = ["times_out_unsent"];
    const shared = storeWithFunding();
    await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch(() => null);
    expect(shared.fundings.get("l1")?.landed).toBe(false);

    // A new flow over the same storage, as after a page reload.
    const final = await flowFor(world, {
      store: shared.store,
      nonceFill: 0x90,
    }).flow.run(input());

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    const [first, second] = world.receives();
    expect(second?.data).toBe(first?.data);
    expect(world.balances.get(WALLET.toLowerCase())).toBe(FEE);
  });

  it("says the USDC moved when the join fails, across a reload too", async () => {
    const world = new World();
    world.failApplyOnce = true;
    const shared = storeWithFunding();
    const states: JoinState[] = [];

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input(), (s) => states.push({ ...s }))
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ step: "apply" });
    expect(states.at(-1)?.funded).toMatchObject({ from: BROUGHT, amount: FEE });

    const resumed = await flowFor(world, { store: shared.store }).flow.resume(
      "l1",
    );

    expect(resumed?.funded).toMatchObject({ from: BROUGHT, amount: FEE });
    expect(resumed?.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
    // A finished join forgets the authorization.
    expect(shared.fundings.size).toBe(0);
  });

  it("drops an expired unused authorization and signs a fresh one", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(
      savedFunding({ validBefore: String(NOW_S - 120) }),
    );

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
  });

  it("does not submit a pending authorization when the wallet already holds the fee", async () => {
    const world = new World({ leagueBalance: FEE });
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding());

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.receives()).toHaveLength(0);
    expect(world.host.signedTypedData).toHaveLength(0);
  });

  it("stops when a saved authorization is too close to expiry to tell", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(
      savedFunding({ validBefore: String(NOW_S + 30) }),
    );

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);

    // An earlier submit can still mine: wait, but a retry stays safe.
    expect(error).toMatchObject({
      kind: "payment_pending",
      step: "fund",
      retryable: true,
      message: expect.stringContaining("may still arrive"),
    });
    expect(world.events).toEqual([]);
    expect(shared.fundings.get("l1")).toBeDefined();
  });

  it("funds again when a landed transfer has since left the wallet", async () => {
    const world = new World({ leagueBalance: 0n });
    const shared = storeWithFunding();
    shared.store.writeFunding?.(
      savedFunding({ landed: true, hash: `0x${"ee".repeat(32)}` }),
    );

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
    expect(final.funded?.amount).toBe(FEE);
    expect(final.funded?.hash).not.toBe(`0x${"ee".repeat(32)}`);
  });

  it.each(["apply", "confirm"] as const)(
    "a retry after the %s step resumes and does not fund again",
    async (step) => {
      // The apply pulled the fee, so the League.fun wallet is short again.
      const world = new World({ leagueBalance: 0n });
      const shared = storeWithFunding();
      shared.store.writeFunding?.(
        savedFunding({ landed: true, hash: `0x${"ee".repeat(32)}` }),
      );
      shared.store.write({
        leagueId: "l1",
        walletAddress: WALLET,
        voucher: voucher(),
        step,
        applyHash: `0x${"ab".repeat(32)}`,
        savedAt: NOW,
      });

      await flowFor(world, { store: shared.store })
        .flow.run(input())
        .catch(() => null);

      expect(world.host.signedTypedData).toHaveLength(0);
      expect(world.receives()).toHaveLength(0);
      expect(world.events).not.toContain("voucher");
    },
  );

  it("a join blocked on its balance funds and joins, not resumes", async () => {
    // The blocked record is what the sheet's "Pay from your wallet" follows.
    // Resuming it would block again on the shortfall the payment is for.
    const world = new World({ leagueBalance: 0n });
    const shared = storeWithFunding();
    shared.store.write({
      leagueId: "l1",
      walletAddress: WALLET,
      voucher: voucher(),
      step: "blocked",
      applyHash: null,
      savedAt: NOW,
    });

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.receives()).toHaveLength(1);
    expect(world.events).toContain("voucher");
  });

  it("two tabs that pay for one join sign once", async () => {
    const world = new World();
    const shared = storeWithFunding();
    // A Web Lock stand-in: each task starts after the one before ends.
    let tail: Promise<unknown> = Promise.resolve();
    const lock = <T>(_name: string, task: () => Promise<T>): Promise<T> => {
      const run = tail.then(task);
      tail = run.catch(() => null);
      return run;
    };
    const tab = (nonceFill: number) =>
      flowFor(world, { store: shared.store, nonceFill, lock })
        .flow.run(input())
        .catch(() => null);

    await Promise.all([tab(0x10), tab(0x20)]);

    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
  });

  it("a join finished in another tab stops the next pay with nothing signed", async () => {
    const world = new World();
    const shared = storeWithFunding();
    await flowFor(world, { store: shared.store }).flow.run(input());
    // The apply pulled the fee, so the League.fun wallet is short again.
    world.balances.set(WALLET.toLowerCase(), 0n);
    const signed = world.host.signedTypedData.length;
    const sent = world.host.sentTransactions.length;

    const final = await flowFor(world, {
      store: shared.store,
      nonceFill: 0x40,
    }).flow.run(input());

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(signed);
    expect(world.host.sentTransactions).toHaveLength(sent);
  });

  it("stops with nothing signed when it cannot check the league", async () => {
    const world = new World();
    const { flow, fetchFn } = flowFor(world);
    const answer = fetchFn.getMockImplementation();
    fetchFn.mockImplementation(async (url, init) =>
      url.endsWith("/leagues/l1")
        ? {
            ok: false,
            status: 503,
            json: () => Promise.resolve({ error: "down" }),
            text: () => Promise.resolve("down"),
          }
        : (answer as FetchLike)(url, init),
    );

    const error = await flow.run(input()).catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "api", retryable: true });
    expect(world.host.signedTypedData).toHaveLength(0);
    expect(world.receives()).toHaveLength(0);
  });

  it("treats a saved authorization that landed elsewhere as funded", async () => {
    const world = new World({ leagueBalance: FEE });
    world.usedNonces.add(`0x${"77".repeat(32)}`);
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding());

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.funded).toMatchObject({ amount: FEE, hash: null });
    expect(world.events).not.toContain("sign");
    expect(world.receives()).toHaveLength(0);
  });
});

describe("join flow — pay from your wallet uses chain time", () => {
  it("resubmits a live authorization when the device clock runs 10 minutes ahead", async () => {
    const world = new World();
    world.receiveOutcomes = ["times_out_unsent"];
    const shared = storeWithFunding();
    await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch(() => null);

    world.chainNow = BigInt(NOW_S + 10);
    const final = await flowFor(world, {
      store: shared.store,
      now: () => NOW + TEN_MINUTES_MS,
      nonceFill: 0x90,
    }).flow.run(input());

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    const [first, second] = world.receives();
    expect(second?.data).toBe(first?.data);
  });

  it("drops a dead authorization when the device clock runs 10 minutes behind", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding());
    // The chain is 10 minutes past the device clock, which reads NOW.
    world.chainNow = BigInt(NOW_S + 600);

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
    const { args } = decodeFunctionData({
      abi: receiveAbi,
      data: world.receives()[0]?.data ?? "0x",
    });
    expect(args[5]).not.toBe(`0x${"77".repeat(32)}`);
    // Signed from chain time, not from the device clock.
    expect(args[4]).toBe(BigInt(NOW_S + 600 + 300));
  });

  it("keeps a saved authorization and offers a safe retry when the block read times out", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding());
    world.blockReadError = new Error("request timed out");

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);

    // An earlier run may have sent it, so the copy cannot say nothing was sent.
    expect(error).toMatchObject({
      kind: "unknown",
      step: "fund",
      retryable: true,
      message: expect.stringContaining("may still arrive"),
    });
    expect((error as Error).message).not.toMatch(/Nothing was sent/);
    expect(world.events).toEqual([]);
    expect((shared.fundings.get("l1") as AuthorizationFunding)?.nonce).toBe(
      `0x${"77".repeat(32)}`,
    );
  });

  it("reads the nonce state at the block of the time read", async () => {
    const world = new World({ leagueBalance: FEE });
    world.usedNonces.add(`0x${"77".repeat(32)}`);
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding());

    await flowFor(world, { store: shared.store }).flow.run(input());

    expect(world.nonceReadBlocks[0]).toBe(world.blockNumber);
  });

  it("drops an unused authorization once chain time passes the grace", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding());
    world.chainNow = BigInt(NOW_S + 300 + 61);

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
  });
});

describe("join flow — the fallback transfer is never sent twice", () => {
  const SIX_FOUR_NINE_TWO =
    `0x${"ab".repeat(65)}${"6492".repeat(16)}` as `0x${string}`;

  /** A mini app whose wallet is an undeployed smart wallet: it falls back. */
  function miniAppWorld() {
    const world = new World({ kind: "farcaster" });
    world.host.typedDataSigner = () => {
      world.events.push("sign");
      return Promise.resolve(SIX_FOUR_NINE_TWO);
    };
    return world;
  }

  it("a reload before the wallet answers blocks a second transfer until the window ends", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["no_answer"];
    const shared = storeWithFunding();
    // The first page sends and never hears back.
    void flowFor(world, { store: shared.store }).flow.run(input());
    await vi.waitFor(() => expect(world.transferCalls).toHaveLength(1));
    expect(shared.fundings.get("l1")).toMatchObject({
      kind: "transfer",
      landed: false,
      hash: null,
    });

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "payment_pending",
      step: "fund",
      retryable: true,
    });
    expect((error as Error).message).toContain("about 11 minutes");
    expect(world.transferCalls).toHaveLength(1);
    expect(world.events.filter((e) => e === "sign")).toHaveLength(1);

    // Past the window and the grace, the transfer counts as dropped.
    world.chainNow = BigInt(NOW_S + 600 + 61);
    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.transferCalls).toHaveLength(2);
  });

  it("a reload after a broadcast transfer waits for its receipt, then counts it", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["broadcast_then_times_out"];
    const shared = storeWithFunding();

    const first = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(first).toMatchObject({ kind: "timeout", retryable: false });
    expect(shared.fundings.get("l1")).toMatchObject({
      kind: "transfer",
      hash: TRANSFER_HASH,
    });

    const pending = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(pending).toMatchObject({ kind: "payment_pending", step: "fund" });
    expect(world.transferCalls).toHaveLength(1);

    world.mineTransfer(world.transferCalls[0] as EvmTransactionRequest);
    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(final.funded).toMatchObject({ hash: TRANSFER_HASH, amount: FEE });
    expect(world.transferCalls).toHaveLength(1);
    expect(world.balances.get(BROUGHT.toLowerCase())).toBe(50_000_000n - FEE);
  });

  it("drops a broadcast transfer with no receipt once the window ends", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["broadcast_then_times_out"];
    const shared = storeWithFunding();
    await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch(() => null);

    world.chainNow = BigInt(NOW_S + 600 + 61);
    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.transferCalls).toHaveLength(2);
  });

  it("a prompt left open past the window still blocks a second transfer", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["slow_prompt_no_receipt"];
    const shared = storeWithFunding();
    void flowFor(world, { store: shared.store }).flow.run(input());
    await vi.waitFor(() =>
      expect(shared.fundings.get("l1")).toMatchObject({ hash: TRANSFER_HASH }),
    );

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "payment_pending" });
    expect(world.transferCalls).toHaveLength(1);

    world.mineTransfer(world.transferCalls[0] as EvmTransactionRequest);
    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );
    expect(final.funded).toMatchObject({ hash: TRANSFER_HASH });
    expect(world.transferCalls).toHaveLength(1);
  });

  it("does not wait for a pending transfer when the wallet already holds the fee", async () => {
    const world = miniAppWorld();
    world.balances.set(WALLET.toLowerCase(), FEE);
    const shared = storeWithFunding();
    shared.store.writeFunding?.({
      kind: "transfer",
      leagueId: "l1",
      from: BROUGHT,
      to: WALLET,
      value: FEE.toString(),
      validBefore: String(NOW_S + 600),
      landed: false,
      hash: null,
      savedAt: NOW,
    });

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.transferCalls).toHaveLength(0);
    expect(world.events).not.toContain("sign");
  });

  it("tells the player what to do if they never approved the transfer", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["fails_without_hash"];
    const shared = storeWithFunding();
    await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch(() => null);

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);

    expect((error as Error).message).toContain(
      "If you did not approve it, or it does not arrive, it clears in about 11 minutes. Then try again.",
    );
  });

  it("keeps the record after a hashless error that is not a cancel", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["fails_without_hash"];
    const shared = storeWithFunding();

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unknown", retryable: true });
    expect(shared.fundings.get("l1")).toMatchObject({ kind: "transfer" });

    const retry = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(retry).toMatchObject({ kind: "payment_pending" });
    expect(world.transferCalls).toHaveLength(1);
  });

  it("a wallet with no ETH for gas blocks nothing", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["no_gas"];
    const shared = storeWithFunding();

    await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch(() => null);
    expect(shared.fundings.get("l1")).toBeUndefined();

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );
    expect(final.step).toBe("done");
    expect(world.transferCalls).toHaveLength(2);
  });

  it("a cancelled transfer prompt blocks nothing", async () => {
    const world = miniAppWorld();
    world.transferOutcomes = ["rejected"];
    const shared = storeWithFunding();

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "rejected", step: "fund" });
    expect(shared.fundings.get("l1")).toBeUndefined();

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.transferCalls).toHaveLength(2);
  });
});

describe("join flow — a saved payment to a previous League.fun wallet", () => {
  const PREVIOUS = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;

  it("says where a landed one went, then pays the current wallet", async () => {
    const world = new World();
    world.usedNonces.add(`0x${"77".repeat(32)}`);
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding({ to: PREVIOUS }));

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "landed_elsewhere",
      step: "fund",
      retryable: true,
    });
    expect((error as Error).message).toContain(PREVIOUS);
    expect((error as Error).message).toMatch(
      /Try again to pay into your current wallet\.$/,
    );
    expect(world.events).toEqual([]);
    expect(shared.fundings.get("l1")).toBeUndefined();

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );
    expect(final.step).toBe("done");
    expect(final.funded?.to).toBe(WALLET);
    expect(world.host.signedTypedData).toHaveLength(1);
  });

  it("signs nothing while an unused one can still land", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding({ to: PREVIOUS }));

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "payment_pending",
      step: "fund",
      retryable: true,
    });
    expect((error as Error).message).toContain(PREVIOUS);
    expect((error as Error).message).toContain("about 6 minutes");
    expect(world.events).toEqual([]);
    expect(world.receives()).toHaveLength(0);
    expect(shared.fundings.get("l1")).toBeDefined();
  });

  it("does not wait for it when the current wallet already holds the fee", async () => {
    const world = new World({ leagueBalance: FEE });
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding({ to: PREVIOUS }));

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(0);
    expect(world.receives()).toHaveLength(0);
  });

  it("says where a landed one went even when the current wallet holds the fee", async () => {
    const world = new World({ leagueBalance: FEE });
    world.usedNonces.add(`0x${"77".repeat(32)}`);
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding({ to: PREVIOUS }));

    const error = await flowFor(world, { store: shared.store })
      .flow.run(input())
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "landed_elsewhere" });
    expect((error as Error).message).toMatch(/Try again to continue\.$/);
    expect(shared.fundings.get("l1")).toBeUndefined();

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );
    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(0);
  });

  it("drops an expired one and pays the current wallet", async () => {
    const world = new World();
    const shared = storeWithFunding();
    shared.store.writeFunding?.(savedFunding({ to: PREVIOUS }));
    world.chainNow = BigInt(NOW_S + 300 + 61);

    const final = await flowFor(world, { store: shared.store }).flow.run(
      input(),
    );

    expect(final.step).toBe("done");
    expect(world.host.signedTypedData).toHaveLength(1);
    expect(world.receives()).toHaveLength(1);
    expect(final.funded?.to).toBe(WALLET);
  });
});
