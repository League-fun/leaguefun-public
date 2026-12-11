import { describe, expect, it, vi } from "vitest";
import {
  anchorDiscriminator,
  encodeAnchorBool,
  encodeAnchorU64,
  prepareBaseSponsor,
  prepareBaseTransfer,
  prepareGatewayCall,
  safeTransactionBuilderJson,
} from "./adminChainOperations.ts";
import { parseDecimalAtomic } from "./money.ts";

describe("admin chain operations", () => {
  const token = "0x1111111111111111111111111111111111111111" as const;
  const gateway = "0x2222222222222222222222222222222222222222" as const;

  it("encodes an ERC-20 treasury transfer with viem", () => {
    const tx = prepareBaseTransfer(token, gateway, 12_500_000n);
    expect(tx.to).toBe(token);
    expect(tx.data).toMatch(/^0xa9059cbb/);
    expect(tx.method).toBe("transfer(address,uint256)");
    expect(JSON.parse(tx.abi)).toEqual([erc20TransferFragment]);
    expect(tx.parameters).toEqual([
      { name: "recipient", type: "address", value: gateway },
      { name: "amount", type: "uint256", value: "12500000", unit: "usdc" },
    ]);
  });

  it("builds approve and sponsorLeague as one Safe batch", () => {
    const txs = prepareBaseSponsor(token, gateway, 42n, 3_000_000n);
    expect(txs).toHaveLength(2);
    expect(txs[0]?.data).toMatch(/^0x095ea7b3/);
    expect(txs[1]?.data).not.toBe("0x");
    expect(txs.map((tx) => tx.method)).toEqual([
      "approve(address,uint256)",
      "sponsorLeague(uint256,uint256)",
    ]);
    expect(txs[0]?.parameters[0]).toEqual({
      name: "spender",
      type: "address",
      value: gateway,
    });
    vi.spyOn(Date, "now").mockReturnValue(123);
    expect(JSON.parse(safeTransactionBuilderJson("8453", txs))).toMatchObject({
      chainId: "8453",
      createdAt: 123,
      transactions: [{ to: token }, { to: gateway }],
    });
    vi.restoreAllMocks();
  });

  it("describes every upgrade and admin parameter beside its calldata", () => {
    const approval = prepareGatewayCall(gateway, {
      name: "approveUpgrade",
      args: [token, "0x1234"],
    });
    expect(approval.method).toBe("approveUpgrade(address,bytes)");
    expect(JSON.parse(approval.abi)[0].name).toBe("approveUpgrade");
    expect(approval.parameters).toEqual([
      { name: "expectedImpl", type: "address", value: token },
      { name: "data", type: "bytes", value: "0x1234" },
    ]);
    expect(
      prepareGatewayCall(gateway, {
        name: "rescueTokens",
        args: [token, gateway, 9n],
      }).parameters,
    ).toEqual([
      { name: "token", type: "address", value: token },
      { name: "to", type: "address", value: gateway },
      { name: "amount", type: "uint256", value: "9" },
    ]);
    expect([
      prepareGatewayCall(gateway, { name: "cancelUpgrade", args: [] }).method,
      prepareGatewayCall(gateway, { name: "pause", args: [] }).method,
      prepareGatewayCall(gateway, { name: "unpause", args: [] }).method,
      prepareGatewayCall(gateway, { name: "setProPrice", args: [1n] }).method,
      prepareGatewayCall(gateway, {
        name: "setFeeRecipient",
        args: [token],
      }).method,
      prepareGatewayCall(gateway, { name: "cancelLeague", args: [1n] }).method,
    ]).toEqual([
      "cancelUpgrade()",
      "pause()",
      "unpause()",
      "setProPrice(uint256)",
      "setFeeRecipient(address)",
      "cancelLeague(uint256)",
    ]);
  });

  it("uses Anchor discriminators and little-endian arguments", () => {
    expect(anchorDiscriminator("set_paused")).toHaveLength(18);
    expect(encodeAnchorBool("set_paused", true)).toMatch(/01$/);
    expect(encodeAnchorU64("fund_treasury", 500n)).toMatch(/f401000000000000$/);
  });

  it("parses native token input at the chain's decimals", () => {
    expect(parseDecimalAtomic("0.0125", 9)).toBe(12_500_000n);
    expect(parseDecimalAtomic("1.0000000001", 9)).toBeNull();
  });
});

const erc20TransferFragment = {
  type: "function",
  name: "transfer",
  stateMutability: "nonpayable",
  inputs: [
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
  ],
  outputs: [{ type: "bool" }],
};
