import { afterEach, describe, expect, it, vi } from "vitest";
import { withBrowserLock } from "./browserLock";

afterEach(() => vi.unstubAllGlobals());

describe("withBrowserLock", () => {
  it("runs the task under the named Web Lock", async () => {
    const request = vi.fn((_name: string, task: () => Promise<unknown>) =>
      task(),
    );
    vi.stubGlobal("navigator", { locks: { request } });

    await expect(withBrowserLock("leaguefun:x", async () => 7)).resolves.toBe(
      7,
    );
    expect(request).toHaveBeenCalledWith("leaguefun:x", expect.any(Function));
  });

  it("runs the task without Web Locks", async () => {
    vi.stubGlobal("navigator", {});
    await expect(withBrowserLock("leaguefun:x", async () => 7)).resolves.toBe(
      7,
    );
  });
});
