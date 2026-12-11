import type { SolanaTransactionRequest } from "@leaguefun/core";
import { describe, expect, it, vi } from "vitest";
import type { DevAccount } from "./devLogin";
import { LocalHostAdapter } from "./LocalHostAdapter";

const send = vi.hoisted(() => vi.fn());
vi.mock("../lib/solana", () => ({ sendWithSecretKey: send }));

const SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const ACCOUNT: DevAccount = {
  index: 1,
  role: "anvil #1",
  address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  privateKey:
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  solana: { address: SOL, secretKey: new Uint8Array(64) },
};

function request(from = SOL): SolanaTransactionRequest {
  return {
    encoding: "solana",
    chain: "solana:x",
    deploymentId: "d",
    from,
    instructions: [],
  };
}

describe("LocalHostAdapter — Solana", () => {
  it("reports the account's Solana wallet", async () => {
    expect(await new LocalHostAdapter(ACCOUNT).getSolanaWalletAddress()).toBe(
      SOL,
    );
    expect(
      await new LocalHostAdapter({
        ...ACCOUNT,
        solana: undefined,
      }).getSolanaWalletAddress(),
    ).toBeNull();
  });

  it("signs with the account's own keypair", async () => {
    send.mockResolvedValueOnce("sig");
    const result = await new LocalHostAdapter(ACCOUNT).sendTransaction(
      request(),
    );
    expect(result).toEqual({ encoding: "solana", signature: "sig" });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ from: SOL }),
      ACCOUNT.solana?.secretKey,
    );
  });

  it("refuses a request built for another wallet", async () => {
    await expect(
      new LocalHostAdapter(ACCOUNT).sendTransaction(request("Other")),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("classifies a program failure", async () => {
    send.mockRejectedValueOnce(new Error("custom program error: 0x1"));
    await expect(
      new LocalHostAdapter(ACCOUNT).sendTransaction(request()),
    ).rejects.toMatchObject({ kind: "reverted" });
  });
});
