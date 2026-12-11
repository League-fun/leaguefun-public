import { decodeFunctionData } from "viem";
import { describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../api/client.ts";
import type { SignedVoucherV2 } from "../api/types.ts";
import { gatewayAbi } from "../chain/abis.ts";
import type { ChainInfo } from "../chain/chains.ts";
import {
  TEST_PROGRAM,
  testCreateLeagueInstruction,
  testTransferInstruction,
} from "../chain/solanaInstructionsForTests.ts";
import { HostTxError, StubHostAdapter } from "../host/HostAdapter.ts";
import {
  type CreateLeagueForm,
  type CreateStore,
  createCreateLeagueFlow,
  isCreateResumable,
  type PersistedCreate,
} from "./machine.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_OTHER = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs";
const ED25519 = {
  program: "Ed25519SigVerify111111111111111111111111111",
  accounts: [],
  data: "AAAA",
};
const NOW = Date.parse("2026-06-15T12:00:00Z");
const PENDING_ID = "0b6f3f6e-0000-4000-8000-000000000abc";

const CHAINS: ChainInfo[] = [
  {
    key: "eip155:31337",
    name: "Local EVM",
    encoding: "evm",
    deployment_id: "lfd1_base",
    explorer_tx: "",
    explorer_address: "",
    payment_token: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    token_decimals: 6,
  },
  {
    key: SOLANA_KEY,
    name: "Local Solana",
    encoding: "solana",
    deployment_id: "lfd1_solana",
    explorer_tx: "",
    explorer_address: "",
    payment_token: SOL_MINT,
    token_decimals: 6,
    lookup_tables: ["Table"],
    program: TEST_PROGRAM,
  },
];

function form(overrides: Partial<CreateLeagueForm> = {}): CreateLeagueForm {
  return {
    name: "Degen Cup",
    entryCode: "ABCD12",
    entryFeeUsdc: 20,
    durationHours: 24,
    superSubs: false,
    ...overrides,
  };
}

function voucherV2(): SignedVoucherV2 {
  return {
    caller: WALLET,
    leagueId: "948372615000000000000000000000",
    functionSelector: "0x11223344",
    nonce: "0",
    deadline: Math.floor(NOW / 1000) + 3_600,
    expectedValue: "0",
    initialPrizepool: "0",
    referrer: "0x0000000000000000000000000000000000000000",
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    settlementEligibleAt: String(Math.floor(NOW / 1000) + 48 * 3_600),
  };
}

function solanaCreate(expiresIn = 300) {
  return {
    encoding: "solana",
    chain: SOLANA_KEY,
    deployment_id: "lfd1_solana",
    league_id: PENDING_ID,
    voucher: {
      league: "League",
      signer: "Signer",
      message: "bQ==",
      signature: "sig",
      verification: { program: "Ed25519", data: "AAAA" },
      amount: "20000000",
      expires_at: Math.floor(NOW / 1000) + expiresIn,
      referral_bps: 0,
      uuid: PENDING_ID,
    },
    transaction: {
      encoding: "solana",
      chain: SOLANA_KEY,
      deployment_id: "lfd1_solana",
      from: SOL_WALLET,
      instructions: [
        ED25519,
        testCreateLeagueInstruction({ wallet: SOL_WALLET, mint: SOL_MINT }),
      ],
      lookup_tables: ["Table"],
    },
  };
}

function memoryStore(): CreateStore & {
  records: Map<string, PersistedCreate>;
} {
  const records = new Map<string, PersistedCreate>();
  return {
    records,
    read: (id) => records.get(id) ?? null,
    write: (record) => {
      records.set(record.pendingLeagueId, record);
    },
    clear: (id) => {
      records.delete(id);
    },
    list: () => [...records.values()],
  };
}

function harness(createBody: unknown, host?: StubHostAdapter) {
  const fetchFn = vi.fn<FetchLike>(async (input) => {
    const respond = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(""),
    });
    if (input.endsWith("/leagues/create")) return respond(201, createBody);
    if (input.includes("/confirm")) return respond(200, { id: PENDING_ID });
    throw new Error(`unexpected request ${input}`);
  });
  const theHost =
    host ??
    new StubHostAdapter({
      walletAddress: WALLET,
      solanaWalletAddress: SOL_WALLET,
      chainId: 31337,
    });
  const store = memoryStore();
  const flow = createCreateLeagueFlow({
    api: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    host: theHost,
    store,
    addresses: { gateway: GATEWAY },
    chainId: 31337,
    chains: () => CHAINS,
    now: () => NOW,
    sleep: () => Promise.resolve(),
  });
  return { flow, host: theHost, store, fetchFn };
}

describe("create — Base Merkle league", () => {
  it("sends createLeagueV2 and names the Base deployment", async () => {
    const t = harness({
      encoding: "evm",
      chain: "eip155:31337",
      deployment_id: "lfd1_base",
      voucher: voucherV2(),
      league_id: PENDING_ID,
    });
    const done = await t.flow.run(form({ chain: "eip155:31337" }));
    expect(done.step).toBe("done");
    const decoded = decodeFunctionData({
      abi: gatewayAbi,
      data: t.host.sentTransactions[0]?.data ?? "0x",
    });
    expect(decoded.functionName).toBe("createLeagueV2");
    const body = JSON.parse(String(t.fetchFn.mock.calls[0]?.[1]?.body));
    expect(body.deployment_id).toBe("lfd1_base");
    expect(body.wallet_address).toBe(WALLET);
  });
});

describe("create — Solana league", () => {
  it("creates from the Solana wallet with the API's transaction", async () => {
    const t = harness(solanaCreate());
    const done = await t.flow.run(form({ chain: SOLANA_KEY }));
    expect(done.step).toBe("done");
    const sent = t.host.sentSolanaTransactions[0];
    expect(sent?.from).toBe(SOL_WALLET);
    expect(sent?.lookupTables).toEqual(["Table"]);
    expect(sent?.intent?.description).toContain("Local Solana");
    expect(done.createHash).toMatch(/^(01)+$/);
    const body = JSON.parse(String(t.fetchFn.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      deployment_id: "lfd1_solana",
      wallet_address: SOL_WALLET,
    });
  });

  it("reads an existing League account as a create that already landed", async () => {
    const t = harness(solanaCreate());
    t.host.nextTxError = new Error(
      "Allocate: account Address { address: League } already in use",
    );
    await expect(
      t.flow.run(form({ chain: SOLANA_KEY })),
    ).resolves.toMatchObject({
      step: "done",
    });
  });

  it("surfaces any other failure", async () => {
    const t = harness(solanaCreate());
    t.host.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(t.flow.run(form({ chain: SOLANA_KEY }))).rejects.toMatchObject(
      {
        kind: "rejected",
        step: "create",
      },
    );
  });

  it("refuses a transaction that moves the wallet's tokens or calls another program", async () => {
    const base = solanaCreate();
    const transfer = await testTransferInstruction({
      wallet: SOL_WALLET,
      to: SOL_OTHER,
      mint: SOL_MINT,
      amount: 20_000_000n,
    });
    const create = base.transaction.instructions[1];
    if (!create) throw new Error("fixture");
    for (const instructions of [
      [...base.transaction.instructions, transfer],
      [ED25519, { ...create, program: SOL_OTHER }],
    ]) {
      const t = harness({
        ...base,
        transaction: { ...base.transaction, instructions },
      });
      const send = vi.spyOn(t.host, "sendTransaction");
      await expect(
        t.flow.run(form({ chain: SOLANA_KEY })),
      ).rejects.toMatchObject({
        kind: "gateway_mismatch",
        step: "preflight",
        retryable: false,
      });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it("refuses an expired pass and a missing transaction", async () => {
    await expect(
      harness(solanaCreate(10)).flow.run(form({ chain: SOLANA_KEY })),
    ).rejects.toMatchObject({ kind: "voucher_expired" });
    const { transaction: _none, ...bare } = solanaCreate();
    await expect(
      harness(bare).flow.run(form({ chain: SOLANA_KEY })),
    ).rejects.toMatchObject({ kind: "api", retryable: false });
  });

  it("needs a Solana wallet and a chain it can sign on", async () => {
    const noSolana = new StubHostAdapter({ walletAddress: WALLET });
    await expect(
      harness(solanaCreate(), noSolana).flow.run(form({ chain: SOLANA_KEY })),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      harness(solanaCreate()).flow.run(form({ chain: "cosmos:hub" })),
    ).rejects.toMatchObject({ kind: "unavailable", retryable: false });
  });

  it("keeps a Solana record resumable while its pass lives", () => {
    const record: PersistedCreate = {
      pendingLeagueId: PENDING_ID,
      name: "Degen Cup",
      entryCode: "ABCD12",
      walletAddress: SOL_WALLET,
      voucher: {
        encoding: "solana",
        chain: SOLANA_KEY,
        voucher: solanaCreate().voucher,
        transaction: solanaCreate().transaction as never,
      },
      step: "create",
      createHash: null,
      savedAt: NOW,
    };
    expect(isCreateResumable(record, NOW)).toBe(true);
    expect(isCreateResumable(record, NOW + 400_000)).toBe(false);
  });
});
