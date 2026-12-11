import { describe, expect, it } from "vitest";
import type { KPIRecomputeRequest } from "./api";
import {
  monthLabel,
  recomputeRange,
  recomputeState,
  reportMonths,
} from "./reports";

function request(
  overrides: Partial<KPIRecomputeRequest> = {},
): KPIRecomputeRequest {
  return {
    id: "request-id",
    from: "2026-11-01",
    to: "2026-11-11",
    requested_by: "ops",
    requested_at: "2026-11-12T09:00:00Z",
    started_at: null,
    finished_at: null,
    error: "",
    ...overrides,
  };
}

describe("recomputeRange", () => {
  it("sends every day in the selected month", () => {
    expect(recomputeRange("2026-11")).toEqual({
      from: "2026-11-01",
      to: "2026-11-30",
    });
  });

  it("sends the full selected month", () => {
    expect(recomputeRange("2026-10")).toEqual({
      from: "2026-10-01",
      to: "2026-10-31",
    });
  });

  it("allows months before the server launch date", () => {
    expect(recomputeRange("2026-09")).toEqual({
      from: "2026-09-01",
      to: "2026-09-30",
    });
  });
});

describe("recomputeState", () => {
  it("labels queued, running, finished, and failed requests", () => {
    expect(recomputeState(request())).toEqual({
      active: true,
      label: "Queued",
    });
    expect(
      recomputeState(request({ started_at: "2026-11-12T09:05:00Z" })),
    ).toEqual({
      active: true,
      label: "Running since 2026-11-12 09:05:00 UTC",
    });
    expect(
      recomputeState(
        request({
          started_at: "2026-11-12T09:05:00Z",
          finished_at: "2026-11-12T09:10:00Z",
        }),
      ),
    ).toEqual({
      active: false,
      label: "Finished at 2026-11-12 09:10:00 UTC",
    });
    expect(
      recomputeState(
        request({
          finished_at: "2026-11-12T09:10:00Z",
          error: "Base RPC unavailable",
        }),
      ),
    ).toEqual({ active: false, label: "Failed: Base RPC unavailable" });
  });
});

describe("reportMonths", () => {
  it("lists launch through latest, newest first", () => {
    expect(reportMonths("2026-10", "2027-01", "2027-01")).toEqual([
      "2027-01",
      "2026-12",
      "2026-11",
      "2026-10",
    ]);
  });

  it("lists only the latest month before the launch month is known", () => {
    expect(reportMonths(undefined, "2026-11", "2026-11")).toEqual(["2026-11"]);
  });

  it("keeps the selected month when it is outside the range", () => {
    expect(reportMonths("2026-10", "2026-11", "2026-09")).toEqual([
      "2026-11",
      "2026-10",
      "2026-09",
    ]);
  });

  it("lists the latest month when the launch month is later", () => {
    expect(reportMonths("2027-03", "2026-11", "2026-11")).toEqual(["2026-11"]);
  });
});

describe("monthLabel", () => {
  it("names the month and year", () => {
    expect(monthLabel("2026-11")).toBe("November 2026");
    expect(monthLabel("2027-01")).toBe("January 2027");
  });

  it("returns a malformed value unchanged", () => {
    expect(monthLabel("2026-13")).toBe("2026-13");
  });
});
