import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCreateLeague } from "./useCreateLeague";

/**
 * One creation per submit.
 *
 * The sheet's CTA is a form submit button, so a double-click or Enter held in
 * the name field repeats it. A state-derived `busy` cannot stop the second run:
 * `flow.run` emits `step: "idle"` and then awaits the wallet address before
 * emitting "voucher", so it reads false for that whole window. The cost is not
 * a wasted request — `pending_leagues.name` is unique, so the loser 409s and
 * paints its error over the winner's live wallet prompt.
 *
 * These drive the REAL hook against a stubbed flow, because the race is in the
 * hook. The sheet's own guard and CTA state are pinned in
 * CustomLeagueSheet.test.tsx.
 */

const runs = vi.hoisted(() => ({
  count: 0,
  release: () => {},
  onState: (_next: unknown) => {},
}));
const auth = vi.hoisted(() => ({
  host: {},
  did: "did:privy:a" as string | null,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => auth,
}));

vi.mock("../lib/chain", () => ({
  publicClient: { chain: { id: 8453 } },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
}));

vi.mock("@leaguefun/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@leaguefun/core")>();
  return {
    ...actual,
    createCreateLeagueFlow: () => ({
      run: async (_form: unknown, onState: (next: unknown) => void) => {
        runs.count += 1;
        runs.onState = onState;
        // Never settles on its own, so both calls are in flight when the
        // assertion runs.
        await new Promise<void>((resolve) => {
          runs.release = resolve;
        });
        return { step: "done" };
      },
      resume: async () => undefined,
      pending: () => [],
      abandon: () => {},
    }),
  };
});

const form = {
  name: "Friends Cup",
  entryCode: "ABCD12",
  entryFeeUsdc: 20,
  durationHours: 24,
  superSubs: false,
};

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  runs.count = 0;
  runs.release = () => {};
  auth.did = "did:privy:a";
});

describe("useCreateLeague — account switch", () => {
  it("drops the previous account's creation, and its late callbacks", async () => {
    const { result, rerender } = renderHook(() => useCreateLeague(), {
      wrapper,
    });

    await act(async () => {
      void result.current.start(form);
      await Promise.resolve();
    });
    act(() => runs.onState({ step: "done", entryCode: "ABCD12" }));
    expect(result.current.state).toMatchObject({ entryCode: "ABCD12" });

    auth.did = "did:privy:b";
    rerender();
    expect(result.current.state).toBeNull();

    // The first account's run is still in flight and emits again.
    act(() => runs.onState({ step: "done", entryCode: "ABCD12" }));
    expect(result.current.state).toBeNull();

    await act(async () => {
      runs.release();
      await Promise.resolve();
    });
    expect(result.current.state).toBeNull();
  });
});

describe("useCreateLeague — one run per submit", () => {
  it("ignores a second start() fired before the first has settled", async () => {
    const { result } = renderHook(() => useCreateLeague(), { wrapper });

    // Both without awaiting between them: the same frame, the same closure.
    await act(async () => {
      void result.current.start(form);
      void result.current.start(form);
      await Promise.resolve();
    });

    expect(runs.count).toBe(1);

    await act(async () => {
      runs.release();
      await Promise.resolve();
    });
  });

  it("reports busy through the pre-voucher await, not only once a step lands", async () => {
    const { result } = renderHook(() => useCreateLeague(), { wrapper });
    expect(result.current.busy).toBe(false);

    await act(async () => {
      void result.current.start(form);
      await Promise.resolve();
    });

    // No CreateState has been emitted yet: a state-derived `busy` is false
    // right here, which is the window a held Enter hits.
    expect(result.current.state).toBeNull();
    expect(result.current.busy).toBe(true);

    await act(async () => {
      runs.release();
      await Promise.resolve();
    });
    expect(result.current.busy).toBe(false);
  });

  it("reopens for a genuine retry once the first run has settled", async () => {
    const { result } = renderHook(() => useCreateLeague(), { wrapper });

    await act(async () => {
      void result.current.start(form);
      await Promise.resolve();
    });
    await act(async () => {
      runs.release();
      await Promise.resolve();
    });

    await act(async () => {
      void result.current.start(form);
      await Promise.resolve();
    });
    expect(runs.count).toBe(2);

    await act(async () => {
      runs.release();
      await Promise.resolve();
    });
  });
});
