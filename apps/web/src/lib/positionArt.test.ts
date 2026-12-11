import { describe, expect, it } from "vitest";
import { isPodiumRank, positionArtUrl } from "./positionArt";

describe("positionArtUrl", () => {
  it("gives the podium its own plates", () => {
    expect(positionArtUrl(1)).toBe("/position/1_position.png");
    expect(positionArtUrl(2)).toBe("/position/2_position.png");
    expect(positionArtUrl(3)).toBe("/position/3_position.png");
  });

  it("falls back to the shared plate for every other rank", () => {
    expect(positionArtUrl(4)).toBe("/position/other_position.png");
    expect(positionArtUrl(999)).toBe("/position/other_position.png");
  });

  it("never returns nothing for a rank the API should not have sent", () => {
    // A missing plate next to rows that have one reads as a bug, so 0,
    // negatives and fractions get the shared plate rather than null.
    expect(positionArtUrl(0)).toBe("/position/other_position.png");
    expect(positionArtUrl(-1)).toBe("/position/other_position.png");
    expect(positionArtUrl(1.5)).toBe("/position/other_position.png");
    expect(positionArtUrl(Number.NaN)).toBe("/position/other_position.png");
  });
});

describe("isPodiumRank", () => {
  it("is true for exactly 1, 2 and 3", () => {
    expect([1, 2, 3].map(isPodiumRank)).toEqual([true, true, true]);
    expect([0, 4, -1, 1.5, Number.NaN].map(isPodiumRank)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});
