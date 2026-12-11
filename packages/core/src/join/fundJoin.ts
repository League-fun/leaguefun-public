import type { JoinLeagueRequest } from "../api/types.ts";
import type { PersistedFunding } from "./fund.ts";
import type { JoinInput, JoinState, JoinStep } from "./machine.ts";

/**
 * A join that pays from the brought wallet, kept so a reload can finish it.
 * The join record exists only after the voucher, and the voucher comes after
 * the transfer, so a reload before it leaves only the signed authorization.
 * Settling that authorization needs `run()` again with the same input.
 *
 * The team is kept because the draft is empty after a reload. A private
 * league's entry code is not: it comes from the league again.
 */
export interface PersistedFundJoin {
  leagueId: string;
  team: Omit<JoinLeagueRequest, "wallet_address" | "entry_code">;
  from: `0x${string}`;
  /** Atomic USDC as a decimal string. */
  amount: string;
  savedAt: number;
}

/** Keyed by account, so another account on the browser never reads it. */
export interface FundJoinStore {
  readFundJoin(did: string, leagueId: string): PersistedFundJoin | null;
  writeFundJoin(did: string, record: PersistedFundJoin): void;
  clearFundJoin(did: string, leagueId: string): void;
  /** Every record of the account. For sign-out. */
  clearFundJoins(did: string): void;
}

/**
 * Older than this, the backend no longer replays the voucher and the
 * enrollment may have closed. The USDC stays in the League.fun wallet, so a
 * normal join still uses it.
 */
export const FUND_JOIN_MAX_AGE_MS = 60 * 60 * 1000;

/** The record for `input`, or null when the join does not pay from a wallet. */
export function toFundJoinRecord(
  input: JoinInput,
  now: number,
): PersistedFundJoin | null {
  if (!input.fund) return null;
  const { entry_code: _code, ...team } = input.team;
  return {
    leagueId: input.leagueId,
    team,
    from: input.fund.from,
    amount: input.fund.amount.toString(),
    savedAt: now,
  };
}

/**
 * The input that finishes a saved join, or null when there is nothing to
 * finish: no signed authorization, or a record past its age. Whether the
 * authorization can still land is not checked here: the device clock can be
 * off, and the run settles it with chain time.
 */
export function finishableFundJoin(params: {
  record: PersistedFundJoin | null;
  funding: PersistedFunding | null;
  now: number;
  /** The league's entry fee as it shows now, atomic USDC. */
  expectedFee: bigint;
  entryCode?: string | null;
}): JoinInput | null {
  const { record, funding, now } = params;
  if (!record || !funding) return null;
  if (now - record.savedAt > FUND_JOIN_MAX_AGE_MS) return null;
  if (funding.from.toLowerCase() !== record.from.toLowerCase()) return null;
  return {
    leagueId: record.leagueId,
    team: params.entryCode
      ? { ...record.team, entry_code: params.entryCode }
      : record.team,
    expectedFee: params.expectedFee,
    fund: { from: record.from, amount: BigInt(record.amount) },
  };
}

/**
 * The step the join sheet shows. A join that pays from a wallet runs a
 * preflight before the voucher, and that preflight belongs to its "fund"
 * row. A normal join keeps its preflight row.
 */
export function joinDisplayStep(
  state: JoinState,
  payingFromWallet: boolean,
): JoinStep {
  return payingFromWallet &&
    state.step === "preflight" &&
    state.voucher === null
    ? "fund"
    : state.step;
}

/**
 * The rows the join sheet lists, in order. A Solana join has no approve
 * transaction, and only an EVM join can pay from a brought wallet.
 */
export function joinDisplaySteps(
  encoding: "evm" | "solana",
  payingFromWallet: boolean,
): readonly JoinStep[] {
  if (encoding === "solana")
    return ["voucher", "preflight", "apply", "confirm"];
  const steps: JoinStep[] = [
    "voucher",
    "preflight",
    "approve",
    "apply",
    "confirm",
  ];
  return payingFromWallet ? ["fund", ...steps] : steps;
}
