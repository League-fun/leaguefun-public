import { decodeFunctionData, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import type { SignedVoucher, SignedVoucherV2 } from "../api/types.ts";
import { gatewayAbi } from "./abis.ts";
import {
  encodeApplyLeagueV2,
  encodeClaimSettlements,
  encodeCreateLeagueV2,
  isVoucherV2,
  voucherV2ToTuple,
} from "./encode.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const HASH = `0x${"ab".repeat(32)}` as const;

function voucher(overrides: Partial<SignedVoucherV2> = {}): SignedVoucherV2 {
  return {
    caller: WALLET,
    leagueId: "9",
    functionSelector: "0x12345678",
    nonce: "1",
    deadline: 1_800_000_000,
    expectedValue: "5000000",
    initialPrizepool: "0",
    referrer: "0x0000000000000000000000000000000000000000",
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    settlementEligibleAt: "1800003600",
    ...overrides,
  };
}

function selector(name: string): string {
  const entry = gatewayAbi.find((item) => item.name === name);
  if (entry?.type !== "function") throw new Error(name);
  return toFunctionSelector(entry);
}

// `cast sig` of the IGateway signatures; a changed tuple changes the selector.
describe("Gateway selectors", () => {
  it("match the contract", () => {
    expect(selector("applyLeagueV2")).toBe("0x468b309d");
    expect(selector("createLeagueV2")).toBe("0x7bf577e7");
    expect(selector("claimSettlements")).toBe("0x64273971");
  });
});

describe("VoucherV2", () => {
  it("tells a Merkle voucher from a legacy one", () => {
    expect(isVoucherV2(voucher())).toBe(true);
    const { settlementEligibleAt: _s, ...legacy } = voucher();
    expect(isVoucherV2(legacy as SignedVoucher)).toBe(false);
  });

  it("forwards every signed field verbatim, in the contract's types", () => {
    expect(voucherV2ToTuple(voucher())).toMatchObject({
      leagueId: 9n,
      settlementEligibleAt: 1_800_003_600n,
      signature: "0xbeef",
    });
  });

  it("refuses a malformed settlement time", () => {
    expect(() =>
      voucherV2ToTuple(voucher({ settlementEligibleAt: "soon" })),
    ).toThrow(/settlementEligibleAt/);
  });

  it("encodes applyLeagueV2 and createLeagueV2 from the caller", () => {
    const apply = encodeApplyLeagueV2({
      gatewayAddress: GATEWAY,
      voucher: voucher(),
    });
    expect(apply.from).toBe(WALLET);
    const applied = decodeFunctionData({
      abi: gatewayAbi,
      data: apply.data ?? "0x",
    });
    expect(applied.functionName).toBe("applyLeagueV2");
    expect(applied.args?.[0]).toBe(9n);
    const create = encodeCreateLeagueV2({
      gatewayAddress: GATEWAY,
      voucher: voucher(),
    });
    expect(
      decodeFunctionData({ abi: gatewayAbi, data: create.data ?? "0x" })
        .functionName,
    ).toBe("createLeagueV2");
  });
});

describe("claimSettlements", () => {
  it("encodes every leaf, each against its own league", () => {
    const tx = encodeClaimSettlements({
      gatewayAddress: GATEWAY,
      claims: [
        {
          contractLeagueId: "3",
          index: 4,
          account: WALLET,
          amount: "7000000",
          proof: [HASH],
        },
        {
          contractLeagueId: "5",
          index: 0,
          account: WALLET,
          amount: "1000000",
          proof: [],
        },
      ],
    });
    expect(tx.to).toBe(GATEWAY);
    const decoded = decodeFunctionData({
      abi: gatewayAbi,
      data: tx.data ?? "0x",
    });
    expect(decoded.functionName).toBe("claimSettlements");
    expect(decoded.args).toEqual([
      [
        {
          leagueId: 3n,
          index: 4n,
          account: WALLET,
          amount: 7_000_000n,
          proof: [HASH],
        },
        {
          leagueId: 5n,
          index: 0n,
          account: WALLET,
          amount: 1_000_000n,
          proof: [],
        },
      ],
    ]);
  });

  it("refuses a proof hash that is not 32 bytes", () => {
    expect(() =>
      encodeClaimSettlements({
        gatewayAddress: GATEWAY,
        claims: [
          {
            contractLeagueId: "5",
            index: 0,
            account: WALLET,
            amount: "1",
            proof: ["0x1"],
          },
        ],
      }),
    ).toThrow(/proof/);
  });
});
