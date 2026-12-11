import { describe, expect, it } from "vitest";
import { chainFixture } from "../test/chainFixture";
import {
  forecastReadError,
  nativeBalance,
  signerTone,
  statusTone,
  usdcOrUnknown,
} from "./chainPresentation";

describe("chain presentation", () => {
  it("formats native balances and explicit status tones", () => {
    expect(nativeBalance(chainFixture())).toContain("ETH");
    expect(nativeBalance(chainFixture(), undefined)).toContain("ETH");
    expect(
      nativeBalance(
        chainFixture({
          signer: { ...chainFixture().signer, balance_atomic: undefined },
        }),
      ),
    ).toBe("—");
    expect(statusTone(chainFixture({ status: "read_error" }))).toBe("danger");
    expect(statusTone(chainFixture({ paused: true }))).toBe("warn");
  });

  it("uses a non-success tone when signer health is unknown", () => {
    const chain = chainFixture({
      signer: { ...chainFixture().signer, level: "unknown" },
    });
    expect(signerTone(chain)).toBe("warn");
  });

  it("shares unknown money and forecast error presentation", () => {
    expect(usdcOrUnknown("1500000")).toBe("1.50 USDC");
    expect(usdcOrUnknown(null)).toBe("Unknown");
    expect(
      forecastReadError(chainFixture({ read_errors: ["RPC failed"] })),
    ).toBe("RPC failed");
    expect(forecastReadError(chainFixture())).toBe(
      "The forecast could not be read.",
    );
  });
});
