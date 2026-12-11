import { type Chain, createPublicClient } from "viem";
import { base, baseSepolia, foundry } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evmTransport, publicBaseRpcUrl } from "./evmTransport";

const ALCHEMY = "https://base-mainnet.g.alchemy.com/v2/test-key";

type Answer = { status: number; result?: string };

/** Answers each JSON-RPC call by URL, and records which URLs were called. */
function stubFetch(answers: Record<string, Answer>): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // viem hands fetch a URL object, which adds "/" to a bare host.
      const url = String(input).replace(/\/$/, "");
      calls.push(url);
      const answer = answers[url];
      if (!answer) throw new TypeError(`no stub for ${url}`);
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return new Response(
        JSON.stringify(
          answer.status === 200
            ? { jsonrpc: "2.0", id, result: answer.result }
            : {
                jsonrpc: "2.0",
                id,
                error: {
                  code: 429,
                  message: "Monthly capacity limit exceeded",
                },
              },
        ),
        {
          status: answer.status,
          headers: { "content-type": "application/json" },
        },
      );
    }),
  );
  return calls;
}

describe("publicBaseRpcUrl", () => {
  // Pins viem's chain data. A viem bump that moves either URL fails here,
  // not in a player's browser during an outage.
  it("names the public Base endpoints", () => {
    expect(publicBaseRpcUrl(base.id)).toBe("https://mainnet.base.org");
    expect(publicBaseRpcUrl(baseSepolia.id)).toBe("https://sepolia.base.org");
  });

  it("has none for a local chain", () => {
    expect(publicBaseRpcUrl(foundry.id)).toBeNull();
  });
});

describe("evmTransport", () => {
  let onFallback: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    onFallback = vi.fn<() => void>();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function client(primaryUrl: string, chain: Chain = base) {
    return createPublicClient({
      chain,
      transport: evmTransport(primaryUrl, chain, onFallback),
    });
  }

  it("reads from the configured endpoint while it answers", async () => {
    const calls = stubFetch({
      [ALCHEMY]: { status: 200, result: "0x10" },
      "https://mainnet.base.org": { status: 200, result: "0x99" },
    });

    await expect(client(ALCHEMY).getBlockNumber()).resolves.toBe(16n);
    expect(calls).toEqual([ALCHEMY]);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("reads from the public endpoint when the configured one answers 429", async () => {
    const calls = stubFetch({
      [ALCHEMY]: { status: 429 },
      "https://mainnet.base.org": { status: 200, result: "0x99" },
    });

    await expect(client(ALCHEMY).getBlockNumber()).resolves.toBe(153n);
    expect(calls.filter((url) => url === ALCHEMY)).toHaveLength(2);
    expect(calls.at(-1)).toBe("https://mainnet.base.org");
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it("uses the Base Sepolia public endpoint on testnet", async () => {
    const sepoliaAlchemy = "https://base-sepolia.g.alchemy.com/v2/test-key";
    const calls = stubFetch({
      [sepoliaAlchemy]: { status: 429 },
      "https://sepolia.base.org": { status: 200, result: "0x1" },
    });

    await expect(
      client(sepoliaAlchemy, baseSepolia).getBlockNumber(),
    ).resolves.toBe(1n);
    expect(calls.at(-1)).toBe("https://sepolia.base.org");
  });

  it.each([
    "https://mainnet.base.org",
    "https://mainnet.base.org/",
    "https://MAINNET.base.org:443/",
  ])(
    "has no fallback when the configured endpoint is the public one (%s)",
    async (configured) => {
      const calls = stubFetch({ "https://mainnet.base.org": { status: 429 } });

      await expect(client(configured).getBlockNumber()).rejects.toThrow();
      expect(new Set(calls)).toEqual(new Set(["https://mainnet.base.org"]));
      expect(onFallback).not.toHaveBeenCalled();
    },
  );

  it("has no fallback on a local chain", async () => {
    const anvil = "http://127.0.0.1:8545";
    const calls = stubFetch({ [anvil]: { status: 429 } });

    await expect(client(anvil, foundry).getBlockNumber()).rejects.toThrow();
    expect(new Set(calls)).toEqual(new Set([anvil]));
  });
});
