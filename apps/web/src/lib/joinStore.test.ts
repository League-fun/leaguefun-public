import type {
  PersistedFunding,
  PersistedFundJoin,
  PersistedJoin,
} from "@leaguefun/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  adoptLegacyJoins,
  joinFundingStore,
  joinRecords,
  joinStore,
  payFundingStore,
} from "./joinStore";

const records = joinRecords("did:a");

/**
 * The contract: read and write bytes without ever throwing into a render.
 */

function record(overrides: Partial<PersistedJoin> = {}): PersistedJoin {
  return {
    leagueId: "l1",
    walletAddress: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    voucher: {
      caller: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      leagueId: "1",
      functionSelector: "0x628d0f24",
      nonce: "0",
      deadline: 1_800_000_000,
      expectedValue: "5000000",
      initialPrizepool: "0",
      referrer: "0x0000000000000000000000000000000000000000",
      referralBps: "0",
      digest: "0xdead",
      signature: "0xbeef",
    },
    step: "approve",
    applyHash: null,
    savedAt: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("joinStore", () => {
  it("round-trips a record", () => {
    const saved = record();
    records.write(saved);
    expect(records.read("l1")).toEqual(saved);
  });

  it("returns null for an unknown league", () => {
    expect(records.read("nope")).toBeNull();
  });

  it("clears a record", () => {
    records.write(record());
    records.clear("l1");
    expect(records.read("l1")).toBeNull();
  });

  it("lists every persisted join and ignores unrelated keys", () => {
    records.write(record({ leagueId: "a" }));
    records.write(record({ leagueId: "b" }));
    window.localStorage.setItem("some.other.app", "hello");

    expect(
      records
        .list()
        .map((r) => r.leagueId)
        .sort(),
    ).toEqual(["a", "b"]);
  });

  it("treats corrupt JSON as no pending join rather than throwing", () => {
    // This runs during a render on app start; a throw is a white screen.
    window.localStorage.setItem("leaguefun.join.did:a:l1", "{not json");
    expect(records.read("l1")).toBeNull();
    expect(() => records.list()).not.toThrow();
  });

  it("rejects a well-formed-but-wrong-shaped record", () => {
    window.localStorage.setItem(
      "leaguefun.join.did:a:l1",
      JSON.stringify({ leagueId: "l1", step: "approve" }),
    );
    expect(records.read("l1")).toBeNull();
  });

  it("degrades quietly when storage is unavailable", () => {
    // Safari private mode and some webviews throw on access.
    const spy = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

    expect(() => records.write(record())).not.toThrow();
    spy.mockRestore();
  });

  it("keeps a funding record apart from the join records", () => {
    const funding: PersistedFunding = {
      leagueId: "l1",
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      to: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      value: "5000000",
      validAfter: "0",
      validBefore: "1800000000",
      nonce: `0x${"ab".repeat(32)}`,
      signature: `0x${"11".repeat(65)}`,
      landed: false,
      hash: null,
      savedAt: 1,
    };

    joinFundingStore("did:a").writeFunding(funding);

    expect(joinFundingStore("did:a").readFunding("l1")).toEqual(funding);
    // Another account on this browser never sees it.
    expect(joinFundingStore("did:b").readFunding("l1")).toBeNull();
    // `list()` offers joins to resume; a funding record is not one.
    expect(records.list()).toEqual([]);
    joinFundingStore("did:a").clearFunding("l1");
    expect(joinFundingStore("did:a").readFunding("l1")).toBeNull();
  });

  it("reads a saved fallback transfer back", () => {
    const transfer: PersistedFunding = {
      kind: "transfer",
      leagueId: "l1",
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      to: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      value: "5000000",
      validBefore: "1800000000",
      landed: false,
      hash: null,
      savedAt: 1,
    };
    joinFundingStore("did:a").writeFunding(transfer);

    expect(joinFundingStore("did:a").readFunding("l1")).toEqual(transfer);
    // An authorization record still needs its nonce and signature.
    localStorage.setItem(
      "leaguefun.fund.did:a:l2",
      JSON.stringify({ ...transfer, leagueId: "l2", kind: undefined }),
    );
    expect(joinFundingStore("did:a").readFunding("l2")).toBeNull();
  });

  it.each([
    ["a numeric hash", { hash: 123 }],
    ["a missing hash", { hash: undefined }],
    ["a string savedAt", { savedAt: "1" }],
  ])("reads a funding record with %s as nothing", (_, bad) => {
    const transfer = {
      kind: "transfer",
      leagueId: "l1",
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      to: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      value: "5000000",
      validBefore: "1800000000",
      landed: false,
      hash: null,
      savedAt: 1,
    };
    localStorage.setItem(
      "leaguefun.fund.did:a:l1",
      JSON.stringify({ ...transfer, ...bad }),
    );

    expect(joinFundingStore("did:a").readFunding("l1")).toBeNull();
  });

  it("drops an account's landed funding records on sign-out, not the pending ones", () => {
    const funding: PersistedFunding = {
      leagueId: "l1",
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      to: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      value: "5000000",
      validAfter: "0",
      validBefore: "1800000000",
      nonce: `0x${"ab".repeat(32)}`,
      signature: `0x${"11".repeat(65)}`,
      landed: true,
      hash: null,
      savedAt: 1,
    };
    const a = joinFundingStore("did:a");
    a.writeFunding(funding);
    a.writeFunding({ ...funding, leagueId: "l2", landed: false });
    joinFundingStore("did:b").writeFunding(funding);

    joinStore.clearFundJoins("did:a");

    expect(a.readFunding("l1")).toBeNull();
    // It can still mine, so the next run must settle it first.
    expect(a.readFunding("l2")).not.toBeNull();
    expect(joinFundingStore("did:b").readFunding("l1")).toEqual(funding);
  });

  it("keeps a join that pays from a wallet apart from the join records", () => {
    const fundJoin: PersistedFundJoin = {
      leagueId: "l1",
      team: { captain: "btc", players: ["eth", "sol", "doge", "pepe"] },
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      amount: "5000000",
      savedAt: 1,
    };

    joinStore.writeFundJoin("did:a", fundJoin);

    expect(joinStore.readFundJoin("did:a", "l1")).toEqual(fundJoin);
    expect(joinStore.readFundJoin("did:b", "l1")).toBeNull();
    expect(records.list()).toEqual([]);
    joinStore.clearFundJoin("did:a", "l1");
    expect(joinStore.readFundJoin("did:a", "l1")).toBeNull();
  });

  it("clears every saved wallet payment of one account on sign-out", () => {
    const fundJoin: PersistedFundJoin = {
      leagueId: "l1",
      team: { captain: "btc", players: ["eth", "sol", "doge", "pepe"] },
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      amount: "5000000",
      savedAt: 1,
    };
    joinStore.writeFundJoin("did:a", fundJoin);
    joinStore.writeFundJoin("did:a", { ...fundJoin, leagueId: "l2" });
    joinStore.writeFundJoin("did:b", fundJoin);

    joinStore.clearFundJoins("did:a");

    expect(joinStore.readFundJoin("did:a", "l1")).toBeNull();
    expect(joinStore.readFundJoin("did:a", "l2")).toBeNull();
    expect(joinStore.readFundJoin("did:b", "l1")).toEqual(fundJoin);
  });

  it("drops a saved wallet payment it cannot parse", () => {
    window.localStorage.setItem(
      "leaguefun.fundjoin.did:a:l1",
      JSON.stringify({ leagueId: "l1", amount: "1.5", team: {} }),
    );
    expect(joinStore.readFundJoin("did:a", "l1")).toBeNull();
  });
});

describe("payFundingStore", () => {
  it("keeps a signed payment outside a join under its own key", () => {
    const record: PersistedFunding = {
      leagueId: "did:a:0xbb:0xaa",
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      to: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      value: "5000000",
      validAfter: "0",
      validBefore: "1800000000",
      nonce: `0x${"ab".repeat(32)}`,
      signature: `0x${"11".repeat(65)}`,
      landed: false,
      hash: null,
      savedAt: 1,
    };
    const store = payFundingStore("did:a");
    store.writeFunding(record);
    expect(store.readFunding(record.leagueId)).toEqual(record);
    expect(joinFundingStore("did:a").readFunding(record.leagueId)).toBeNull();
    // Another account cannot read, clear, or write under this key.
    const other = payFundingStore("did:b");
    expect(other.readFunding(record.leagueId)).toBeNull();
    other.clearFunding(record.leagueId);
    expect(store.readFunding(record.leagueId)).toEqual(record);
    expect(() => other.writeFunding(record)).toThrow();
    store.clearFunding(record.leagueId);
    expect(store.readFunding(record.leagueId)).toBeNull();
  });
});

describe("joinRecords", () => {
  it("keeps one account's join away from another account", () => {
    records.write(record());
    expect(joinRecords("did:b").read("l1")).toBeNull();
    expect(joinRecords("did:b").list()).toEqual([]);
    // A DID that is a prefix of another DID is a different account.
    expect(joinRecords("did:").list()).toEqual([]);
  });

  it("drops joins before apply on sign-out and keeps the ones past it", () => {
    records.write(record({ leagueId: "early", step: "approve" }));
    records.write(record({ leagueId: "paid", step: "confirm" }));
    joinRecords("did:b").write(record({ leagueId: "early" }));

    joinStore.clearFundJoins("did:a");

    expect(records.read("early")).toBeNull();
    // The fee may have moved: the next run must resume, not fund again.
    expect(records.read("paid")).not.toBeNull();
    expect(joinRecords("did:b").read("early")).not.toBeNull();
  });
});

describe("adoptLegacyJoins", () => {
  // The fixture is an EVM wallet; a join record also holds Solana addresses.
  const wallet = record().walletAddress as `0x${string}`;
  const legacyKey = (leagueId: string) => `leaguefun.join.${leagueId}`;
  const writeLegacy = (value: PersistedJoin) =>
    window.localStorage.setItem(
      legacyKey(value.leagueId),
      JSON.stringify(value),
    );

  it("moves a record of this session's wallet under the account", () => {
    const paid = record({
      leagueId: "paid",
      step: "apply",
      applyHash: "0xabc",
    });
    writeLegacy(paid);

    adoptLegacyJoins("did:a", wallet.toLowerCase() as `0x${string}`);

    expect(records.read("paid")).toEqual(paid);
    expect(window.localStorage.getItem(legacyKey("paid"))).toBeNull();
  });

  it("never deletes a record at apply or later, even with an expired voucher", () => {
    const paid = record({
      leagueId: "paid",
      step: "apply",
      applyHash: "0xabc",
      savedAt: 0,
      voucher: { ...record().voucher, deadline: 1 },
    });
    writeLegacy(paid);

    adoptLegacyJoins("did:a", wallet);

    expect(records.read("paid")).toEqual(paid);
  });

  it("leaves every record of another wallet alone, stale or not", () => {
    writeLegacy(record({ leagueId: "theirs" }));
    writeLegacy(record({ leagueId: "stale", savedAt: 0 }));

    adoptLegacyJoins("did:a", "0x0000000000000000000000000000000000000001");

    expect(records.read("theirs")).toBeNull();
    for (const id of ["theirs", "stale"]) {
      expect(window.localStorage.getItem(legacyKey(id))).not.toBeNull();
    }
  });

  it("deletes a record that nothing can parse", () => {
    window.localStorage.setItem(legacyKey("bad"), "{not json");
    window.localStorage.setItem(legacyKey("shape"), JSON.stringify({ a: 1 }));

    adoptLegacyJoins("did:a", wallet);

    expect(window.localStorage.getItem(legacyKey("bad"))).toBeNull();
    expect(window.localStorage.getItem(legacyKey("shape"))).toBeNull();
  });

  it("deletes a record of this wallet before apply that cannot resume", () => {
    writeLegacy(record({ leagueId: "old", savedAt: 0 }));

    adoptLegacyJoins("did:a", wallet);

    expect(window.localStorage.getItem(legacyKey("old"))).toBeNull();
    expect(records.read("old")).toBeNull();
  });

  it("keeps the record when the move cannot be written", () => {
    writeLegacy(record({ leagueId: "paid", step: "confirm" }));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    adoptLegacyJoins("did:a", wallet);

    expect(window.localStorage.getItem(legacyKey("paid"))).not.toBeNull();
  });

  it("keeps the account's own record and never moves an account key", () => {
    const newer = record({ leagueId: "l1", step: "confirm" });
    records.write(newer);
    writeLegacy(record({ leagueId: "l1", step: "approve" }));
    writeLegacy(record({ leagueId: "l2", step: "apply" }));
    joinRecords("did:a").write(record({ leagueId: "l2", step: "confirm" }));

    adoptLegacyJoins("did:a", wallet);

    expect(records.read("l1")).toEqual(newer);
    expect(joinRecords("did:b").read("l1")).toBeNull();
    expect(window.localStorage.getItem(legacyKey("l1"))).toBeNull();
    // Past apply: kept even beside the account's newer record.
    expect(window.localStorage.getItem(legacyKey("l2"))).not.toBeNull();
  });
});
