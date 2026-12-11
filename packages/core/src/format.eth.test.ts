import { describe, expect, it } from "vitest";
import { formatEth } from "./format.ts";

describe("formatEth", () => {
  it("cuts trailing zeros", () => {
    expect(formatEth(1_200_000_000_000_000n)).toBe("0.0012 ETH");
  });

  it("prints whole ether without a fraction", () => {
    expect(formatEth(2_000_000_000_000_000_000n)).toBe("2 ETH");
  });

  it("rounds a balance down, so it never reads as more than it is", () => {
    expect(formatEth(999_999_999_999n)).toBe("0 ETH");
  });

  it("rounds a shortfall up, so topping up the printed figure is enough", () => {
    expect(formatEth(1n, "up")).toBe("0.000001 ETH");
    expect(formatEth(1_000_000_000_000n, "up")).toBe("0.000001 ETH");
  });
});
