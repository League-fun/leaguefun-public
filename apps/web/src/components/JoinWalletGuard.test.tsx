import type { JoinBlocker } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  blockerCopy,
  JoinBlockedActions,
  JoinWalletGuard,
} from "./JoinWalletGuard";

/**
 * The wallet guard and its footer, shared verbatim by `JoinSheet` (mid-flow)
 * and `JoinConfirmModal` (the pre-check). Extracted so the copy and the
 * deposit surface can only be implemented once — those two callers' own test
 * files cover it in context; this one is the direct suite for the shared
 * pieces themselves, including the clipboard path.
 */

const NO_WALLET: JoinBlocker = { kind: "no_wallet" };
const INSUFFICIENT: JoinBlocker = {
  kind: "insufficient_funds",
  required: 5_000_000n,
  balance: 1_000_000n,
  shortfall: 4_000_000n,
};

const NO_GAS: JoinBlocker = {
  kind: "insufficient_gas",
  required: 2_000_000_000_000n,
  balance: 500_000_000_000n,
  shortfall: 1_500_000_000_000n,
};

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const SOLANA_CHAIN = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

const authMock = vi.hoisted(() => ({
  did: "did:privy:player",
  walletAddress: "0x00000000000000000000000000000000000000aa" as
    | `0x${string}`
    | null,
  solanaWalletAddress: null as string | null,
  host: { kind: "web" },
  embeddedWallets: [],
  retryWalletSetup: null as (() => void) | null,
  retrySolanaWalletSetup: null as (() => void) | null,
}));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => authMock,
}));

function renderGuard(blocker: JoinBlocker, chain?: string) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <ToastProvider>
          <JoinWalletGuard blocker={blocker} {...(chain ? { chain } : {})} />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  authMock.walletAddress = WALLET;
  authMock.solanaWalletAddress = null;
  authMock.retryWalletSetup = null;
  authMock.retrySolanaWalletSetup = null;
  vi.unstubAllGlobals();
  cleanup();
});

describe("blockerCopy", () => {
  it("gives the missing-wallet verdict its own headline", () => {
    expect(blockerCopy(NO_WALLET).title).toBe("Your wallet isn't ready");
  });

  it("reserves 'wallet is empty' for a genuinely zero balance", () => {
    expect(
      blockerCopy({
        kind: "insufficient_funds",
        required: 5_000_000n,
        balance: 0n,
        shortfall: 5_000_000n,
      }).title,
    ).toBe("Ops! Your wallet is empty");
  });

  it("gives a partial balance a balance-agnostic headline and names the shortfall", () => {
    const copy = blockerCopy(INSUFFICIENT);
    expect(copy.title).toBe("Not enough USDC to join");
    expect(copy.body).toContain("4.00");
  });

  it("names the ETH shortfall rounded up, and the balance rounded down", () => {
    const copy = blockerCopy(NO_GAS);
    expect(copy.title).toBe("Not enough ETH for the network fee");
    expect(copy.body).toContain("holds 0 ETH");
    expect(copy.body).toContain("at least 0.000002 ETH");
  });
});

describe("JoinWalletGuard", () => {
  it("offers a Solana league's wallet only the receive view, with the Solana mark", async () => {
    const solana = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    authMock.solanaWalletAddress = solana;
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    const { container } = renderGuard(INSUFFICIENT, SOLANA_CHAIN);
    expect(
      await screen.findByRole("button", { name: "Copy address" }),
    ).toBeTruthy();
    expect(screen.getAllByText(solana).length).toBeGreaterThan(0);
    expect(screen.queryByText("Card")).toBeNull();
    expect(container.querySelector('[data-chain-logo="base"]')).toBeNull();
    expect(
      container.querySelector('[data-chain-logo="solana"]'),
    ).not.toBeNull();
  });

  it("shows no deposit surface for a missing wallet", () => {
    renderGuard(NO_WALLET);
    expect(screen.getByRole("alert").textContent).toContain(
      "Yours is created for you when you sign in",
    );
    expect(screen.queryByRole("button", { name: "Copy address" })).toBeNull();
  });

  // The EVM wallet exists, so only the Solana retry is set. The footer's
  // "Try again" runs the join again and creates no wallet.
  it("offers the Solana wallet setup on a Solana league whose wallet creation failed", () => {
    const retry = vi.fn();
    authMock.retrySolanaWalletSetup = retry;
    renderGuard(NO_WALLET, SOLANA_CHAIN);
    fireEvent.click(
      screen.getByRole("button", { name: "Set up my Solana wallet" }),
    );
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("offers the Base wallet setup on a Base league whose wallet creation failed", () => {
    const retry = vi.fn();
    const solanaRetry = vi.fn();
    authMock.walletAddress = null;
    authMock.retryWalletSetup = retry;
    authMock.retrySolanaWalletSetup = solanaRetry;
    renderGuard(NO_WALLET);
    fireEvent.click(screen.getByRole("button", { name: "Set up my wallet" }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(solanaRetry).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Set up my Solana wallet" }),
    ).toBeNull();
  });

  it("offers no Solana wallet setup on a Base league", () => {
    authMock.walletAddress = null;
    authMock.retrySolanaWalletSetup = vi.fn();
    renderGuard(NO_WALLET);
    expect(screen.queryByRole("button", { name: /^Set up my/ })).toBeNull();
  });

  it("mounts the deposit panel inline for an under-funded wallet", async () => {
    renderGuard(INSUFFICIENT);
    expect(
      await screen.findByRole("button", { name: "Copy address" }),
    ).toBeTruthy();
    expect(screen.getByText(WALLET)).toBeTruthy();
  });

  it("offers the card in the join, with the league's network and no network step", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ enabled: true, isTestnet: true }),
        text: async () => "",
      })),
    );
    renderGuard(INSUFFICIENT);
    fireEvent.click(await screen.findByRole("button", { name: /^Card/ }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("link", { name: /wallet/i })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Back to deposit options" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^USDC on Base/ }));
    expect(screen.getByRole("button", { name: "Copy address" })).toBeTruthy();
  });

  it("copies the address and confirms it by toast", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    renderGuard(INSUFFICIENT);
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy address" }),
    );

    expect(await screen.findByText("Wallet address copied.")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(WALLET);
  });

  it("points to the Wallet page when the clipboard write fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    renderGuard(INSUFFICIENT);
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy address" }),
    );

    expect(
      await screen.findByText(
        "Couldn't copy. The Wallet page shows the full address to select.",
      ),
    ).toBeTruthy();
  });

  it("shows the address for an ETH shortfall without the USDC-only deposit warning", () => {
    renderGuard(NO_GAS);
    expect(screen.getByText(WALLET)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy address" })).toBeTruthy();
    expect(screen.queryByText(/only supports USDC/)).toBeNull();
  });

  it("never mounts the deposit panel when the session has no wallet address at all", () => {
    // Defensive: insufficient_funds can only be raised with a wallet, but the
    // guard still guards against a stale/racing session read.
    authMock.walletAddress = null;
    renderGuard(INSUFFICIENT);
    expect(screen.queryByRole("button", { name: "Copy address" })).toBeNull();
  });
});

describe("JoinBlockedActions", () => {
  it("labels the primary action per blocker kind", () => {
    const { rerender } = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <JoinBlockedActions
            blocker={NO_WALLET}
            onRetry={vi.fn()}
            onDismiss={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <JoinBlockedActions
            blocker={INSUFFICIENT}
            onRetry={vi.fn()}
            onDismiss={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "I've deposited" })).toBeTruthy();

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <JoinBlockedActions
            blocker={NO_GAS}
            onRetry={vi.fn()}
            onDismiss={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "I've added ETH" })).toBeTruthy();
  });

  // The footer leaves the flow nowhere to leak to (docs/DECISIONS.md,
  // 2026-09-08). An anchor here would also be the one thing the draft's exit
  // guard cannot let through without a confirm.
  it("offers no link out", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <JoinBlockedActions
            blocker={NO_WALLET}
            onRetry={vi.fn()}
            onDismiss={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("Maybe Later dismisses without retrying", () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <JoinBlockedActions
            blocker={NO_WALLET}
            onRetry={onRetry}
            onDismiss={onDismiss}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Maybe Later" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("the primary action retries", () => {
    const onRetry = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <JoinBlockedActions
            blocker={NO_WALLET}
            onRetry={onRetry}
            onDismiss={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
