import { describe, expect, it } from "vitest";
import {
  buildRegisterRequest,
  classifyRegistration,
  DEFAULT_PFP_INDEX,
  planAfterBadCode,
  REGISTRATION_RETRY_DELAYS_MS,
  registrationGate,
  shouldClearCode,
  shouldRetryAfterBadCode,
} from "./signup.ts";

describe("buildRegisterRequest", () => {
  it("omits referrer_code entirely when there is no code", () => {
    const body = buildRegisterRequest({ referrerCode: null });
    expect(body.pfp_index).toBe(DEFAULT_PFP_INDEX);
    expect(typeof body.username).toBe("string");
    expect(body.username.length).toBeGreaterThan(0);
    // The backend distinguishes absent from empty; an empty string reads as a
    // bad code and would fail the signup.
    expect("referrer_code" in body).toBe(false);
  });

  it("omits referrer_code for an empty string too", () => {
    const body = buildRegisterRequest({ referrerCode: "" });
    expect("referrer_code" in body).toBe(false);
  });

  it("carries the code when present", () => {
    const body = buildRegisterRequest({ referrerCode: "TESTREF1" });
    expect(body.referrer_code).toBe("TESTREF1");
  });

  it("generates a fresh random username each call", () => {
    const usernames = new Set(
      Array.from(
        { length: 20 },
        () =>
          buildRegisterRequest({
            referrerCode: null,
          }).username,
      ),
    );
    expect(usernames.size).toBeGreaterThan(1);
  });
});

describe("classifyRegistration", () => {
  it("treats 409 as already registered, not a failure", () => {
    expect(classifyRegistration({ ok: false, status: 409 })).toBe(
      "already-registered",
    );
  });

  it.each([
    "invalid_referrer_code",
    "unknown_referrer_code",
    "self_referral",
    "referrer_code_frozen",
  ])("classifies %s as a bad code", (error) => {
    expect(classifyRegistration({ ok: false, status: 400, error })).toBe(
      "bad-code",
    );
  });

  it("retries the refusal of an API from before open sign-up", () => {
    expect(
      classifyRegistration({
        ok: false,
        status: 400,
        error: "referral_code_required",
      }),
    ).toBe("retryable");
  });

  it("treats anything unrecognised as retryable", () => {
    expect(classifyRegistration({ ok: false, status: 500 })).toBe("retryable");
    expect(classifyRegistration({ ok: false, status: 0, error: null })).toBe(
      "retryable",
    );
  });
});

describe("code lifecycle", () => {
  it("keeps the code on a retryable failure so a referrer is not lost to a blip", () => {
    expect(shouldClearCode("retryable")).toBe(false);
  });

  it("clears the code once it is spent or proven dead", () => {
    expect(shouldClearCode("registered")).toBe(true);
    expect(shouldClearCode("already-registered")).toBe(true);
    expect(shouldClearCode("bad-code")).toBe(true);
  });

  it("retries without the code only when the code was the sole blocker", () => {
    expect(shouldRetryAfterBadCode("bad-code")).toBe(true);
    expect(shouldRetryAfterBadCode("retryable")).toBe(false);
    expect(shouldRetryAfterBadCode("registered")).toBe(false);
  });
});

describe("planAfterBadCode", () => {
  it("clears the refused code and retries without one when storage still holds it", () => {
    expect(
      planAfterBadCode({ sent: "OLD", stored: "OLD", mayReread: true }),
    ).toEqual({ clearStored: true, retryWith: null });
  });

  it("sends and keeps a code that a link stored during the round trip", () => {
    expect(
      planAfterBadCode({ sent: "OLD", stored: "NEW", mayReread: true }),
    ).toEqual({ clearStored: false, retryWith: "NEW" });
  });

  it("retries without a code when storage is empty", () => {
    expect(
      planAfterBadCode({ sent: "OLD", stored: null, mayReread: true }),
    ).toEqual({ clearStored: false, retryWith: null });
  });

  it("stops re-reading after one re-read, so dead codes cannot loop", () => {
    expect(
      planAfterBadCode({ sent: "NEW", stored: "THIRD", mayReread: false }),
    ).toEqual({ clearStored: false, retryWith: null });
    expect(
      planAfterBadCode({ sent: "NEW", stored: "NEW", mayReread: false }),
    ).toEqual({ clearStored: true, retryWith: null });
  });
});

describe("REGISTRATION_RETRY_DELAYS_MS", () => {
  it("adds up to 19 minutes 40 seconds, as its comment and the decision record say", () => {
    const total = REGISTRATION_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBe((19 * 60 + 40) * 1000);
  });
});

describe("registrationGate", () => {
  const ME = "did:privy:me";

  it("waits until /users/self has answered", () => {
    expect(registrationGate(ME, { settled: false, profileDid: ME })).toBe(
      "wait",
    );
  });

  it("skips the POST when the account already exists", () => {
    expect(registrationGate(ME, { settled: true, profileDid: ME })).toBe(
      "skip",
    );
  });

  it("registers on a 404 or a failed read, which carry no profile", () => {
    expect(registrationGate(ME, { settled: true, profileDid: undefined })).toBe(
      "register",
    );
  });

  it("registers when the cached profile is another DID's", () => {
    expect(
      registrationGate(ME, { settled: true, profileDid: "did:privy:other" }),
    ).toBe("register");
  });
});
