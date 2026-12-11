import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../api/client.ts";
import type { SignedVoucher } from "../api/types.ts";
import { COMPILED_VOUCHER_FIELDS } from "../chain/gatewayConfig.ts";
import type { ChainReader } from "../chain/reads.ts";
import { HostTxError, StubHostAdapter } from "../host/HostAdapter.ts";
import {
  createJoinFlow,
  isResumable,
  isVoucherUsable,
  JoinError,
  type JoinState,
  type JoinStep,
  type JoinStore,
  joinBlocker,
  type PersistedJoin,
  planJoin,
  requiredGasWei,
} from "./machine.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const CHAIN_ID = 31337;
const FEE = 5_000_000n;

function voucher(overrides: Partial<SignedVoucher> = {}): SignedVoucher {
  return {
    caller: WALLET,
    leagueId: "3",
    functionSelector: "0x628d0f24",
    nonce: "0",
    deadline: Math.floor(NOW / 1000) + 3_600,
    expectedValue: "5000000",
    initialPrizepool: "0",
    referrer: "0x0000000000000000000000000000000000000000",
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    ...overrides,
  };
}

/** In-memory JoinStore. */
function memoryStore(seed: PersistedJoin[] = []): JoinStore & {
  records: Map<string, PersistedJoin>;
} {
  const records = new Map(seed.map((r) => [r.leagueId, r]));
  return {
    records,
    read: (id) => records.get(id) ?? null,
    write: (record) => {
      records.set(record.leagueId, record);
    },
    clear: (id) => {
      records.delete(id);
    },
    list: () => [...records.values()],
  };
}

/** Chain reads the flow makes: paymentToken, balanceOf, allowance, and gas. */
function chainReader(
  overrides: {
    paymentToken?: string;
    balance?: bigint;
    allowance?: bigint;
    ethBalance?: bigint;
    gasPrice?: bigint;
  } = {},
): ChainReader {
  return {
    readContract: ({ functionName }) => {
      switch (functionName) {
        case "paymentToken":
          return Promise.resolve(overrides.paymentToken ?? USDC);
        case "balanceOf":
          return Promise.resolve(overrides.balance ?? 100_000_000n);
        case "allowance":
          return Promise.resolve(overrides.allowance ?? 0n);
        default:
          return Promise.reject(new Error(`unexpected read ${functionName}`));
      }
    },
    getChainId: () => Promise.resolve(CHAIN_ID),
    getCode: () => Promise.resolve("0x1234"),
    getBalance: () => Promise.resolve(overrides.ethBalance ?? 10n ** 18n),
    getGasPrice: () => Promise.resolve(overrides.gasPrice ?? 1_000_000n),
    getTransactionReceipt: () =>
      Promise.reject(new Error("unexpected receipt read")),
    getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
  };
}

interface Scenario {
  joinStatus?: number;
  joinBody?: unknown;
  /** One entry per confirm call, in order. */
  confirmStatuses?: number[];
  /**
   * Body for GET /gateway/config. Omitted means the endpoint is unreachable
   * (fetchFn throws), which is the state every other test in this file runs
   * in: the preflight must skip, not block.
   */
  gatewayConfig?: unknown;
  /**
   * A 200 whose body does not parse. `client.ts` maps it to
   * `{ ok: true, data: null }`, so it reaches the preflight looking like a
   * success with no body.
   */
  gatewayConfigUnparseable?: boolean;
}

function apiFor(scenario: Scenario = {}) {
  const confirmStatuses = scenario.confirmStatuses ?? [200];
  let confirmCall = 0;
  const fetchFn = vi.fn<FetchLike>(async (input) => {
    if (input.includes("/join")) {
      const status = scenario.joinStatus ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: () =>
          Promise.resolve(scenario.joinBody ?? { voucher: voucher() }),
        text: () => Promise.resolve(""),
      };
    }
    if (input.includes("/gateway/config")) {
      if (scenario.gatewayConfigUnparseable === true) {
        return {
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError("Unexpected token <")),
          text: () => Promise.resolve("<html>502 Bad Gateway</html>"),
        };
      }
      if (scenario.gatewayConfig === undefined) {
        throw new Error(`unexpected request ${input}`);
      }
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve(scenario.gatewayConfig),
        text: () => Promise.resolve(""),
      };
    }
    if (input.includes("/confirm")) {
      const status =
        confirmStatuses[Math.min(confirmCall, confirmStatuses.length - 1)] ??
        200;
      confirmCall += 1;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(""),
      };
    }
    throw new Error(`unexpected request ${input}`);
  });
  return {
    client: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    fetchFn,
    confirmCalls: () => confirmCall,
  };
}

function flowFor(
  options: {
    scenario?: Scenario;
    host?: StubHostAdapter;
    chain?: ChainReader;
    store?: ReturnType<typeof memoryStore>;
  } = {},
) {
  const api = apiFor(options.scenario);
  const host =
    options.host ??
    new StubHostAdapter({ walletAddress: WALLET, chainId: CHAIN_ID });
  const store = options.store ?? memoryStore();
  const states: JoinState[] = [];
  const flow = createJoinFlow({
    api: api.client,
    host,
    chain: options.chain ?? chainReader(),
    store,
    addresses: { gateway: GATEWAY, usdc: USDC },
    chainId: CHAIN_ID,
    now: () => NOW,
    sleep: () => Promise.resolve(),
  });
  return {
    flow,
    host,
    store,
    states,
    api,
    steps: () => states.map((s) => s.step),
  };
}

const TEAM = {
  captain: "bitcoin",
  players: ["ethereum", "solana", "dogecoin", "cardano"],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("planJoin", () => {
  it("skips the approve entirely for a free league", () => {
    // A zero-fee league pulls nothing, and the player may hold no USDC.
    expect(planJoin({ expectedValue: 0n, balance: 0n, allowance: 0n })).toEqual(
      { needsApprove: false, approveAmount: 0n },
    );
  });

  it("skips the approve when the existing allowance already covers the fee", () => {
    expect(
      planJoin({
        expectedValue: 5_000_000n,
        balance: 10_000_000n,
        allowance: 5_000_000n,
      }),
    ).toEqual({ needsApprove: false, approveAmount: 5_000_000n });
  });

  it("approves when the allowance is one atom short", () => {
    expect(
      planJoin({
        expectedValue: 5_000_000n,
        balance: 10_000_000n,
        allowance: 4_999_999n,
      }).needsApprove,
    ).toBe(true);
  });

  it("refuses when the balance cannot cover the fee", () => {
    expect(() =>
      planJoin({
        expectedValue: 5_000_000n,
        balance: 4_999_999n,
        allowance: 0n,
      }),
    ).toThrowError(
      expect.objectContaining({ kind: "insufficient_funds" }) as Error,
    );
  });

  it("accepts an exactly-sufficient balance", () => {
    expect(
      planJoin({
        expectedValue: 5_000_000n,
        balance: 5_000_000n,
        allowance: 0n,
      }).needsApprove,
    ).toBe(true);
  });
});

describe("isVoucherUsable", () => {
  it("rejects a voucher that would expire mid-flight", () => {
    // Signing and mining take time, so a voucher with 10s left is a
    // VoucherExpired revert after the player has already approved.
    const soon = voucher({ deadline: Math.floor(NOW / 1000) + 10 });
    expect(isVoucherUsable(soon, NOW)).toBe(false);
    expect(isVoucherUsable(voucher(), NOW)).toBe(true);
  });

  it("rejects an already-expired voucher", () => {
    expect(
      isVoucherUsable(voucher({ deadline: Math.floor(NOW / 1000) - 1 }), NOW),
    ).toBe(false);
  });
});

describe("isResumable", () => {
  const base: PersistedJoin = {
    leagueId: "l1",
    walletAddress: WALLET,
    voucher: voucher(),
    step: "approve",
    applyHash: null,
    savedAt: NOW - 1_000,
  };

  it("resumes a fresh record with a live voucher", () => {
    expect(isResumable(base, NOW)).toBe(true);
  });

  it("does not resume terminal states", () => {
    expect(isResumable({ ...base, step: "done" }, NOW)).toBe(false);
    expect(isResumable({ ...base, step: "idle" }, NOW)).toBe(false);
  });

  it("discards a record older than the max age", () => {
    expect(isResumable({ ...base, savedAt: NOW - 7_200_000 }, NOW)).toBe(false);
  });

  it("discards a pre-apply record whose voucher expired", () => {
    const expired = voucher({ deadline: Math.floor(NOW / 1000) - 5 });
    expect(isResumable({ ...base, voucher: expired }, NOW)).toBe(false);
  });

  it("still resumes a confirm-step record with a dead voucher", () => {
    // Past apply the voucher is consumed on-chain, and the backend poll needs
    // no voucher.
    const expired = voucher({ deadline: Math.floor(NOW / 1000) - 5 });
    expect(
      isResumable({ ...base, step: "confirm", voucher: expired }, NOW),
    ).toBe(true);
  });

  it("still resumes an aged confirm-step record", () => {
    expect(
      isResumable({ ...base, step: "confirm", savedAt: NOW - 7_200_000 }, NOW),
    ).toBe(true);
  });
});

describe("join flow — happy paths", () => {
  it("runs voucher -> preflight -> approve -> apply -> confirm -> done", async () => {
    const { flow, host, states, steps } = flowFor();

    const final = await flow.run(
      { leagueId: "l1", team: TEAM, expectedFee: FEE },
      (s) => states.push({ ...s }),
    );

    expect(final.step).toBe("done");
    expect(steps()).toEqual([
      "idle",
      "voucher",
      "voucher",
      "preflight",
      "approve",
      "approve",
      "apply",
      "apply",
      "confirm",
      "done",
    ]);
    // approve then applyLeague, in that order, both from the session wallet.
    expect(host.sentTransactions).toHaveLength(2);
    expect(host.sentTransactions[0]?.to).toBe(USDC);
    expect(host.sentTransactions[1]?.to).toBe(GATEWAY);
    // The voucher names the caller. Both sends name the same wallet, so an
    // adapter can never sign the apply from another account.
    expect(host.sentTransactions.map((tx) => tx.from)).toEqual([
      WALLET,
      WALLET,
    ]);
  });

  it("tells the wallet what each prompt is FOR, with the amount", async () => {
    // A generic "confirm this calldata" modal hides a wrong amount from
    // someone who would otherwise catch it.
    const { flow, host } = flowFor();

    await flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE });

    const [approve, apply] = host.sentTransactions;
    expect(approve?.intent?.title).toMatch(/^Approve .* USDC$/);
    expect(approve?.intent?.description).toMatch(/does NOT send/i);
    expect(apply?.intent?.title).toMatch(/^Join for .* USDC$/);
    expect(apply?.intent?.description).toContain("applyLeague()");
  });

  it("asks for both signatures WITHOUT a wallet prompt", async () => {
    /**
     * Joining is two clicks, and a Privy modal per transaction makes it four.
     * `signing: "auto"` is the request; an adapter honours it only for a
     * wallet we provisioned, which is why the intent still travels on both
     * sends. It goes on both, not only the apply. See docs/DECISIONS.md.
     */
    const { flow, host } = flowFor();

    await flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE });

    expect(host.sentTransactions.map((tx) => tx.signing)).toEqual([
      "auto",
      "auto",
    ]);
  });

  it("skips the approve for a free league and never reads a balance", async () => {
    const chain = chainReader();
    const readSpy = vi.spyOn(chain, "readContract");
    const { flow, host } = flowFor({
      scenario: { joinBody: { voucher: voucher({ expectedValue: "0" }) } },
      chain,
    });

    const final = await flow.run({
      leagueId: "free",
      team: TEAM,
      expectedFee: 0n,
    });

    expect(final.step).toBe("done");
    expect(host.sentTransactions).toHaveLength(1);
    expect(host.sentTransactions[0]?.to).toBe(GATEWAY);
    expect(readSpy).not.toHaveBeenCalled();
    // A confirmation quoting "0.00 USDC" reads like a bug and stops people
    // joining a free league.
    expect(host.sentTransactions[0]?.intent?.description).toMatch(
      /no entry fee/i,
    );
  });

  it("skips the approve when the allowance already covers the fee", async () => {
    const { flow, host } = flowFor({
      chain: chainReader({ allowance: 5_000_000n }),
    });

    await flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE });

    expect(host.sentTransactions).toHaveLength(1);
    expect(host.sentTransactions[0]?.to).toBe(GATEWAY);
  });

  it("keeps polling confirm through server-side long-poll timeouts", async () => {
    const { flow, api } = flowFor({
      scenario: { confirmStatuses: [408, 408, 200] },
    });

    const final = await flow.run({
      leagueId: "l1",
      team: TEAM,
      expectedFee: FEE,
    });

    expect(final.step).toBe("done");
    expect(api.confirmCalls()).toBe(3);
  });

  it("clears the persisted record once confirmed", async () => {
    const { flow, store } = flowFor();
    await flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE });
    expect(store.records.size).toBe(0);
  });
});

describe("join flow — failure surfaces", () => {
  it("reports a wallet rejection as retryable", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    host.nextTxError = new HostTxError("rejected", "User rejected the request");
    const { flow } = flowFor({ host });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(JoinError);
    expect(error).toMatchObject({
      kind: "rejected",
      step: "approve",
      retryable: true,
    });
  });

  it("refuses to retry after a host timeout that may be post-broadcast", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    host.nextTxError = new HostTxError("timeout", "wallet timed out");
    const { flow } = flowFor({ host });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "timeout", retryable: false });
  });

  it("offers a retry after a warm-up timeout that fails before broadcast", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    // A raw vendor error, classified on the way through: the wallet-auth call
    // timed out before anything was signed, so the retry cannot double-spend.
    host.nextTxError = new Error(
      "<no response> [TimeoutError]: The operation was aborted due to timeout",
    );
    const { flow } = flowFor({ host });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "timeout", retryable: true });
  });

  it("stops on insufficient balance before prompting the wallet", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    const { flow } = flowFor({
      host,
      chain: chainReader({ balance: 1n }),
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    // The step is `blocked`, not `preflight`: an empty wallet is a state the
    // player can leave, not a step that failed.
    expect(error).toMatchObject({
      kind: "insufficient_funds",
      step: "blocked",
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("stops when the host cannot sign on our chain", async () => {
    const host = new StubHostAdapter({ walletAddress: WALLET, chainId: 1 });
    const { flow } = flowFor({ host });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "wrong_chain", step: "preflight" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("stops on an expired voucher rather than burning gas on a revert", async () => {
    const { flow, host } = flowFor({
      scenario: {
        joinBody: {
          voucher: voucher({ deadline: Math.floor(NOW / 1000) - 1 }),
        },
      },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "voucher_expired" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("refuses when the Gateway pulls a different token than we'd approve", async () => {
    // Approving the wrong ERC-20 succeeds silently, then applyLeague reverts.
    const { flow, host } = flowFor({
      chain: chainReader({
        paymentToken: "0x1111111111111111111111111111111111111111",
      }),
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "wrong_payment_token",
      retryable: false,
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("surfaces an API failure from the voucher request", async () => {
    const { flow } = flowFor({
      scenario: { joinStatus: 403, joinBody: { error: "Invalid entry code" } },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "api", step: "voucher" });
    expect((error as JoinError).message).toBe("Invalid entry code");
  });

  it.each([
    [403, "discord_not_linked"],
    [503, "discord_unavailable"],
    [403, "xp_too_low"],
  ] as const)(
    "maps a %i eligibility refusal to the refused state",
    async (status, refusal) => {
      const { flow, states } = flowFor({
        scenario: {
          joinStatus: status,
          joinBody: { error: "refused", code: refusal },
        },
      });

      await flow
        .run({ leagueId: "l1", team: TEAM, expectedFee: FEE }, (state) =>
          states.push({ ...state }),
        )
        .catch(() => undefined);

      expect(states.at(-1)).toMatchObject({
        step: "refused",
        refusal,
      });
    },
  );

  it("names the wallet-ownership refusal and forbids a retry", async () => {
    // The voucher was requested for a wallet the signed-in account does not
    // own. A retry with the same wallet can only 403 again, so the error must
    // not invite one, and the copy must say what to fix.
    const { flow, host } = flowFor({
      scenario: { joinStatus: 403, joinBody: { error: "wallet_not_owned" } },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "wallet_not_owned",
      step: "voucher",
      retryable: false,
    });
    expect((error as JoinError).message).toMatch(/linked to your account/);
    // Refused before any signature: nothing was sent, nothing was charged.
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("names a closed Solana USDC account and forbids a retry", async () => {
    const { flow, host } = flowFor({
      scenario: {
        joinStatus: 409,
        joinBody: { error: "solana_token_account_closed" },
      },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "token_account_closed",
      step: "voucher",
      retryable: false,
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it.each([
    ["solana_token_account_unusable", "token_account_unusable", false],
    ["solana_token_account_pending", "token_account_pending", true],
  ] as const)("maps %s and sends nothing", async (code, kind, retryable) => {
    const { flow, host } = flowFor({
      scenario: { joinStatus: 409, joinBody: { error: code } },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind, step: "voucher", retryable });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("lets the player retry when the X check has no answer", async () => {
    const { flow, host } = flowFor({
      scenario: {
        joinStatus: 403,
        joinBody: { error: "x_check_unavailable" },
      },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "x_check_unavailable",
      step: "voucher",
      retryable: true,
    });
    expect((error as JoinError).message).toMatch(/Try again in a minute/);
    expect(host.sentTransactions).toHaveLength(0);
  });

  it.each([
    ["x_not_linked", /Connect your X account/],
    ["x_not_following", /Follow League.fun on X/],
    ["x_account_not_eligible", /active, established X account/],
  ] as const)(
    "names the X follow refusal %s and forbids a retry",
    async (code, copy) => {
      const { flow, host } = flowFor({
        scenario: { joinStatus: 403, joinBody: { error: code } },
      });

      const error = await flow
        .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
        .catch((e: unknown) => e);

      // Not retryable: the same request can only be refused again. The
      // remedy is the draft page's notice, which the sheet points to.
      expect(error).toMatchObject({
        kind: code,
        step: "voucher",
        retryable: false,
      });
      expect((error as JoinError).message).toMatch(copy);
      expect(host.sentTransactions).toHaveLength(0);
    },
  );

  it("refuses a voucher encoded for another transaction flow", async () => {
    const { flow, host } = flowFor({
      scenario: {
        joinBody: {
          encoding: "solana",
          chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
          deployment_id: "lfd1",
          voucher: {},
        },
      },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "api",
      step: "voucher",
      retryable: false,
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("refuses a replayed voucher for another wallet before any send", async () => {
    // A mini app entry started under the host signer, then the signer
    // changed. The backend replays the pending voucher for the Farcaster
    // wallet, and the League.fun wallet would revert on-chain with it.
    const other = "0x14dc79964da2c08b23698b3d3cc7ca32193d9955";
    const { flow, host, store } = flowFor({
      scenario: { joinBody: { voucher: voucher({ caller: other }) } },
    });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      kind: "pending_other_wallet",
      step: "voucher",
      retryable: false,
    });
    expect(host.sentTransactions).toHaveLength(0);
    expect(store.records.size).toBe(0);
  });

  it("accepts a voucher whose caller differs only in case", async () => {
    const { flow } = flowFor({
      scenario: {
        joinBody: { voucher: voucher({ caller: WALLET.toLowerCase() }) },
      },
    });

    await expect(
      flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE }),
    ).resolves.toMatchObject({ step: "done" });
  });

  it("refuses to start without a wallet", async () => {
    const host = new StubHostAdapter({ chainId: CHAIN_ID });
    const { flow } = flowFor({ host });

    await expect(
      flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE }),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("treats an AlreadyInLeague revert as success and moves to confirm", async () => {
    // A previous attempt landed on-chain and only the backend confirmation is
    // missing. Failing here strands a player who already paid.
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    const original = host.sendTransaction.bind(host);
    let call = 0;
    host.sendTransaction = (tx) => {
      call += 1;
      if (call === 2) {
        return Promise.reject(
          new HostTxError("reverted", "execution reverted: AlreadyInLeague()"),
        );
      }
      return original(tx);
    };
    const { flow } = flowFor({ host });

    const final = await flow.run({
      leagueId: "l1",
      team: TEAM,
      expectedFee: FEE,
    });

    expect(final.step).toBe("done");
  });

  it("times out politely when the indexer never catches up", async () => {
    const { flow, store } = flowFor({ scenario: { confirmStatuses: [408] } });

    const error = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ kind: "timeout", step: "confirm" });
    // The record survives so a reload can pick the poll back up.
    expect(store.records.has("l1")).toBe(true);
  });
});

describe("joinBlocker", () => {
  it("blocks on a missing wallet, whatever the fee", () => {
    expect(
      joinBlocker({ walletAddress: null, expectedValue: 0n, balance: 0n }),
    ).toEqual({ kind: "no_wallet" });
    expect(
      joinBlocker({
        walletAddress: null,
        expectedValue: 5_000_000n,
        balance: 9_000_000n,
      }),
    ).toEqual({ kind: "no_wallet" });
  });

  it("quotes the shortfall in atomic USDC, not a formatted string", () => {
    // The UI needs the exact deficit to name the deposit. Formatting is the
    // UI edge's job (invariant 2).
    expect(
      joinBlocker({
        walletAddress: WALLET,
        expectedValue: 5_000_000n,
        balance: 1_250_000n,
      }),
    ).toEqual({
      kind: "insufficient_funds",
      required: 5_000_000n,
      balance: 1_250_000n,
      shortfall: 3_750_000n,
    });
  });

  it("never blocks a free league on balance — the contract pulls nothing", () => {
    expect(
      joinBlocker({ walletAddress: WALLET, expectedValue: 0n, balance: 0n }),
    ).toBeNull();
  });

  it("lets an exactly-sufficient balance through", () => {
    expect(
      joinBlocker({
        walletAddress: WALLET,
        expectedValue: 5_000_000n,
        balance: 5_000_000n,
      }),
    ).toBeNull();
    // One atom short is short.
    expect(
      joinBlocker({
        walletAddress: WALLET,
        expectedValue: 5_000_000n,
        balance: 4_999_999n,
      }),
    ).toMatchObject({ kind: "insufficient_funds", shortfall: 1n });
  });
});

describe("join flow — the empty-wallet guard", () => {
  it("enters `blocked` with the shortfall instead of failing the preflight", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    const { flow, states, steps } = flowFor({
      host,
      // The voucher's expectedValue is 5 USDC; the wallet holds 1.5.
      chain: chainReader({ balance: 1_500_000n }),
    });

    await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE }, (s) =>
        states.push({ ...s }),
      )
      .catch(() => undefined);

    // The second `blocked` is the error-stamping emit run() makes on the way
    // out, the same shape as the happy path's doubled steps.
    expect(steps()).toEqual([
      "idle",
      "voucher",
      "voucher",
      "preflight",
      "blocked",
      "blocked",
    ]);
    expect(states.at(-1)?.blocker).toEqual({
      kind: "insufficient_funds",
      required: 5_000_000n,
      balance: 1_500_000n,
      shortfall: 3_500_000n,
    });
    // Nothing was signed: the guard runs before the first prompt.
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("enters `blocked` with no_wallet before spending a voucher", async () => {
    const host = new StubHostAdapter({ chainId: CHAIN_ID });
    const { flow, states, api } = flowFor({ host });

    await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE }, (s) =>
        states.push({ ...s }),
      )
      .catch(() => undefined);

    expect(states.at(-1)).toMatchObject({
      step: "blocked",
      blocker: { kind: "no_wallet" },
      voucher: null,
    });
    // No entry pass was requested for a wallet that does not exist.
    expect(api.fetchFn).not.toHaveBeenCalled();
  });

  it("persists the blocked join so a deposit-and-return reuses the voucher", async () => {
    const { flow, store } = flowFor({
      chain: chainReader({ balance: 1n }),
    });

    await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch(() => undefined);

    const record = store.records.get("l1");
    expect(record?.step).toBe("blocked");
    expect((record?.voucher as SignedVoucher | undefined)?.digest).toBe(
      "0xdead",
    );
    expect(isResumable(record as NonNullable<typeof record>, NOW)).toBe(true);
  });

  it("clears the blocker on resume once the deposit has landed", async () => {
    // The wallet was 1.5 USDC short; the player topped up and came back.
    const store = memoryStore([
      {
        leagueId: "l1",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "blocked",
        applyHash: null,
        savedAt: NOW,
      },
    ]);
    const { flow, states, steps, host } = flowFor({
      store,
      chain: chainReader({ balance: 50_000_000n }),
    });

    const final = await flow.resume("l1", (s) => states.push({ ...s }));

    expect(final?.step).toBe("done");
    expect(steps()[0]).toBe("blocked");
    // The stale shortfall never survives into the retry.
    expect(
      states.every((s) => s.step === "blocked" || s.blocker === null),
    ).toBe(true);
    expect(final?.blocker).toBeNull();
    // A fresh voucher was never requested — the persisted one was reused.
    expect(host.sentTransactions).toHaveLength(2);
  });

  it("does not block a free league on an empty wallet", async () => {
    const { flow, states } = flowFor({
      scenario: { joinBody: { voucher: voucher({ expectedValue: "0" }) } },
      chain: chainReader({ balance: 0n }),
    });

    const final = await flow.run(
      { leagueId: "l1", team: TEAM, expectedFee: 0n },
      (s) => states.push({ ...s }),
    );

    expect(final.step).toBe("done");
    expect(states.some((s) => s.step === "blocked")).toBe(false);
  });

  it("refuses a voucher for another fee than the one shown, before any send", async () => {
    for (const body of [
      { voucher: voucher({ expectedValue: "50000000" }) },
      {
        voucher: {
          ...voucher({ expectedValue: "50000000" }),
          settlementEligibleAt: String(Math.floor(NOW / 1000) + 7_200),
        },
      },
    ]) {
      const { flow, host, store } = flowFor({ scenario: { joinBody: body } });
      await expect(
        flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE }),
      ).rejects.toMatchObject({ kind: "gateway_mismatch", retryable: false });
      expect(host.sentTransactions).toHaveLength(0);
      expect(store.records.has("l1")).toBe(false);
    }
  });
});

describe("join flow — the gas guard", () => {
  it("enters `blocked` with the ETH shortfall when the wallet pays its own gas", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
      gas: "self",
    });
    const { flow, states } = flowFor({
      host,
      chain: chainReader({ ethBalance: 1n, gasPrice: 1_000_000n }),
    });

    await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE }, (s) =>
        states.push({ ...s }),
      )
      .catch(() => undefined);

    // Allowance is 0, so the budget includes the approve.
    const required = requiredGasWei({
      gasPrice: 1_000_000n,
      needsApprove: true,
    });
    expect(states.at(-1)).toMatchObject({
      step: "blocked",
      blocker: {
        kind: "insufficient_gas",
        required,
        balance: 1n,
        shortfall: required - 1n,
      },
      error: { kind: "insufficient_gas" },
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("never reads ETH when the gas is sponsored", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
      gas: "sponsored",
    });
    const chain: ChainReader = {
      ...chainReader(),
      getBalance: () =>
        Promise.reject(new Error("ETH read on a sponsored wallet")),
    };

    const final = await flowFor({ host, chain }).flow.run({
      leagueId: "l1",
      team: TEAM,
      expectedFee: FEE,
    });

    expect(final.step).toBe("done");
  });

  it("budgets the approve only when the join sends one", () => {
    const withApprove = requiredGasWei({ gasPrice: 10n, needsApprove: true });
    const applyOnly = requiredGasWei({ gasPrice: 10n, needsApprove: false });
    expect(withApprove - applyOnly).toBe(60_000n * 10n * 2n);
    expect(applyOnly).toBe(450_000n * 10n * 2n);
  });

  it("budgets the receive only when the join pays from the wallet", () => {
    const withFund = requiredGasWei({
      gasPrice: 10n,
      needsApprove: false,
      needsFund: true,
    });
    const applyOnly = requiredGasWei({ gasPrice: 10n, needsApprove: false });
    expect(withFund - applyOnly).toBe(170_000n * 10n * 2n);
  });
});

describe("join flow — resume after reload", () => {
  it("persists the voucher before the first wallet prompt", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    host.nextTxError = new HostTxError("rejected", "User rejected");
    const { flow, store } = flowFor({ host });

    await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch(() => {});

    // The user rejected the approve, but we already hold the voucher — a
    // retry must reuse it rather than requesting a second one.
    const saved = store.records.get("l1");
    expect((saved?.voucher as SignedVoucher | undefined)?.digest).toBe(
      "0xdead",
    );
    expect(saved?.walletAddress).toBe(WALLET);
  });

  it("resumes mid-flow without re-requesting a voucher", async () => {
    const store = memoryStore([
      {
        leagueId: "l1",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "approve",
        applyHash: null,
        savedAt: NOW - 1_000,
      },
    ]);
    const { flow, api, host } = flowFor({ store });

    const final = await flow.resume("l1");

    expect(final?.step).toBe("done");
    // No /join call — only the confirm poll hit the API.
    expect(
      api.fetchFn.mock.calls.filter(([url]) => url.includes("/join")),
    ).toHaveLength(0);
    expect(host.sentTransactions).toHaveLength(2);
  });

  it("resumes a confirm-step record by polling only", async () => {
    const store = memoryStore([
      {
        leagueId: "l1",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "confirm",
        applyHash: "0xabc",
        savedAt: NOW - 1_000,
      },
    ]);
    const { flow, host } = flowFor({ store });

    const final = await flow.resume("l1");

    expect(final?.step).toBe("done");
    // Critically: no second applyLeague. The voucher is already consumed.
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("returns null and cleans up when nothing is resumable", async () => {
    const store = memoryStore([
      {
        leagueId: "stale",
        walletAddress: WALLET,
        voucher: voucher({ deadline: Math.floor(NOW / 1000) - 100 }),
        step: "approve",
        applyHash: null,
        savedAt: NOW - 1_000,
      },
    ]);
    const { flow } = flowFor({ store });

    expect(await flow.resume("stale")).toBeNull();
    expect(await flow.resume("never-existed")).toBeNull();
    expect(store.records.has("stale")).toBe(false);
  });

  it.each(["apply", "blocked"] as const)(
    "starts a legacy Base join after an expired %s record",
    async (step) => {
      const store = memoryStore([
        {
          leagueId: "l1",
          walletAddress: WALLET,
          voucher: voucher({ deadline: Math.floor(NOW / 1000) - 100 }),
          step,
          applyHash: null,
          savedAt: NOW - 1_000,
        },
      ]);
      const { flow, api } = flowFor({ store });

      await expect(
        flow.run({ leagueId: "l1", team: TEAM, expectedFee: FEE }),
      ).resolves.toMatchObject({ step: "done" });
      expect(
        api.fetchFn.mock.calls.filter(([url]) => url.endsWith("/join")),
      ).toHaveLength(1);
    },
  );

  it("lists only resumable records as pending", () => {
    const store = memoryStore([
      {
        leagueId: "live",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "apply",
        applyHash: null,
        savedAt: NOW - 1_000,
      },
      {
        leagueId: "stale",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "approve",
        applyHash: null,
        savedAt: NOW - 10 * 3_600_000,
      },
    ]);
    const { flow } = flowFor({ store });

    expect(flow.pending().map((r) => r.leagueId)).toEqual(["live"]);
  });

  it("drops a record when the user abandons the join", () => {
    const store = memoryStore([
      {
        leagueId: "l1",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "apply",
        applyHash: null,
        savedAt: NOW,
      },
    ]);
    const { flow } = flowFor({ store });

    flow.abandon("l1");

    expect(store.records.size).toBe(0);
  });

  it("advertises every step it can persist", () => {
    // Guard against a new step being added without deciding its resume
    // semantics in isResumable.
    const steps: JoinStep[] = [
      "idle",
      "voucher",
      "preflight",
      "approve",
      "apply",
      "confirm",
      "blocked",
      "done",
    ];
    const resumable = steps.filter((step) =>
      isResumable(
        {
          leagueId: "l",
          walletAddress: WALLET,
          voucher: voucher(),
          step,
          applyHash: null,
          savedAt: NOW,
        },
        NOW,
      ),
    );
    // `blocked` resumes: the player left to deposit and the voucher is still
    // theirs when they come back.
    expect(resumable).toEqual([
      "voucher",
      "preflight",
      "approve",
      "apply",
      "confirm",
      "blocked",
    ]);
  });
});

describe("createJoinFlow — gateway config preflight", () => {
  // The backend signs the voucher's EIP-712 digest over (chainId,
  // verifyingContract, VOUCHER_TYPEHASH). Each rejected case below is a
  // WELL-FORMED voucher the contract would refuse, which is why the join has to
  // stop before the wallet is prompted rather than after gas is spent.
  const goodConfig = {
    gateway_address: GATEWAY,
    chain_id: CHAIN_ID,
    voucher_version: "v3",
    voucher_fields: COMPILED_VOUCHER_FIELDS.map((f) => ({ ...f })),
  };

  // run() REJECTS on a preflight refusal (the file's convention — see
  // "surfaces an API failure from the voucher request"), so the error is caught
  // rather than read off a final state.
  async function runWith(gatewayConfig: unknown) {
    const { flow, host } = flowFor({ scenario: { gatewayConfig } });
    const outcome = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);
    return { outcome, host };
  }

  it("blocks before any wallet prompt when the Gateway address differs", async () => {
    const { outcome, host } = await runWith({
      ...goodConfig,
      gateway_address: "0x1111111111111111111111111111111111111111",
    });

    expect(outcome).toMatchObject({
      kind: "gateway_mismatch",
      step: "preflight",
    });
    // The whole point: no gas, and on a paid join no USDC approval either.
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("blocks when the backend signs a different voucher tuple", async () => {
    const { outcome, host } = await runWith({
      ...goodConfig,
      voucher_fields: goodConfig.voucher_fields.filter(
        (f) => f.name !== "initialPrizepool",
      ),
    });

    expect(outcome).toMatchObject({
      kind: "gateway_mismatch",
      step: "preflight",
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("blocks when the backend targets a different chain", async () => {
    const { outcome, host } = await runWith({ ...goodConfig, chain_id: 8453 });

    expect(outcome).toMatchObject({
      kind: "gateway_mismatch",
      step: "preflight",
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("proceeds when the backend agrees on all three", async () => {
    const { outcome, host } = await runWith(goodConfig);

    expect(outcome).not.toBeInstanceOf(JoinError);
    expect(host.sentTransactions.length).toBeGreaterThan(0);
  });

  it("proceeds when a 200 carries no usable body", async () => {
    // A proxy, load balancer or CDN interstitial answers 200 with HTML.
    // `ApiResult.ok` is true and `data` is null, so before the container guard
    // this threw a raw TypeError out of the preflight block and the player got
    // a failed join carrying a JS message. It is the "cannot answer" case and
    // must skip, exactly like an unreachable endpoint.
    const { flow, host } = flowFor({
      scenario: { gatewayConfigUnparseable: true },
    });
    const outcome = await flow
      .run({ leagueId: "l1", team: TEAM, expectedFee: FEE })
      .catch((e: unknown) => e);

    expect(outcome).not.toBeInstanceOf(JoinError);
    expect(host.sentTransactions.length).toBeGreaterThan(0);
  });

  it("proceeds when the endpoint is unreachable — it must not add a failure mode", async () => {
    // A backend predating the endpoint. Blocking here would break joins that
    // work today, so an unanswerable check is skipped rather than treated as a
    // mismatch. Every other test in this file runs in exactly this state.
    const { outcome, host } = await runWith(undefined);

    expect(outcome).not.toBeInstanceOf(JoinError);
    expect(host.sentTransactions.length).toBeGreaterThan(0);
  });
});
