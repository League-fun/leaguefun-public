import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { type ApiClient, ApiError } from "./api/client.ts";
import { redeemProCodeMutation } from "./mutations.ts";
import { normalizeProCode, proCodeRefusal } from "./proCode.ts";
import { queryKeys } from "./queries.ts";

describe("normalizeProCode", () => {
  // The same cases as TestNormalize in apps/api/pkg/procode, so the form and
  // the server agree on what a code is.
  it.each([
    ["PRO-ABCDE-12345", "PRO-ABCDE-12345"],
    ["pro-abcde-12345", "PRO-ABCDE-12345"],
    ["  abcde 12345 ", "PRO-ABCDE-12345"],
    ["ABCDE12345", "PRO-ABCDE-12345"],
    ["PRO-OBCDE-I234L", "PRO-0BCDE-12341"],
    ["PRO-ABCDE-1234", null],
    ["PRO-ABCDE-123456", null],
    ["PRO-ABCDU-12345", null],
    ["PRO-ABCDÉ-12345", null],
    ["ABCD1234", null],
    ["", null],
  ])("%j → %j", (input, want) => {
    expect(normalizeProCode(input)).toBe(want);
  });
});

describe("proCodeRefusal", () => {
  it.each([
    ["invalid_code", 400, "invalid"],
    ["code_not_found", 404, "not_found"],
    ["code_redeemed", 409, "redeemed"],
    ["code_revoked", 409, "revoked"],
    ["already_pro", 409, "already_pro"],
    ["rate_limited", 429, "rate_limited"],
  ] as const)("%s → %s", (code, status, want) => {
    expect(proCodeRefusal(new ApiError("x", status, code))).toBe(want);
  });

  it("reads an uncoded 429 as rate limited and anything else as unknown", () => {
    expect(proCodeRefusal(new ApiError("slow down", 429))).toBe("rate_limited");
    expect(proCodeRefusal(new ApiError("boom", 500))).toBe("unknown");
    expect(proCodeRefusal(new Error("network"))).toBe("unknown");
  });
});

describe("redeemProCodeMutation", () => {
  it("posts the code and refetches the profile, streak and referral status", async () => {
    const redeemProCode = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        code: "PRO-ABCDE-12345",
        claimed_badge: "pro",
        referral_code: "ABCD2345",
      },
    });
    const client = { redeemProCode } as unknown as ApiClient;
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const m = redeemProCodeMutation(client, queryClient);

    const out = await m.mutationFn("PRO-ABCDE-12345");
    m.onSuccess();

    expect(redeemProCode).toHaveBeenCalledWith("PRO-ABCDE-12345");
    expect(out.claimed_badge).toBe("pro");
    const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        queryKeys.users.self(),
        queryKeys.users.streak(),
        queryKeys.referrals.status(),
      ]),
    );
  });
});
