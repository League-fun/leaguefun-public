import { describe, expect, it } from "vitest";
import { formatInZone, wallTimeToInstant } from "./opensAt";

describe("wallTimeToInstant", () => {
  it("reads a UTC wall time as that instant", () => {
    expect(wallTimeToInstant("2026-12-01T18:00", "UTC")?.toISOString()).toBe(
      "2026-12-01T18:00:00.000Z",
    );
  });

  it("reads an Italian winter time one hour ahead of UTC", () => {
    expect(
      wallTimeToInstant("2026-12-01T18:00", "Europe/Rome")?.toISOString(),
    ).toBe("2026-12-01T17:00:00.000Z");
  });

  it("reads an Italian summer time two hours ahead of UTC", () => {
    expect(
      wallTimeToInstant("2027-07-01T18:00", "Europe/Rome")?.toISOString(),
    ).toBe("2027-07-01T16:00:00.000Z");
  });

  it("crosses midnight into the day before", () => {
    expect(
      wallTimeToInstant("2027-01-01T00:30", "Europe/Rome")?.toISOString(),
    ).toBe("2026-12-31T23:30:00.000Z");
  });

  it("refuses the hour the clocks skip in spring", () => {
    expect(wallTimeToInstant("2027-03-28T02:30", "Europe/Rome")).toBeNull();
    expect(
      wallTimeToInstant("2027-03-28T03:00", "Europe/Rome")?.toISOString(),
    ).toBe("2027-03-28T01:00:00.000Z");
  });

  it("takes the second occurrence of the hour the clocks repeat in autumn", () => {
    expect(
      wallTimeToInstant("2027-10-31T02:30", "Europe/Rome")?.toISOString(),
    ).toBe("2027-10-31T01:30:00.000Z");
  });

  it("refuses a value that is not a date and time", () => {
    expect(wallTimeToInstant("", "UTC")).toBeNull();
    expect(wallTimeToInstant("2026-12-01", "UTC")).toBeNull();
  });
});

describe("formatInZone", () => {
  it("shows one instant on both clocks", () => {
    const instant = new Date("2026-12-01T17:00:00Z");
    expect(formatInZone(instant, "UTC")).toBe("Dec 1, 17:00");
    expect(formatInZone(instant, "Europe/Rome")).toBe("Dec 1, 18:00");
  });
});
