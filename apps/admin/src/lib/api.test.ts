import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  adminApi,
  type UnresolvedWallets,
  type WalletResolutionBucket,
} from "./api";

/**
 * Covers the query-string cases the page tests do not reach
 * (ReferralsPage.test.tsx and WalletsPage.test.tsx cover the rest), and the
 * WalletResolutionBucket closed-enum guarantee (see the type in ./api.ts).
 */

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubFetch(body: unknown = []) {
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("adminApi query strings", () => {
  it("sends only the params the caller supplied", async () => {
    const rows: [string, () => Promise<unknown>, string][] = [
      [
        "an empty range filter means all-time",
        () => adminApi.referrals({}),
        "/api/admin/referrals",
      ],
      [
        "both range params go through; precedence is a backend concern (D-5)",
        () => adminApi.referrals({ since: "2026-01-01T00:00:00Z", last: "7d" }),
        "/api/admin/referrals?since=2026-01-01T00%3A00%3A00Z&last=7d",
      ],
      [
        "no pagination omits limit and offset",
        () => adminApi.unresolvedWallets(),
        "/api/admin/wallets/unresolved",
      ],
      [
        "limit alone sends no offset",
        () => adminApi.unresolvedWallets({ limit: 10 }),
        "/api/admin/wallets/unresolved?limit=10",
      ],
    ];
    for (const [name, call, url] of rows) {
      const fetchMock = stubFetch({ total: 0, buckets: {}, entries: [] });
      await call();
      expect(fetchMock.mock.calls[0]?.[0], name).toBe(url);
    }
  });
});

describe("WalletResolutionBucket — closed enum (WALL-04 fidelity guarantee)", () => {
  it("equals the closed literal union at the type level (fails to compile on drift)", () => {
    // 1:1 with AllOperatorBuckets in apps/api/pkg/walletresolve/bucket.go.
    // "resolved" is internal-only and never reaches this endpoint.
    expectTypeOf<WalletResolutionBucket>().toEqualTypeOf<
      | "never_attempted"
      | "no_embedded_wallet"
      | "privy_http_error"
      | "privy_rate_limited"
      | "privy_unreachable"
      | "privy_decode_error"
      | "privy_unconfigured"
    >();
  });

  it("rejects an unrecognized bucket string at compile time", () => {
    // If a new backend bucket ever needs modeling, this line stops compiling
    // as an "unused @ts-expect-error" error — the exact break-on-drift
    // guarantee this type exists for. Widening `bucket` back to `string`
    // would also break this test the same way.
    // @ts-expect-error — "some_future_bucket" is not one of the closed seven.
    const bogus: WalletResolutionBucket = "some_future_bucket";
    expect(typeof bogus).toBe("string");
  });

  it("propagates the closed type through UnresolvedWallets' entries and buckets map", () => {
    expectTypeOf<
      UnresolvedWallets["entries"][number]["bucket"]
    >().toEqualTypeOf<WalletResolutionBucket>();
    expectTypeOf<UnresolvedWallets["buckets"]>().toEqualTypeOf<
      Record<WalletResolutionBucket, number>
    >();
  });
});
