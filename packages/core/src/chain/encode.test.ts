import { decodeFunctionData, erc20Abi } from "viem";
import { describe, expect, it } from "vitest";
import type { SignedVoucher } from "../api/types.ts";
import { gatewayAbi } from "./abis.ts";
import {
  encodeApplyLeague,
  encodeApprove,
  encodeBuyPro,
  encodeClaim,
  encodeClaimReferral,
  encodeCreateLeague,
  encodeUsdcTransfer,
  toUint256,
  voucherToTuple,
} from "./encode.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const ZERO = "0x0000000000000000000000000000000000000000" as const;

/** Narrow the optional calldata without a non-null assertion. */
function dataOf(tx: { data?: `0x${string}` }): `0x${string}` {
  if (!tx.data) throw new Error("encoder produced no calldata");
  return tx.data;
}

function voucher(overrides: Partial<SignedVoucher> = {}): SignedVoucher {
  return {
    caller: WALLET,
    leagueId: "7",
    functionSelector: "0x628d0f24",
    nonce: "3",
    deadline: 1_800_000_000,
    expectedValue: "5000000",
    initialPrizepool: "0",
    referrer: ZERO,
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    ...overrides,
  };
}

describe("toUint256", () => {
  it("parses base-10 uint256 strings", () => {
    expect(toUint256("0", "x")).toBe(0n);
    expect(
      toUint256(
        "115792089237316195423570985008687907853269984665640564039457584007913129639935",
        "x",
      ),
    ).toBe(2n ** 256n - 1n);
  });

  it("rejects anything that is not a decimal integer", () => {
    // A hex or float would encode a different number than the backend signed,
    // and the digest check reverts.
    expect(() => toUint256("0x10", "nonce")).toThrow(/nonce/);
    expect(() => toUint256("1.5", "expectedValue")).toThrow();
    expect(() => toUint256("", "nonce")).toThrow();
    expect(() => toUint256("-1", "nonce")).toThrow();
  });
});

describe("voucherToTuple", () => {
  it("forwards every signed field verbatim", () => {
    const tuple = voucherToTuple(
      voucher({
        referrer: "0x1111111111111111111111111111111111111111",
        referralBps: "3000",
        initialPrizepool: "0",
      }),
    );

    expect(tuple).toEqual({
      caller: WALLET,
      leagueId: 7n,
      functionSelector: "0x628d0f24",
      nonce: 3n,
      deadline: 1_800_000_000n,
      expectedValue: 5_000_000n,
      initialPrizepool: 0n,
      referrer: "0x1111111111111111111111111111111111111111",
      referralBps: 3000n,
      signature: "0xbeef",
    });
  });

  it("defaults absent referral fields to the values the signer would use", () => {
    const stale = voucher();
    // A pre-referral backend omits the fields entirely.
    const tuple = voucherToTuple({
      ...stale,
      referrer: "",
      referralBps: "",
      initialPrizepool: "",
    });
    expect(tuple.referrer).toBe(ZERO);
    expect(tuple.referralBps).toBe(0n);
    expect(tuple.initialPrizepool).toBe(0n);
  });

  it("rejects a malformed caller rather than encoding a bad address", () => {
    expect(() => voucherToTuple(voucher({ caller: "not-an-address" }))).toThrow(
      /caller/,
    );
  });
});

describe("encodeApprove", () => {
  it("encodes ERC-20 approve(spender, value) round-trippably", () => {
    const tx = encodeApprove({
      usdcAddress: USDC,
      spender: GATEWAY,
      value: 5_000_000n,
    });

    expect(tx.to).toBe(USDC);
    const decoded = decodeFunctionData({ abi: erc20Abi, data: dataOf(tx) });
    expect(decoded.functionName).toBe("approve");
    expect(decoded.args).toEqual([GATEWAY, 5_000_000n]);
  });
});

describe("encodeApplyLeague", () => {
  it("encodes the ten-field voucher tuple this repo's Gateway expects", () => {
    // If the field list drifts from IGateway.Voucher the selector changes, and
    // this decode fails here instead of reverting on-chain after a user paid.
    const tx = encodeApplyLeague({
      gatewayAddress: GATEWAY,
      voucher: voucher(),
    });

    expect(tx.to).toBe(GATEWAY);
    const decoded = decodeFunctionData({ abi: gatewayAbi, data: dataOf(tx) });
    expect(decoded.functionName).toBe("applyLeague");
    const [leagueId, tuple] = decoded.args as unknown as [
      bigint,
      Record<string, unknown>,
    ];
    expect(leagueId).toBe(7n);
    expect(Object.keys(tuple)).toEqual([
      "caller",
      "leagueId",
      "functionSelector",
      "nonce",
      "deadline",
      "expectedValue",
      "initialPrizepool",
      "referrer",
      "referralBps",
      "signature",
    ]);
  });

  it("binds the tx to the voucher's caller so the wrong wallet can't sign it", () => {
    const tx = encodeApplyLeague({
      gatewayAddress: GATEWAY,
      voucher: voucher(),
    });
    expect(tx.from).toBe(WALLET);
  });

  it("uses the voucher's own leagueId, not a caller-supplied one", () => {
    const tx = encodeApplyLeague({
      gatewayAddress: GATEWAY,
      voucher: voucher({ leagueId: "99" }),
    });
    const decoded = decodeFunctionData({ abi: gatewayAbi, data: dataOf(tx) });
    expect((decoded.args as unknown as [bigint, unknown])[0]).toBe(99n);
  });
});

describe("encodeCreateLeague", () => {
  it("encodes createLeague(voucher) with the same ten-field tuple", () => {
    const tx = encodeCreateLeague({
      gatewayAddress: GATEWAY,
      voucher: voucher({ expectedValue: "0" }),
    });
    const decoded = decodeFunctionData({ abi: gatewayAbi, data: dataOf(tx) });

    expect(tx.to).toBe(GATEWAY);
    expect(decoded.functionName).toBe("createLeague");
    const tuple = (decoded.args as unknown as [Record<string, unknown>])[0];
    expect(tuple.caller).toBe(WALLET);
    expect(tuple.expectedValue).toBe(0n);
    expect(tuple.signature).toBe("0xbeef");
  });

  it("forwards the pending-UUID leagueId verbatim — the correlation id", () => {
    // The contract echoes this value back as `voucherLeagueId` on
    // LeagueCreated and the indexer matches the pending row by it, so any
    // rewrite breaks the promotion.
    const pendingAsBigInt = "948372615000000000000000000000";
    const tx = encodeCreateLeague({
      gatewayAddress: GATEWAY,
      voucher: voucher({ leagueId: pendingAsBigInt, expectedValue: "0" }),
    });
    const decoded = decodeFunctionData({ abi: gatewayAbi, data: dataOf(tx) });
    const tuple = (decoded.args as unknown as [{ leagueId: bigint }])[0];
    expect(tuple.leagueId).toBe(BigInt(pendingAsBigInt));
  });

  it("binds the tx to the voucher's caller like the join encoder does", () => {
    const tx = encodeCreateLeague({
      gatewayAddress: GATEWAY,
      voucher: voucher({ expectedValue: "0" }),
    });
    expect(tx.from).toBe(WALLET);
  });
});

describe("no-arg gateway calls", () => {
  it("encodes claim() and claimReferral() to distinct selectors", () => {
    const claim = encodeClaim({ gatewayAddress: GATEWAY });
    const referral = encodeClaimReferral({ gatewayAddress: GATEWAY });

    expect(claim.data).not.toBe(referral.data);
    expect(
      decodeFunctionData({ abi: gatewayAbi, data: dataOf(claim) }).functionName,
    ).toBe("claim");
    expect(
      decodeFunctionData({ abi: gatewayAbi, data: dataOf(referral) })
        .functionName,
    ).toBe("claimReferral");
  });

  it("encodes buyPRO with the exact on-chain price", () => {
    const tx = encodeBuyPro({ gatewayAddress: GATEWAY, amount: 100_000_000n });
    const decoded = decodeFunctionData({ abi: gatewayAbi, data: dataOf(tx) });
    expect(decoded.functionName).toBe("buyPRO");
    expect(decoded.args).toEqual([100_000_000n]);
  });
});

describe("encodeUsdcTransfer", () => {
  it("targets the TOKEN contract with the recipient inside the calldata", () => {
    // `to` must be the USDC contract, not the recipient. The recipient is an
    // argument inside the calldata.
    const tx = encodeUsdcTransfer({
      usdcAddress: USDC,
      to: WALLET,
      amount: 12_500_000n,
    });

    expect(tx.to).toBe(USDC);
    expect(tx.value).toBeUndefined();
    const decoded = decodeFunctionData({ abi: erc20Abi, data: dataOf(tx) });
    expect(decoded.functionName).toBe("transfer");
    expect(decoded.args).toEqual([WALLET, 12_500_000n]);
  });
});
