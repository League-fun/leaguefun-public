import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WaveExclusionSwitch, withFreeLeagueWaves } from "./MinXpField";

afterEach(cleanup);

describe("WaveExclusionSwitch", () => {
  it("shows a free league as excluded and locks the switch", () => {
    render(
      <WaveExclusionSwitch
        checked={false}
        entryFeeCents={0}
        onChange={vi.fn()}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Exclude from waves" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/A free league never gets a wave/)).toBeTruthy();
  });

  it("leaves a paid league to the operator", () => {
    render(
      <WaveExclusionSwitch
        checked={false}
        entryFeeCents={500}
        onChange={vi.fn()}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Exclude from waves" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect((toggle as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("withFreeLeagueWaves", () => {
  it("sends the exclusion for a free league only", () => {
    expect(
      withFreeLeagueWaves({ entry_fee_cents: 0, exclude_from_waves: false }),
    ).toEqual({ entry_fee_cents: 0, exclude_from_waves: true });
    expect(
      withFreeLeagueWaves({ entry_fee_cents: 500, exclude_from_waves: false }),
    ).toEqual({ entry_fee_cents: 500, exclude_from_waves: false });
  });
});
