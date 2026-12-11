import { afterEach, describe, expect, it, vi } from "vitest";
import { browserCardStore, CARD_LOCK_WAIT_MS } from "./cardStore";

/** A one-holder lock queue with the abort behavior of the Web Locks API. */
function installLocks() {
  let held = false;
  const waiting: (() => void)[] = [];
  const request = vi.fn(
    async (
      _key: string,
      options: { signal: AbortSignal },
      task: () => Promise<unknown>,
    ) => {
      if (held) {
        await new Promise<void>((resolve, reject) => {
          const grant = () => resolve();
          waiting.push(grant);
          options.signal.addEventListener("abort", () => {
            waiting.splice(waiting.indexOf(grant), 1);
            reject(options.signal.reason);
          });
        });
      }
      held = true;
      try {
        return await task();
      } finally {
        held = false;
        waiting.shift()?.();
      }
    },
  );
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request },
  });
  return request;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("browserCardStore.withLock", () => {
  it("gives up with a busy error while another tab holds the lock", async () => {
    vi.useFakeTimers();
    installLocks();
    let release = () => {};
    const holder = browserCardStore.withLock(
      "card",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const waiter = browserCardStore.withLock("card", async () => "ran");
    const outcome = expect(waiter).rejects.toMatchObject({ code: "busy" });
    await vi.advanceTimersByTimeAsync(CARD_LOCK_WAIT_MS + 1);
    await outcome;
    release();
    await holder;
  });

  it("runs a waiter that gets the lock in time", async () => {
    installLocks();
    let release = () => {};
    const holder = browserCardStore.withLock(
      "card",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const waiter = browserCardStore.withLock("card", async () => "ran");
    release();
    await holder;
    await expect(waiter).resolves.toBe("ran");
  });

  it("passes a task's own failure through unchanged", async () => {
    installLocks();
    const failure = new Error("provider");
    await expect(
      browserCardStore.withLock("card", () => Promise.reject(failure)),
    ).rejects.toBe(failure);
  });
});
