import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { atomicFromCents, estimatePrizePool } from "./money.ts";
import { repoRoot } from "./repoRootForTests.ts";

/**
 * The TypeScript mirror of the Gateway owner fee, pinned against the .sol as
 * text. A copy asserted only against its own literals proves the constant
 * equals itself. This test recomputes the estimate from the contract's own
 * numbers, so a fee change on either side fails it.
 *
 * The model is `constants_conformance_test.go` in the backend. Like it, this
 * test reads source, not chain state: there is no chain at unit-test time.
 * A rename fails loudly, which is the point. A change of representation
 * would slip past; follow it rather than deleting this file.
 */

function solConstant(source: string, name: string): bigint {
  const match = source.match(
    new RegExp(`uint256\\s+public\\s+constant\\s+${name}\\s*=\\s*(\\d+)\\s*;`),
  );
  const digits = match?.[1];
  if (!digits) {
    throw new Error(
      `money.conformance: Gateway.sol has no 'uint256 public constant ${name} = <digits>;'. ` +
        "If it was renamed, moved, or rewritten as an expression, update this test to follow it.",
    );
  }
  return BigInt(digits);
}

describe("owner fee conformance with Gateway.sol", () => {
  it("nets exactly what the contract escrows", () => {
    const source = readFileSync(
      join(repoRoot(import.meta.url), "packages/contracts/src/Gateway.sol"),
      "utf8",
    );
    const feeBps = solConstant(source, "OWNER_FEE_BPS");
    const denom = solConstant(source, "TOTAL_BPS");
    // Contract math per entry: prizeAmount = received - received * fee / denom.
    const net = (feeAtomic: bigint): bigint =>
      feeAtomic - (feeAtomic * feeBps) / denom;
    const leagues = [
      { entry_fee: 500, sponsor_amount_usdt: 0, participant_count: 4 },
      { entry_fee: 500, sponsor_amount_usdt: 0, participant_count: 1 },
      { entry_fee: 1_000, sponsor_amount_usdt: 5_000, participant_count: 3 },
      { entry_fee: 0, sponsor_amount_usdt: 5_000, participant_count: 12 },
      // 250c is not a multiple of 20c, so the per-entry fee splits a cent.
      // Every fixture above is blind to dust; this one is not.
      { entry_fee: 250, sponsor_amount_usdt: 0, participant_count: 3 },
    ];
    for (const league of leagues) {
      const expected =
        atomicFromCents(league.sponsor_amount_usdt) +
        net(atomicFromCents(league.entry_fee)) *
          BigInt(Math.max(0, league.participant_count));
      expect(estimatePrizePool(league)).toBe(expected);
    }
  });
});
