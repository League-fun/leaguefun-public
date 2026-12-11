import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_CACHE_NAME,
  clearApiCache,
  isCacheableApiRequest,
} from "./swApiCache";

const API = "https://api.league.fun";

function match(path: string, init?: RequestInit): boolean {
  const url = new URL(path, API);
  return isCacheableApiRequest({ url, request: new Request(url, init) });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isCacheableApiRequest", () => {
  it("caches a public API read", () => {
    expect(match("/leagues")).toBe(true);
  });

  it("never caches a read that carries credentials", () => {
    const auth = { headers: { Authorization: "Bearer token" } };
    expect(match("/users/self", auth)).toBe(false);
    expect(match("/notifications", auth)).toBe(false);
    expect(match("/referrals/self", auth)).toBe(false);
  });

  it("never caches a write", () => {
    expect(match("/leagues", { method: "POST" })).toBe(false);
  });

  it("survives serialization into the service worker", () => {
    // workbox-build writes the function's source into sw.js.
    const rebuilt = new Function(
      `return (${isCacheableApiRequest.toString()})`,
    )() as typeof isCacheableApiRequest;
    const url = new URL("/users/self", API);
    const request = new Request(url, {
      headers: { Authorization: "Bearer token" },
    });
    expect(rebuilt({ url, request })).toBe(false);
  });
});

describe("clearApiCache", () => {
  it("deletes the API cache", async () => {
    const remove = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", { delete: remove });
    await clearApiCache();
    expect(remove).toHaveBeenCalledWith(API_CACHE_NAME);
  });

  it("does not throw when storage is blocked", async () => {
    vi.stubGlobal("caches", {
      delete: vi.fn().mockRejectedValue(new Error("SecurityError")),
    });
    await expect(clearApiCache()).resolves.toBeUndefined();
  });
});
