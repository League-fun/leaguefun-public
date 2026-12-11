import { decodeFunctionData } from "viem";
import { describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../api/client.ts";
import type { SignedVoucherV2, SolanaVoucherResponse } from "../api/types.ts";
import { gatewayAbi } from "../chain/abis.ts";
import type { ChainInfo } from "../chain/chains.ts";
import type { ChainReader } from "../chain/reads.ts";
import type { SolanaRpc } from "../chain/solana.ts";
import {
  TEST_PROGRAM,
  testCreateAccountInstruction,
  testJoinInstruction,
} from "../chain/solanaInstructionsForTests.ts";
import { HostTxError, StubHostAdapter } from "../host/HostAdapter.ts";
import {
  createJoinFlow,
  isSolanaTicket,
  isVoucherUsable,
  type JoinState,
  type JoinStore,
  type PersistedJoin,
} from "./machine.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const OTHER_SOL_WALLET = "11111111111111111111111111111111";
const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const FEE = 5_000_000n;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const CHAIN_ID = 31337;
const TEAM = {
  captain: "bitcoin",
  players: ["ethereum", "solana", "dogecoin", "cardano"],
};

const SOLANA_CHAIN: ChainInfo = {
  key: SOLANA_KEY,
  name: "Local Solana",
  encoding: "solana",
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: MINT,
  token_decimals: 6,
  program: TEST_PROGRAM,
  lookup_tables: ["Table111111111111111111111111111111111111111"],
};

/** Join instructions by `<wallet>:<amount>`, for both test wallets. */
const JOIN_INSTRUCTIONS = new Map(
  await Promise.all(
    [SOL_WALLET, OTHER_SOL_WALLET].flatMap((wallet) =>
      ["0", "5000000", "50000000"].map(
        async (amount) =>
          [
            `${wallet}:${amount}`,
            [
              await testCreateAccountInstruction({
                payer: wallet,
                owner: wallet,
                mint: MINT,
              }),
              await testJoinInstruction({
                wallet,
                mint: MINT,
                amount: BigInt(amount),
              }),
            ],
          ] as const,
      ),
    ),
  ),
);

function voucherV2(overrides: Partial<SignedVoucherV2> = {}): SignedVoucherV2 {
  return {
    caller: WALLET,
    leagueId: "7",
    functionSelector: "0x12345678",
    nonce: "0",
    deadline: Math.floor(NOW / 1000) + 3_600,
    expectedValue: "5000000",
    initialPrizepool: "0",
    referrer: "0x0000000000000000000000000000000000000000",
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    settlementEligibleAt: String(Math.floor(NOW / 1000) + 7_200),
    ...overrides,
  };
}

/** `tag` marks the transaction through its signature check's data. */
function solanaJoin(
  tag: string,
  amount = "5000000",
  charged = amount,
  wallet = SOL_WALLET,
): SolanaVoucherResponse {
  const [create, join] = JOIN_INSTRUCTIONS.get(`${wallet}:${charged}`) ?? [];
  if (!create || !join) throw new Error(`no join fixture for ${charged}`);
  return {
    encoding: "solana",
    chain: SOLANA_KEY,
    deployment_id: "lfd1_solana",
    voucher: {
      league: "League1111111111111111111111111111111111111",
      signer: "Signer111111111111111111111111111111111111",
      message: "bWVzc2FnZQ==",
      signature: "sig",
      verification: {
        program: "Ed25519SigVerify111111111111111111111111111",
        data: "AAAA",
      },
      amount,
      expires_at: Math.floor(NOW / 1000) + 300,
      referral_bps: 0,
    },
    transaction: {
      encoding: "solana",
      chain: SOLANA_KEY,
      deployment_id: "lfd1_solana",
      from: wallet,
      instructions: [
        create,
        {
          program: "Ed25519SigVerify111111111111111111111111111",
          accounts: [],
          data: tag,
        },
        join,
      ],
      lookup_tables: SOLANA_CHAIN.lookup_tables,
    },
  };
}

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

function reader(
  overrides: { balance?: bigint; allowance?: bigint } = {},
): ChainReader {
  return {
    readContract: ({ functionName }) => {
      switch (functionName) {
        case "paymentToken":
          return Promise.resolve(USDC);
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
    getBalance: () => Promise.resolve(10n ** 18n),
    getGasPrice: () => Promise.resolve(1n),
    getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    getTransactionReceipt: () => Promise.resolve({ status: "success" }),
  };
}

interface Scenario {
  /** One body per POST /join, in order; the last repeats. */
  joinBodies: unknown[];
  /** Statuses for the first POST /joins; later ones answer 200. */
  joinStatuses?: number[];
  /** One answer per GET /application, in order; the last repeats. */
  application?:
    | { status: number; body?: unknown }
    | Array<{ status: number; body?: unknown }>;
  confirmStatus?: number;
}

function harness(
  scenario: Scenario,
  options: {
    host?: StubHostAdapter;
    store?: ReturnType<typeof memoryStore>;
    solanaBalance?: bigint | Error;
    chains?: ChainInfo[];
  } = {},
) {
  let joins = 0;
  let applications = 0;
  const fetchFn = vi.fn<FetchLike>(async (input) => {
    const respond = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(""),
    });
    if (input.endsWith("/join")) {
      const status = scenario.joinStatuses?.[joins] ?? 200;
      const body =
        scenario.joinBodies[Math.min(joins, scenario.joinBodies.length - 1)];
      joins += 1;
      return respond(status, body);
    }
    if (input.endsWith("/application")) {
      const answers = [
        scenario.application ?? { status: 404, body: {} },
      ].flat();
      const app = answers[Math.min(applications, answers.length - 1)];
      applications += 1;
      return respond(app?.status ?? 404, app?.body ?? {});
    }
    if (input.includes("/confirm")) {
      return respond(scenario.confirmStatus ?? 200, {});
    }
    throw new Error(`unexpected request ${input}`);
  });
  const host =
    options.host ??
    new StubHostAdapter({
      walletAddress: WALLET,
      solanaWalletAddress: SOL_WALLET,
      chainId: CHAIN_ID,
    });
  const store = options.store ?? memoryStore();
  const solanaRpc: SolanaRpc = {
    call: () => {
      const balance = options.solanaBalance ?? 50_000_000n;
      if (balance instanceof Error) return Promise.reject(balance);
      return Promise.resolve({
        value: [
          {
            data: {
              parsed: { info: { tokenAmount: { amount: String(balance) } } },
            },
          },
        ],
      });
    },
  };
  const states: JoinState[] = [];
  const flow = createJoinFlow({
    api: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    host,
    chain: reader(),
    store,
    addresses: { gateway: GATEWAY, usdc: USDC },
    chainId: CHAIN_ID,
    chains: () => options.chains ?? [SOLANA_CHAIN],
    solanaRpc,
    now: () => NOW,
    sleep: () => Promise.resolve(),
  });
  return {
    flow,
    host,
    store,
    states,
    onState: (state: JoinState) => states.push(state),
    joins: () => joins,
    fetchFn,
  };
}

describe("join — Base Merkle league", () => {
  it("approves, then sends applyLeagueV2 with the voucher verbatim", async () => {
    const t = harness({
      joinBodies: [
        {
          encoding: "evm",
          chain: "eip155:31337",
          deployment_id: "lfd1_base",
          voucher: voucherV2(),
        },
      ],
    });
    const done = await t.flow.run(
      { leagueId: "l1", chain: "eip155:31337", team: TEAM, expectedFee: FEE },
      t.onState,
    );
    expect(done.step).toBe("done");
    expect(t.host.sentTransactions).toHaveLength(2);
    const apply = t.host.sentTransactions[1];
    const decoded = decodeFunctionData({
      abi: gatewayAbi,
      data: apply?.data ?? "0x",
    });
    expect(decoded.functionName).toBe("applyLeagueV2");
    const [leagueId, tuple] = decoded.args as unknown as [
      bigint,
      Record<string, unknown>,
    ];
    expect(leagueId).toBe(7n);
    expect(tuple.settlementEligibleAt).toBe(
      BigInt(Math.floor(NOW / 1000) + 7_200),
    );
    expect(apply?.signing).toBe("auto");
  });
});

describe("join — a league the API has not read yet", () => {
  it("waits for it, then joins", async () => {
    const t = harness({
      joinBodies: [
        { error: "This league is not yet live on-chain" },
        { error: "This league is not yet live on-chain" },
        solanaJoin("AQID"),
      ],
      joinStatuses: [409, 409],
    });
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).resolves.toMatchObject({ step: "done" });
    expect(t.joins()).toBe(3);
  });

  it("gives up with the API's words after the wait", async () => {
    const t = harness({
      joinBodies: [{ error: "This league is not yet live on-chain" }],
      joinStatuses: Array.from({ length: 40 }, () => 409),
    });
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "api", retryable: true });
    expect(t.joins()).toBe(30);
  });
});

describe("join — Solana league", () => {
  it("signs with the Solana wallet and sends the API's transaction", async () => {
    const t = harness({ joinBodies: [solanaJoin("AQID")] });
    const done = await t.flow.run(
      { leagueId: "l2", chain: SOLANA_KEY, team: TEAM, expectedFee: FEE },
      t.onState,
    );
    expect(done.step).toBe("done");
    expect(t.host.sentTransactions).toHaveLength(0);
    expect(t.host.sentSolanaTransactions).toHaveLength(1);
    const sent = t.host.sentSolanaTransactions[0];
    expect(sent?.from).toBe(SOL_WALLET);
    expect(sent?.signing).toBe("auto");
    expect(sent?.lookupTables).toEqual(SOLANA_CHAIN.lookup_tables);
    expect(sent?.instructions[1]?.data).toBe("AQID");
    expect(sent?.intent?.description).toContain("Local Solana");
    const body = JSON.parse(String(t.fetchFn.mock.calls[0]?.[1]?.body));
    expect(body.wallet_address).toBe(SOL_WALLET);
    expect(isSolanaTicket(done.voucher)).toBe(true);
    expect(t.store.records.size).toBe(0);
  });

  it("blocks on a wallet that has no Solana address yet", async () => {
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
    });
    const t = harness({ joinBodies: [solanaJoin("AQID")] }, { host });
    await expect(
      t.flow.run(
        { leagueId: "l2", chain: SOLANA_KEY, team: TEAM, expectedFee: FEE },
        t.onState,
      ),
    ).rejects.toMatchObject({ step: "blocked" });
    expect(t.states.at(-1)?.blocker).toEqual({ kind: "no_wallet" });
    expect(t.joins()).toBe(0);
  });

  it("blocks on a Solana balance below the entry fee", async () => {
    const t = harness(
      { joinBodies: [solanaJoin("AQID")] },
      { solanaBalance: 1_000_000n },
    );
    await expect(
      t.flow.run(
        { leagueId: "l2", chain: SOLANA_KEY, team: TEAM, expectedFee: FEE },
        t.onState,
      ),
    ).rejects.toMatchObject({ kind: "insufficient_funds", step: "blocked" });
    expect(t.states.at(-1)?.blocker).toMatchObject({
      kind: "insufficient_funds",
      shortfall: 4_000_000n,
    });
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
  });

  it("lets the program decide when the balance cannot be read", async () => {
    const t = harness(
      { joinBodies: [solanaJoin("AQID")] },
      { solanaBalance: new Error("rpc down") },
    );
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).resolves.toMatchObject({ step: "done" });
  });

  it("skips the balance read for a free league", async () => {
    const t = harness(
      { joinBodies: [solanaJoin("AQID", "0")] },
      { solanaBalance: 0n },
    );
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: 0n,
      }),
    ).resolves.toMatchObject({ step: "done" });
    expect(t.host.sentSolanaTransactions[0]?.intent?.title).toBe(
      "Join this league",
    );
  });

  it("refuses a Solana voucher that arrives without its transaction", async () => {
    const { transaction: _omitted, ...bare } = solanaJoin("AQID");
    const t = harness({ joinBodies: [bare] });
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "api", step: "voucher", retryable: false });
  });

  it("refuses a Solana voucher for another fee than the one shown, before any send", async () => {
    const t = harness({ joinBodies: [solanaJoin("AQID")] });
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: 1_000_000n,
      }),
    ).rejects.toMatchObject({ kind: "gateway_mismatch", retryable: false });
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
    expect(t.store.records.has("l2")).toBe(false);
  });

  it("refuses a Solana transaction that charges more than its voucher, before any send", async () => {
    const t = harness({
      joinBodies: [solanaJoin("AQID", "5000000", "50000000")],
    });
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({
      kind: "gateway_mismatch",
      step: "preflight",
      retryable: false,
    });
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
  });

  it("refuses a Solana join it cannot check, because the chain names no program", async () => {
    const { program: _program, ...unnamed } = SOLANA_CHAIN;
    const t = harness(
      { joinBodies: [solanaJoin("AQID")] },
      { chains: [unnamed] },
    );
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "unavailable", retryable: true });
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
  });

  it("refuses a chain this app cannot sign on", async () => {
    const t = harness({ joinBodies: [] });
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: "bip122:abc",
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "unavailable", retryable: false });
    expect(t.joins()).toBe(0);
  });

  it("asks for a fresh transaction before resending a send that never left", async () => {
    const t = harness({ joinBodies: [solanaJoin("AQID"), solanaJoin("BAUG")] });
    t.host.nextTxError = new HostTxError(
      "reverted",
      "custom program error: 0x1771",
    );
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "reverted", retryable: true });
    expect(t.store.records.get("l2")?.step).toBe("preflight");

    const resumed = await t.flow.resume("l2");
    expect(resumed?.step).toBe("done");
    expect(t.joins()).toBe(2);
    expect(t.host.sentSolanaTransactions.at(-1)?.instructions[1]?.data).toBe(
      "BAUG",
    );
  });

  it("refuses a fresh transaction whose voucher names another fee", async () => {
    const t = harness({
      joinBodies: [solanaJoin("AQID"), solanaJoin("BAUG", "50000000")],
    });
    t.host.nextTxError = new HostTxError(
      "reverted",
      "custom program error: 0x1771",
    );
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "reverted" });
    await expect(t.flow.resume("l2")).rejects.toMatchObject({
      kind: "gateway_mismatch",
      retryable: false,
    });
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
  });

  it("never resends a send that may have left; it waits for the chain", async () => {
    const t = harness({ joinBodies: [solanaJoin("AQID")] });
    t.host.nextTxError = new HostTxError("timeout", "Request timed out");
    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "timeout", retryable: false });
    expect(t.store.records.get("l2")?.step).toBe("apply");

    const resumed = await t.flow.resume("l2");
    expect(resumed?.step).toBe("done");
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
    expect(t.joins()).toBe(1);
  });

  it("never resends after an unclassified send failure, which may hide a broadcast", async () => {
    for (const failure of [
      new HostTxError("unknown", "Failed to fetch"),
      new HostTxError("timeout", "<no response> The operation was aborted"),
    ]) {
      const t = harness({ joinBodies: [solanaJoin("AQID")] });
      t.host.nextTxError = failure;
      await expect(
        t.flow.run({
          leagueId: "l2",
          chain: SOLANA_KEY,
          team: TEAM,
          expectedFee: FEE,
        }),
      ).rejects.toMatchObject({ retryable: false });
      expect(t.store.records.get("l2")?.step).toBe("apply");
      expect(t.joins()).toBe(1);
    }
  });

  it("resumes an unresolved Solana join when Join is pressed again", async () => {
    const t = harness({ joinBodies: [solanaJoin("AQID")] });
    const send = vi.spyOn(t.host, "sendTransaction");
    t.host.nextTxError = new HostTxError("timeout", "Request timed out");

    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "timeout", retryable: false });
    expect(t.store.records.get("l2")).toMatchObject({
      step: "apply",
      applyHash: null,
    });

    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).resolves.toMatchObject({ step: "done" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(t.joins()).toBe(1);
  });

  it("reuses a Base voucher when Join is pressed again", async () => {
    const t = harness({
      joinBodies: [
        {
          encoding: "evm",
          chain: "eip155:31337",
          deployment_id: "lfd1_base",
          voucher: voucherV2(),
        },
      ],
    });
    t.host.nextTxError = new HostTxError("timeout", "Request timed out");

    await expect(
      t.flow.run({
        leagueId: "l1",
        chain: "eip155:31337",
        team: TEAM,
        expectedFee: FEE,
      }),
    ).rejects.toMatchObject({ kind: "timeout", retryable: false });
    await expect(
      t.flow.run({
        leagueId: "l1",
        chain: "eip155:31337",
        team: TEAM,
        expectedFee: FEE,
      }),
    ).resolves.toMatchObject({ step: "done" });
    expect(t.joins()).toBe(1);
  });

  it("starts over once the chain says an unclear send never landed", async () => {
    const store = memoryStore();
    const t = harness(
      {
        joinBodies: [solanaJoin("AQID")],
        application: { status: 200, body: { state: "failed" } },
      },
      { store },
    );
    t.host.nextTxError = new HostTxError("timeout", "Request timed out");
    await t.flow
      .run({ leagueId: "l2", chain: SOLANA_KEY, team: TEAM, expectedFee: FEE })
      .catch(() => undefined);
    await expect(t.flow.resume("l2")).rejects.toMatchObject({
      kind: "voucher_expired",
    });
    expect(store.records.has("l2")).toBe(false);
    expect(t.host.sentSolanaTransactions).toHaveLength(0);
  });

  it("ends a confirm poll once the chain reports the application failed", async () => {
    const sent = solanaJoin("OLD");
    const transaction = sent.transaction;
    if (!transaction) throw new Error("test fixture has no transaction");
    const store = memoryStore([
      {
        leagueId: "l2",
        walletAddress: SOL_WALLET,
        voucher: { ...sent, transaction, team: TEAM },
        step: "confirm",
        applyHash: null,
        savedAt: NOW - 10_000,
      },
    ]);
    const t = harness(
      {
        joinBodies: [solanaJoin("NEW")],
        // The first answer is the old attempt; the fresh voucher is provisional.
        application: [
          { status: 200, body: { state: "failed" } },
          { status: 200, body: { state: "provisional" } },
        ],
      },
      { store },
    );

    await expect(t.flow.resume("l2")).rejects.toMatchObject({
      kind: "voucher_expired",
      retryable: true,
    });
    expect(store.records.has("l2")).toBe(false);
    const asked = t.fetchFn.mock.calls.map(([url]) => String(url));
    expect(asked.some((url) => url.endsWith("/application"))).toBe(true);
    expect(asked.some((url) => url.includes("/confirm"))).toBe(false);

    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).resolves.toMatchObject({ step: "done" });
    expect(t.host.sentSolanaTransactions).toHaveLength(1);
    expect(t.host.sentSolanaTransactions[0]?.instructions[1]?.data).toBe("NEW");
  });

  it.each(["apply", "blocked"] as const)(
    "starts over from an expired %s record once the chain reports failure",
    async (step) => {
      const expired = solanaJoin("OLD");
      expired.voucher.expires_at = Math.floor(NOW / 1000) - 1;
      const transaction = expired.transaction;
      if (!transaction) throw new Error("test fixture has no transaction");
      const store = memoryStore([
        {
          leagueId: "l2",
          walletAddress: SOL_WALLET,
          voucher: { ...expired, transaction, team: TEAM },
          step,
          applyHash: null,
          savedAt: NOW - 10_000,
        },
      ]);
      const t = harness(
        {
          joinBodies: [solanaJoin("NEW")],
          // The first answer is the old attempt; the fresh voucher is provisional.
          application: [
            { status: 200, body: { state: "failed" } },
            { status: 200, body: { state: "provisional" } },
          ],
        },
        { store },
      );

      await expect(
        t.flow.run({
          leagueId: "l2",
          chain: SOLANA_KEY,
          team: TEAM,
          expectedFee: FEE,
        }),
      ).resolves.toMatchObject({ step: "done" });
      expect(t.joins()).toBe(1);
      expect(t.host.sentSolanaTransactions).toHaveLength(1);
      expect(t.host.sentSolanaTransactions[0]?.instructions[1]?.data).toBe(
        "NEW",
      );
    },
  );

  it("clears an expired blocked record after switching wallets", async () => {
    const expired = solanaJoin("OLD");
    expired.voucher.expires_at = Math.floor(NOW / 1000) - 1;
    const transaction = expired.transaction;
    if (!transaction) throw new Error("test fixture has no transaction");
    const store = memoryStore([
      {
        leagueId: "l2",
        walletAddress: SOL_WALLET,
        voucher: { ...expired, transaction, team: TEAM },
        step: "blocked",
        applyHash: null,
        savedAt: NOW - 10_000,
      },
    ]);
    const fresh = solanaJoin("NEW", "5000000", "5000000", OTHER_SOL_WALLET);
    const host = new StubHostAdapter({
      walletAddress: WALLET,
      solanaWalletAddress: OTHER_SOL_WALLET,
      chainId: CHAIN_ID,
    });
    const t = harness(
      {
        joinBodies: [fresh],
        // The first answer is the old attempt; the fresh voucher is provisional.
        application: [
          { status: 200, body: { state: "failed" } },
          { status: 200, body: { state: "provisional" } },
        ],
      },
      { host, store },
    );

    await expect(
      t.flow.run({
        leagueId: "l2",
        chain: SOLANA_KEY,
        team: TEAM,
        expectedFee: FEE,
      }),
    ).resolves.toMatchObject({ step: "done" });
    expect(t.joins()).toBe(1);
  });

  it("keeps the ticket when the refresh request fails", async () => {
    const t = harness({
      joinBodies: [solanaJoin("AQID"), { error: "busy" }],
    });
    t.host.nextTxError = new HostTxError("rejected", "User rejected");
    await t.flow
      .run({ leagueId: "l2", chain: SOLANA_KEY, team: TEAM, expectedFee: FEE })
      .catch(() => undefined);
    await expect(t.flow.resume("l2")).resolves.toMatchObject({ step: "done" });
    expect(t.host.sentSolanaTransactions.at(-1)?.instructions[1]?.data).toBe(
      "AQID",
    );
  });

  it("measures a Solana ticket's life by its own expiry", () => {
    const ticket = {
      encoding: "solana" as const,
      chain: SOLANA_KEY,
      voucher: solanaJoin("AQID").voucher,
      transaction: solanaJoin("AQID").transaction ?? {
        encoding: "solana" as const,
        chain: SOLANA_KEY,
        deployment_id: "d",
        from: SOL_WALLET,
        instructions: [],
      },
      team: TEAM,
    };
    expect(isVoucherUsable(ticket, NOW)).toBe(true);
    expect(isVoucherUsable(ticket, NOW + 290_000)).toBe(false);
  });
});
