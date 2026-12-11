import { describe, expect, it } from "vitest";
import {
  BASE_CHAIN_ID,
  FARCASTER_LEGACY_HOST_CHAINS,
  parseCaip2,
  resolveHostChains,
  toCaip2,
} from "./caip2.ts";

describe("toCaip2", () => {
  it("renders the eip155 namespace the manifest and getChains() both use", () => {
    expect(toCaip2(8453)).toBe("eip155:8453");
    expect(toCaip2(84532)).toBe("eip155:84532");
    expect(toCaip2(31337)).toBe("eip155:31337");
  });
});

describe("parseCaip2", () => {
  it("round-trips an eip155 reference", () => {
    expect(parseCaip2(toCaip2(8453))).toBe(8453);
  });

  it("is case-insensitive and tolerates surrounding whitespace", () => {
    // Hosts ship both spellings, and a case mismatch reading as "chain
    // unsupported" makes the app read-only for no reason.
    expect(parseCaip2("EIP155:8453")).toBe(8453);
    expect(parseCaip2(" eip155:8453 ")).toBe(8453);
  });

  it("refuses namespaces that are not EVM chains", () => {
    // A Solana entry in the host's list must not read as a chain we can encode
    // calldata for.
    expect(parseCaip2("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")).toBeNull();
    expect(parseCaip2("bip122:000000000019d6689c085ae165831e93")).toBeNull();
  });

  it("refuses malformed references", () => {
    expect(parseCaip2("eip155:")).toBeNull();
    expect(parseCaip2("eip155:0x2105")).toBeNull();
    expect(parseCaip2("eip155:-1")).toBeNull();
    expect(parseCaip2("eip155:0")).toBeNull();
    expect(parseCaip2("8453")).toBeNull();
    expect(parseCaip2("")).toBeNull();
  });

  it("refuses an id too large to survive as a JS number", () => {
    expect(parseCaip2("eip155:99999999999999999999")).toBeNull();
  });
});

describe("resolveHostChains", () => {
  it("maps a host's CAIP-2 list to chain ids", () => {
    expect(resolveHostChains(["eip155:8453", "eip155:84532"])).toEqual([
      8453, 84532,
    ]);
  });

  it("drops entries it cannot parse instead of failing the whole list", () => {
    expect(
      resolveHostChains(["eip155:8453", "solana:xyz", "nonsense"]),
    ).toEqual([8453]);
  });

  it("de-duplicates, so a repeated entry cannot skew a membership check", () => {
    expect(resolveHostChains(["eip155:8453", "EIP155:8453"])).toEqual([8453]);
  });

  it("keeps an EMPTY answer empty — that is a real 'no chains'", () => {
    expect(resolveHostChains([])).toEqual([]);
  });

  it("substitutes Base mainnet when the host has no getChains() at all", () => {
    // `null` means an older client, not an unknown one: every Farcaster client
    // wallet signs on Base mainnet and none on a testnet. The unknown case
    // never reaches this function, because the adapter refuses first.
    expect(resolveHostChains(null)).toEqual([BASE_CHAIN_ID]);
    expect(resolveHostChains(null)).toEqual([...FARCASTER_LEGACY_HOST_CHAINS]);
  });

  it("returns a fresh array so a caller cannot mutate the shared constant", () => {
    const first = resolveHostChains(null);
    first.push(1);
    expect(resolveHostChains(null)).toEqual([BASE_CHAIN_ID]);
  });
});
