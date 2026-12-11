import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useOrphanRecovery } from "./useOrphanRecovery";

/**
 * The double-broadcast guard.
 *
 * A latch on the `recovering` STATE is not visible until the next render, so
 * two clicks inside one frame both read it as null and both broadcast a sweep.
 * The second sends a full-balance transfer of money the first already moved,
 * reverts, and paints a failure over a recovery that succeeded — which is what
 * makes a user re-run a sweep.
 *
 * The guard is a ref, and proving it needs both calls fired WITHOUT awaiting
 * the first: awaiting is what hides the bug.
 */

const ACTIVE = "0x00000000000000000000000000000000000000aa" as const;
const ORPHAN = "0x00000000000000000000000000000000000000bb" as const;

const auth = {
  isAuthenticated: true,
  walletAddress: ACTIVE as `0x${string}` | null,
  embeddedWallets: [
    { address: ACTIVE, walletIndex: 0, connected: true },
    { address: ORPHAN, walletIndex: 1, connected: false },
  ],
  host: {},
};

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => auth,
}));

vi.mock("../lib/api", () => ({
  apiClient: {
    // No reward rows at all: core reads that as "no anchor", i.e. no veto.
    listRewards: async () => ({ ok: true, data: [] }),
  },
}));

vi.mock("../lib/chain", () => ({
  chainConfigured: true,
  publicClient: { chain: { id: 8453 }, readContract: async () => 5_000_000n },
  usdcAddress: "0x2222222222222222222222222222222222222222",
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
}));

/**
 * Counts sweeps and never resolves on its own, so both calls are in flight when
 * the assertion runs.
 */
const sweeps = vi.hoisted(() => ({ count: 0, release: () => {} }));
vi.mock("@leaguefun/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@leaguefun/core")>();
  return {
    ...actual,
    runOrphanSweep: async () => {
      sweeps.count += 1;
      await new Promise<void>((resolve) => {
        sweeps.release = resolve;
      });
      return { hash: "0xfeed", amount: 5_000_000n };
    },
  };
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  sweeps.count = 0;
  sweeps.release = () => {};
  vi.clearAllMocks();
});

describe("useOrphanRecovery — one sweep per click", () => {
  it("ignores a second recover() fired before the first has settled", async () => {
    const { result } = renderHook(() => useOrphanRecovery(), { wrapper });

    await waitFor(() => expect(result.current.destination).toBe(ACTIVE));

    // BOTH calls, no await between them — the same frame, the same closure.
    // Awaiting the first lets `recovering` land, and a state-based guard would
    // pass this test while still being broken in a browser.
    await act(async () => {
      void result.current.recover(ORPHAN);
      void result.current.recover(ORPHAN);
      await Promise.resolve();
    });

    expect(sweeps.count).toBe(1);

    await act(async () => {
      sweeps.release();
      await Promise.resolve();
    });
  });

  it("reopens for a genuine retry once the first sweep has settled", async () => {
    const { result } = renderHook(() => useOrphanRecovery(), { wrapper });
    await waitFor(() => expect(result.current.destination).toBe(ACTIVE));

    await act(async () => {
      void result.current.recover(ORPHAN);
      await Promise.resolve();
    });
    await act(async () => {
      sweeps.release();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.recovering).toBeNull());

    // The latch is not a one-shot: a second, deliberate attempt must run.
    await act(async () => {
      void result.current.recover(ORPHAN);
      await Promise.resolve();
    });
    expect(sweeps.count).toBe(2);

    await act(async () => {
      sweeps.release();
      await Promise.resolve();
    });
  });
});
