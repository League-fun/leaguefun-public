import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StreaksBadgesInfoModal } from "./StreaksBadgesInfoModal";

/**
 * The explainer's numbers must match the actual badge ladder
 * (packages/core/src/badges.ts, mirroring apps/api/pkg/badges/badges.go):
 * ROOKIE(2, ×1.2) → EXPERT(4, ×1.4) → MASTER(8, ×1.6) → PRO(16, ×2.0).
 * Swapping expert's and master's threshold/multiplier is the easy mistake.
 */

afterEach(() => {
  cleanup();
});

describe("StreaksBadgesInfoModal", () => {
  it("renders nothing when closed", () => {
    render(<StreaksBadgesInfoModal open={false} onClose={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("states this repo's actual ladder, not legacy's mislabeled one", () => {
    render(<StreaksBadgesInfoModal open onClose={() => {}} />);

    expect(
      screen.getByRole("heading", { name: "Streaks and badges" }),
    ).toBeTruthy();

    expect(screen.getByText("ROOKIE")).toBeTruthy();
    expect(screen.getByText("2-wave streak")).toBeTruthy();
    expect(screen.getByText(/×1\.2 XP from every paid league/)).toBeTruthy();

    expect(screen.getByText("EXPERT")).toBeTruthy();
    expect(screen.getByText("4-wave streak")).toBeTruthy();
    expect(screen.getByText(/×1\.4 XP from every paid league/)).toBeTruthy();

    expect(screen.getByText("MASTER")).toBeTruthy();
    expect(screen.getByText("8-wave streak")).toBeTruthy();
    expect(screen.getByText(/×1\.6 XP from every paid league/)).toBeTruthy();

    expect(screen.getByText("PRO")).toBeTruthy();
    expect(screen.getByText("16-wave streak")).toBeTruthy();
    expect(screen.getByText(/×2\.0 XP from every paid league/)).toBeTruthy();
  });

  it("notes PRO's extra perks and that a bought badge is permanent", () => {
    // The copy said the opposite until 2026-09-05, and so did this test: a
    // bought PRO "is cleared if your streak later drops below 16". The
    // scheduler exempts a purchased badge from demotion, so the app was
    // telling a paying customer their purchase expires when it does not.
    render(<StreaksBadgesInfoModal open onClose={() => {}} />);

    expect(screen.getByText(/reserve slots on scheduled leagues/)).toBeTruthy();
    expect(screen.getByText(/a bought badge is permanent/)).toBeTruthy();
    expect(screen.queryByText(/even a bought PRO badge is cleared/)).toBeNull();
  });

  it("only PRO gets the extra-perks sentence", () => {
    render(<StreaksBadgesInfoModal open onClose={() => {}} />);

    const rookieParagraph = screen.getByText(/×1\.2 XP from every paid league/);
    expect(rookieParagraph.textContent).not.toMatch(/reserve slots/);
  });
});
