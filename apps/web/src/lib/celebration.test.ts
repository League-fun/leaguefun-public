import { describe, expect, it } from "vitest";
import { burstConfetti, countUpValue, paintScratchFoil } from "./celebration";

describe("countUpValue", () => {
  it("starts at zero and lands exactly on the prize", () => {
    expect(countUpValue(12_500_000n, 0)).toBe(0n);
    expect(countUpValue(12_500_000n, 1)).toBe(12_500_000n);
    expect(countUpValue(12_500_000n, 1.4)).toBe(12_500_000n);
    expect(countUpValue(12_500_000n, -1)).toBe(0n);
  });

  it("never passes the prize, and never goes back down", () => {
    let last = 0n;
    for (let step = 0; step <= 100; step += 1) {
      const value = countUpValue(13_391_234n, step / 100);
      expect(value).toBeGreaterThanOrEqual(last);
      expect(value).toBeLessThanOrEqual(13_391_234n);
      last = value;
    }
  });

  it("eases out: most of the amount arrives in the first half", () => {
    expect(countUpValue(1_000_000n, 0.5)).toBeGreaterThan(800_000n);
  });
});

describe("without a 2D context (jsdom, a blocked canvas)", () => {
  it("draws nothing and fails nothing", () => {
    const canvas = document.createElement("canvas");
    expect(paintScratchFoil(canvas, "SCRATCH")).toBeNull();
    expect(() => burstConfetti(canvas)()).not.toThrow();
  });
});
