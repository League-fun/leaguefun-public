import { DEFAULT_PFP_INDEX } from "@leaguefun/core";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLAYER_MASCOT_URL,
  PLAYER_MASCOTS,
  resolvePlayerMascotUrl,
} from "./playerMascot";

describe("PLAYER_MASCOTS", () => {
  it("lists exactly the 10 ported mascots, 1-indexed", () => {
    expect(PLAYER_MASCOTS.map((mascot) => mascot.index)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(PLAYER_MASCOTS.map((mascot) => mascot.name)).toEqual([
      "ROBBO",
      "SATOSHI",
      "WIZZER",
      "EVA",
      "CAP",
      "LELLOTHEALIEN",
      "ASTRONAUT",
      "SKIBIDI",
      "NINJA",
      "PYRAMID",
    ]);
  });

  it("points every mascot at its /player/ asset", () => {
    for (const mascot of PLAYER_MASCOTS) {
      expect(mascot.url).toMatch(/^\/player\/Player_icon\d{2}_.+\.png$/);
    }
  });
});

describe("resolvePlayerMascotUrl", () => {
  it("resolves all 10 pfp_index values to their mascot file", () => {
    for (const mascot of PLAYER_MASCOTS) {
      expect(resolvePlayerMascotUrl(mascot.index)).toBe(mascot.url);
    }
  });

  it("falls back to null for pfp_index 0 (below the 1-indexed range)", () => {
    expect(resolvePlayerMascotUrl(0)).toBeNull();
  });

  it("falls back to null for pfp_index past the 10 mascots", () => {
    expect(resolvePlayerMascotUrl(11)).toBeNull();
    expect(resolvePlayerMascotUrl(99)).toBeNull();
  });

  it("falls back to null for a negative pfp_index", () => {
    expect(resolvePlayerMascotUrl(-1)).toBeNull();
  });

  it("falls back to null for a non-integer pfp_index", () => {
    expect(resolvePlayerMascotUrl(2.5)).toBeNull();
  });

  it("falls back to null when pfp_index is missing", () => {
    expect(resolvePlayerMascotUrl(null)).toBeNull();
    expect(resolvePlayerMascotUrl(undefined)).toBeNull();
  });

  it("resolves the backend's DEFAULT_PFP_INDEX to ROBBO — no migration needed for new players", () => {
    expect(resolvePlayerMascotUrl(DEFAULT_PFP_INDEX)).toBe(
      "/player/Player_icon01_ROBBO.png",
    );
    expect(DEFAULT_PLAYER_MASCOT_URL).toBe("/player/Player_icon01_ROBBO.png");
  });
});
