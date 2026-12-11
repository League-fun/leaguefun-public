import { describe, expect, it } from "vitest";
import type { PersistedFunding } from "./fund.ts";
import {
  FUND_JOIN_MAX_AGE_MS,
  finishableFundJoin,
  joinDisplayStep,
  joinDisplaySteps,
  toFundJoinRecord,
} from "./fundJoin.ts";
import type { JoinInput, JoinState } from "./machine.ts";

const FROM = "0x1111111111111111111111111111111111111111" as const;
const TO = "0x2222222222222222222222222222222222222222" as const;
const NOW = 1_800_000_000_000;
const TEAM = { captain: "btc", players: ["eth", "sol", "doge", "pepe"] };

const input: JoinInput = {
  leagueId: "league-1",
  team: { ...TEAM, entry_code: "ABCD12" },
  expectedFee: 5_000_000n,
  fund: { from: FROM, amount: 5_000_000n },
};

const funding: PersistedFunding = {
  leagueId: "league-1",
  from: FROM,
  to: TO,
  value: "5000000",
  validAfter: "0",
  validBefore: String(NOW / 1000 + 300),
  nonce: `0x${"ab".repeat(32)}`,
  signature: `0x${"cd".repeat(65)}`,
  landed: false,
  hash: null,
  savedAt: NOW,
};

describe("toFundJoinRecord", () => {
  it("keeps the team without the entry code, and the fund", () => {
    expect(toFundJoinRecord(input, NOW)).toEqual({
      leagueId: "league-1",
      team: TEAM,
      from: FROM,
      amount: "5000000",
      savedAt: NOW,
    });
  });

  it("keeps nothing for a join that does not pay from a wallet", () => {
    const { fund: _fund, ...plain } = input;
    expect(toFundJoinRecord(plain, NOW)).toBeNull();
  });
});

describe("finishableFundJoin", () => {
  const record = toFundJoinRecord(input, NOW);

  it("rebuilds the input, with the entry code from the league", () => {
    expect(
      finishableFundJoin({
        record,
        funding,
        now: NOW + 1000,
        expectedFee: 5_000_000n,
        entryCode: "ABCD12",
      }),
    ).toEqual(input);
    expect(
      finishableFundJoin({
        record,
        funding,
        now: NOW + 1000,
        expectedFee: 5_000_000n,
      })?.team,
    ).toEqual(TEAM);
  });

  it("offers nothing when no authorization was signed", () => {
    expect(
      finishableFundJoin({
        record,
        funding: null,
        now: NOW,
        expectedFee: 5_000_000n,
      }),
    ).toBeNull();
    expect(
      finishableFundJoin({
        record: null,
        funding,
        now: NOW,
        expectedFee: 5_000_000n,
      }),
    ).toBeNull();
  });

  it("offers nothing after the replay window", () => {
    expect(
      finishableFundJoin({
        record,
        funding: { ...funding, landed: true },
        now: NOW + FUND_JOIN_MAX_AGE_MS + 1,
        expectedFee: 5_000_000n,
      }),
    ).toBeNull();
  });

  it("offers the join when the device clock says the authorization expired", () => {
    // The device clock can run ahead of the chain; the run decides with chain time.
    const deviceAhead = NOW + 10 * 60 * 1000;
    expect(
      finishableFundJoin({
        record,
        funding,
        now: deviceAhead,
        expectedFee: 5_000_000n,
      }),
    ).not.toBeNull();
  });

  it("offers nothing when the authorization is from another wallet", () => {
    expect(
      finishableFundJoin({
        record,
        funding: { ...funding, from: TO },
        now: NOW,
        expectedFee: 5_000_000n,
      }),
    ).toBeNull();
  });
});

describe("joinDisplayStep", () => {
  const state: JoinState = {
    leagueId: "league-1",
    step: "preflight",
    voucher: null,
    approveHash: null,
    applyHash: null,
    blocker: null,
    refusal: null,
    error: null,
  };

  it("shows a paying join's preflight before the voucher as the fund row", () => {
    expect(joinDisplayStep(state, true)).toBe("fund");
  });

  it("keeps a normal join's preflight row", () => {
    expect(joinDisplayStep(state, false)).toBe("preflight");
  });

  it("keeps every other step", () => {
    const voucher = {} as NonNullable<JoinState["voucher"]>;
    expect(joinDisplayStep({ ...state, voucher }, true)).toBe("preflight");
    expect(joinDisplayStep({ ...state, step: "fund" }, true)).toBe("fund");
    expect(joinDisplayStep({ ...state, step: "voucher" }, true)).toBe(
      "voucher",
    );
  });
});

describe("joinDisplaySteps", () => {
  it("lists the approve step on an EVM chain", () => {
    expect(joinDisplaySteps("evm", false)).toEqual([
      "voucher",
      "preflight",
      "approve",
      "apply",
      "confirm",
    ]);
  });

  it("puts the fund step first when an EVM join pays from a wallet", () => {
    expect(joinDisplaySteps("evm", true)[0]).toBe("fund");
  });

  it("has no approve or fund step on Solana", () => {
    expect(joinDisplaySteps("solana", true)).toEqual([
      "voucher",
      "preflight",
      "apply",
      "confirm",
    ]);
  });
});
