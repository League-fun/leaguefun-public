import { describe, expect, it } from "vitest";
import {
  coverFit,
  directionBadgeGeometry,
  pnlArtSrc,
  truncateToWidth,
} from "./pnlCard";

/**
 * Only the PURE helpers here: `renderSharePnlCard` needs a real 2D canvas
 * context and image decoding, which jsdom doesn't provide (a canvas-mocking
 * dependency for one component is not worth it). `SharePnLModal.test.tsx` covers the
 * component behavior around that boundary by mocking this module, the same
 * pattern `BuyProModal.test.tsx` uses for `../lib/chain`.
 */

describe("pnlArtSrc", () => {
  it("maps every tier to its recompressed webp under /pnl/", () => {
    expect(pnlArtSrc("none")).toBe("/pnl/pnl-no-win.webp");
    expect(pnlArtSrc("win")).toBe("/pnl/pnl-win.webp");
    expect(pnlArtSrc("good")).toBe("/pnl/pnl-good-win.webp");
    expect(pnlArtSrc("high")).toBe("/pnl/pnl-high-win.webp");
  });
});

describe("coverFit", () => {
  it("scales a wider-than-box source up to fill height, centering the x overflow", () => {
    // 698x431 source (the "win"/"good"/"no win" art) into the 600x400 card.
    const rect = coverFit(698, 431, 600, 400);
    expect(rect.height).toBeCloseTo(400, 5);
    expect(rect.width).toBeGreaterThan(600); // overflows on x, which is cropped
    expect(rect.y).toBeCloseTo(0, 5); // no vertical overflow to center
    expect(rect.x).toBeLessThan(0); // centered by shifting left
  });

  it("scales a taller-than-box source up to fill width, centering the y overflow", () => {
    const rect = coverFit(200, 400, 600, 400);
    expect(rect.width).toBeCloseTo(600, 5);
    expect(rect.height).toBeGreaterThan(400);
    expect(rect.x).toBeCloseTo(0, 5);
    expect(rect.y).toBeLessThan(0);
  });

  it("scales up a smaller-than-box source so the box is always fully covered", () => {
    const rect = coverFit(100, 100, 600, 400);
    expect(rect.width).toBeGreaterThanOrEqual(600);
    expect(rect.height).toBeGreaterThanOrEqual(400);
  });

  it("scales DOWN a larger-than-box source, same as background-size: cover", () => {
    // Exactly 2x the box on both axes — same aspect ratio, so it shrinks to
    // an exact, offset-free fit rather than overflowing either dimension.
    const rect = coverFit(1200, 800, 600, 400);
    expect(rect.width).toBeCloseTo(600, 5);
    expect(rect.height).toBeCloseTo(400, 5);
    expect(rect.x).toBeCloseTo(0, 5);
    expect(rect.y).toBeCloseTo(0, 5);
  });

  it("degrades to the box size for a degenerate (zero-size) source", () => {
    expect(coverFit(0, 0, 600, 400)).toEqual({
      x: 0,
      y: 0,
      width: 600,
      height: 400,
    });
  });
});

describe("truncateToWidth", () => {
  // A stub measurer: one unit of "width" per character, so the math is
  // trivial to reason about without a real canvas context.
  const measure = (text: string) => text.length;

  it("returns the text unchanged when it already fits", () => {
    expect(truncateToWidth("SHORT LEAGUE", 100, measure)).toBe("SHORT LEAGUE");
  });

  it("truncates and appends an ellipsis when it overflows", () => {
    const result = truncateToWidth(
      "A VERY LONG LEAGUE NAME INDEED",
      10,
      measure,
    );
    expect(result.endsWith("…")).toBe(true);
    expect(measure(result)).toBeLessThanOrEqual(10);
  });

  it("returns an empty string when even the ellipsis alone can't fit", () => {
    expect(truncateToWidth("ANYTHING", 0, measure)).toBe("");
  });
});

describe("directionBadgeGeometry", () => {
  it("puts the badge flush INSIDE the avatar's own box", () => {
    // The property the whole design hangs on: a badge that hangs off the
    // circle is the one an `overflow-hidden` ancestor eats in the DOM, and the
    // one that collides with the next avatar in this card's roster row.
    const badge = directionBadgeGeometry(100, 100, 12);
    expect(badge.cx + badge.radius).toBeCloseTo(112, 10);
    expect(badge.cy + badge.radius).toBeCloseTo(112, 10);
  });

  it("scales with the avatar rather than carrying a size of its own", () => {
    const small = directionBadgeGeometry(0, 0, 10);
    const large = directionBadgeGeometry(0, 0, 40);
    expect(large.radius / small.radius).toBeCloseTo(4, 10);
    expect(small.radius / 10).toBeCloseTo(large.radius / 40, 10);
  });

  it("sits in the bottom-right corner, never the top-left", () => {
    const badge = directionBadgeGeometry(50, 50, 20);
    expect(badge.cx).toBeGreaterThan(50);
    expect(badge.cy).toBeGreaterThan(50);
  });
});
