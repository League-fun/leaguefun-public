import { Buffer } from "buffer/";
import { describe, expect, it } from "vitest";
import { installBufferGlobal } from "./bufferGlobal";

describe("installBufferGlobal", () => {
  it("gives a browser without Buffer the one Privy's Solana encoder calls", () => {
    const browser: { Buffer?: unknown } = {};
    installBufferGlobal(browser);
    expect(browser.Buffer).toBe(Buffer);
    expect((browser.Buffer as typeof Buffer).from("0a0b", "hex")).toEqual(
      Buffer.from([10, 11]),
    );
  });

  it("keeps a Buffer that is already there", () => {
    const existing = { from: () => "native" };
    const runtime: { Buffer?: unknown } = { Buffer: existing };
    installBufferGlobal(runtime);
    expect(runtime.Buffer).toBe(existing);
  });
});
