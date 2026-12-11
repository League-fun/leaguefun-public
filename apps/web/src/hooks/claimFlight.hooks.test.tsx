import type { ChainClaimCard, ReferralChainBalance } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseChainKey } from "../lib/chainScope";
import { useChainClaim } from "./useChainClaim";
import { useClaim } from "./useClaim";
import { useSolanaReferralClaim } from "./useSolanaReferralClaim";

/**
 * Every claim hook runs through the session's in-flight registry, so a claim
 * survives the surface that started it (`docs/DECISIONS.md`, 2026-12-01).
 * This file covers each hook, and the key a legacy claim and a Base card
 * share.
 */

const WALLET = "0x00000000000000000000000000000000000000bb" as const;

/** The session's wallet. Null stands for a session not hydrated yet. */
const session = vi.hoisted(() => ({
  walletAddress: "0x00000000000000000000000000000000000000bb" as
    | `0x${string}`
    | null,
}));

/** A test's own host, when it needs one; the default host otherwise. */
const hostOverride = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    // The host knows the active wallet before the session state does.
    host: hostOverride.current ?? {
      kind: "web",
      getActiveWalletAddress: () =>
        Promise.resolve("0x00000000000000000000000000000000000000bb"),
    },
    walletAddress: session.walletAddress,
  }),
}));
vi.mock("../lib/chain", () => ({
  gatewayAddress: "0x00000000000000000000000000000000000000ff",
  publicClient: {},
}));
vi.mock("../lib/solanaRpc", () => ({ solanaRpc: {} }));
vi.mock("./useSendSigner", () => ({ useSendSigner: () => "league" }));
vi.mock("./useChains", () => ({ useChains: () => undefined }));

/** Each core claim stays pending until the test settles it. */
const pending = vi.hoisted(() => ({
  calls: { legacy: 0, card: 0, referral: 0 },
  settle: [] as (() => void)[],
}));
vi.mock("@leaguefun/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@leaguefun/core")>();
  const hold = <T,>(name: "legacy" | "card" | "referral", value: T) => {
    pending.calls[name] += 1;
    return new Promise<T>((resolve) => {
      pending.settle.push(() => resolve(value));
    });
  };
  const paid = { amount: 1n, transactions: ["0xabc"] };
  return {
    ...core,
    runClaim: vi.fn(() =>
      hold("legacy", { outcome: "claimed", amount: 1n, hash: "0xabc" }),
    ),
    runChainClaim: vi.fn(() => hold("card", paid)),
    runSolanaReferralClaim: vi.fn(() => hold("referral", paid)),
  };
});

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

function settleAll() {
  act(() => {
    for (const settle of pending.settle.splice(0)) settle();
  });
}

afterEach(() => {
  session.walletAddress = WALLET;
  hostOverride.current = null;
  settleAll();
  pending.calls = { legacy: 0, card: 0, referral: 0 };
});

const baseCard = (wallet: string = WALLET): ChainClaimCard => ({
  chain: baseChainKey,
  chainName: "Base",
  encoding: "evm",
  wallet,
  legacy: 1n,
  items: [],
  total: 1n,
});

const referralBalance: ReferralChainBalance = {
  chain: "solana:devnet",
  chain_name: "Solana",
  deployment_id: "solana-deployment",
  encoding: "solana",
  wallet: "SoLWallet111",
  claimable: "1000000",
};

describe("claim hooks — a claim in flight", () => {
  it("useClaim: a surface that mounts mid-claim is busy, sends nothing, and frees up when the claim lands", async () => {
    const left = renderHook(() => useClaim("prize"), { wrapper });
    void act(() => {
      void left.result.current.run();
    });
    await waitFor(() => expect(pending.calls.legacy).toBe(1));
    // The player leaves the surface while the claim confirms.
    left.unmount();

    const back = renderHook(() => useClaim("prize"), { wrapper });
    expect(back.result.current.busy).toBe(true);
    await act(() => back.result.current.run());
    expect(pending.calls.legacy).toBe(1);
    expect(back.result.current.error?.kind).toBe("in_flight");

    settleAll();
    await waitFor(() => expect(back.result.current.busy).toBe(false));
  });

  it("useClaim: keys a claim with no wallet on the host's active wallet, not the session's", async () => {
    // Before the session hydrates, `walletAddress` is null, but `runClaim`
    // signs from the host's active wallet. The key must follow the signer.
    session.walletAddress = null;
    const left = renderHook(() => useClaim("prize"), { wrapper });
    void act(() => {
      void left.result.current.run();
    });
    await waitFor(() => expect(pending.calls.legacy).toBe(1));

    // A surface that passes that wallet explicitly sees the claim.
    const explicit = renderHook(() => useClaim("prize", WALLET), {
      wrapper,
    });
    expect(explicit.result.current.busy).toBe(true);
  });

  it("useClaim: reads the signing wallet once, and signs from the wallet it locked", async () => {
    // The active wallet switches between two reads. One read, passed into
    // runClaim, means the locked wallet is the signing wallet.
    const { runClaim } = await import("@leaguefun/core");
    const A = "0x00000000000000000000000000000000000000a1" as const;
    const B = "0x00000000000000000000000000000000000000b2" as const;
    const reads = [A, B];
    const host = {
      kind: "web",
      getActiveWalletAddress: vi.fn(() => Promise.resolve(reads.shift())),
    };
    hostOverride.current = host;
    session.walletAddress = null;

    const claim = renderHook(() => useClaim("prize"), { wrapper });
    void act(() => {
      void claim.result.current.run();
    });
    await waitFor(() => expect(pending.calls.legacy).toBe(1));

    expect(host.getActiveWalletAddress).toHaveBeenCalledTimes(1);
    const deps = vi.mocked(runClaim).mock.calls.at(-1)?.[1];
    expect(deps?.wallet).toBe(A);
    // The lock is on A, the wallet it signs from.
    const onA = renderHook(() => useClaim("prize", A), { wrapper });
    expect(onA.result.current.busy).toBe(true);
  });

  it("useClaim: refuses before any send when no wallet is known", async () => {
    hostOverride.current = {
      kind: "web",
      getActiveWalletAddress: () => Promise.resolve(null),
    };
    session.walletAddress = null;
    const claim = renderHook(() => useClaim("prize"), { wrapper });
    await act(() => claim.result.current.run());

    expect(claim.result.current.error?.kind).toBe("unavailable");
    // The same verdict as core's own refusal: nothing was sent.
    expect(claim.result.current.error?.retryable).toBe(true);
    expect(pending.calls.legacy).toBe(0);
  });

  it("useClaim: leaves a referral claim free while a prize claim runs", async () => {
    const prize = renderHook(() => useClaim("prize"), { wrapper });
    void act(() => {
      void prize.result.current.run();
    });
    await waitFor(() => expect(pending.calls.legacy).toBe(1));

    const referral = renderHook(() => useClaim("referral"), { wrapper });
    expect(referral.result.current.busy).toBe(false);
  });

  it("useChainClaim: a card surface that mounts mid-claim is busy and sends nothing", async () => {
    const left = renderHook(() => useChainClaim(baseCard()), { wrapper });
    void act(() => {
      void left.result.current.run();
    });
    await waitFor(() => expect(pending.calls.card).toBe(1));
    left.unmount();

    const back = renderHook(() => useChainClaim(baseCard()), { wrapper });
    expect(back.result.current.busy).toBe(true);
    await act(() => back.result.current.run());
    expect(pending.calls.card).toBe(1);
    expect(back.result.current.error?.kind).toBe("in_flight");
  });

  it("useSolanaReferralClaim: a referral surface that mounts mid-claim is busy and sends nothing", async () => {
    const left = renderHook(() => useSolanaReferralClaim(referralBalance), {
      wrapper,
    });
    void act(() => {
      void left.result.current.run();
    });
    await waitFor(() => expect(pending.calls.referral).toBe(1));
    left.unmount();

    const back = renderHook(() => useSolanaReferralClaim(referralBalance), {
      wrapper,
    });
    expect(back.result.current.busy).toBe(true);
    await act(() => back.result.current.run());
    expect(pending.calls.referral).toBe(1);
  });

  it("shares one key between a legacy prize claim and a Base card on one wallet", async () => {
    // The card's run pays the legacy accumulator too, so the two must not
    // overlap. If either side's chain key drifts, this fails.
    const legacy = renderHook(() => useClaim("prize", WALLET), { wrapper });
    void act(() => {
      void legacy.result.current.run();
    });
    await waitFor(() => expect(pending.calls.legacy).toBe(1));

    const card = renderHook(() => useChainClaim(baseCard()), { wrapper });
    expect(card.result.current.busy).toBe(true);
    await act(() => card.result.current.run());
    expect(pending.calls.card).toBe(0);
  });

  it("holds a card after a send that may have broadcast, with no step left that reads as a live send", async () => {
    const { ClaimError, runChainClaim } = await import("@leaguefun/core");
    vi.mocked(runChainClaim).mockImplementationOnce(
      async (_card, _deps, step) => {
        step?.("send");
        throw new ClaimError("unknown", "send", "HTTP request failed", true, {
          mayHaveBroadcast: true,
        });
      },
    );
    const card = renderHook(() => useChainClaim(baseCard()), { wrapper });
    await act(() => card.result.current.run());

    // Busy and disabled while core holds the wallet, beside the error...
    expect(card.result.current.busy).toBe(true);
    expect(card.result.current.error?.mayHaveBroadcast).toBe(true);
    // ...but no step, so no "Sending…" line beside "Don't resend".
    expect(card.result.current.step).toBeNull();
  });

  it("leaves a card on another wallet free", async () => {
    const legacy = renderHook(() => useClaim("prize", WALLET), { wrapper });
    void act(() => {
      void legacy.result.current.run();
    });
    await waitFor(() => expect(pending.calls.legacy).toBe(1));

    const other = renderHook(
      () =>
        useChainClaim(baseCard("0x00000000000000000000000000000000000000cc")),
      { wrapper },
    );
    expect(other.result.current.busy).toBe(false);
  });
});
