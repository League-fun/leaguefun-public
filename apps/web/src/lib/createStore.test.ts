import type { PersistedCreate } from "@leaguefun/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRecords } from "./createStore";

const createStore = createRecords("did:privy:a");

/**
 * The contract: read and write bytes without ever throwing into a render.
 */

function record(overrides: Partial<PersistedCreate> = {}): PersistedCreate {
  return {
    pendingLeagueId: "p1",
    name: "Degen Cup",
    entryCode: "ABCD12",
    walletAddress: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    voucher: {
      caller: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      leagueId: "948372615000000000000000000000",
      functionSelector: "0x11223344",
      nonce: "0",
      deadline: 1_800_000_000,
      expectedValue: "0",
      initialPrizepool: "0",
      referrer: "0x0000000000000000000000000000000000000000",
      referralBps: "0",
      digest: "0xdead",
      signature: "0xbeef",
    },
    step: "create",
    createHash: null,
    savedAt: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("createRecords", () => {
  it("round-trips a record", () => {
    const saved = record();
    createStore.write(saved);
    expect(createStore.read("p1")).toEqual(saved);
  });

  it("returns null for an unknown pending league", () => {
    expect(createStore.read("nope")).toBeNull();
  });

  it("clears a record", () => {
    createStore.write(record());
    createStore.clear("p1");
    expect(createStore.read("p1")).toBeNull();
  });

  it("lists every persisted creation and ignores unrelated keys", () => {
    createStore.write(record({ pendingLeagueId: "a" }));
    createStore.write(record({ pendingLeagueId: "b" }));
    // The join store shares the same storage; its records must not leak in.
    window.localStorage.setItem("leaguefun.join.l1", JSON.stringify({}));

    expect(
      createStore
        .list()
        .map((r) => r.pendingLeagueId)
        .sort(),
    ).toEqual(["a", "b"]);
  });

  it("lists and reads only the records of its own account", () => {
    createStore.write(record({ pendingLeagueId: "a" }));
    const other = createRecords("did:privy:b");

    expect(other.list()).toEqual([]);
    expect(other.read("a")).toBeNull();
  });

  it("ignores records an older build wrote without an account", () => {
    window.localStorage.setItem(
      "leaguefun.create.p1",
      JSON.stringify(record()),
    );

    expect(createStore.list()).toEqual([]);
    expect(createStore.read("p1")).toBeNull();
  });

  it("treats corrupt JSON as nothing-to-resume rather than throwing", () => {
    // This runs during a render on sheet open. A throw here is a white screen.
    window.localStorage.setItem("leaguefun.create.did:privy:a:p1", "{not json");
    expect(createStore.read("p1")).toBeNull();
    expect(() => createStore.list()).not.toThrow();
  });

  it("rejects a well-formed-but-wrong-shaped record", () => {
    window.localStorage.setItem(
      "leaguefun.create.did:privy:a:p1",
      JSON.stringify({ pendingLeagueId: "p1", step: "create" }),
    );
    expect(createStore.read("p1")).toBeNull();
  });

  it("degrades quietly when storage is unavailable", () => {
    // Safari private mode and some webviews throw on access.
    const spy = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

    expect(() => createStore.write(record())).not.toThrow();
    spy.mockRestore();
  });
});
