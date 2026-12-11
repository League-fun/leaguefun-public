import { encodeFunctionData, erc20Abi, isAddress } from "viem";
import type { SignedVoucher, SignedVoucherV2 } from "../api/types.ts";
import type { EvmTransactionRequest } from "../host/HostAdapter.ts";
import { gatewayAbi } from "./abis.ts";

/**
 * Calldata encoders. They produce `EvmTransactionRequest`s and never send:
 * the HostAdapter signs and broadcasts. That split is what lets the same
 * calldata run on web, in a Farcaster mini app, and in a dapp browser.
 */

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

/** Parse a base-10 uint256 string from the backend. Throws on anything else. */
export function toUint256(value: string, field: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new Error(`voucher.${field} is not a uint256 string: ${value}`);
  }
  return BigInt(value);
}

function toAddress(value: string, field: string): `0x${string}` {
  if (!isAddress(value)) {
    throw new Error(`voucher.${field} is not an address: ${value}`);
  }
  return value as `0x${string}`;
}

/**
 * Decode the wire voucher into the on-chain tuple.
 *
 * The backend signs over every field, so each is forwarded verbatim: any
 * normalization (checksumming, defaulting, reordering) changes the digest and
 * the contract rejects it with InvalidSignature(). The only substitutions are
 * for fields a pre-referral backend omits, which its signer treated as zero.
 */
export function voucherToTuple(voucher: SignedVoucher) {
  return {
    caller: toAddress(voucher.caller, "caller"),
    leagueId: toUint256(voucher.leagueId, "leagueId"),
    functionSelector: voucher.functionSelector as `0x${string}`,
    nonce: toUint256(voucher.nonce, "nonce"),
    deadline: BigInt(voucher.deadline),
    expectedValue: toUint256(voucher.expectedValue, "expectedValue"),
    initialPrizepool: /^\d+$/.test(voucher.initialPrizepool ?? "")
      ? BigInt(voucher.initialPrizepool)
      : 0n,
    referrer: isAddress(voucher.referrer ?? "")
      ? (voucher.referrer as `0x${string}`)
      : ZERO_ADDRESS,
    referralBps: /^\d+$/.test(voucher.referralBps ?? "")
      ? BigInt(voucher.referralBps)
      : 0n,
    signature: voucher.signature as `0x${string}`,
  } as const;
}

function toBytes32(value: string, field: string): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${field} is not 32 bytes of hex: ${value}`);
  }
  return value as `0x${string}`;
}

function toSmallUint(value: string | number, field: string): bigint {
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw new Error(`${field} is not an unsigned integer: ${text}`);
  }
  return BigInt(text);
}

/** A voucher of a Merkle league carries its settlement eligibility time. */
export function isVoucherV2(
  voucher: SignedVoucher,
): voucher is SignedVoucherV2 {
  return (
    (voucher as Partial<SignedVoucherV2>).settlementEligibleAt !== undefined
  );
}

/** The on-chain `VoucherV2` tuple, every field forwarded verbatim. */
export function voucherV2ToTuple(voucher: SignedVoucherV2) {
  const legacy = voucherToTuple(voucher);
  return {
    caller: legacy.caller,
    leagueId: legacy.leagueId,
    functionSelector: legacy.functionSelector,
    nonce: legacy.nonce,
    deadline: legacy.deadline,
    expectedValue: legacy.expectedValue,
    initialPrizepool: legacy.initialPrizepool,
    referrer: legacy.referrer,
    referralBps: legacy.referralBps,
    settlementEligibleAt: toSmallUint(
      voucher.settlementEligibleAt,
      "voucher.settlementEligibleAt",
    ),
    signature: legacy.signature,
  } as const;
}

/** `USDC.approve(gateway, value)` — step 1 of a paid join. */
export function encodeApprove(params: {
  usdcAddress: `0x${string}`;
  spender: `0x${string}`;
  value: bigint;
}): EvmTransactionRequest {
  return {
    to: params.usdcAddress,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [params.spender, params.value],
    }),
  };
}

/** `Gateway.applyLeague(leagueId, voucher)` — step 2 of a join. */
export function encodeApplyLeague(params: {
  gatewayAddress: `0x${string}`;
  voucher: SignedVoucher;
}): EvmTransactionRequest {
  const tuple = voucherToTuple(params.voucher);
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "applyLeague",
      args: [tuple.leagueId, tuple],
    }),
    from: tuple.caller,
  };
}

/** `Gateway.applyLeagueV2(leagueId, voucher)` — the join of a Merkle league. */
export function encodeApplyLeagueV2(params: {
  gatewayAddress: `0x${string}`;
  voucher: SignedVoucherV2;
}): EvmTransactionRequest {
  const tuple = voucherV2ToTuple(params.voucher);
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "applyLeagueV2",
      args: [tuple.leagueId, tuple],
    }),
    from: tuple.caller,
  };
}

/** `Gateway.createLeagueV2(voucher)` — mints a Merkle league. */
export function encodeCreateLeagueV2(params: {
  gatewayAddress: `0x${string}`;
  voucher: SignedVoucherV2;
}): EvmTransactionRequest {
  const tuple = voucherV2ToTuple(params.voucher);
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "createLeagueV2",
      args: [tuple],
    }),
    from: tuple.caller,
  };
}

/** One leaf of a published Base list, as `GET /users/self/claims` lists it. */
export interface SettlementClaim {
  contractLeagueId: string;
  index: number;
  account: `0x${string}`;
  amount: string;
  proof: string[];
}

/** `Gateway.claimSettlements(claims)` — pays every leaf in one call. */
export function encodeClaimSettlements(params: {
  gatewayAddress: `0x${string}`;
  claims: readonly SettlementClaim[];
}): EvmTransactionRequest {
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "claimSettlements",
      args: [
        params.claims.map((claim) => ({
          leagueId: toUint256(claim.contractLeagueId, "contractLeagueId"),
          index: BigInt(claim.index),
          account: toAddress(claim.account, "account"),
          amount: toUint256(claim.amount, "amount"),
          proof: claim.proof.map((hash) => toBytes32(hash, "proof")),
        })),
      ],
    }),
  };
}

/**
 * `Gateway.createLeague(voucher)` — mints a custom league on-chain.
 *
 * The voucher's `leagueId` is the backend's pending league UUID as a bigint.
 * The contract echoes it back as `voucherLeagueId` on `LeagueCreated`, which
 * is how the indexer matches the on-chain league to the pending row.
 */
export function encodeCreateLeague(params: {
  gatewayAddress: `0x${string}`;
  voucher: SignedVoucher;
}): EvmTransactionRequest {
  const tuple = voucherToTuple(params.voucher);
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "createLeague",
      args: [tuple],
    }),
    from: tuple.caller,
  };
}

/** `Gateway.claim()` — drains the caller's won prizes. No args. */
export function encodeClaim(params: {
  gatewayAddress: `0x${string}`;
}): EvmTransactionRequest {
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({ abi: gatewayAbi, functionName: "claim" }),
  };
}

/** `Gateway.claimReferral()` — drains accrued referral earnings. No args. */
export function encodeClaimReferral(params: {
  gatewayAddress: `0x${string}`;
}): EvmTransactionRequest {
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "claimReferral",
    }),
  };
}

/** `Gateway.buyPRO(amount)`. Reverts unless `amount === proPrice()`. */
export function encodeBuyPro(params: {
  gatewayAddress: `0x${string}`;
  amount: bigint;
}): EvmTransactionRequest {
  return {
    to: params.gatewayAddress,
    data: encodeFunctionData({
      abi: gatewayAbi,
      functionName: "buyPRO",
      args: [params.amount],
    }),
  };
}

/**
 * `USDC.transfer(to, amount)` — the wallet screen's withdraw.
 *
 * `to` on the request is the token contract; the recipient lives inside the
 * calldata. Sending value to the recipient address directly moves ETH, not
 * USDC.
 */
export function encodeUsdcTransfer(params: {
  usdcAddress: `0x${string}`;
  to: `0x${string}`;
  amount: bigint;
}): EvmTransactionRequest {
  return {
    to: params.usdcAddress,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [params.to, params.amount],
    }),
  };
}
