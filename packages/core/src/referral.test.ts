import { describe, expect, it } from "vitest";
import type { ReferralCodeCheck } from "./api/types.ts";
import {
  canSeeReferrals,
  capturePendingReferral,
  currentReferralTier,
  hasSignupCode,
  type InviteStore,
  inviteShareLink,
  normalizeReferralCode,
  REFERRAL_TIERS,
  referralCheckMessage,
  referralShareLink,
  referralTierLabel,
  setReferrerErrorMessage,
} from "./referral.ts";

/** In-memory InviteStore — the web app's localStorage seam, without the DOM. */
function memoryStore(): InviteStore & { code: string | null } {
  return {
    code: null,
    readPendingCode() {
      return this.code;
    },
    writePendingCode(code: string) {
      this.code = code;
    },
    clearPendingCode() {
      this.code = null;
    },
  };
}

describe("normalizeReferralCode", () => {
  it("trims and upper-cases — the backend's Crockford-32 canonical form", () => {
    expect(normalizeReferralCode("  ab12cd34\n")).toBe("AB12CD34");
    expect(normalizeReferralCode("XYZ")).toBe("XYZ");
    expect(normalizeReferralCode("   ")).toBe("");
  });
});

describe("capturePendingReferral", () => {
  it("normalizes before storing, so every consumer sees one spelling", () => {
    const store = memoryStore();
    expect(capturePendingReferral(store, " ref01 ")).toBe("REF01");
    expect(store.code).toBe("REF01");
  });

  it("stores nothing for empty or missing input", () => {
    const store = memoryStore();
    expect(capturePendingReferral(store, "")).toBeNull();
    expect(capturePendingReferral(store, "   ")).toBeNull();
    expect(capturePendingReferral(store, null)).toBeNull();
    expect(capturePendingReferral(store, undefined)).toBeNull();
    expect(store.code).toBeNull();
  });

  it("overwrites a previously captured code — last capture wins", () => {
    const store = memoryStore();
    capturePendingReferral(store, "OLD1");
    capturePendingReferral(store, "NEW2");
    expect(store.code).toBe("NEW2");
  });
});

describe("referralCheckMessage", () => {
  const check = (
    reason: ReferralCodeCheck["reason"],
    valid = false,
  ): ReferralCodeCheck => ({ valid, reason, referrer_username: null });

  it("is silent for a valid code", () => {
    expect(referralCheckMessage(check(null, true))).toBeNull();
  });

  it("maps every backend reason to a player-facing sentence", () => {
    expect(referralCheckMessage(check("invalid_referrer_code"))).toMatch(
      /Invalid code format/,
    );
    expect(referralCheckMessage(check("unknown_referrer_code"))).toMatch(
      /doesn't exist/,
    );
    expect(referralCheckMessage(check("self_referral"))).toMatch(
      /your own code/,
    );
    expect(referralCheckMessage(check("referrer_code_frozen"))).toMatch(
      /no longer active/,
    );
    // A reason this client doesn't know yet still yields a usable message.
    expect(referralCheckMessage(check(null))).toMatch(/Invalid code/);
  });
});

describe("setReferrerErrorMessage", () => {
  it("reuses the code-check sentence for a bad code", () => {
    expect(setReferrerErrorMessage("self_referral")).toMatch(/your own code/);
    expect(setReferrerErrorMessage("referrer_code_frozen")).toMatch(
      /no longer active/,
    );
  });

  it("names an account that already has a referrer", () => {
    expect(setReferrerErrorMessage("referrer_already_set")).toMatch(
      /already has a referrer/,
    );
  });

  it("says why the code field is closed for an invited player", () => {
    expect(setReferrerErrorMessage("invited_player")).toBe(
      "You signed up with an invite code, so you cannot add a referral code.",
    );
  });

  it("says an invite code works only at signup, not that it is malformed", () => {
    expect(setReferrerErrorMessage("invite_code_signup_only")).toBe(
      "This is an invite code. Invite codes work only when you sign up. Enter a referral code.",
    );
  });

  it("falls back to a retry message for anything else", () => {
    expect(setReferrerErrorMessage("HTTP 500")).toMatch(/Try again/);
  });
});

describe("referralShareLink", () => {
  it("builds the /join?ref= link on the given origin", () => {
    expect(referralShareLink("ref01", "https://league.fun")).toBe(
      "https://league.fun/join?ref=REF01",
    );
  });

  it("tolerates a trailing slash on the origin", () => {
    expect(referralShareLink("REF01", "http://localhost:5173/")).toBe(
      "http://localhost:5173/join?ref=REF01",
    );
  });
});

describe("inviteShareLink", () => {
  it("builds the /join?invite= link, apart from the premium ?ref= link", () => {
    expect(inviteShareLink(" qw34er ", "https://league.fun/")).toBe(
      "https://league.fun/join?invite=QW34ER",
    );
  });
});

describe("hasSignupCode", () => {
  it("closes the referral code field for a referred or an invited player", () => {
    expect(hasSignupCode({ has_referrer: false })).toBe(false);
    expect(hasSignupCode({ has_referrer: true })).toBe(true);
    expect(hasSignupCode({ has_referrer: false, invited: true })).toBe(true);
    expect(hasSignupCode({})).toBeUndefined();
    expect(hasSignupCode(null)).toBeUndefined();
  });
});

describe("referral tiers", () => {
  it("matches the legacy ladder", () => {
    expect(REFERRAL_TIERS.map((tier) => tier.feePercent)).toEqual([
      30, 35, 40, 45, 50,
    ]);
  });

  it("picks the tier a count sits in, including the boundaries", () => {
    expect(currentReferralTier(0).feePercent).toBe(30);
    expect(currentReferralTier(9).feePercent).toBe(30);
    expect(currentReferralTier(10).feePercent).toBe(35);
    expect(currentReferralTier(49).feePercent).toBe(40);
    expect(currentReferralTier(50).feePercent).toBe(45);
    expect(currentReferralTier(100).feePercent).toBe(50);
    expect(currentReferralTier(5_000).feePercent).toBe(50);
  });

  it("clamps garbage counts to the base tier", () => {
    expect(currentReferralTier(-3).feePercent).toBe(30);
    expect(currentReferralTier(Number.NaN).feePercent).toBe(30);
  });

  it("labels bounded and unbounded tiers", () => {
    expect(referralTierLabel(REFERRAL_TIERS[0] as never)).toBe("0–9");
    expect(referralTierLabel(REFERRAL_TIERS[4] as never)).toBe("100+");
  });
});

describe("canSeeReferrals", () => {
  it("admits PRO badge holders", () => {
    expect(canSeeReferrals({ claimed_badge: "pro" }, null)).toBe(true);
  });

  it("admits flagged influencers without PRO", () => {
    expect(
      canSeeReferrals({ claimed_badge: null }, { is_influencer: true }),
    ).toBe(true);
  });

  it("refuses everyone else — including lower badges", () => {
    expect(canSeeReferrals({ claimed_badge: "master" }, null)).toBe(false);
    expect(
      canSeeReferrals({ claimed_badge: null }, { is_influencer: false }),
    ).toBe(false);
    expect(canSeeReferrals(null, null)).toBe(false);
  });
});
