import { describe, expect, it } from "vitest";
import { networkFeeLine, sendSignerFor, sendStepLabel } from "./signingCopy.ts";

const EMBEDDED = "0x00000000000000000000000000000000000000aa";
const LINKED = "0x00000000000000000000000000000000000000cc";
const HOST = "0x00000000000000000000000000000000000000ee";
const embedded = [{ address: EMBEDDED }];
const linked = [{ address: LINKED }];

describe("sendSignerFor", () => {
  it("calls an embedded wallet on the DID ours, in any letter case", () => {
    expect(
      sendSignerFor(
        EMBEDDED.toUpperCase().replace("0X", "0x"),
        embedded,
        linked,
      ),
    ).toBe("league");
  });

  it("calls a linked external wallet brought", () => {
    expect(sendSignerFor(LINKED, embedded, linked)).toBe("brought");
  });

  it("does not guess for a host wallet or a missing one", () => {
    expect(sendSignerFor(HOST, embedded, linked)).toBe("unknown");
    expect(sendSignerFor(null, embedded, linked)).toBe("unknown");
  });
});

describe("signing copy", () => {
  it("never asks the League.fun wallet to confirm, and always asks a brought one", () => {
    expect(sendStepLabel("league")).not.toMatch(/confirm/i);
    expect(sendStepLabel("brought")).toMatch(/confirm in your wallet/i);
    expect(sendStepLabel("unknown")).toMatch(/your own wallet/i);
  });

  it("says League.fun pays the fee only for our wallet on a sponsored chain", () => {
    expect(networkFeeLine("league", true)).toBe(
      "League.fun pays the network fee.",
    );
    expect(networkFeeLine("league", false)).not.toMatch(/League\.fun pays/);
    expect(networkFeeLine("brought", true)).not.toMatch(/League\.fun pays/);
    // An unknown signer gets a statement that is true either way.
    expect(networkFeeLine("unknown", true)).toMatch(/Any other wallet/);
  });
});
