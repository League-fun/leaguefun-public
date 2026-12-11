import { describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../api/client.ts";
import type { SolanaInstruction } from "../host/HostAdapter.ts";
import {
  createSolanaRpc,
  estimateSolanaTransactionBytes,
  packSolanaInstructions,
  readSolanaLeavesClaimed,
  readSolanaTokenBalance,
  SOLANA_CLAIM_PAGE_BITS,
  SolanaRpcError,
  solanaRequestFromWire,
  solanaSignatureOutcome,
} from "./solana.ts";

const PAYER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function key(index: number): string {
  return `${index}`.padStart(3, "0") + "1".repeat(41);
}

/** Base64 of `bytes` zero bytes; `bytes` is a multiple of 3. */
function zeros(bytes: number): string {
  return "AAAA".repeat(bytes / 3);
}

function instruction(accounts: number, dataBytes: number, seed = 0) {
  return {
    program: key(900 + seed),
    accounts: Array.from({ length: accounts }, (_, i) => ({
      pubkey: key(seed * 100 + i),
      is_signer: false,
      is_writable: true,
    })),
    data: zeros(dataBytes),
  } satisfies SolanaInstruction;
}

describe("solanaRequestFromWire", () => {
  it("carries the API's transaction into the host's request", () => {
    const ix = instruction(2, 8);
    expect(
      solanaRequestFromWire(
        {
          encoding: "solana",
          chain: "solana:x",
          deployment_id: "lfd1_s",
          from: PAYER,
          instructions: [ix],
          lookup_tables: ["table"],
        },
        { signing: "auto" },
      ),
    ).toEqual({
      encoding: "solana",
      chain: "solana:x",
      deploymentId: "lfd1_s",
      from: PAYER,
      instructions: [ix],
      lookupTables: ["table"],
      signing: "auto",
    });
  });

  it("defaults to no lookup tables", () => {
    expect(
      solanaRequestFromWire({
        encoding: "solana",
        chain: "solana:x",
        deployment_id: "d",
        from: PAYER,
        instructions: [],
      }).lookupTables,
    ).toEqual([]);
  });
});

describe("estimateSolanaTransactionBytes", () => {
  it("counts the signature, every distinct key, and each instruction", () => {
    // 1 + 64 signature, 3 header, 1 + 32*4 keys, 32 blockhash,
    // 1 + (1 + 1 + 2 + 1 + 12) instruction.
    expect(estimateSolanaTransactionBytes([instruction(2, 12)], PAYER)).toBe(
      1 + 64 + 3 + 1 + 128 + 32 + 1 + 17,
    );
  });

  it("counts an extra signer", () => {
    const ix = instruction(1, 0);
    const signed = {
      ...ix,
      accounts: [
        {
          ...(ix.accounts[0] as SolanaInstruction["accounts"][0]),
          is_signer: true,
        },
      ],
    };
    expect(estimateSolanaTransactionBytes([signed], PAYER)).toBe(
      estimateSolanaTransactionBytes([ix], PAYER) + 64,
    );
  });
});

describe("packSolanaInstructions", () => {
  it("keeps small instructions in one transaction", () => {
    const groups = packSolanaInstructions(
      [instruction(4, 99, 1), instruction(4, 99, 2)],
      PAYER,
    );
    expect(groups).toHaveLength(1);
  });

  it("splits when the packet limit would be passed, in order", () => {
    const a = instruction(10, 399, 1);
    const b = instruction(10, 399, 2);
    const c = instruction(10, 399, 3);
    const groups = packSolanaInstructions([a, b, c], PAYER);
    expect(groups.flat()).toEqual([a, b, c]);
    expect(groups.length).toBeGreaterThan(1);
    for (const group of groups) {
      expect(
        group.length === 1 ||
          estimateSolanaTransactionBytes(group, PAYER) <= 1232,
      ).toBe(true);
    }
  });

  it("gives an oversized instruction a transaction of its own", () => {
    const huge = instruction(2, 1998, 1);
    expect(packSolanaInstructions([huge], PAYER)).toEqual([[huge]]);
    expect(packSolanaInstructions([], PAYER)).toEqual([]);
  });
});

function rpcAnswering(body: unknown, status = 200) {
  const fetchFn = vi.fn<FetchLike>(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(""),
  }));
  return { rpc: createSolanaRpc("http://rpc.test", fetchFn), fetchFn };
}

describe("createSolanaRpc", () => {
  it("posts JSON-RPC 2.0 and returns the result", async () => {
    const { rpc, fetchFn } = rpcAnswering({ result: 42 });
    await expect(rpc.call("getSlot", [])).resolves.toBe(42);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("http://rpc.test");
    expect(JSON.parse(init?.body ?? "{}")).toMatchObject({
      jsonrpc: "2.0",
      method: "getSlot",
      params: [],
    });
  });

  it("throws on an RPC error and on an HTTP failure", async () => {
    await expect(
      rpcAnswering({ error: { message: "bad" } }).rpc.call("x", []),
    ).rejects.toBeInstanceOf(SolanaRpcError);
    await expect(rpcAnswering({}, 503).rpc.call("x", [])).rejects.toThrow(
      "HTTP 503",
    );
    await expect(rpcAnswering({ error: {} }).rpc.call("x", [])).rejects.toThrow(
      "RPC error",
    );
  });
});

describe("readSolanaTokenBalance", () => {
  const account = (amount: string) => ({
    data: { parsed: { info: { tokenAmount: { amount } } } },
  });

  it("reads only the wallet's associated token account", async () => {
    const { rpc, fetchFn } = rpcAnswering({
      result: { value: [account("5000000")] },
    });
    await expect(
      readSolanaTokenBalance(rpc, { owner: PAYER, mint: MINT }),
    ).resolves.toBe(5_000_000n);
    const request = JSON.parse(fetchFn.mock.calls[0]?.[1]?.body ?? "{}");
    expect(request.method).toBe("getMultipleAccounts");
    expect(request.params[0]).toEqual([
      "F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX",
    ]);
  });

  it("reads zero for a wallet with no token account", async () => {
    for (const value of [[null], []]) {
      await expect(
        readSolanaTokenBalance(rpcAnswering({ result: { value } }).rpc, {
          owner: PAYER,
          mint: MINT,
        }),
      ).resolves.toBe(0n);
    }
  });

  it("throws on an answer that is not a token account, rather than read zero", async () => {
    for (const result of [
      null,
      { value: [{ data: {} }] },
      { value: [account("1.5")] },
    ]) {
      await expect(
        readSolanaTokenBalance(rpcAnswering({ result }).rpc, {
          owner: PAYER,
          mint: MINT,
        }),
      ).rejects.toBeInstanceOf(SolanaRpcError);
    }
  });
});

describe("solanaSignatureOutcome", () => {
  it("keeps a processed signature pending after the blockhash expired", () => {
    expect(
      solanaSignatureOutcome(
        { err: null, confirmationStatus: "processed" },
        101n,
        100n,
      ),
    ).toBe("pending");
  });

  it("keeps a processed error pending before and after expiry", () => {
    const status = {
      err: { InstructionError: [0, "Custom"] },
      confirmationStatus: "processed" as const,
    };
    expect(solanaSignatureOutcome(status, 99n, 100n)).toBe("pending");
    expect(solanaSignatureOutcome(status, 101n, 100n)).toBe("pending");
  });

  it("keeps a missing post-expiry signature outcome unknown", () => {
    expect(solanaSignatureOutcome(null, 101n, 100n)).toBe("unknown");
    expect(solanaSignatureOutcome(null, 100n, 100n)).toBe("pending");
  });

  it("reports a confirmed or failed signature", () => {
    expect(
      solanaSignatureOutcome(
        { err: null, confirmationStatus: "finalized" },
        1n,
        100n,
      ),
    ).toBe("confirmed");
    expect(
      solanaSignatureOutcome(
        {
          err: { InstructionError: [0, "Custom"] },
          confirmationStatus: "confirmed",
        },
        1n,
        100n,
      ),
    ).toBe("failed");
  });
});

describe("readSolanaLeavesClaimed", () => {
  it("reads more than 100 claim pages in batches the RPC accepts", async () => {
    // A page whose bitmap has only the first bit set: leaf 0 of its league.
    const page = new Uint8Array(8 + 1 + 32 + 8 + SOLANA_CLAIM_PAGE_BITS / 8);
    page[8 + 1 + 32 + 8] = 1;
    const data = btoa(String.fromCharCode(...page));
    const batches: number[] = [];
    const rpc = {
      call: vi.fn(async (_method: string, params: readonly unknown[]) => {
        const pages = params[0] as string[];
        if (pages.length > 100) throw new SolanaRpcError("too many accounts");
        batches.push(pages.length);
        return { value: pages.map(() => ({ data: [data, "base64"] })) };
      }),
    };
    const leaves = Array.from({ length: 101 }, (_, i) => ({
      page: key(i),
      index: i === 100 ? 1 : 0,
    }));
    const claimed = await readSolanaLeavesClaimed(rpc, leaves);
    expect(batches).toEqual([100, 1]);
    expect(claimed.slice(0, 100).every(Boolean)).toBe(true);
    expect(claimed[100]).toBe(false);
  });

  it("reads a page that does not exist as unpaid", async () => {
    const rpc = { call: vi.fn(async () => ({ value: [null] })) };
    await expect(
      readSolanaLeavesClaimed(rpc, [{ page: key(0), index: 0 }]),
    ).resolves.toEqual([false]);
  });

  it.each([
    ["no account list", null],
    ["a short account list", { value: [] }],
    ["an account with no data", { value: [{}] }],
    ["an account whose data is not a string", { value: [{ data: [7] }] }],
  ])("throws on %s instead of reading unpaid", async (_label, answer) => {
    const rpc = { call: vi.fn(async () => answer) };
    await expect(
      readSolanaLeavesClaimed(rpc, [{ page: key(0), index: 0 }]),
    ).rejects.toBeInstanceOf(SolanaRpcError);
  });
});
