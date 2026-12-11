import { describe, expect, it } from "vitest";
import { USDC_ONE } from "../money.ts";
import {
  approveIntent,
  buyProIntent,
  claimIntent,
  createLeagueIntent,
  joinIntent,
  withdrawIntent,
} from "./intents.ts";

/**
 * The amount and the recipient in a signing confirmation are the last chance a
 * user has to catch a wrong transaction, so "does the sentence name the money
 * and the destination" is a correctness property, not a style preference.
 */

const GATEWAY = "0x1111111111111111111111111111111111111111" as const;
const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const BASE = 8453;

describe("approveIntent", () => {
  it("names the cap and says plainly that nothing is sent yet", () => {
    const intent = approveIntent({
      amount: 25n * USDC_ONE,
      spender: GATEWAY,
      chainId: BASE,
    });

    expect(intent.title).toBe("Approve 25.00 USDC");
    expect(intent.description).toContain("25.00 USDC");
    expect(intent.description).toMatch(/does NOT send/i);
    expect(intent.action).toBe("Approve");
  });

  it("names the spender, so the reader can compare it to the Gateway", () => {
    const intent = approveIntent({
      amount: USDC_ONE,
      spender: GATEWAY,
      chainId: BASE,
    });
    // Shortened, with enough of both ends to check against an explorer.
    expect(intent.description).toContain("0x1111");
    expect(intent.description).toContain("1111");
  });

  it("names the chain in words, not as a number", () => {
    expect(
      approveIntent({ amount: USDC_ONE, spender: GATEWAY, chainId: BASE })
        .description,
    ).toContain("Base");
    expect(
      approveIntent({ amount: USDC_ONE, spender: GATEWAY, chainId: 84532 })
        .description,
    ).toContain("Base Sepolia");
  });
});

describe("joinIntent", () => {
  it("names the entry fee and the contract it goes to", () => {
    const intent = joinIntent({
      entryFee: 10n * USDC_ONE,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(intent.title).toBe("Join for 10.00 USDC");
    expect(intent.description).toContain("10.00 USDC");
    expect(intent.description).toContain("applyLeague()");
    expect(intent.description).toContain("0x1111");
  });

  it("says outright that a free league moves no money", () => {
    // A confirmation naming an amount of 0.00 USDC reads like a bug and stops
    // people joining.
    const intent = joinIntent({
      entryFee: 0n,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(intent.title).toBe("Join this league");
    expect(intent.description).toMatch(/no entry fee/i);
    expect(intent.description).toMatch(/NO USDC leaves your wallet/i);
  });

  it("formats a fractional fee the way the rest of the app does", () => {
    expect(
      joinIntent({
        entryFee: 1_500_000n,
        gatewayAddress: GATEWAY,
        chainId: BASE,
      }).title,
    ).toBe("Join for 1.50 USDC");
  });
});

describe("createLeagueIntent", () => {
  it("names the league, the contract, and the chain", () => {
    const intent = createLeagueIntent({
      leagueName: "Degen Cup",
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(intent.title).toBe('Create league "Degen Cup"');
    expect(intent.description).toContain("createLeague()");
    expect(intent.description).toContain("0x1111");
    expect(intent.description).toContain("Base");
    expect(intent.action).toBe("Create");
  });

  it("says outright that creating a league moves no money", () => {
    // The backend signs every createLeague voucher with expectedValue = 0 and
    // the flow's preflight enforces it. An unnamed amount is where a wrong
    // amount would hide.
    expect(
      createLeagueIntent({
        leagueName: "Degen Cup",
        gatewayAddress: GATEWAY,
        chainId: BASE,
      }).description,
    ).toMatch(/NO USDC leaves your wallet/i);
  });
});

describe("claimIntent", () => {
  it("names the amount and the destination wallet", () => {
    const intent = claimIntent({
      kind: "prize",
      amount: 40n * USDC_ONE,
      wallet: WALLET,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(intent.title).toBe("Claim 40.00 USDC");
    expect(intent.description).toContain("40.00 USDC");
    expect(intent.description).toContain("0x0000");
    expect(intent.action).toBe("Claim");
  });

  it("states that the recipient is msg.sender and nobody else", () => {
    // `Gateway.claim()` pays msg.sender. A claim screen that does not say
    // where the money lands is indistinguishable from one that drains it
    // somewhere else.
    const intent = claimIntent({
      kind: "prize",
      amount: USDC_ONE,
      wallet: WALLET,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(intent.description).toContain("msg.sender");
    expect(intent.description).toMatch(/no other address is involved/i);
  });

  it("distinguishes prize money from referral earnings", () => {
    const prize = claimIntent({
      kind: "prize",
      amount: USDC_ONE,
      wallet: WALLET,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });
    const referral = claimIntent({
      kind: "referral",
      amount: USDC_ONE,
      wallet: WALLET,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(prize.description).toContain("claim()");
    expect(prize.description).toMatch(/prize/i);
    expect(referral.description).toContain("claimReferral()");
    expect(referral.description).toMatch(/referral/i);
  });
});

describe("withdrawIntent", () => {
  it("names the amount and the FULL recipient address", () => {
    // The recipient was typed by hand, and a shortened address cannot be
    // proofread.
    const intent = withdrawIntent({
      amount: 12n * USDC_ONE + 500_000n,
      to: WALLET,
      chainId: BASE,
    });

    expect(intent.title).toBe("Withdraw 12.50 USDC");
    expect(intent.description).toContain(WALLET);
    expect(intent.description).toMatch(/cannot be reversed/i);
    expect(intent.action).toBe("Withdraw");
  });

  it("names the chain in words", () => {
    const intent = withdrawIntent({
      amount: USDC_ONE,
      to: WALLET,
      chainId: BASE,
    });
    expect(intent.description).toContain("Base");
  });
});

describe("buyProIntent", () => {
  it("names the price, the call and the Gateway", () => {
    const intent = buyProIntent({
      amount: 10n * USDC_ONE,
      gatewayAddress: GATEWAY,
      chainId: BASE,
    });

    expect(intent.title).toBe("Buy PRO for 10.00 USDC");
    expect(intent.description).toContain("buyPRO");
    expect(intent.description).toContain("10.00 USDC");
    expect(intent.description).toContain("0x1111");
    expect(intent.action).toBe("Buy PRO");
  });
});
