import { describe, expect, it } from "vitest";
import {
  requiresRemoteSolanaRpc,
  resolveSolanaRpcUrl,
  resolveSolanaWsUrl,
} from "./env";

describe("resolveSolanaRpcUrl", () => {
  it("keeps the local validator default outside production builds", () => {
    expect(resolveSolanaRpcUrl(undefined, false)).toBe("http://127.0.0.1:8899");
  });

  it("keeps a local validator for a non-release bundle", () => {
    expect(resolveSolanaRpcUrl("http://127.0.0.1:8899", false)).toBe(
      "http://127.0.0.1:8899",
    );
  });

  it("accepts a remote production RPC", () => {
    expect(resolveSolanaRpcUrl("https://solana.example/rpc", true)).toBe(
      "https://solana.example/rpc",
    );
  });

  it.each([
    undefined,
    "",
    "http://localhost:8899",
    "http://127.0.0.1:8899",
    "http://[::1]:8899",
    "http://solana.example/rpc",
    "https://localhost:8899",
  ])("rejects an unavailable production RPC: %s", (value) => {
    expect(() => resolveSolanaRpcUrl(value, true)).toThrow(
      /VITE_SOLANA_RPC_URL/,
    );
  });
});

describe("resolveSolanaWsUrl", () => {
  it("derives the subscriptions URL from the RPC URL when unset", () => {
    expect(resolveSolanaWsUrl(undefined, "http://127.0.0.1:8899", false)).toBe(
      "ws://127.0.0.1:8900",
    );
    expect(resolveSolanaWsUrl("", "https://solana.example/rpc", true)).toBe(
      "wss://solana.example/rpc",
    );
  });

  it("takes an explicit endpoint for a provider whose WebSocket host differs", () => {
    expect(
      resolveSolanaWsUrl(
        " wss://ws.solana.example/key ",
        "https://rpc.solana.example/key",
        true,
      ),
    ).toBe("wss://ws.solana.example/key");
  });

  it.each([
    "https://ws.solana.example",
    "ws://ws.solana.example",
    "wss://localhost:8900",
    "not a url",
  ])("rejects an unusable release endpoint: %s", (value) => {
    expect(() =>
      resolveSolanaWsUrl(value, "https://rpc.solana.example", true),
    ).toThrow(/VITE_SOLANA_WS_URL/);
  });
});

describe("requiresRemoteSolanaRpc", () => {
  it.each(["base", "base-sepolia"])("requires a remote RPC for %s", (chain) => {
    expect(requiresRemoteSolanaRpc(chain)).toBe(true);
  });

  it.each([undefined, "", "local"])(
    "keeps local builds available for %s",
    (chain) => {
      expect(requiresRemoteSolanaRpc(chain)).toBe(false);
    },
  );
});
