import type { JoinBlocker } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { JoinWalletGuard } from "./JoinWalletGuard";

/**
 * A Farcaster account on the web joins with its League.fun wallet, the same as
 * any other account (docs/DECISIONS.md, 2026-10-12).
 */

const EMBEDDED = "0x00000000000000000000000000000000000000ee" as const;

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

function renderGuard(blocker: JoinBlocker) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <ToastProvider>
          <JoinWalletGuard blocker={blocker} />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  authSession.reset({ farcaster: FARCASTER_ACCOUNT });
});

afterEach(() => {
  cleanup();
});

describe("the join guard for a Farcaster account on the web", () => {
  it("offers to set up the League.fun wallet once its creation failed", () => {
    const retry = vi.fn();
    authSession.retryWalletSetup = retry;
    renderGuard({ kind: "no_wallet" });
    screen.getByRole("button", { name: "Set up my wallet" }).click();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/sign back in/)).toBeNull();
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  it("waits while the League.fun wallet's connector hydrates", () => {
    authSession.embeddedWallets = [{ address: EMBEDDED, walletIndex: 0 }];
    renderGuard({ kind: "no_wallet" });
    expect(screen.getByRole("alert").textContent).toContain(
      "Yours is created for you when you sign in",
    );
  });

  it("asks for a deposit to the League.fun wallet", async () => {
    authSession.walletAddress = EMBEDDED;
    authSession.embeddedWallets = [{ address: EMBEDDED, walletIndex: 0 }];
    renderGuard({
      kind: "insufficient_funds",
      required: 5_000_000n,
      balance: 0n,
      shortfall: 5_000_000n,
    });
    expect(
      await screen.findByRole("button", { name: "Copy address" }),
    ).toBeTruthy();
    expect(screen.getByText(EMBEDDED)).toBeTruthy();
    expect(screen.queryByText(/mini app/)).toBeNull();
  });
});
