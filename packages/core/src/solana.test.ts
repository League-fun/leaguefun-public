import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { SolanaRpc } from "./chain/solana.ts";
import { queryKeys, solanaUsdcBalanceQuery } from "./queries.ts";
import { solanaExplorerAddressUrl } from "./solana.ts";

const OWNER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

function rpcOf(call: SolanaRpc["call"]): SolanaRpc & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    call(method, params) {
      calls.push([method, params]);
      return call(method, params);
    },
  };
}

describe("solanaExplorerAddressUrl", () => {
  it("names the devnet cluster and leaves mainnet bare", () => {
    expect(solanaExplorerAddressUrl(OWNER, "devnet")).toBe(
      `https://explorer.solana.com/address/${OWNER}?cluster=devnet`,
    );
    expect(solanaExplorerAddressUrl(OWNER, "mainnet-beta")).toBe(
      `https://explorer.solana.com/address/${OWNER}`,
    );
  });
});

describe("solanaUsdcBalanceQuery", () => {
  it("reads the owner's account of the chain's mint", async () => {
    const rpc = rpcOf(async () => ({
      value: [
        { data: { parsed: { info: { tokenAmount: { amount: "3500000" } } } } },
      ],
    }));
    const options = solanaUsdcBalanceQuery(rpc, { owner: OWNER, mint: MINT });
    await expect(new QueryClient().fetchQuery(options)).resolves.toBe(
      3_500_000n,
    );
    expect(rpc.calls[0]?.[0]).toBe("getMultipleAccounts");
  });

  it("keys by owner and mint, and surfaces a failed read as an error", async () => {
    const rpc = rpcOf(async () => {
      throw new Error("403");
    });
    const options = solanaUsdcBalanceQuery(rpc, { owner: OWNER, mint: MINT });
    expect(options.queryKey).toEqual(
      queryKeys.chain.solanaUsdcBalance(OWNER, MINT),
    );
    expect(options.queryKey).not.toEqual(
      solanaUsdcBalanceQuery(rpc, { owner: OWNER, mint: OWNER }).queryKey,
    );
    await expect(
      new QueryClient().fetchQuery({ ...options, retry: false }),
    ).rejects.toThrow("403");
  });

  it("stays off until enabled", () => {
    const options = solanaUsdcBalanceQuery(
      rpcOf(async () => ({ value: [] })),
      { owner: OWNER, mint: MINT },
      false,
    );
    expect(options.enabled).toBe(false);
  });
});
