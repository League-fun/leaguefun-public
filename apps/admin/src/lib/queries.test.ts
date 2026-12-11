import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { adminQueryKeys } from "./queries";

/**
 * The referral/wallet query keys append the filter/opts object as a trailing
 * segment so distinct ranges get distinct cache entries. The no-filter key MUST
 * omit that segment (rather than appending `null`) so it stays a true PREFIX of
 * every filtered key — invalidateQueries's default partial match only matches on
 * a prefix, and `null` at a given index does not partially match an object
 * there. If that ever regresses, a mutation's `invalidateQueries({queryKey:
 * adminQueryKeys.referrals.list()})` would silently stop refreshing whichever
 * preset/custom range is currently on screen.
 */
describe("adminQueryKeys.referrals — invalidation prefix", () => {
  it("list() with no filter invalidates every cached range, not just all-time", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(adminQueryKeys.referrals.list(), []);
    queryClient.setQueryData(adminQueryKeys.referrals.list({ last: "7d" }), []);
    queryClient.setQueryData(
      adminQueryKeys.referrals.list({ since: "2026-01-01T00:00:00Z" }),
      [],
    );

    queryClient.invalidateQueries({
      queryKey: adminQueryKeys.referrals.list(),
    });

    expect(
      queryClient.getQueryState(adminQueryKeys.referrals.list())?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(adminQueryKeys.referrals.list({ last: "7d" }))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        adminQueryKeys.referrals.list({ since: "2026-01-01T00:00:00Z" }),
      )?.isInvalidated,
    ).toBe(true);
  });

  it("summary() with no filter invalidates every cached range the same way", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(adminQueryKeys.referrals.summary(), {});
    queryClient.setQueryData(
      adminQueryKeys.referrals.summary({ last: "30d" }),
      {},
    );

    queryClient.invalidateQueries({
      queryKey: adminQueryKeys.referrals.summary(),
    });

    expect(
      queryClient.getQueryState(adminQueryKeys.referrals.summary())
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        adminQueryKeys.referrals.summary({ last: "30d" }),
      )?.isInvalidated,
    ).toBe(true);
  });

  it("keeps distinct ranges in distinct cache entries (does not stomp on write)", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(adminQueryKeys.referrals.list(), ["all"]);
    queryClient.setQueryData(adminQueryKeys.referrals.list({ last: "7d" }), [
      "7d",
    ]);

    expect(queryClient.getQueryData(adminQueryKeys.referrals.list())).toEqual([
      "all",
    ]);
    expect(
      queryClient.getQueryData(adminQueryKeys.referrals.list({ last: "7d" })),
    ).toEqual(["7d"]);
  });
});

describe("adminQueryKeys.wallets — invalidation prefix", () => {
  it("unresolved() with no opts invalidates every cached page", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(adminQueryKeys.wallets.unresolved(), {
      total: 0,
    });
    queryClient.setQueryData(
      adminQueryKeys.wallets.unresolved({ limit: 50, offset: 50 }),
      { total: 0 },
    );

    queryClient.invalidateQueries({
      queryKey: adminQueryKeys.wallets.unresolved(),
    });

    expect(
      queryClient.getQueryState(adminQueryKeys.wallets.unresolved())
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        adminQueryKeys.wallets.unresolved({ limit: 50, offset: 50 }),
      )?.isInvalidated,
    ).toBe(true);
  });
});
