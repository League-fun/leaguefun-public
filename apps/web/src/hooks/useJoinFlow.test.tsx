import {
  JoinError,
  type JoinFlowDeps,
  type JoinInput,
  type PersistedFunding,
} from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinFundingStore, joinRecords, joinStore } from "../lib/joinStore";
import { useFinishableFundJoin, useJoinFlow } from "./useJoinFlow";

const FROM = "0x00000000000000000000000000000000000000bb" as const;
const TO = "0x00000000000000000000000000000000000000aa" as const;
const DID = "did:privy:me";

const flow = vi.hoisted(() => ({
  run: vi.fn(),
  resume: vi.fn(),
  deps: null as JoinFlowDeps | null,
}));

vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  createJoinFlow: (deps: JoinFlowDeps) => {
    flow.deps = deps;
    return {
      run: flow.run,
      resume: flow.resume,
      pending: () => [],
      abandon: () => {},
    };
  },
}));
const SESSION = "0x00000000000000000000000000000000000000cc";
const auth = vi.hoisted(() => ({
  embeddedWallets: [] as { address: string }[],
}));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    host: { kind: "web" },
    did: "did:privy:me",
    walletAddress: "0x00000000000000000000000000000000000000cc",
    embeddedWallets: auth.embeddedWallets,
    linkedExternalWallets: [],
  }),
}));
vi.mock("../lib/chain", () => ({
  gatewayAddress: "0x0000000000000000000000000000000000000001",
  usdcAddress: "0x0000000000000000000000000000000000000002",
  publicClient: { chain: { id: 31337 } },
}));

const TEAM = { captain: "btc", players: ["eth", "sol", "doge", "pepe"] };
const input: JoinInput = {
  leagueId: "l1",
  team: { ...TEAM, entry_code: "SECRET1" },
  expectedFee: 5_000_000n,
};

function funding(overrides: Partial<PersistedFunding> = {}): PersistedFunding {
  return {
    leagueId: "l1",
    from: FROM,
    to: TO,
    value: "2000000",
    validAfter: "0",
    validBefore: String(Math.floor(Date.now() / 1000) + 300),
    nonce: `0x${"ab".repeat(32)}`,
    signature: `0x${"cd".repeat(65)}`,
    landed: false,
    hash: null,
    savedAt: Date.now(),
    ...overrides,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

/** What core does when the brought wallet signs. */
function signed() {
  flow.deps?.store.writeFunding?.(funding());
}

beforeEach(() => {
  window.localStorage.clear();
  flow.run.mockReset();
  flow.resume.mockReset();
});
afterEach(() => window.localStorage.clear());

describe("useJoinFlow — a record an older build wrote", () => {
  it("moves it under the account once the session wallet is known", () => {
    const legacy = {
      leagueId: "l1",
      walletAddress: "0x00000000000000000000000000000000000000CC",
      voucher: {
        caller: "0x00000000000000000000000000000000000000CC",
        deadline: Math.floor(Date.now() / 1000) + 300,
      },
      step: "apply",
      applyHash: null,
      savedAt: Date.now(),
    };
    window.localStorage.setItem("leaguefun.join.l1", JSON.stringify(legacy));

    auth.embeddedWallets = [];
    renderHook(() => useJoinFlow(), { wrapper });
    // The active wallet is not one of the account's own wallets.
    expect(joinRecords(DID).read("l1")).toBeNull();

    auth.embeddedWallets = [{ address: SESSION }];
    renderHook(() => useJoinFlow(), { wrapper });
    expect(joinRecords(DID).read("l1")).toEqual(legacy);
    expect(window.localStorage.getItem("leaguefun.join.l1")).toBeNull();
  });
});

describe("useJoinFlow — pay from your wallet", () => {
  it("runs the last attempt again with the fund", async () => {
    flow.run.mockRejectedValueOnce(
      new JoinError("insufficient_funds", "blocked", "short"),
    );
    flow.run.mockReturnValueOnce(new Promise(() => {}));
    const { result } = renderHook(() => useJoinFlow(), { wrapper });

    await act(() => result.current.start(input));
    expect(result.current.payingFromWallet).toBe(false);

    act(() => {
      void result.current.payFromWallet(FROM, 5_000_000n);
    });
    expect(flow.run).toHaveBeenLastCalledWith(
      { ...input, fund: { from: FROM, amount: 5_000_000n } },
      expect.any(Function),
    );
    expect(result.current.payingFromWallet).toBe(true);
    // Nothing is saved before the signature.
    expect(joinStore.readFundJoin(DID, "l1")).toBeNull();
  });

  it("saves the join on the signature, without the entry code", () => {
    flow.run.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useJoinFlow(), { wrapper });
    act(() => {
      void result.current.start({
        ...input,
        fund: { from: FROM, amount: 5_000_000n },
      });
    });
    signed();
    const saved = joinStore.readFundJoin(DID, "l1");
    expect(saved).toMatchObject({ from: FROM, amount: "5000000", team: TEAM });
    expect(JSON.stringify(saved)).not.toContain("SECRET1");
    // Another account on this browser reads nothing.
    expect(joinStore.readFundJoin("did:privy:other", "l1")).toBeNull();
  });

  it("deletes the saved join when it fails with nothing signed", async () => {
    joinStore.writeFundJoin(DID, {
      leagueId: "l1",
      team: TEAM,
      from: FROM,
      amount: "1",
      savedAt: Date.now(),
    });
    flow.run.mockRejectedValue(new JoinError("rejected", "fund", "no"));
    const { result } = renderHook(() => useJoinFlow(), { wrapper });
    await act(() =>
      result.current.start({ ...input, fund: { from: FROM, amount: 1n } }),
    );
    expect(joinStore.readFundJoin(DID, "l1")).toBeNull();
  });

  it("retries a failed wallet payment with the fund, not from the old blocked record", async () => {
    joinRecords(DID).write({
      leagueId: "l1",
      walletAddress: TO,
      voucher: {} as never,
      step: "blocked",
      applyHash: null,
      savedAt: Date.now(),
    });
    const funded = { ...input, fund: { from: FROM, amount: 5_000_000n } };
    flow.run.mockRejectedValueOnce(new JoinError("rejected", "fund", "no"));
    flow.run.mockReturnValueOnce(new Promise(() => {}));
    const { result } = renderHook(() => useJoinFlow(), { wrapper });

    await act(() => result.current.start(funded));
    act(() => {
      void result.current.retry();
    });
    expect(flow.resume).not.toHaveBeenCalled();
    expect(flow.run).toHaveBeenLastCalledWith(funded, expect.any(Function));
  });

  it("forgets the saved join once the join is done", async () => {
    flow.run.mockImplementation(() => {
      signed();
      return Promise.resolve({ step: "done" });
    });
    const { result } = renderHook(() => useJoinFlow(), { wrapper });
    await act(() =>
      result.current.start({ ...input, fund: { from: FROM, amount: 1n } }),
    );
    expect(joinStore.readFundJoin(DID, "l1")).toBeNull();
  });

  it("stops paying from the wallet on reset", async () => {
    flow.run.mockRejectedValue(new JoinError("rejected", "fund", "no"));
    const { result } = renderHook(() => useJoinFlow(), { wrapper });
    await act(() =>
      result.current.start({ ...input, fund: { from: FROM, amount: 1n } }),
    );
    expect(result.current.payingFromWallet).toBe(true);
    act(() => result.current.reset());
    expect(result.current.payingFromWallet).toBe(false);
  });
});

describe("useFinishableFundJoin", () => {
  function save(overrides: Partial<PersistedFunding> = {}) {
    joinStore.writeFundJoin(DID, {
      leagueId: "l1",
      team: TEAM,
      from: FROM,
      amount: "2000000",
      savedAt: Date.now(),
    });
    joinFundingStore(DID).writeFunding(funding(overrides));
  }

  it("offers to finish a signed payment, with the league's entry code", () => {
    save();
    const { result } = renderHook(() =>
      useFinishableFundJoin("l1", "SECRET1", 5_000_000n),
    );
    expect(result.current.input).toEqual({
      ...input,
      fund: { from: FROM, amount: 2_000_000n },
    });

    act(() => result.current.dismiss());
    expect(result.current.input).toBeNull();
    expect(joinStore.readFundJoin(DID, "l1")).toBeNull();
  });

  it("hides the offer once the player acts on it", () => {
    save();
    const { result } = renderHook(() =>
      useFinishableFundJoin("l1", null, 5_000_000n),
    );
    act(() => result.current.hide());
    expect(result.current.input).toBeNull();
  });

  it("offers nothing, and deletes the record, when nothing was signed", () => {
    save();
    joinFundingStore(DID).clearFunding("l1");
    const { result } = renderHook(() =>
      useFinishableFundJoin("l1", null, 5_000_000n),
    );
    expect(result.current.input).toBeNull();
    expect(joinStore.readFundJoin(DID, "l1")).toBeNull();
  });

  it("still offers the join when the device clock says the signature expired", () => {
    // The device clock can be off; the run settles the signature with chain time.
    save({ validBefore: String(Math.floor(Date.now() / 1000) - 120) });
    const { result } = renderHook(() =>
      useFinishableFundJoin("l1", null, 5_000_000n),
    );
    expect(result.current.input).not.toBeNull();
    expect(joinStore.readFundJoin(DID, "l1")).not.toBeNull();
  });
});
