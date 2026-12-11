import { afterEach, describe, expect, it, vi } from "vitest";

const SENT = {
  from: "0x00000000000000000000000000000000000000aa",
  to: "0x00000000000000000000000000000000000000bb",
  amount: 1_500_000n,
} as const;

/** A fresh module, as after a page reload. */
async function reloaded() {
  vi.resetModules();
  return import("./possiblySentStore");
}

afterEach(() => window.localStorage.clear());

describe("possiblySentStore", () => {
  it("keeps the marker across a reload", async () => {
    (await reloaded()).possiblySentStore("did:a").write(SENT);

    const after = await reloaded();
    expect(after.possiblySentStore("did:a").read()).toEqual(SENT);
  });

  it("keeps one account's marker away from another account", async () => {
    const { possiblySentStore } = await reloaded();
    possiblySentStore("did:a").write(SENT);
    expect(possiblySentStore("did:b").read()).toBeNull();
  });

  it("forgets the marker once the player dismisses it", async () => {
    const { possiblySentStore } = await reloaded();
    possiblySentStore("did:a").write(SENT);
    possiblySentStore("did:a").write(null);

    const after = await reloaded();
    expect(after.possiblySentStore("did:a").read()).toBeNull();
  });

  it("returns the same object until the marker changes", async () => {
    const { possiblySentStore, subscribePossiblySent } = await reloaded();
    const store = possiblySentStore("did:a");
    const listener = vi.fn();
    subscribePossiblySent(listener);

    store.write(SENT);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.read()).toBe(store.read());
  });

  it("hears a marker that another tab writes", async () => {
    const { possiblySentStore, subscribePossiblySent } = await reloaded();
    const listener = vi.fn();
    const unsubscribe = subscribePossiblySent(listener);
    // Another tab writes the bytes; this tab gets only the storage event.
    window.localStorage.setItem(
      "leaguefun.withdraw.sent.did:a",
      JSON.stringify({ ...SENT, amount: SENT.amount.toString() }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", { key: "leaguefun.withdraw.sent.did:a" }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(possiblySentStore("did:a").read()).toEqual(SENT);
    unsubscribe();
  });

  it("keeps each account's object stable when both are read", async () => {
    const { possiblySentStore } = await reloaded();
    const a = possiblySentStore("did:a");
    const b = possiblySentStore("did:b");
    a.write(SENT);
    b.write(SENT);

    const first = a.read();
    b.read();
    expect(a.read()).toBe(first);
  });
});
