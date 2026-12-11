import { describe, expect, it, vi } from "vitest";
import {
  MAINTENANCE_PROBE_INTERVAL_MS,
  MAINTENANCE_PROBE_PATH,
  type MaintenanceFetch,
  maintenanceQuery,
  probeMaintenance,
} from "./maintenance.ts";
import { queryKeys } from "./queries.ts";

/**
 * The probe decides whether a player leaves the app for the maintenance page.
 * Only a redirect may say yes: an error or an offline device must keep the app.
 */

function answering(type: string) {
  return vi.fn<MaintenanceFetch>(() => Promise.resolve({ type }));
}

describe("probeMaintenance", () => {
  it("is true when the web host redirects", async () => {
    expect(await probeMaintenance(answering("opaqueredirect"))).toBe(true);
  });

  it("is false for a normal answer", async () => {
    expect(await probeMaintenance(answering("basic"))).toBe(false);
  });

  it("is false when the request fails", async () => {
    const offline = vi.fn<MaintenanceFetch>(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    );
    expect(await probeMaintenance(offline)).toBe(false);
  });

  it("asks with a HEAD that does not follow the redirect or use the cache", async () => {
    const fetcher = answering("basic");
    await probeMaintenance(fetcher);
    expect(fetcher).toHaveBeenCalledWith(MAINTENANCE_PROBE_PATH, {
      method: "HEAD",
      redirect: "manual",
      cache: "no-store",
    });
  });
});

describe("maintenanceQuery", () => {
  it("polls once a minute under its own key, and never retries", async () => {
    const fetcher = answering("opaqueredirect");
    const options = maintenanceQuery(fetcher);
    expect(options.queryKey).toEqual(queryKeys.maintenance.probe());
    expect(options.refetchInterval).toBe(MAINTENANCE_PROBE_INTERVAL_MS);
    expect(options.retry).toBe(false);
    const queryFn = options.queryFn as () => Promise<boolean>;
    expect(await queryFn()).toBe(true);
  });
});
